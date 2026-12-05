// Exercise pairing through the real Desktop and start MCP requests inside the tab processes.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(probe, label) {
  const deadline = Date.now() + 30_000
  do {
    const result = await probe()
    if (result) return result
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${label}`)
}

if (!process.versions.electron) {
  const root = await mkdtemp(join(tmpdir(), 'crew-app-'))
  let timer
  try {
    const bin = join(root, 'bin')
    await mkdir(bin)
    const agy = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy')
    if (process.platform === 'win32') await copyFile(process.execPath, agy)
    else await symlink(process.execPath, agy)
    const claudeSource = `#!/usr/bin/env node
if (process.argv.includes('--version')) console.log('2.1.0')
else require('node:repl').start({ prompt: '> ' })`
    if (process.platform === 'win32') {
      const pkg = join(bin, 'node_modules', '@anthropic-ai', 'claude-code')
      await mkdir(pkg, { recursive: true })
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'cli.cjs' } }))
      await writeFile(join(pkg, 'cli.cjs'), claudeSource)
      await writeFile(join(bin, 'claude.cmd'), '@node "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.cjs" %*\r\n')
    } else {
      await writeFile(join(bin, 'claude'), claudeSource, { mode: 0o755 })
    }
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = {
      ...process.env, CREW_CHECK_ROOT: root,
      COPILOT_DESKTOP_CREW_MCP_PORT: '0', COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      COPILOT_HOME: join(root, 'copilot'), COPILOT_DISABLE_KEYTAR: '1',
      CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex'), ANTIGRAVITY_GEMINI_DIR: join(root, 'gemini'),
      [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter),
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    timer = setTimeout(() => child.kill(), 180_000)
    const code = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject) })
    assert.equal(code, 0, 'Crew app check failed')
  } finally {
    clearTimeout(timer)
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = process.env.CREW_CHECK_ROOT
  assert.ok(directory)
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)
  void run().then(() => app.quit(), error => { console.error(error); app.exit(1) })

  async function run() {
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const folders = [join(directory, 'project-a'), join(directory, 'project-b')]
    await Promise.all([...folders, userData, process.env.COPILOT_HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]
      .map(folder => mkdir(folder, { recursive: true })))
    const profiles = folders.map(folder => ({ ...createWorkspaceProfile(folder), defaultResumeMode: 'new' }))
    await writeDesktopConfig(join(userData, 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG, profiles, activeProfileId: profiles[0].id, closeBehavior: 'quit', trayEnabled: false,
      notifications: false, automaticUpdateChecks: false, showCliUsage: false,
    })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    const main = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')), 'Desktop window')
    const ui = code => main.webContents.executeJavaScript(code)
    main.setContentSize(1400, 850)

    const agentData = join(process.env.ANTIGRAVITY_GEMINI_DIR, 'antigravity-cli')
    await mkdir(join(agentData, 'conversations'), { recursive: true })
    const openTabs = []
    for (const [index, profile] of profiles.entries()) {
      const cli = index === 0 ? 'claude' : 'antigravity'
      await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(profile.id)}, 'Crew partner', { cli: ${JSON.stringify(cli)} })`)
      const findTab = async predicate => (await ui('window.copilotDesktop.getState()')).tabs.find(predicate)
      const tab = await until(() => findTab(tab => tab.cli === cli && tab.workspaceProfileId === profile.id && tab.status === 'running'), 'CLI tab')
      if (cli === 'claude') {
        openTabs.push(await until(() => findTab(candidate => candidate.id === tab.id && candidate.lastSessionId), 'Claude session available'))
        continue
      }
      const id = randomUUID()
      await writeFile(join(agentData, 'conversations', `${id}.db`), '')
      const db = new DatabaseSync(join(agentData, 'conversation_summaries.db'))
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
          conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL,
          parent_conversation_id TEXT NOT NULL DEFAULT '', nesting_depth INTEGER NOT NULL DEFAULT 0
        )`)
        db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)')
          .run(id, JSON.stringify([pathToFileURL(profile.path).href]))
      } finally { db.close() }
      openTabs.push(await until(() => findTab(candidate => candidate.id === tab.id && candidate.lastSessionId === id), 'conversation discovered'))
    }

    await ui(`document.querySelector('button[aria-label="Crew"]').click()`)
    await until(() => ui("!!document.querySelector('.crew-dialog[open]') && !document.querySelector('.crew-dialog [role=status]')"), 'Crew dialog ready')
    const url = await ui('window.copilotDesktop.crew.view(null).then(view => view.url)')
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    async function readFromTab(tab, expression, label) {
      const output = join(directory, `response-${randomUUID()}.json`)
      const code = `void (async () => {
        const fs = await import('node:fs/promises');
        const output = ${JSON.stringify(output)};
        try {
          const result = await (${expression});
          await fs.writeFile(output, JSON.stringify(result));
        } catch (error) { await fs.writeFile(output, JSON.stringify({ error: String(error) })); }
      })()`.replace(/\n\s*/g, ' ') + '\r'
      await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tab.id)}, ${JSON.stringify(code)})`)
      return until(async () => {
        try { return JSON.parse(await readFile(output, 'utf8')) }
        catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
      }, label)
    }

    function rpcFromTab(tab, method, params, session) {
      const options = {
        method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }
      return readFromTab(tab, `fetch(${JSON.stringify(url)}, ${JSON.stringify(options)}).then(async response => ({
        status: response.status, session: response.headers.get('mcp-session-id'), body: await response.json()
      }))`, `response to ${method}`)
    }

    function wakeFromChild(tab, command) {
      const [file, ...args] = command.split(' ').map(arg => arg === "'*'" ? '*' : arg)
      return readFromTab(tab, `import('node:child_process').then(({ execFile }) =>
        new Promise((accept, reject) => execFile(${JSON.stringify(file)}, ${JSON.stringify(args)}, (error, stdout) =>
          error ? reject(error) : accept({ text: stdout })
        )))`, 'background wake response')
    }

    const call = async ({ tab, session }, name, args = {}) => {
      const response = await rpcFromTab(tab, 'tools/call', { name, arguments: args }, session)
      assert.equal(response.status, 200, response.error)
      const { result } = response.body
      assert.ok(!result.isError, result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    const edit = (selector, value) => ui(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      const type = field instanceof HTMLSelectElement ? HTMLSelectElement
        : field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event(type === HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    })()`)
    await edit('.crew-controls input', 'Ship together')
    await ui(`document.querySelector('.crew-controls button[type="submit"]').click()`)
    await until(() => ui(`document.querySelector('.crew-controls select')?.selectedOptions[0]?.innerText === 'Ship together'`), 'Crew created')

    const members = []
    for (const tab of openTabs) {
      const response = await rpcFromTab(tab, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture', version: '1' } })
      assert.equal(response.status, 200, response.error)
      const client = { tab, session: response.session }
      assert.ok(client.session)
      const { code } = await call(client, 'crew_join')
      await edit('.crew-add select', tab.id)
      await edit('.crew-add input', ` ${code} `)
      await ui(`document.querySelector('.crew-add button[type="submit"]').click()`)
      await until(() => ui(`document.querySelectorAll('.crew-members li').length === ${members.length + 1}`), 'pairing visible')
      members.push({ ...client, identity: (await call(client, 'crew_list')).you })
    }
    const [a, b] = members
    assert.notEqual(a.identity.workspace, b.identity.workspace)
    const wrongTab = await rpcFromTab(b.tab, 'tools/call', { name: 'crew_list' }, a.session)
    assert.equal(wrongTab.body.result.isError, true)
    assert.match(wrongTab.body.result.content[0].text, /Only the paired CLI tab/)
    assert.equal((await call(a, 'crew_arm')).status, 'unavailable')
    assert.equal((await call(b, 'crew_arm')).status, 'unavailable')
    await ui(`document.querySelector('.crew-wake-controls input').click()`)
    await until(() => ui(`!!document.querySelector('.crew-wake-controls select')`), 'Claude wake enabled')
    await ui(`document.querySelectorAll('.crew-wake-controls input')[1].click()`)
    await until(() => ui(`document.querySelectorAll('.crew-wake-controls input')[1]?.checked`), 'Inbox wakes enabled')
    const arm = await call(a, 'crew_arm', { afterSeq: 0, seconds: 25 })
    assert.equal(arm.status, 'armed')
    const endpoint = arm.command.split(' ').at(-1)
    const external = await fetch(endpoint, { method: 'POST', signal: AbortSignal.timeout(15_000) })
    assert.equal(external.status, 403)
    await external.text()
    await until(() => ui(`document.querySelector('.crew-wake-status')?.innerText.includes('Waiting for Crew activity')`), 'wake armed')
    const released = wakeFromChild(a.tab, arm.command)
    await call(b, 'crew_send', { requestId: 'wake', recipientId: a.identity.id, text: 'Wake this session' })
    const wake = await released
    assert.match(wake.text ?? '', /^\[Copilot CLI Desktop\] Crew activity may be available\./, wake.error)
    await until(() => ui(`document.querySelector('.crew-wake-status')?.innerText.includes('Notice sent')`), 'wake delivered')
    const { nextCursor: cursor } = await call(a, 'crew_inbox')
    assert.equal((await call(a, 'crew_arm', { afterSeq: cursor })).status, 'armed')
    await ui(`document.querySelector('.crew-wake-controls input').click()`)
    await until(() => ui(`document.querySelector('.crew-wake-status')?.innerText.includes('settings changed')`), 'wake revoked')
    await call(a, 'crew_send', { requestId: 'hello', recipientId: b.identity.id, text: 'Ready for review' })
    assert.equal((await call(b, 'crew_inbox')).messages[0].text, 'Ready for review')
    await until(() => ui(`document.querySelector('.crew-timeline')?.innerText.includes('Ready for review')`), 'direct message in timeline')
    await mkdir(resolve('test-results'), { recursive: true })
    await writeFile(resolve('test-results/crew-panel.png'), (await main.webContents.capturePage()).toPNG())

    const clickButton = (selector, title) => ui(`[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(button => button.textContent.trim() === ${JSON.stringify(title)}).click()`)
    await clickButton('.crew-sections button', 'Tasks')
    async function addTask(title, member, prerequisites = []) {
      await clickButton('.crew-task-board button', 'New task')
      assert.equal(await ui(`[...document.querySelectorAll('.crew-task-row button')]
        .filter(button => button.textContent === 'Remove draft').every(button => button.disabled)`), true)
      await edit('.crew-task-editor input', title)
      await edit('.crew-task-editor textarea', `Implement ${title}.`)
      await edit('.crew-task-editor select', member.identity.id)
      for (const prerequisite of prerequisites) {
        await ui(`[...document.querySelectorAll('.crew-task-prerequisite')]
          .find(label => label.textContent.trim() === ${JSON.stringify(prerequisite)})
          .querySelector('input').click()`)
      }
      await clickButton('.crew-task-editor button', 'Save task')
      await until(() => ui(`[...document.querySelectorAll('.crew-task-row > div strong')]
        .some(label => label.textContent === ${JSON.stringify(title)})`), `task ${title} created`)
    }
    await addTask('Build API', a)
    await addTask('Build UI', b)
    await addTask('Integrate', a, ['Build API', 'Build UI'])
    await clickButton('.crew-task-board button', 'Start scheduling')
    await until(() => ui(`document.querySelector('.crew-task-board').innerText.includes('Pause scheduling')`), 'scheduler started')
    const [firstTask, secondTask] = await Promise.all([call(a, 'crew_wait', { waitSeconds: 0 }), call(b, 'crew_wait', { waitSeconds: 0 })])
    assert.equal(firstTask.attempt.title, 'Build API')
    assert.equal(secondTask.attempt.title, 'Build UI')
    const artifact = await call(a, 'crew_publish', { attemptId: firstTask.attempt.attemptId, requestId: 'interface', kind: 'text', title: 'API contract', value: 'GET /projects' })
    await call(a, 'crew_done', { attemptId: firstTask.attempt.attemptId })
    assert.equal((await call(a, 'crew_wait', { waitSeconds: 0 })).attempt, null)
    await call(b, 'crew_fail', { attemptId: secondTask.attempt.attemptId, note: 'UI test failed' })
    await until(() => ui(`[...document.querySelectorAll('.crew-task-row')].some(row =>
      row.innerText.includes('Integrate') && row.innerText.includes('Blocked by prerequisites'))`), 'failed prerequisite visible')
    await clickButton('.crew-task-row button', 'Retry')
    await until(() => ui(`[...document.querySelectorAll('.crew-task-row')].some(row =>
      row.innerText.includes('Build UI') && row.innerText.includes('Ready'))`), 'UI task ready after retry')
    const { attempt: retry } = await call(b, 'crew_wait', { waitSeconds: 0 })
    assert.notEqual(retry.attemptId, secondTask.attempt.attemptId)
    await call(b, 'crew_done', { attemptId: retry.attemptId })
    const { attempt: integration } = await call(a, 'crew_wait', { waitSeconds: 0 })
    assert.equal(integration.title, 'Integrate')
    assert.deepEqual(integration.prerequisites[0].artifacts, [artifact])
    await call(a, 'crew_done', { attemptId: integration.attemptId })
    await until(() => ui(`[...document.querySelectorAll('.crew-task-row')]
      .every(row => row.querySelector('.crew-message-header span').textContent === 'Succeeded')`), 'all task outcomes complete')
    await writeFile(resolve('test-results/crew-tasks.png'), (await main.webContents.capturePage()).toPNG())
    await clickButton('.crew-sections button', 'Messages')
    await edit('.crew-add select', b.tab.id)
    await edit('.crew-add input', 'A1B2C3D4')
    assert.equal(await ui(`document.querySelector('.crew-add button[type="submit"]').disabled`), false)
    await ui(`window.copilotDesktop.unloadTab(${JSON.stringify(b.tab.id)})`)
    await until(() => ui(`document.querySelector('.crew-add select').value === ''
      && document.querySelector('.crew-add button[type="submit"]').disabled`), 'closed tab can no longer be paired')
    await clickButton('.crew-heading button', 'New session')
    await until(() => ui("!document.querySelector('.crew-dialog[open]') && !!document.querySelector('#new-session-cli')"), 'Crew opens the new session picker')
    console.log('Crew pairs tab processes, delivers an idle wake to an authorized child, and schedules dependent work across workspaces.')
  }
}
