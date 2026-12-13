// Manual integrated UI check: real Electron, IPC and CLI, isolated data,
// and a loopback-only mock model. Run after building with:
// node scripts/electron-side-chat-check.mjs
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkModes, selectCheckMode } from './check-modes.mjs'
import { createCheckModelServer } from './check-model-server.mjs'

if (process.versions.electron) {
  const { app } = await import('electron')
  assert.ok(process.env.DESKTOP_UI_CHECK_DATA)
  app.setPath('userData', process.env.DESKTOP_UI_CHECK_DATA)
  // Everything else, including IPC and PTY lifecycle, is production code.
  await import('../dist/src/main/main.js')
  const mode = selectCheckMode(process.env.DESKTOP_UI_CHECK_MODE ? [process.env.DESKTOP_UI_CHECK_MODE] : [])
  if (mode) {
    const check = await import(mode.module)
    void check[mode.run]().catch(async error => {
      console.error(error)
      await writeFile(join(process.env.DESKTOP_UI_CHECK_ARTIFACTS, 'result.json'), JSON.stringify({ passed: false, error: String(error) })).catch(() => {})
      process.exitCode = 1
      app.quit()
    })
  }
} else {
  const mode = selectCheckMode(process.argv.slice(2))
  const { CopilotRpc } = await import('../dist/src/main/copilot-rpc.js')
  const { resolveCopilotBinary } = await import('../dist/src/main/resolve-copilot.js')
  const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
  const resolution = await resolveCopilotBinary()
  assert.ok(resolution.version, 'Install Copilot CLI first')
  const directory = await mkdtemp(join(tmpdir(), 'copilot-electron-check-'))
  const workspace = join(directory, 'workspace')
  const appData = join(directory, 'desktop')
  const copilotHome = join(directory, 'copilot')
  const artifacts = mode ? (process.env.DESKTOP_UI_CHECK_ARTIFACTS || join(process.cwd(), 'test-results', mode.artifacts)) : undefined
  if (artifacts) {
    await mkdir(artifacts, { recursive: true })
    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  }
  const recordingPath = mode?.flag === '--native-paste' || mode?.flag === '--activity' || mode?.flag === '--session-name' ? join(artifacts, 'model-requests.jsonl') : undefined
  if (recordingPath) await writeFile(recordingPath, '')
  const activityMode = mode?.flag === '--activity'
  const meetingMode = mode?.flag === '--meeting'
  const freshWorktrees = mode?.flag === '--worktree' || mode?.flag === '--fan-out'
  const checkpointsMode = mode?.flag === '--turn-checkpoints'
  // The activity check makes the model read one workspace file so the real CLI writes a tool record to its event log.
  // The meeting check scripts the model: it runs the meeting helper as the host, and reviews and votes as the reviewer.
  const reply = meetingMode ? (await import('./meeting-check-model.mjs')).meetingModelReply : undefined
  const modelServer = createCheckModelServer({ recordingPath, delayMs: activityMode ? 7_000 : checkpointsMode ? 6_000 : 0, toolCall: activityMode ? { name: 'view', arguments: { path: 'marker.txt' } } : undefined, reply })
  let rpc
  try {
    await Promise.all([workspace, appData, copilotHome].map((path) => mkdir(path)))
    if (activityMode) await writeFile(join(workspace, 'marker.txt'), 'desktop-side-chat-42\n')
    await new Promise((resolveListen) => modelServer.listen(0, '127.0.0.1', resolveListen))
    const address = modelServer.address()
    assert.ok(address && typeof address !== 'string')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const env = { ...process.env, COPILOT_HOME: copilotHome, COPILOT_DISABLE_KEYTAR: '1', COPILOT_PROVIDER_TYPE: 'openai', COPILOT_PROVIDER_BASE_URL: baseUrl, COPILOT_MODEL: 'ui-check-model', OPENAI_API_KEY: 'local-ui-check-only', COPILOT_OFFLINE: 'true', DESKTOP_UI_CHECK_DATA: appData }
    delete env.ELECTRON_RUN_AS_NODE
    for (const entry of checkModes) delete env[entry.env]
    delete env.DESKTOP_UI_CHECK_MODE
    delete env.DESKTOP_UI_CHECK_ARTIFACTS
    env.DESKTOP_UI_COPY_MULTI_CLICK = mode?.flag === '--clipboard-multi-click' ? '1' : '0'
    env.DESKTOP_UI_COPY_STATUS = mode?.flag === '--clipboard-status' ? '1' : '0'
    if (mode) {
      env[mode.env] = '1'
      env.DESKTOP_UI_CHECK_MODE = mode.flag
      env.DESKTOP_UI_CHECK_ARTIFACTS = artifacts
    }
    // Trust only this newly-created disposable fixture, never a user folder.
    await writeFile(join(copilotHome, 'config.json'), JSON.stringify({ trustedFolders: [workspace] }))
    // Assisted approval sits behind the AUTO_APPROVAL feature flag. Copilot CLI reads user settings such as feature flags
    // from settings.json (1.0.98 ignores them in config.json, which it now manages itself); older CLIs read config.json.
    if (env.DESKTOP_UI_PERMISSION_CHECK === '1') {
      const flags = { enabledFeatureFlags: { AUTO_APPROVAL: true } }
      await writeFile(join(copilotHome, 'settings.json'), JSON.stringify(flags))
      await writeFile(join(copilotHome, 'config.json'), JSON.stringify({ trustedFolders: [workspace], ...flags }))
    }
    const sessionId = randomUUID()
    const historyPath = join(copilotHome, 'session-state', sessionId, 'events.jsonl')
    let originalHistory
    // Worktree and meeting checks start fresh sessions in the app. No saved conversation is restored.
    if (!meetingMode && !freshWorktrees) {
      rpc = new CopilotRpc(resolution, workspace, env)
      const provider = { type: 'openai', baseUrl, apiKey: 'local-ui-check-only', wireApi: 'completions' }
      await rpc.request('session.create', { sessionId, workingDirectory: workspace, availableTools: [], model: 'ui-check-model', provider })
      await rpc.request('session.send', { sessionId, prompt: 'Remember the test marker desktop-side-chat-42.' })
      let ready = false
      for (let index = 0; index < 30; index++) {
        if (JSON.stringify(await rpc.request('session.getMessages', { sessionId })).includes('assistant.message')) { ready = true; break }
        await new Promise((resolveWait) => setTimeout(resolveWait, 500))
      }
      assert.ok(ready, 'Mock model did not finish')
      await rpc.request('session.destroy', { sessionId })
      await rpc.stop()
      originalHistory = await readFile(historyPath, 'utf8')
    }
    const profile = createWorkspaceProfile(workspace, 'read-only')
    profile.name = 'Isolated Electron test'
    profile.tabs = [{ title: 'Main UI test', lastSessionId: sessionId }]
    if (freshWorktrees) {
      // A fresh worktree session needs a repository to branch from; the tab is created by the check itself.
      const { execFileSync } = await import('node:child_process')
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig') }
      await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n')
      const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: workspace, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      git('init', '-q')
      await writeFile(join(workspace, 'a.txt'), 'one\n')
      git('add', '.')
      git('commit', '-q', '-m', 'init')
      profile.tabs = []
      profile.defaultResumeMode = 'new'
      profile.overriddenFields.push('defaultResumeMode', 'launch.worktree')
      profile.launch = { ...profile.launch, worktree: true }
      // Copilot asks to trust the worktree folder; it lives beside the workspace, inside the disposable directory.
      await writeFile(join(copilotHome, 'config.json'), JSON.stringify({ trustedFolders: [workspace, directory] }))
      env.GIT_CONFIG_NOSYSTEM = '1'
      env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    }
    if (checkpointsMode) {
      // The resumed session works in a Git project with one commit; the check edits it while a turn runs.
      const { execFileSync } = await import('node:child_process')
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig') }
      await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n')
      const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: workspace, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      git('init', '-q')
      await writeFile(join(workspace, 'a.txt'), 'one\n')
      git('add', '.')
      git('commit', '-q', '-m', 'init')
      env.GIT_CONFIG_NOSYSTEM = '1'
      env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    }
    const profiles = [profile]
    if (meetingMode) {
      // Two projects: the host (full auto, so its helper runs without asking) has an uncommitted change and the files it
      // posts; the reviewer is read-only, in a folder of its own.
      const { execFileSync } = await import('node:child_process')
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig') }
      await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n')
      const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: workspace, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      git('init', '-q')
      await writeFile(join(workspace, 'login.cfg'), 'retry = 1\n')
      git('add', 'login.cfg')
      git('commit', '-q', '-m', 'init')
      await writeFile(join(workspace, 'login.cfg'), 'retry = 3\n')
      await writeFile(join(workspace, 'plan.md'), '# Plan\n\n1. Retry the login.\n2. Clear the token on logout.\n')
      await writeFile(join(workspace, 'agreed.md'), '- Take the lock on logout too.\n')
      const reviewerFolder = join(directory, 'reviewer')
      await mkdir(reviewerFolder)
      await writeFile(join(copilotHome, 'config.json'), JSON.stringify({ trustedFolders: [workspace, reviewerFolder] }))
      env.GIT_CONFIG_NOSYSTEM = '1'
      env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
      // Any free port for the meeting tools, so the check never meets an app already serving them on the fixed one.
      env.COPILOT_DESKTOP_MEETING_MCP_PORT = '0'
      Object.assign(profile, createWorkspaceProfile(workspace, 'full-auto', 'new'), { name: 'Meeting host', tabs: [] })
      profiles.push(Object.assign(createWorkspaceProfile(reviewerFolder, 'read-only', 'new'), { name: 'Meeting reviewer', tabs: [] }))
    }
    await writeDesktopConfig(join(appData, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles, activeProfileId: profile.id, closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false, provider: { type: 'openai', baseUrl, model: 'ui-check-model', offline: true } })
    const electronPath = (await import('electron')).default
    // The meeting check runs the app twice on the same data: the meeting opened in the first run must go on in the second.
    for (const phase of meetingMode ? ['1', '2'] : [null]) {
      if (phase) env.DESKTOP_UI_MEETING_PHASE = phase
      const child = spawn(electronPath, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: false })
      console.log(`[electron-check] Real app PID ${child.pid}; isolated data: ${directory}`)
      console.log(mode ? `[electron-check] Running ${mode.label} regression${phase ? ` (run ${phase})` : ''}.` : '[electron-check] Use the Fork into side chat button. Close the app when finished.')
      // Automated runs must also end if Electron or a renderer stops responding.
      const timeout = mode ? setTimeout(() => { console.error('[electron-check] Child timed out'); child.kill() }, meetingMode ? 480_000 : 180_000) : undefined
      try {
        const code = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', resolveExit) })
        assert.equal(code, 0, 'Electron did not exit normally')
      } finally { clearTimeout(timeout) }
      if (phase === '1') {
        const first = JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8'))
        assert.equal(first.passed, true, first.error || `${mode.label} first run failed (see ${artifacts})`)
        env.DESKTOP_UI_MEETING_ID = first.meeting
      }
    }
    if (mode) {
      const result = JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8'))
      assert.equal(result.passed, true, result.error || `${mode.label} regression failed (see ${artifacts})`)
      if (!freshWorktrees && !meetingMode) assert.equal(result.sourceSessionId, sessionId, 'UI result must belong to this run')
    }
    if (originalHistory !== undefined) {
      const remainingHistory = await readFile(historyPath, 'utf8')
      for (const event of originalHistory.trim().split('\n').map(JSON.parse)) assert.ok(remainingHistory.includes(event.id), 'Original history was changed')
      console.log('[electron-check] Original conversation preserved.')
    }
    console.log('[electron-check] App exited cleanly.')
  } finally {
    await rpc?.stop()
    modelServer.closeAllConnections()
    await new Promise((resolveClose) => modelServer.close(() => resolveClose()))
    await rm(directory, { recursive: true, force: true })
  }
  process.exit(0)
}
