// Real Electron, CLI, PTYs and disk persistence across three app processes.
// Run after npm run build: node scripts/session-restore-check.mjs
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(action, label) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const result = await action()
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timed out: ${label}`)
}

if (process.versions.electron) {
  const { app, BrowserWindow } = await import('electron')
  assert.ok(process.env.DESKTOP_RESTORE_CHECK_DATA)
  app.setPath('userData', process.env.DESKTOP_RESTORE_CHECK_DATA)
  await import('../dist/src/main/main.js')
  // Electron waits for its entry module to finish evaluating before ready.
  void (async () => {
    try {
      await app.whenReady()
      const main = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/index.html')), 'main renderer')
      const ui = code => main.webContents.executeJavaScript(code)
      const expected = JSON.parse(process.env.DESKTOP_RESTORE_CHECK_EXPECTED)
      const getState = () => ui('window.copilotDesktop.getState()')
      const idle = tab => tab.status === 'running' && tab.processId > 0 && tab.activity === 'idle'
      // Desktop starts the visible pair. Tabs from the other workspace wait for Resume.
      const restored = await until(async () => {
        const current = await getState()
        const visible = current.tabs.filter(tab => tab.workspaceProfileId === current.activeProfileId)
        return current.tabs.length === expected.length && visible.length === 2 && visible.every(idle) ? current : null
      }, 'the visible session and side chat to resume automatically')
      assert.equal(restored.activeProfileId, process.env.DESKTOP_RESTORE_CHECK_ACTIVE)
      assert.deepEqual(restored.tabs.map(tab => tab.lastSessionId).sort(), expected.map(tab => tab.lastSessionId).sort())
      for (const tab of restored.tabs) {
        if (tab.workspaceProfileId === restored.activeProfileId) continue
        assert.equal(tab.status, 'dormant', 'inactive workspace should wait for Resume')
        await ui(`window.copilotDesktop.restartTab(${JSON.stringify(tab.id)})`)
      }
      const state = await until(async () => {
        const current = await getState()
        return current.tabs.length === expected.length && current.tabs.every(idle) ? current : null
      }, `${expected.length} restored sessions idle`)
      assert.deepEqual(state.tabs.map(tab => tab.lastSessionId).sort(), expected.map(tab => tab.lastSessionId).sort())
      assert.equal(state.activeProfileId, process.env.DESKTOP_RESTORE_CHECK_ACTIVE)
      assert.equal(state.tabs.find(tab => tab.id === state.activeTabId).workspaceProfileId, state.activeProfileId)
      for (const tab of state.tabs) {
        assert.equal(tab.title, expected.find(entry => entry.lastSessionId === tab.lastSessionId).title)
        const id = JSON.stringify(tab.id)
        await until(async () => {
          const backlog = await ui(`window.copilotDesktop.getTabBacklog(${id})`)
          if (!backlog.includes('restart-marker')) return false
          if (backlog.includes('open sidebar')) return true
          // The renderer can still be measuring the split panes. Reapply a wide
          // terminal while the prompt hint is hidden. Identical sizes are a no-op.
          await ui(`window.copilotDesktop.resizeTab(${id}, 130, 44)`)
          return false
        }, `conversation and CLI prompt for ${tab.title}`)
      }
      const side = state.tabs.find(tab => tab.sideChat)
      assert.equal(state.tabs.find(tab => tab.id === side.sideParentTabId).lastSessionId, expected[0].lastSessionId)
      if (process.env.DESKTOP_RESTORE_CHECK_PHASE === '1') {
        await ui(`window.copilotDesktop.popOutTab(${JSON.stringify(state.tabs.at(-1).id)})`)
      }
      if (process.env.DESKTOP_RESTORE_CHECK_PHASE === '2') {
        await ui(`window.copilotDesktop.closeTab(${JSON.stringify(state.tabs.at(-1).id)})`)
      }
      await writeFile(join(process.env.DESKTOP_RESTORE_CHECK_DATA, 'result.json'), JSON.stringify({ passed: true, restored: state.tabs.length }))
      console.log(`[restore-check] Phase ${process.env.DESKTOP_RESTORE_CHECK_PHASE}: ${state.tabs.length} real conversations restored; side-chat link and active workspace verified.`)
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    } finally { app.quit() }
  })()
} else {
  const { checkCli, checkEnvironment, closeCheckServer, listenForCheck, runCheckProcess, seedConversation } = await import('../dist/scripts/check-conversation.js')
  const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, readDesktopConfig, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
  const directory = await mkdtemp(join(tmpdir(), 'copilot-restore-check-'))
  const appData = join(directory, 'desktop'), copilotHome = join(directory, 'copilot')
  const workspaces = [join(directory, 'first'), join(directory, 'second')]
  const modelServer = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ id: 'restore-check', object: 'chat.completion', created: 1, model: 'restore-check-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Saved restart-marker.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  })
  try {
    await Promise.all([appData, copilotHome, ...workspaces].map(path => mkdir(path)))
    const baseUrl = await listenForCheck(modelServer)
    const env = await checkEnvironment(directory, baseUrl, 'restore-check-model')
    const resolution = await checkCli(env)
    env.DESKTOP_RESTORE_CHECK_DATA = appData
    await writeFile(join(copilotHome, 'config.json'), JSON.stringify({ trustedFolders: workspaces }))
    const profiles = workspaces.map(path => createWorkspaceProfile(path, 'read-only'))
    const histories = new Map()
    for (let index = 0; index < 4; index++) {
      const profile = profiles[Math.floor(index / 2)]
      const sessionId = randomUUID()
      histories.set(sessionId, await seedConversation(resolution, env, profile.path, sessionId,
        `Remember restart-marker ${index}.`, 'Saved restart-marker.'))
      profile.tabs.push({ title: `Restore ${index}`, lastSessionId: sessionId, ...(index === 1 ? { sideChat: true, sideParentSessionId: profile.tabs[0].lastSessionId } : {}) })
    }
    const configPath = join(appData, 'desktop.json')
    await writeDesktopConfig(configPath, { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles, activeProfileId: profiles[0].id, closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false, provider: { type: 'openai', baseUrl, model: 'restore-check-model', offline: true } })
    const electronPath = (await import('electron')).default
    let expected = profiles.flatMap(profile => profile.tabs)
    for (let phase = 1; phase <= 3; phase++) {
      await writeFile(join(appData, 'result.json'), '{}')
      await runCheckProcess(electronPath, [fileURLToPath(import.meta.url), '--background'], {
        ...env, DESKTOP_RESTORE_CHECK_EXPECTED: JSON.stringify(expected),
        DESKTOP_RESTORE_CHECK_ACTIVE: profiles[0].id, DESKTOP_RESTORE_CHECK_PHASE: String(phase),
      }, process.cwd(), `Restore phase ${phase}`, 180_000, true)
      assert.equal(JSON.parse(await readFile(join(appData, 'result.json'), 'utf8')).passed, true)
      if (phase === 2) expected = expected.slice(0, -1)
      const saved = await readDesktopConfig(configPath)
      assert.deepEqual(saved.profiles.flatMap(profile => profile.tabs).map(tab => tab.lastSessionId).sort(), expected.map(tab => tab.lastSessionId).sort())
    }
    for (const [id, original] of histories) {
      const current = await readFile(join(copilotHome, 'session-state', id, 'events.jsonl'), 'utf8')
      for (const event of original.trim().split('\n').map(JSON.parse)) assert.ok(current.includes(event.id), 'Original history must survive restarts')
    }
    console.log('[restore-check] PASS: three clean launches; four sessions retained across restart, explicitly closed tab stays closed, all conversation histories preserved.')
  } finally {
    await closeCheckServer(modelServer)
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
