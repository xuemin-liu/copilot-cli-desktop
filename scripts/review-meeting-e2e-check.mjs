// Hidden reviewers for a review meeting, in the real Electron app (docs/review-meeting-plan.md, phase 1). The reviewer
// CLI is a stub `agy` that does what a real one is told to: it reads its brief, joins with the seat credential in it
// over the desktop's meeting tools, and answers until the meeting closes. An outside agent (this script, as a second
// MCP client) joins by id beside it, which is what shows whether the first round really waits.
//
// Covered: automatic starts, the held first round, a seat that joins / never joins / exits before joining /
// exits during a vote, Retry, an unbound start, a close while a seat is starting, and that nothing is left behind.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fileSystem from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { installMeetingReviewerStub } from './review-meeting-stub.mjs'
import { request } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// A reviewer seat's buttons are in the details its strip chip opens. Polled: a first call opens the first chip.
const clickStripButton = (text) => `(() => {
  const button = [...document.querySelectorAll('.meeting-strip-details button')].find(candidate => candidate.textContent === ${JSON.stringify(text)})
  if (button) { button.click(); return true }
  if (!document.querySelector('.meeting-strip-details')) document.querySelector('.meeting-strip-chips .meeting-strip-chip')?.click()
  return false
})()`

const chatOnly = process.argv.includes('--session-chat')
const documentsOnly = process.argv.includes('--documents')
const artifacts = resolve(documentsOnly ? 'test-results/document-meeting-e2e' : chatOnly ? 'test-results/session-chat-e2e' : 'test-results/review-meeting-e2e')
const delay = (ms) => new Promise((accept) => setTimeout(accept, ms))

function mcpPost(urlStr, body, sessionId) {
  const parsed = new URL(urlStr)
  return new Promise((resolveReq, rejectReq) => {
    const payload = JSON.stringify(body)
    const req = request({
      host: parsed.hostname, port: Number(parsed.port), path: `${parsed.pathname}${parsed.search}`, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolveReq({ status: res.statusCode ?? 0, sessionId: res.headers['mcp-session-id'] ?? null, json: text ? JSON.parse(text) : null })
      })
    })
    req.on('error', rejectReq)
    req.end(payload)
  })
}

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  const base = process.env.CHECK_TMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, 'review-meeting-e2e-'))
  let timer
  try {
    const bin = await installMeetingReviewerStub(directory)
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = {
      ...process.env,
      E2E_DIR: directory,
      E2E_ARTIFACTS: artifacts,
      E2E_STUB_DUMP_DIR: join(directory, 'stub-dumps'),
      E2E_STUB_BEHAVIOR_FILE: join(directory, 'stub-behavior.json'),
      COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      // Leave time for the Windows stub process to start or exit before the never-join deadline.
      COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS: chatOnly || process.platform === 'win32' ? '20000' : '7000',
      ANTIGRAVITY_GEMINI_DIR: join(directory, 'gemini-home'),
      [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter),
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL
    // The second phase is a new Desktop process on the same profile: what the first saved must come back after a restart.
    for (const phase of documentsOnly ? ['documents'] : chatOnly ? ['chat'] : ['main', 'restart']) {
      if (phase === 'main') env.COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS = 'invalid-test-value'
      if (phase === 'restart') {
        delete env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS
        env.COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS = '1500.5'
      }
      const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env: { ...env, E2E_PHASE: phase }, stdio: 'inherit', windowsHide: true })
      clearTimeout(timer)
      timer = setTimeout(() => child.kill(), 300_000)
      const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
      assert.equal(code, 0, `review meeting Electron check failed (${phase} phase)`)
      assert.equal(JSON.parse(await readFile(join(artifacts, phase === 'restart' ? 'result-restart.json' : 'result.json'), 'utf8')).passed, true)
    }
    console.log(documentsOnly ? 'Document meeting and reviewer windows verified end to end.' : chatOnly ? 'Session chat verified end to end.' : 'Hidden meeting reviewers verified end to end.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow, dialog, ipcMain, Menu } = await import('electron')
  const directory = process.env.E2E_DIR
  const out = process.env.E2E_ARTIFACTS
  const dumpDir = process.env.E2E_STUB_DUMP_DIR
  const behaviorFile = process.env.E2E_STUB_BEHAVIOR_FILE
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)

  // The person's answer to the consent, and what they were asked.
  const consentAnswer = 0
  const consents = []
  let consentWindow
  dialog.showMessageBox = async (...params) => {
    const options = params.at(-1)
    consentWindow = params[0]
    consents.push(options)
    return { response: consentAnswer, checkboxChecked: false }
  }

  const restartPhase = process.env.E2E_PHASE === 'restart'
  const chatPhase = process.env.E2E_PHASE === 'chat'
  const documents = process.env.E2E_PHASE === 'documents'
  void (restartPhase ? runAfterRestart() : run()).catch(async (error) => {
    console.error(error)
    await writeFile(join(out, restartPhase ? 'result-restart.json' : 'result.json'), JSON.stringify({ passed: false, error: String(error?.stack ?? error) })).catch(() => {})
    app.exit(1)
  })

  async function run() {
    for (const name of ['copilot-home', 'claude-home', 'codex-home', 'gemini-home', 'userdata', 'stub-dumps']) await mkdir(join(directory, name), { recursive: true })
    await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = E2E Check\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
    process.env.CODEX_HOME = join(directory, 'codex-home')
    await writeFile(join(directory, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [directory] }))

    const repo = join(directory, 'project')
    await mkdir(repo, { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init', '-q')
    await writeFile(join(repo, 'service.ts'), 'export const version = 1\n')
    git('add', '.')
    git('commit', '-q', '-m', 'initial')
    const head = git('rev-parse', 'HEAD')
    // Uncommitted work the reviewers' checkouts must not contain.
    await writeFile(join(repo, 'service.ts'), 'export const version = 2 // not committed\n')

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, readDesktopConfig, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = createWorkspaceProfile(repo, 'default', 'new')
    if (chatPhase || documents) project.manualSessionStart = true
    project.overriddenFields.push('otherCli.antigravity.model')
    project.otherCli = { antigravity: { model: 'workspace-model' } }
    const configPath = join(userData, 'desktop.json')
    await writeDesktopConfig(configPath, {
      ...DEFAULT_DESKTOP_CONFIG, profiles: [project], activeProfileId: project.id, multipleDocuments: documents,
      reviewerEntries: chatPhase ? [
        { id: 'antigravity', cli: 'antigravity' },
        { id: 'antigravity-chat-two', cli: 'antigravity', model: 'second-reviewer-with-a-long-model-name-for-compact-layout' },
      ] : [{ id: 'antigravity', cli: 'antigravity' }],
      reviewerAllowAll: true, reviewerStartPrompt: true,
      meetingRoundTimeoutMinutes: 1, closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false,
    })

    // Let the real chat and reviewers start, but hold the IPC reply across a tab remount.
    const chatActions = []
    const startReply = Promise.withResolvers()
    const handle = ipcMain.handle.bind(ipcMain)
    if (chatPhase) ipcMain.handle = (channel, listener) => handle(channel, channel !== 'desktop:session-chat-action' ? listener
      : async (event, id, action) => {
        chatActions.push(action.type)
        const result = await listener(event, id, action)
        if (action.type === 'start') await startReply.promise
        return result
      })
    const tagged = await (await import('./reviewer-test-host.mjs')).loadReviewerTestHost()
    if (chatPhase) ipcMain.handle = handle
    await app.whenReady()
    let main
    for (let attempt = 0; attempt < 150 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window loaded')
    const ui = (code) => main.webContents.executeJavaScript(code)
    for (let i = 0; i < 150; i++) { if (await ui('typeof window.copilotDesktop?.getState === "function"').catch(() => false)) break; await delay(100) }
    const getState = () => ui('window.copilotDesktop.getState()')
    let state = await getState()
    for (let i = 0; i < 100 && !state?.meetingToolsUrl; i++) { await delay(100); state = await getState() }
    const mcpUrl = state.meetingToolsUrl
    assert.match(mcpUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    // An MCP client: the host, or an outside agent that joins by id.
    const client = async (name, tabId) => {
      const init = await mcpPost(tabId ? tagged(mcpUrl, tabId) : mcpUrl, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1.0' } } })
      let id = 2
      return async (tool, args = {}) => {
        const res = await mcpPost(mcpUrl, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: tool, arguments: args } }, init.sessionId)
        return { text: res.json.result.content.map((part) => part.text).join('\n'), isError: res.json.result.isError === true }
      }
    }
    const until = async (what, probe, ms = 20_000) => {
      const end = Date.now() + ms
      for (;;) {
        const value = await probe()
        if (value) return value
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
        await delay(150)
      }
    }
    const groupOf = async (meetingId) => (await getState()).tempReviewerGroups?.find((group) => group.meetingId === meetingId) ?? null
    const meetingIdOf = (text) => /Meeting ([0-9A-Z]{4}) is open/.exec(text)?.[1]
    const reviewerBase = join(directory, 'userdata-pr-reviewers')
    const leftovers = async () => (await readdir(reviewerBase).catch(() => [])).length
    const worktrees = () => git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length
    const dumps = async () => Promise.all((await readdir(dumpDir)).filter(name => name.endsWith('.json'))
      .map(async name => JSON.parse(await readFile(join(dumpDir, name), 'utf8'))))
    const nextMessage = async (call, ms = 20_000) => until('a meeting message', async () => { const got = await call('meeting_next', { wait_seconds: 1 }); return /^Nothing yet/.test(got.text) ? null : got.text }, ms)

    if (documents) {
      await writeFile(behaviorFile, JSON.stringify({ mode: 'review', echoInput: true }))
      const start = async title => {
        await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, ${JSON.stringify(title)}, { cli: 'antigravity' })`)
        const tab = await until(title, async () => (await getState()).tabs.find(tab => tab.title === title && tab.status === 'running'))
        return tab.id
      }
      const documentFor = async id => until('session window ' + id, async () => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win === main || win.webContents.isLoading()) continue
          const evaluate = code => win.webContents.executeJavaScript(code)
          if (await evaluate(`window.copilotDesktop.getState().then(state => state.windowSessionId === ${JSON.stringify(id)} && !!document.querySelector('.session-window .xterm'))`)) {
            return { win, evaluate }
          }
        }
      })
      const hostId = await start('Host')
      const { win, evaluate } = await documentFor(hostId)
      const host = await client('antigravity', hostId)
      const started = await until('meeting startup', async () => {
        const result = await host('meeting_start', { topic: 'Document check', post: 'Review this plan.', folder: repo, reviewers: true })
        return /The desktop is starting/.test(result.text) ? null : result
      }, 60_000)
      const meeting = meetingIdOf(started.text)
      assert.ok(meeting, started.text)
      const group = await until('hidden reviewer', async () => {
        const group = await groupOf(meeting)
        return group?.seats[0]?.verdict === 'reviewing' && group
      })
      assert.equal(group.hostTabId, hostId)
      assert.equal(consents.length, 0)
      const reviewer = JSON.stringify(group.seats[0].tabId)
      const chip = `document.querySelector('.meeting-strip-chips [title^="Meeting ${meeting}:"]')`
      await until('host meeting strip', () => evaluate(`!!${chip}`))
      win.setContentSize(1280, 720)
      win.focus()
      await until('native host focus', () => win.isFocused())
      await evaluate(`window.hostTerminal = document.querySelector('.session-window .xterm'); true`)
      await until('Peek in host meeting', () => evaluate(clickStripButton('Peek')))
      const pane = '.session-pane-visible[aria-label^="Temporary reviewer"]'
      const ready = `document.querySelector('${pane} .xterm-rows')?.innerText.includes('REVIEWER_READY') && document.activeElement.matches('${pane} .xterm-helper-textarea')`
      await until('focused reviewer with earlier output', () => evaluate(ready))
      assert.equal(await evaluate(`document.querySelectorAll('.session-pane-visible').length`), 2)
      assert.ok(await evaluate(`document.querySelector('.session-window .xterm').getBoundingClientRect().bottom <= innerHeight`))
      win.webContents.sendInputEvent({ type: 'char', keyCode: 'x' })
      await until('typed key reached the reviewer', () => evaluate(`document.querySelector('${pane} .xterm-rows').innerText.includes('REVIEWER_KEY_78')`))
      win.setContentSize(650, 660)
      await until('compact reviewer', () => evaluate(`!!document.querySelector('.compact-session-switch') && ${ready}`))
      await ui(`window.copilotDesktop.activateTab(${JSON.stringify(hostId)})`)
      await until('selecting the host returns focus to its CLI', () => evaluate(`window.hostTerminal.getClientRects().length > 0 &&
        document.activeElement.matches('.session-window .xterm-helper-textarea')`))
      win.webContents.sendInputEvent({ type: 'char', keyCode: 'y' })
      await until('typed key reached the host', () => evaluate(`window.hostTerminal.querySelector('.xterm-rows').innerText.includes('HOST_KEY_79')`))
      await ui(`window.copilotDesktop.activateTab(${reviewer})`)
      await until('return to the open reviewer', () => evaluate(ready))
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'W', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
      await until('Ctrl/Cmd+W returns to host', () => evaluate(`!document.querySelector('${pane}') && document.activeElement.matches('.session-window .xterm-helper-textarea')`))
      assert.ok(await evaluate(`window.hostTerminal === document.querySelector('.session-window .xterm')`))
      await evaluate(`document.querySelector('.session-tools-toggle').click()`)
      await until('tools take over', () => evaluate(`!window.hostTerminal.getClientRects().length`))
      await until('Peek over tools', () => evaluate(clickStripButton('Peek')))
      await until('Peek reveals the reviewer', () => evaluate(ready))
      await evaluate(`document.querySelector('.compact-session-switch button').click()`)
      await until('switch back to host', () => evaluate(`window.hostTerminal.getClientRects().length > 0`))
      await evaluate(`document.querySelector('.session-tools-toggle').click()`)
      await until('tools cover the open peek', () => evaluate(`!window.hostTerminal.getClientRects().length`))
      await ui(`window.copilotDesktop.activateTab(${reviewer})`)
      await until('reselecting the same reviewer reveals it again', () => evaluate(ready))

      // Use native keyboard events before opening another document. Wayland may keep
      // focus on the newest window even when the test calls BrowserWindow.focus().
      const siblingId = await start('Sibling')
      const sibling = await documentFor(siblingId)
      await until('host meeting strip while sibling is active', () => evaluate(`!!${chip}`))
      for (const other of [ui, sibling.evaluate]) {
        assert.equal(await other(`!!${chip}`), false)
        assert.equal(await other(`!!document.querySelector('[aria-label^="Temporary reviewer"] .xterm')`), false)
        assert.equal(await other(`window.copilotDesktop.getTabSnapshot(${reviewer}).then(() => true, () => false)`), false)
        assert.equal(await other(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(group.id)}, 'stop').then(() => true, () => false)`), false)
        assert.equal(await other(`window.copilotDesktop.meetingAction('${meeting}', 'stop').then(() => true, () => false)`), false)
      }
      assert.ok(await evaluate(`!!document.querySelector('${pane}')`))
      await evaluate(`document.querySelector('${pane} [aria-label^="Hide "]').click()`)
      await until('Hide keeps the host', () => evaluate(`!document.querySelector('${pane}') && window.hostTerminal.getClientRects().length > 0`))
      win.close()
      await until('close host window', () => win.isDestroyed())
      await ui(`window.copilotDesktop.activateTab(${reviewer})`)
      const reopened = await documentFor(hostId)
      await until('activation reopens host with reviewer', () => reopened.win.isVisible() && reopened.evaluate(ready))
      assert.equal((await host('meeting_end')).isError, false)
      await until('reviewer cleanup', async () => !(await getState()).tabs.some(tab => tab.tempReviewer) && await leftovers() === 0, 60_000)

      // Private Chat uses the same strip and terminal, but even its session metadata stays with its owner.
      const chatAction = action => sibling.evaluate(`window.copilotDesktop.sessionChatAction(${JSON.stringify(siblingId)}, ${JSON.stringify(action)})`)
      const openDraft = async (window, expected) => {
        await window.evaluate(`document.querySelector('.session-chat-toggle').click()`)
        await until('the document’s Chat draft', () => window.evaluate(
          `document.activeElement?.matches('#session-chat-message') && document.activeElement.value === ${JSON.stringify(expected)}`))
      }
      await openDraft(sibling, '')
      await sibling.win.webContents.insertText('Private draft')
      await sibling.evaluate(`document.querySelector('[aria-label="Close Chat tab"]').click()`)
      await until('the document’s Chat tab to close', () => sibling.evaluate(`!document.querySelector('#session-chat-message')`))
      await openDraft(reopened, '')
      await openDraft(sibling, 'Private draft')
      assert.deepEqual(await sibling.evaluate('window.copilotDesktop.getState().then(state => state.sessionChats)'), [])
      await chatAction({ type: 'start', text: 'What should we discuss?' })
      const chat = await until('private Chat in the other document', () => sibling.evaluate(
        `window.copilotDesktop.getState().then(state => state.sessionChats.find(chat => chat.stage === 'ready'))`), 45_000)
      assert.equal(consents.length, 0)
      assert.equal(await sibling.evaluate(`document.querySelector('#session-chat-message').value`), '', 'a different start cannot inherit the draft')
      for (const other of [ui, reopened.evaluate]) {
        const state = await other('window.copilotDesktop.getState()')
        assert.equal(state.sessionChats.length, 0)
        assert.equal(state.tempReviewerGroups.some(group => group.sessionChat), false)
        assert.equal(state.tabs.some(tab => tab.tempReviewer?.meetingId === chat.id), false)
      }
      await until('private Chat Peek', () => sibling.evaluate(clickStripButton('Peek')))
      await until('private Chat terminal', () => sibling.evaluate(ready))
      await chatAction({ type: 'stop', chatId: chat.id })
      await until('Chat reviewer cleanup', async () => !await sibling.evaluate(`!!document.querySelector('${pane}')`) && await leftovers() === 0, 60_000)
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true }))
      app.exit(0)
      return
    }

    if (chatPhase) {
      // A real session owns a docked Chat tab with two configured hidden sessions.
      const guest = await client('codex-cli')
      await until('Desktop meeting startup to finish', async () => {
        const probe = await guest('meeting_join', { meeting: '9999' })
        return /There is no open meeting/.test(probe.text)
      }, 60_000)
      const reply = Array.from({ length: 22 }, (_, index) => `Stub chat answer, paragraph ${index + 1}.\n`).join('\n')
      // Leave time to type a follow-up while the background sessions are starting.
      await writeFile(behaviorFile, JSON.stringify({ mode: 'review', reply, holdMs: 1500 }))
      await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, 'Chat host', { cli: 'antigravity' })`)
      const chatHost = await until('the chat host to start', async () => (await getState()).tabs.find(tab => tab.title === 'Chat host' && tab.status === 'running'))
      const chatTab = '[role="tab"][data-tab-id="session-chat"]'
      const visibleChat = '.project-dock-panel .session-chat-panel:not([hidden])'
      const composer = '#session-chat-message'
      const picker = "document.querySelector('.session-chat-reviewer select')"
      const openChat = async (evaluate) => {
        await until('the Chat button', () => evaluate(`Boolean(document.querySelector('[aria-label="Open session chat"]'))`))
        await evaluate(`document.querySelector('[aria-label="Open session chat"]').click()`)
        await until('the visible Chat tab and focused composer', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})?.getClientRects().length && document.activeElement?.matches(${JSON.stringify(composer)}))`)).catch(async error => {
          const layout = await evaluate(`({ focus: document.activeElement?.className, panel: document.querySelector('.session-chat-panel')?.outerHTML.slice(0, 190) })`)
          throw new Error(`${error.message}. Chat layout: ${JSON.stringify(layout)}`)
        })
      }
      const chatLayout = (evaluate) => evaluate(`(() => {
        const panel = document.querySelector('.session-chat-panel')
        const history = panel.querySelector('.session-chat-history')
        const message = panel.querySelector('textarea')
        const box = element => element.getBoundingClientRect().toJSON()
        return {
          panel: box(panel), history: box(history), message: box(message), messageHeight: message.style.height,
          viewport: { width: innerWidth, height: innerHeight },
          terminalVisible: Boolean(document.querySelector('.project-dock-main').getClientRects().length),
          historyScroll: history.scrollTop, historyEnd: history.scrollHeight - history.clientHeight,
          panelScroll: panel.scrollTop,
          buttons: [...panel.querySelectorAll('.session-chat-composer button')].map(box),
        }
      })()`)
      const press = (evaluate, selector, key, modifiers = {}) => evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        element.focus()
        element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ${JSON.stringify(key)}, ...${JSON.stringify(modifiers)} }))
      })()`)
      const closeShortcut = evaluate => press(evaluate, composer, 'w', process.platform === 'darwin' ? { metaKey: true } : { ctrlKey: true })
      const closePrompt = '.close-chat-dialog[open]'
      const chooseClose = async (evaluate, label) => {
        await until('the Chat close prompt', () => evaluate(`!!document.querySelector('${closePrompt}')`))
        await evaluate(`[...document.querySelectorAll('${closePrompt} button')].find(button => button.textContent === ${JSON.stringify(label)}).click()`)
      }
      const widenDock = evaluate => press(evaluate, '[role="separator"][aria-label="Resize tools panel"]', 'ArrowLeft')
      const setComposerHeight = (evaluate, height) => evaluate(`document.querySelector(${JSON.stringify(composer)}).style.height = '${height}px'`)
      const dragCorner = async (window, rect, dx, dy, steps = [0.2, 0.4, 0.6, 0.8, 1]) => {
        window.focus()
        const contents = window.webContents
        const zoom = contents.getZoomFactor()
        const point = (step) => ({
          x: Math.round((rect.right - 6 + dx * step) * zoom),
          y: Math.round((rect.bottom - 6 + dy * step) * zoom),
        })
        contents.sendInputEvent({ type: 'mouseMove', ...point(0) })
        contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point(0) })
        for (const step of steps) {
          contents.sendInputEvent({ type: 'mouseMove', button: 'left', modifiers: ['leftButtonDown'], ...point(step) })
          await delay(20)
        }
        contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point(1) })
      }
      const closeSize = (actual, expected, what) => assert.ok(Math.abs(actual - expected) <= 2, `${what}: ${actual} vs ${expected}`)
      const roomFor = (outer, inner) => inner.left >= outer.left - 1 && inner.top >= outer.top - 1 &&
        inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1
      const checkPanelBounds = ({ panel, viewport }) => {
        assert.ok(roomFor({ left: 0, top: 0, right: viewport.width, bottom: viewport.height }, panel),
          `chat panel fits the viewport: ${JSON.stringify({ panel, viewport })}`)
      }
      const writeDraft = (evaluate, text) => evaluate(`(() => {
          const box = document.querySelector(${JSON.stringify(composer)})
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(text)})
          box.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
      const box = `document.querySelector('${composer}')`
      const readDraft = evaluate => evaluate(`${box}.value`)
      const clearDraft = async evaluate => {
        await evaluate(`document.querySelector('.session-chat-draft button').click()`)
        await until('Clear draft to empty and focus the composer', () => evaluate(
          `document.activeElement?.matches('${composer}') && !document.activeElement.value && !document.querySelector('.session-chat-draft button')`))
      }
      const send = `document.querySelector('.session-chat-composer button[type="submit"]')`
      const enter = (win, modifiers = []) => {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return', modifiers })
        win.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return', modifiers })
      }
      const prepareChat = async (evaluate, text) => {
        await evaluate(`${box}.focus()`)
        await writeDraft(evaluate, text)
        await until('the chat Send button to become enabled', () => evaluate(`!${send}.disabled`))
      }
      main.setContentSize(1350, 760)
      await openChat(ui)
      assert.equal(await ui(`${picker}.selectedOptions[0].text`), 'All reviewers')
      assert.equal(await ui(`${picker}.options.length`), 3)
      assert.match(await ui(`${picker}.options[2].text`), /Antigravity CLI 2 .*second-reviewer/)
      assert.equal(await ui(`document.querySelector(${JSON.stringify(chatTab)}).getAttribute('aria-selected')`), 'true')
      assert.ok(await ui(`Boolean(document.querySelector('.project-dock-main .session-pane-visible').getClientRects().length)`), 'terminal remains visible beside Chat')
      const initial = await chatLayout(ui)
      await widenDock(ui)
      const larger = await until('the splitter to widen the Chat dock', async () => {
        const layout = await chatLayout(ui)
        return layout.panel.width > initial.panel.width ? layout : null
      }, 3000)
      closeSize(larger.panel.width - initial.panel.width, 16, 'the dock uses the existing splitter increment')
      await ui(`document.querySelector('.workspace-tools [aria-label="Hide tabs"]').click()`)
      await until('Chat-only dock to hide and restore terminal focus', () => ui(`document.querySelector('.session-tools-toggle').getAttribute('aria-expanded') === 'false' && document.activeElement?.matches('.xterm-helper-textarea')`))
      await ui(`document.querySelector('.session-tools-toggle').click()`)
      await until('the Chat-only dock to reopen', () => ui(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})?.getClientRects().length)`))

      const toolsAction = action => ui(`window.copilotDesktop.toolsAction(${JSON.stringify(project.id)}, ${JSON.stringify(action)})`)
      const folderId = await toolsAction({ type: 'add', kind: 'folder' }).then(state => state.projects.find(entry => entry.profileId === project.id).activeId)
      await until('the workspace folder to list its files', () => ui(`Boolean(document.querySelector('.workspace-folder-panel:not([hidden]) [title="service.ts"]'))`))
      const originalRealpath = fileSystem.realpath
      let entered, resume
      const started = new Promise(done => { entered = done })
      const pause = new Promise(done => { resume = done })
      fileSystem.realpath = async (path, ...args) => {
        if (path === repo) {
          fileSystem.realpath = originalRealpath
          syncBuiltinESMExports()
          entered()
          await pause
        }
        return originalRealpath(path, ...args)
      }
      syncBuiltinESMExports()
      const opening = ui(`window.copilotDesktop.openWorkspaceFolderFile(${JSON.stringify(project.id)}, ${JSON.stringify(folderId)}, 'service.ts')`)
      try {
        await Promise.race([started, opening.then(result => { throw new Error(`Folder open completed before the fixture paused it: ${JSON.stringify(result)}`) })])
        await openChat(ui)
      } finally {
        fileSystem.realpath = originalRealpath
        syncBuiltinESMExports()
        resume()
      }
      assert.deepEqual(await opening, { ok: false, reason: 'canceled' }, 'choosing Chat cancels an open from the selected folder')
      assert.equal(await ui(`document.querySelector(${JSON.stringify(chatTab)}).getAttribute('aria-selected')`), 'true')
      await toolsAction({ type: 'close', id: folderId })
      const toolsProject = await toolsAction({ type: 'add', kind: 'browser' }).then(state => state.projects.find(entry => entry.profileId === project.id))
      const browser = toolsProject.tabs.find(tab => tab.id === toolsProject.activeId)
      const browserTab = `[role="tab"][data-tab-id="${browser.id}"]`
      const browserVisible = () => main.contentView.children.some(view => view.webContents?.id === browser.pageId && view.getVisible() && view.getBounds().width > 0)
      await until('the native browser to replace Chat', browserVisible)
      await toolsAction({ type: 'visible', visible: false })
      await until('the native browser to hide', () => !browserVisible())
      await openChat(ui)
      assert.ok(!browserVisible(), 'the native browser stays hidden with Chat selected')
      await press(ui, chatTab, 'Home')
      await until('the native browser to restore from a hidden dock', browserVisible)
      assert.equal(await ui(`document.activeElement.matches(${JSON.stringify(browserTab)})`), true)
      await press(ui, browserTab, 'End')
      await until('the Chat tab to hide the native browser', () => !browserVisible())
      assert.equal(await ui(`document.activeElement.matches(${JSON.stringify(chatTab)})`), true, 'keyboard navigation keeps focus on the tab')
      const renamed = await toolsAction({ type: 'metadata', id: browser.id, label: 'Test browser' })
      assert.equal(renamed.projects.find(entry => entry.profileId === project.id).selectionRevision, toolsProject.selectionRevision + 1)
      await until('the browser metadata to update without stealing Chat selection', () => ui(`document.querySelector(${JSON.stringify(browserTab)})?.title === 'Test browser' && document.querySelector(${JSON.stringify(chatTab)})?.getAttribute('aria-selected') === 'true'`))
      await toolsAction({ type: 'select', id: browser.id })
      await until('reselecting the same browser to restore its view', browserVisible)
      await openChat(ui)
      const hideTools = () => ui(`document.querySelector('.workspace-tools [aria-label="Hide tabs"]').click()`)
      const showTools = () => ui(`document.querySelector('.session-tools-toggle[aria-expanded="false"]').click()`)
      const toolsHidden = () => ui(`document.querySelector('.session-tools-toggle').getAttribute('aria-expanded') === 'false'`)
      await hideTools()
      await until('the dock to hide with Chat selected', toolsHidden)
      await showTools()
      await until('the dock to reopen with Chat selected', () => ui(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})?.getClientRects().length)`))
      const firstDraft = '  Before sending\n\nkeep these spaces  \n'
      await writeDraft(ui, firstDraft)
      await closeShortcut(ui)
      await until('closing Chat after Hide and Show to leave the browser docked', browserVisible)
      await openChat(ui)
      assert.equal(await readDraft(ui), firstDraft)
      assert.deepEqual(chatActions, [], 'saving and reopening a draft sends no chat action')
      assert.equal((await getState()).tempReviewerGroups.some(group => group.sessionChat), false)
      await writeDraft(ui, '   ')
      await clearDraft(ui)
      await closeShortcut(ui)
      await until('cleared Chat to close', browserVisible)
      await openChat(ui)
      assert.equal(await readDraft(ui), '')
      assert.match(await ui(`document.getElementById(${box}.getAttribute('aria-describedby')).textContent`), /Enter .* to send .*Shift\+Enter or Alt\+Enter/)
      await prepareChat(ui, 'first second')
      await ui(`${box}.setSelectionRange(5, 6)`)
      enter(main, ['alt'])
      await until('Alt+Enter to replace the selection', () => ui(`${box}.value === 'first\\nsecond'`))
      main.webContents.undo()
      await until('undo to restore the selection text', () => ui(`${box}.value === 'first second'`))
      for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { ctrlKey: true, altKey: true }]) {
        await press(ui, composer, 'Enter', options)
      }
      assert.equal(await ui(`${box}.value`), 'first second')
      assert.equal((await getState()).sessionChats.length, 0)
      const pasteImage = (evaluate, mixed = false) => evaluate(`(async () => {
        const canvas = document.createElement('canvas')
        canvas.width = 12
        canvas.height = 8
        const data = new DataTransfer()
        if (${mixed}) data.setData('text/plain', 'caption')
        const png = await new Promise(resolve => canvas.toBlob(resolve))
        data.items.add(new File([png], 'screenshot.png', { type: 'image/png' }))
        return ${box}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      })()`)
      const remove = `document.querySelector('[aria-label="Remove pasted image"]')`
      await writeDraft(ui, '')
      assert.equal(await pasteImage(ui, true), true, 'mixed clipboard keeps native text paste')
      assert.equal(await pasteImage(ui), false)
      await until('an image-only draft to enable Send', () => ui(`!!${remove} && !${send}.disabled`))
      assert.equal((await getState()).sessionChats.length, 0, 'paste does not start a chat')
      await closeShortcut(ui)
      await until('the image-only draft to close', browserVisible)
      await openChat(ui)
      assert.ok(await ui(`!!${remove} && !${send}.disabled && !${box}.value`))
      await writeDraft(ui, 'Keep just the caption')
      await ui(`${remove}.click()`)
      await until('Remove to keep the caption', () => ui(`!${remove} && ${box}.value === 'Keep just the caption'`))
      await pasteImage(ui)
      // Close before Electron receives a message. The original file read cannot
      // submit from the reopened tab, and the newer form must stay busy until it settles.
      await ui(`(() => {
        const read = File.prototype.arrayBuffer
        File.prototype.arrayBuffer = async function () {
          File.prototype.arrayBuffer = read
          await new Promise(resolve => { window.resumeChatImageRead = resolve })
          return read.call(this)
        }
        ${send}.click()
      })()`)
      await until('the image read to pause', () => ui(`!!window.resumeChatImageRead && ${send}.disabled`))
      await closeShortcut(ui)
      await until('the composer to close during an image read', browserVisible)
      await openChat(ui)
      assert.ok(await ui(`!!${remove} && ${send}.disabled && ${box}.value === 'Keep just the caption'`))
      await ui('window.resumeChatImageRead()')
      await until('the canceled image send to settle', () => ui(`!!${remove} && !${send}.disabled`))
      assert.deepEqual(chatActions, [], 'restoring the image never submitted it')
      await clearDraft(ui)
      assert.ok(await ui(`!${remove} && ${send}.disabled`), 'Clear draft discards both text and image')
      await prepareChat(ui, 'What should we discuss?')
      await pasteImage(ui)
      await until('pasting to preserve the question', () => ui(`!!${remove} && ${box}.value === 'What should we discuss?'`))
      enter(main)
      enter(main)
      await until('start broadcast before the IPC reply', () => ui(`!!document.querySelector('.session-chat-status')`))
      await writeDraft(ui, 'next')
      assert.ok(await ui(`${send}.disabled`))
      enter(main)
      enter(main, ['shift'])
      await until('only Shift+Enter to insert a newline while waiting for replies', () => ui(`${box}.value === 'next\\n'`))
      const followUp = '  A newer edit\nwhile the first Send is pending  '
      await writeDraft(ui, followUp)
      await closeShortcut(ui)
      await chooseClose(ui, 'Keep running')
      await until('Chat to close during Send', browserVisible)
      await openChat(ui)
      assert.equal(await readDraft(ui), followUp)
      await press(ui, chatTab, 'Home')
      await until('the browser to show while the chat runs', browserVisible)
      const chat = await until('both background answers and their discussion', async () => {
        const current = (await getState()).sessionChats.find(view => view.ownerTabId === chatHost.id)
        return current?.stage === 'ready' ? current : null
      }, 45_000).catch(async error => {
        const state = await getState()
        const group = state.tempReviewerGroups.find(candidate => candidate.sessionChat)
        const seats = group?.seats.map(({ label, verdict, error }) => ({ label, verdict, error }))
        const tabs = state.tabs.map(({ id, title, status }) => ({ id, title, status }))
        throw new Error(`${error.message}. Chat state: ${JSON.stringify(state.sessionChats)}. Active tab: ${state.activeTabId}. Tabs: ${JSON.stringify(tabs)}. Seats: ${JSON.stringify(seats)}`)
      })
      assert.deepEqual(chat.messages.filter(message => message.kind === 'question').map(message => message.text), ['What should we discuss?\n[Pasted image]'])
      const folder = join(userData, 'meetings', chat.id)
      const verifyImage = async round => {
        const path = (await readFile(join(folder, 'round-' + round, 'post.md'), 'utf8')).trim().split('\n').at(-1)
        assert.ok(path.startsWith(join(folder, 'images')))
        const png = await readFile(path)
        assert.equal(png.readUInt32BE(16), 12)
        assert.equal(png.readUInt32BE(20), 8)
      }
      await verifyImage(1)
      assert.equal(chat.messages.filter(message => message.kind === 'answer').length, 2)
      assert.equal(chat.messages.filter(message => message.kind === 'discussion').length, 2)
      assert.equal(new Set(chat.messages.filter(message => message.kind === 'answer').map(message => message.author)).size, 2)
      assert.equal((await getState()).meetings.some(meeting => meeting.id === chat.id), false, 'ordinary review surfaces exclude chat')
      assert.match((await guest('meeting_join', { meeting: chat.id })).text, /Desktop participants only/)
      assert.equal(consents.length, 0)
      assert.ok(browserVisible(), 'the native browser stays visible while replies arrive')
      await press(ui, browserTab, 'End')
      await until('the chat replies to render', () => ui(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})) && document.querySelectorAll('.session-chat-message-answer').length === 2`))
      assert.equal(await ui(`document.querySelector('.session-chat-composer button[type=submit]').disabled`), true)
      assert.equal(await ui(`document.querySelector('.session-chat-draft button').disabled`), true)
      startReply.resolve()
      await until('the pending Send to finish', () => ui(`!document.querySelector('.session-chat-composer button[type=submit]').disabled`))
      assert.equal(await readDraft(ui), followUp, 'late start completion keeps the newer edit')
      assert.ok(await ui(`!!${remove}`), 'the newer edit keeps its image')
      await ui(`${remove}.click()`)
      assert.equal(await readDraft(ui), followUp)
      assert.deepEqual(chatActions, ['start'])
      assert.equal((await getState()).tempReviewerGroups.filter(group => group.sessionChat).length, 1)
      await writeDraft(ui, 'Keep this draft while I check the browser.')
      await press(ui, chatTab, 'Home')
      await until('the browser to show again', browserVisible)
      await ui(`document.querySelector('[aria-label="Close Chat tab"]').click()`)
      await until('inactive Chat confirmation to cover the browser', async () => !browserVisible() &&
        await ui(`document.querySelector('${closePrompt}')?.textContent.includes('unsent message') && document.activeElement.textContent === 'Cancel'`))
      await chooseClose(ui, 'Cancel')
      await until('Cancel to restore the browser', browserVisible)
      await press(ui, browserTab, 'End')
      assert.equal(await ui(`document.querySelector(${JSON.stringify(composer)}).value`), 'Keep this draft while I check the browser.')
      await writeDraft(ui, '')
      const beforeComposer = await until('the overflowing conversation to follow the latest reply', async () => {
        const layout = await chatLayout(ui)
        return layout.historyEnd > 80 && layout.historyEnd - layout.historyScroll <= 2 ? layout : null
      }, 3000)
      await setComposerHeight(ui, beforeComposer.message.height + 136)
      const tallerComposer = await until('message box to grow and conversation to follow the latest reply', async () => {
        const layout = await chatLayout(ui)
        return layout.messageHeight && layout.message.height > beforeComposer.message.height && layout.historyEnd - layout.historyScroll <= 2 ? layout : null
      }, 3000)
      assert.ok(tallerComposer.message.height - beforeComposer.message.height > 100, 'the resize crosses the follow threshold')
      closeSize(tallerComposer.panel.width, beforeComposer.panel.width, 'dock width after growing message box')
      closeSize(tallerComposer.panel.height, beforeComposer.panel.height, 'dock height after growing message box')
      closeSize(beforeComposer.history.height - tallerComposer.history.height, tallerComposer.message.height - beforeComposer.message.height, 'message box takes space from the conversation')
      await ui(`document.querySelector('.session-chat-history').scrollTop = 0`)
      await delay(40)
      const readingEarlier = await chatLayout(ui)
      assert.equal(readingEarlier.historyScroll, 0)
      assert.equal(readingEarlier.panelScroll, tallerComposer.panelScroll, 'conversation scroll is independent')
      await setComposerHeight(ui, tallerComposer.message.height - 30)
      const shorterComposer = await chatLayout(ui)
      closeSize(tallerComposer.message.height - shorterComposer.message.height, 30, 'message box shrank')
      closeSize(shorterComposer.history.height - tallerComposer.history.height, 30, 'conversation got the space back')
      closeSize(shorterComposer.panel.height, tallerComposer.panel.height, 'dock height after shrinking message box')
      assert.equal(shorterComposer.historyScroll, 0, 'resizing preserves the reader’s place')
      await writeDraft(ui, followUp)
      await closeShortcut(ui)
      await chooseClose(ui, 'Keep running')
      await until('closing Chat to restore the Browser tab and focus', async () => browserVisible() && await ui(`!document.querySelector(${JSON.stringify(chatTab)}) && document.activeElement?.matches(${JSON.stringify(browserTab)})`))
      assert.equal((await getState()).sessionChats[0].stage, 'ready', 'closing the Chat tab keeps the chat open')
      await openChat(ui)
      assert.equal(await readDraft(ui), followUp)
      assert.deepEqual(chatActions, ['start'])
      await press(ui, chatTab, 'Home')
      await until('the browser to show before closing it', browserVisible)
      await hideTools()
      await until('the dock to hide with Browser selected', toolsHidden)
      await toolsAction({ type: 'close', id: browser.id })
      await until('the browser tab to disappear', () => ui(`!document.querySelector(${JSON.stringify(browserTab)})`))
      assert.equal(await toolsHidden(), true, 'closing a background tool keeps the dock hidden')
      await showTools()
      await until('the remaining Chat tab to take over the dock', () => ui(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})?.getClientRects().length)`))
      await until('Peek in the reviewer run\'s details', () => ui(clickStripButton('Peek')))
      await until('the temporary reviewer alongside the host', () => ui(`Boolean(document.querySelector('.session-pane-visible[aria-label^="Temporary reviewer"]'))`))
      assert.equal(await ui(`document.querySelectorAll(${JSON.stringify(chatTab)}).length`), 1, 'the reviewer shares the host view without receiving its own Chat tab')
      assert.equal(await ui(`document.querySelector('.session-chat-header h2').textContent`), 'Chat host')
      assert.equal(await ui(`document.querySelectorAll('.session-pane[aria-label^="Temporary reviewer"] .session-chat-toggle').length`), 0)
      // Peek closed the details: the seat's own Hide is reached by opening them again.
      await until('Hide in the reviewer run\'s details', () => ui(clickStripButton('Hide')))

      // Keep a competing tool in each session so a project-wide selection stamp would displace the other Chat.
      const selectFolder = async () => {
        await toolsAction({ type: 'add', kind: 'folder' })
        await until('Folder to take over from Chat', () => ui(`document.querySelector(${JSON.stringify(chatTab)})?.getAttribute('aria-selected') === 'false'
          && Boolean(document.querySelector('.workspace-folder-panel:not([hidden]) [title="service.ts"]'))`))
      }
      const returnToChat = async tab => {
        await ui(`window.copilotDesktop.activateTab(${JSON.stringify(tab.id)})`)
        await until(`Chat to return with ${tab.title}`, () => ui(`Boolean(document.querySelector(${JSON.stringify(visibleChat)})?.getClientRects().length)
          && document.querySelector('.session-chat-header h2')?.textContent === ${JSON.stringify(tab.title)}
          && document.querySelector(${JSON.stringify(chatTab)})?.getAttribute('aria-selected') === 'true'`))
        assert.equal(await ui(`document.activeElement?.matches(${JSON.stringify(composer)}) ?? false`), false, 'returning does not focus the composer')
      }
      await selectFolder()
      await openChat(ui)
      await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, 'Another session', { cli: 'antigravity' })`)
      const other = await until('another active session', async () => (await getState()).tabs.find(tab => tab.title === 'Another session' && tab.status === 'running'))
      await until('the host Chat tab to leave the strip when switching sessions', () => ui(`!document.querySelector(${JSON.stringify(chatTab)})`))
      await openChat(ui)
      assert.equal(await ui(`document.querySelectorAll('.session-chat-message-answer').length`), 0, 'another session gets its own chat')
      assert.equal(await readDraft(ui), '')
      await writeDraft(ui, 'Other session')
      await ui(`${picker}.selectedIndex = 2; ${picker}.dispatchEvent(new Event('change', { bubbles: true }))`)
      await selectFolder()
      await openChat(ui)
      await returnToChat(chatHost)
      assert.equal(await readDraft(ui), followUp)
      assert.equal(await ui(`document.querySelectorAll('.session-chat-message-answer').length`), 2, 'the host shows its own conversation again')
      await selectFolder()
      await openChat(ui)
      await returnToChat(other)
      assert.equal(await readDraft(ui), 'Other session')
      assert.equal(await ui(`document.querySelectorAll('.session-chat-message-answer').length`), 0)
      assert.equal(await ui(`${picker}.selectedIndex`), 2)
      const { desktopConfig } = await import('../dist/src/main/main-variables.js')
      const { broadcastState } = await import('../dist/src/main/main.js')
      const savedReviewers = desktopConfig.reviewerEntries
      try {
        await writeDraft(ui, 'Only for reviewer two')
        await closeShortcut(ui)
        await until('the solo draft to close', () => ui(`!${box}`))
        desktopConfig.reviewerEntries = savedReviewers.slice(0, 1)
        broadcastState()
        await openChat(ui)
        await until('a stale choice to require reselection', () => ui(`${picker}.selectedOptions[0].disabled && ${send}.disabled`))
        await press(ui, composer, 'Enter')
        assert.equal((await getState()).sessionChats.length, 0)
        assert.equal(await ui(`${box}.value`), 'Only for reviewer two')
      } finally {
        desktopConfig.reviewerEntries = savedReviewers
        broadcastState()
      }
      await ui(`window.copilotDesktop.closeTab(${JSON.stringify(other.id)})`)
      await returnToChat(chatHost)
      await openChat(ui)
      await ui(`window.copilotDesktop.popOutTab(${JSON.stringify(chatHost.id)})`)
      const detached = await until('the detached chat host', () => BrowserWindow.getAllWindows().find(window => window !== main && window.getTitle().startsWith('Chat host')))
      const detachedUi = (code) => detached.webContents.executeJavaScript(code)
      const dockedState = await getState()
      assert.equal(dockedState.sessionChats.length, 0, 'the main window no longer receives the detached transcript')
      assert.equal(dockedState.tempReviewerGroups.some(group => group.meetingId === chat.id), false, 'the main window has no detached chat controls')
      assert.equal(dockedState.tabs.some(tab => tab.tempReviewer?.meetingId === chat.id), false, 'the main window cannot peek at detached chat sessions')
      await until('the main window to remove the detached Chat tab', () => ui(`!document.querySelector(${JSON.stringify(chatTab)})`))
      assert.equal(await detachedUi(`window.copilotDesktop.getState().then(state => state.tempReviewerGroups.some(group => group.meetingId === ${JSON.stringify(chat.id)}))`), true)
      assert.match(await ui(`window.copilotDesktop.sessionChatAction(${JSON.stringify(chatHost.id)}, { type: 'stop', chatId: ${JSON.stringify(chat.id)} })
        .then(() => 'stopped', error => String(error))`), /Select the host session/)
      assert.deepEqual(chatActions, ['start', 'stop'], 'only the original start and the rejected cross-window stop')
      detached.setContentSize(1000, 760)
      await openChat(detachedUi)
      assert.equal(await readDraft(detachedUi), '', 'a pop-out does not inherit the previous window’s draft')
      const detachedDraft = '  Detached\nfollow-up  '
      await writeDraft(detachedUi, detachedDraft)
      assert.ok(await detachedUi(`!!document.querySelector('.session-window .session-chat-toggle[aria-expanded="true"][title] svg[aria-hidden="true"]')`))
      await detachedUi(`window.chatTerminal = document.querySelector('.session-window .xterm')`)
      await closeShortcut(detachedUi)
      await chooseClose(detachedUi, 'Keep running')
      await until('the detached Chat tab to close and restore terminal focus', () => detachedUi(`!document.querySelector(${JSON.stringify(chatTab)}) && document.activeElement?.matches('.xterm-helper-textarea')`))
      assert.equal(detached.isDestroyed(), false, 'closing Chat keeps the detached session window')
      await openChat(detachedUi)
      assert.equal(await readDraft(detachedUi), detachedDraft)
      const closeDetachedViaMenu = async (target) => {
        if (BrowserWindow.getFocusedWindow() !== detached) detached.focus()
        await until('the detached session window to have native focus', () => BrowserWindow.getFocusedWindow() === detached)
        await detachedUi(`document.querySelector(${JSON.stringify(target)}).focus()`)
        const item = Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items ?? []).find(item => item.label === 'Close Session Tab')
        assert.ok(item)
        assert.ok(item.enabled, 'the close menu item is enabled for a detached session')
        item.click({ triggeredByAccelerator: true }, detached, detached.webContents)
      }
      await closeDetachedViaMenu(composer)
      await chooseClose(detachedUi, 'Keep running')
      await until('the menu accelerator to close Chat and restore terminal focus', () => detachedUi(`!document.querySelector(${JSON.stringify(chatTab)}) && document.activeElement?.matches('.xterm-helper-textarea')`)).catch(async error => {
        const layout = await detachedUi(`({ focus: document.activeElement?.className, chat: Boolean(document.querySelector(${JSON.stringify(chatTab)})) })`)
        throw new Error(`${error.message}. Detached layout: ${JSON.stringify(layout)}`)
      })
      assert.equal(detached.isDestroyed(), false, 'the menu accelerator keeps the detached window when Chat has focus')
      await openChat(detachedUi)
      assert.equal(await readDraft(detachedUi), detachedDraft)
      assert.deepEqual(chatActions, ['start', 'stop'], 'Keep running and reopening never submit a message')
      const detachedInitial = await chatLayout(detachedUi)
      await widenDock(detachedUi)
      const detachedLarger = await until('the detached splitter to widen the Chat dock', async () => {
        const layout = await chatLayout(detachedUi)
        return layout.panel.width > detachedInitial.panel.width ? layout : null
      })
      await dragCorner(detached, detachedLarger.message, 0, 80)
      const detachedTall = await chatLayout(detachedUi)
      assert.ok(detachedTall.message.height > detachedLarger.message.height, 'detached message box grows')
      detached.setSize(500, 360)
      const detachedSmall = await until('small detached viewport', async () => {
        const layout = await chatLayout(detachedUi)
        return layout.viewport.height < 380 && layout.viewport.width < 520 && !layout.terminalVisible ? layout : null
      })
      checkPanelBounds(detachedSmall)
      assert.equal(detachedSmall.buttons.length, 4, 'includes Clear draft')
      assert.ok(detachedSmall.message.height < detachedTall.message.height, 'window shrink constrains the message box')
      assert.ok(detachedSmall.buttons.every(button => roomFor(detachedSmall.panel, button)), 'minimum detached window keeps chat controls visible')
      detached.webContents.setZoomFactor(1.5)
      const zoomed = await until('zoomed chat viewport', async () => {
        const layout = await chatLayout(detachedUi)
        return layout.viewport.width < detachedSmall.viewport.width ? layout : null
      })
      checkPanelBounds(zoomed)
      await detachedUi(`document.querySelector('.session-chat-draft button').scrollIntoView({ block: 'nearest' })`)
      const zoomedClear = await chatLayout(detachedUi)
      assert.ok(roomFor(zoomedClear.panel, zoomedClear.buttons[0]), 'Clear draft stays reachable under zoom')
      await detachedUi(`document.querySelector('.session-chat-composer button[type="submit"]').scrollIntoView({ block: 'nearest' })`)
      const zoomedControls = await chatLayout(detachedUi)
      assert.ok(roomFor(zoomedControls.panel, zoomedControls.buttons.at(-1)), 'the Send button remains reachable under zoom')
      // Add the conditional banners together to exercise the crowded layout without changing the live chat.
      const crowded = await detachedUi(`(() => {
        const panel = document.querySelector('.session-chat-panel')
        const status = panel.querySelector('.session-chat-status')
        const seats = document.createElement('ul')
        const row = document.createElement('li')
        const retry = document.createElement('button')
        const error = document.createElement('p')
        seats.className = 'session-chat-seats'
        error.className = 'input-dialog-error'
        row.append('Background session failed to join.', retry)
        retry.textContent = 'Retry'
        error.textContent = 'A background session needs attention.'
        seats.append(row)
        status.before(seats)
        panel.querySelector('form').before(error)
        try {
          retry.scrollIntoView({ block: 'nearest' })
          return {
            heights: [seats, status, error].map(banner => banner.clientHeight),
            statusFits: status.scrollHeight <= status.clientHeight,
            panel: panel.getBoundingClientRect().toJSON(),
            retry: retry.getBoundingClientRect().toJSON(),
          }
        } finally {
          seats.remove()
          error.remove()
        }
      })()`)
      assert.ok(crowded.heights.every(height => height > 0), 'crowded zoomed banners remain visible')
      assert.ok(crowded.statusFits, 'the status line remains readable at the zoomed height')
      assert.ok(roomFor(crowded.panel, crowded.retry), 'recovery controls remain reachable by scrolling')
      detached.webContents.setZoomFactor(1)
      detached.setContentSize(1000, 760)
      await until('the original terminal to reappear beside the Chat tab', () => detachedUi(`window.chatTerminal === document.querySelector('.session-window .xterm') && Boolean(window.chatTerminal?.getClientRects().length)`))
      await prepareChat(detachedUi, 'A follow-up from the detached window.')
      enter(detached, [process.platform === 'darwin' ? 'meta' : 'control'])
      await until('the detached follow-up and replies', () => detachedUi(`window.copilotDesktop.getState().then(state =>
        state.sessionChats[0]?.stage === 'ready' && state.sessionChats[0]?.round === 2)`), 30_000)
      assert.equal(await readDraft(detachedUi), '', 'the submitted draft was cleared')
      await pasteImage(detachedUi)
      await until('a detached image-only follow-up', () => detachedUi(`!!${remove} && !${send}.disabled && !${box}.value`))
      await detachedUi(`${send}.click()`)
      await until('the Send button to submit another round', () => detachedUi(`window.copilotDesktop.getState().then(state =>
        state.sessionChats[0]?.stage === 'ready' && state.sessionChats[0]?.round === 3)`), 30_000)
      await verifyImage(3)
      assert.equal((await readdir(join(folder, 'images'))).length, 2)
      assert.ok(await detachedUi(`!${remove} && !${box}.value`), 'the button cleared the submitted image')
      await writeDraft(detachedUi, detachedDraft)
      await detachedUi(`document.querySelector('[aria-label="Close Chat tab"]').click()`)
      const { meetingHub } = await import('../dist/src/main/main.js')
      const stopChat = meetingHub.stopChat
      try {
        meetingHub.stopChat = () => { throw new Error('Stop failed for test') }
        await chooseClose(detachedUi, 'Stop chat and close')
        await until('stop failure to leave the prompt and conversation available', () => detachedUi(
          `document.querySelector('${closePrompt} [role="alert"]')?.textContent.includes('Stop failed for test') && !!document.querySelector('${chatTab}')`))
        assert.equal(await readDraft(detachedUi), detachedDraft)
      } finally { meetingHub.stopChat = stopChat }
      await chooseClose(detachedUi, 'Stop chat and close')
      await until('the Chat tab to close after a successful stop', () => detachedUi(`!document.querySelector('${chatTab}')`))
      await openChat(detachedUi)
      assert.equal(await readDraft(detachedUi), '', 'Stop chat and close explicitly discards the draft')
      await closeShortcut(detachedUi)
      await until('stopped Chat to close without another prompt', () => detachedUi(`!document.querySelector('${chatTab}')`))
      await until('the chat seats and checkouts to close', async () => {
        const state = await detachedUi('window.copilotDesktop.getState()')
        return !state.tabs.some(tab => tab.tempReviewer?.meetingId === chat.id) && worktrees() === 1 && await leftovers() === 0
      }, 60_000)
      const transcript = await readFile(join(userData, 'meetings', chat.id, 'transcript.md'), 'utf8')
      assert.match(transcript, /A follow-up from the detached window/)
      assert.doesNotMatch(transcript, /Before sending|A newer edit|Detached\nfollow-up/)
      await assert.rejects(stat(join(userData, 'meetings', chat.id, 'meeting.json')), { code: 'ENOENT' })
      await openChat(detachedUi)
      await detachedUi(`${picker}.selectedIndex = 2; ${picker}.dispatchEvent(new Event('change', { bubbles: true }))`)
      detached.setSize(500, 360)
      detached.webContents.setZoomFactor(1.5)
      const compact = await until('compact reviewer picker', async () => {
        const layout = await chatLayout(detachedUi)
        return layout.viewport.width < 360 ? layout : null
      })
      await detachedUi(`${picker}.scrollIntoView({ block: 'nearest' })`)
      assert.ok(roomFor(compact.panel, await detachedUi(`${picker}.getBoundingClientRect().toJSON()`)))
      assert.equal(await detachedUi(`${picker}.selectedIndex`), 2)
      detached.webContents.setZoomFactor(1)
      detached.setContentSize(1000, 760)
      for (const round of [1, 2]) {
        if (round === 1) {
          await detachedUi(`${box}.focus()`)
          await pasteImage(detachedUi)
          await until('a solo image-only question', () => detachedUi(`!!${remove} && !${send}.disabled && !${box}.value`))
          await closeShortcut(detachedUi)
          await until('the detached solo draft to close', () => detachedUi(`!${box}`))
          await openChat(detachedUi)
          assert.ok(await detachedUi(`!!${remove} && ${picker}.selectedIndex === 2 && !${send}.disabled`),
            'the image-only draft still addresses just the chosen reviewer')
          await detachedUi(`${send}.click()`)
        } else {
          await prepareChat(detachedUi, 'Solo follow-up')
          enter(detached)
        }
        const solo = await until('one reviewer for round ' + round, async () => {
          const state = await detachedUi('window.copilotDesktop.getState()')
          const view = state.sessionChats[0]
          return view?.id !== chat.id && view?.stage === 'ready' && view.round === round ? state : null
        }, 45_000)
        const view = solo.sessionChats[0]
        const seats = solo.tempReviewerGroups.find(group => group.meetingId === view.id).seats
        assert.equal(seats.length, 1)
        assert.match(seats[0].label, /second-reviewer/)
        assert.equal(view.messages.find(message => message.kind === 'question').text, '[Pasted image]')
        assert.equal(view.messages.filter(message => message.kind === 'answer').length, round)
        assert.ok(!view.messages.some(message => message.kind === 'discussion'))
        assert.equal(await detachedUi(`Boolean(${picker})`), false)
      }
      await detachedUi("document.querySelector('.session-chat-stop').click()")
      await until('a new chat to default to everyone', () => detachedUi(`${picker}?.selectedOptions[0].text === 'All reviewers'`))
      await detachedUi(`document.querySelector('[aria-label="Close Chat tab"]').click()`)
      await until('solo chat cleanup', async () => worktrees() === 1 && await leftovers() === 0, 60_000)
      // A chat can end while its close prompt is waiting for a choice. The timer itself
      // is covered with the meeting hub's fake clock. Exercise its close path here.
      await openChat(detachedUi)
      await prepareChat(detachedUi, 'Start again after Stop')
      enter(detached)
      const restarted = await until('a fresh chat after Stop', () => detachedUi(`window.copilotDesktop.getState().then(state =>
        state.sessionChats.find(view => view.id !== ${JSON.stringify(chat.id)} && view.stage === 'ready'))`), 45_000)
      assert.equal(await readDraft(detachedUi), '', 'Enter cleared the submitted draft on a fresh start')
      await writeDraft(detachedUi, detachedDraft)
      await closeShortcut(detachedUi)
      await until('close prompt before the chat ends', () => detachedUi(`!!document.querySelector('${closePrompt}')`))
      meetingHub.closeChat(restarted.id, 'Chat closed after 30 minutes without a new message.')
      await until('the ended chat to dismiss the prompt without discarding', () => detachedUi(`!document.querySelector('${closePrompt}')`))
      assert.equal(await readDraft(detachedUi), detachedDraft)
      await closeShortcut(detachedUi)
      await until('closed conversation to leave the dock', () => detachedUi(`!document.querySelector('${chatTab}')`))
      await openChat(detachedUi)
      assert.equal(await readDraft(detachedUi), detachedDraft)
      await until('the ended chat to release the reviewers despite the draft', async () => worktrees() === 1 && await leftovers() === 0, 60_000)
      await clearDraft(detachedUi)
      await closeDetachedViaMenu('.session-window .xterm-helper-textarea')
      await until('the menu accelerator on the terminal to return the running session', async () => {
        const state = await getState()
        return detached.isDestroyed() && state.tabs.some(tab => tab.id === chatHost.id && tab.status === 'running')
      })
      await ui(`window.copilotDesktop.closeTab(${JSON.stringify(chatHost.id)})`)
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, chat: chat.id }))
      app.exit(0)
      return
    }

    const coWorkHost = await client('claude-code')
    const coWork = await until('a co-work start', async () => {
      const answer = await coWorkHost('meeting_start', { topic: 'Shared API goal', post: 'Implement the API and update its fixtures.', folder: repo, coWork: true })
      return /The desktop is starting/.test(answer.text) ? null : answer
    }, 60_000)
    assert.equal(coWork.isError, false, coWork.text)
    const sharedMeeting = /^Co-work meeting ([0-9A-Z]{4}) is open/.exec(coWork.text)?.[1]
    assert.ok(sharedMeeting)
    assert.equal(await groupOf(sharedMeeting), null, 'co-work starts with manual attendees')
    const api = await client('codex-cli')
    const tests = await client('claude-code')
    assert.match((await api('meeting_join', { meeting: sharedMeeting, name: 'API' })).text, /Joined co-work meeting/)
    assert.match((await tests('meeting_join', { meeting: sharedMeeting, name: 'Tests' })).text, /Joined co-work meeting/)
    assert.match(await nextMessage(api), /Implement the API and update its fixtures/)
    assert.doesNotMatch(await nextMessage(tests), /Review only/)
    await api('meeting_reply', { text: 'Tests: update the response fixture.' })
    await tests('meeting_reply', { text: 'I own the fixtures workspace.' })
    assert.match(await nextMessage(tests), /Tests: update the response fixture/)
    await nextMessage(api)
    await tests('meeting_reply', { text: 'Updated the fixture and ran the test.' })
    await api('meeting_reply', { text: 'API changes pass their checks.' })
    assert.match(await nextMessage(coWorkHost), /Updated the fixture and ran the test/)
    assert.equal((await coWorkHost('meeting_end')).isError, false)

    // 1. Start with reviewers. The first round waits for the hidden seat, also for someone who joined by id meanwhile.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review', holdMs: 2500, reply: 'Stub review: the plan holds.' }))
    await ui("window.copilotDesktop.createTab('new', undefined, 'Review host', { cli: 'antigravity' })")
    const reviewTab = await until('running host', async () => (await getState()).tabs.find(tab => tab.title === 'Review host' && tab.status === 'running'))
    const host = await client('claude-code', reviewTab.id)
    // Meetings saved earlier are restored first; until then a start is asked to come back.
    const started = await until('the desktop to answer a start', async () => {
      const answer = await host('meeting_start', { topic: 'gate', post: 'Plan v1: lock around logout.', folder: repo, reviewers: true })
      return /The desktop is starting/.test(answer.text) ? null : answer
    }, 60_000)
    assert.equal(started.isError, false, started.text)
    const meetingA = meetingIdOf(started.text)
    assert.ok(meetingA, started.text)
    assert.match(started.text, /Hidden reviewer sessions for meeting [0-9A-Z]{4}: Antigravity CLI \(workspace-model\)\./)
    assert.match(started.text, /Round 1 opens when each has joined or failed/)
    const outsider = await client('codex-cli')
    const joined = await outsider('meeting_join', { meeting: meetingA })
    assert.equal(joined.isError, false, joined.text)
    assert.match((await outsider('meeting_next', { wait_seconds: 1 })).text, /^Nothing yet/, 'the round is held while the hidden reviewer is still starting')
    const groupA = await until('the run to appear', () => groupOf(meetingA))
    assert.equal(groupA.prLabel, `Meeting ${meetingA}`)
    assert.equal(consents.length, 0)
    // A reserved group is visible while Git is still pinning the checkout.
    const startingStatus = await until('the reserved seat to start', async () => {
      const { text } = await host('meeting_status')
      return text.includes('Hidden reviewers: preparing to start.') ? null : text
    })
    assert.match(startingStatus, /Hidden reviewers are starting; round 1 opens when each has joined or failed/)
    // Both get round 1 together, once the seat has joined.
    const firstForOutsider = await nextMessage(outsider)
    assert.match(firstForOutsider, /round 1/)
    const live = await until('the seat to be in the meeting', async () => { const group = await groupOf(meetingA); return group?.stage === 'active' && group.seats[0].verdict === 'reviewing' ? group : null })
    const seatTab = (await getState()).tabs.find((tab) => tab.id === live.seats[0].tabId)
    assert.equal(seatTab.tempReviewer.meetingId, meetingA)
    const stub = (await dumps()).find((dump) => dump.stage !== 'started' && dump.joined)
    assert.ok(stub, 'the stub reviewer joined with the credential in its brief')
    assert.match(stub.joined, /^Joined meeting/)
    assert.equal(stub.hasBriefCommit, true)
    assert.ok(stub.args.includes('--print') && stub.args.includes('--dangerously-skip-permissions'))
    assert.ok(!stub.args.some((arg) => /[0-9a-f]{64}/.test(arg)), 'the seat credential is not on the command line')
    assert.ok(resolve(stub.cwd).startsWith(resolve(reviewerBase)), 'the reviewer runs in its own checkout')
    assert.equal(await readFile(join(stub.cwd, 'service.ts'), 'utf8'), 'export const version = 1\n', 'the checkout is the commit, without the uncommitted work')
    assert.equal(worktrees(), 2)
    await outsider('meeting_reply', { text: 'Outside review: fine.' })
    const digest = await nextMessage(host)
    assert.match(digest, /Stub review: the plan holds\./)
    assert.match(digest, /Outside review: fine\./)
    assert.match((await host('meeting_status')).text, /- Antigravity CLI \(workspace-model\): in the meeting/)
    assert.equal((await host('meeting_retry_reviewer', { seat_id: 'antigravity' })).isError, true, 'only Desktop can retry a live seat')
    assert.equal((await outsider('meeting_retry_reviewer', { seat_id: 'antigravity' })).isError, true)

    // 2. A hidden voter whose session ends during the vote: the others cannot agree for it.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'exit-on-vote' }))
    // The running stub read its behaviour at launch, so Retry gives the seat one that leaves at the vote.
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(groupA.id)}, 'retry', 'antigravity')`)
    await until('the retried seat to join', async () => { const group = await groupOf(meetingA); return group?.seats[0].verdict === 'reviewing' && group.seats[0].tabId !== live.seats[0].tabId })
    assert.equal(worktrees(), 2, 'the first launch\'s checkout is gone, the new one is there')
    assert.match((await host('meeting_round', { post: 'Plan v2.' })).text, /Sent round 2 to 2 reviewers/)
    await nextMessage(outsider)
    await outsider('meeting_reply', { text: 'Round 2 fine.' })
    await nextMessage(host)
    await host('meeting_propose_close', { items: '- lock around logout' })
    assert.match(await nextMessage(outsider), /Start your reply with AGREE/)
    await outsider('meeting_reply', { text: 'AGREE' })
    const back = await nextMessage(host)
    assert.match(back, /Not everyone agreed/, 'one voter left without voting, so the vote did not pass')
    assert.doesNotMatch(back, /is closed/)
    const afterVote = await until('the seat to show as left', async () => { const group = await groupOf(meetingA); return group?.seats[0].verdict === 'incomplete' ? group : null })
    assert.equal(afterVote.seats[0].needsAttention, true)
    assert.match((await host('meeting_status')).text, /- Antigravity CLI \(workspace-model\): left/)

    // 3. The host ends the meeting: the hidden tab, the checkout and the reservation go with it.
    await host('meeting_end')
    const ended = await until('the run to end', async () => { const group = await groupOf(meetingA); return group?.stage === 'ended' ? group : null })
    assert.equal(ended.outcome, 'closed')
    await until('the hidden tabs to close', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer))
    await until('the checkouts to go', async () => worktrees() === 1 && await leftovers() === 0)
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(groupA.id)}, 'dismiss-ended')`)
    assert.equal(await groupOf(meetingA), null)

    // 4. A seat that never joins fails after the bound, with its reason, and the round opens for who is there.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'never-join' }))
    const hostB = await client('claude-code', reviewTab.id)
    const meetingB = meetingIdOf((await hostB('meeting_start', { topic: 'never', post: 'Plan B.', folder: repo, reviewers: true })).text)
    const outsiderB = await client('codex-cli')
    await outsiderB('meeting_join', { meeting: meetingB })
    assert.match((await outsiderB('meeting_next', { wait_seconds: 1 })).text, /^Nothing yet/)
    const failed = await until('the seat to fail', async () => { const group = await groupOf(meetingB); return group?.seats[0].verdict === 'failed' ? group : null }, 30_000)
    assert.ok(failed.seats[0].error.includes(`did not join the meeting within ${Number(process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS) / 1000} seconds`))
    assert.equal(failed.stage, 'active')
    assert.match(await nextMessage(outsiderB), /round 1/, 'the held round opened for the reviewer who was there')
    // Dismissing the failed seat closes its tab; the meeting goes on.
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(failed.id)}, 'dismiss', 'antigravity')`)
    await until('the failed seat\'s tab and checkout to go', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0)
    await hostB('meeting_end')
    await until('run B to end', async () => (await groupOf(meetingB))?.stage === 'ended')

    // 5. A seat whose session ends before it joined is a failed seat, and nobody joined: the host is told what to do.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'exit-before-join' }))
    const hostC = await client('claude-code', reviewTab.id)
    const meetingC = meetingIdOf((await hostC('meeting_start', { topic: 'exit', post: 'Plan C.', folder: repo, reviewers: true })).text)
    const none = await until('the seat to fail', async () => { const group = await groupOf(meetingC); return group?.seats[0].verdict === 'failed' && group.stage === 'active' ? group : null }, 30_000)
    assert.match(none.seats[0].error, /before it joined the meeting/)
    assert.match(none.notice, new RegExp(`No hidden reviewer joined meeting ${meetingC}`))
    const failedStatus = (await hostC('meeting_status')).text
    assert.match(failedStatus, /No hidden reviewer joined/)
    const seat_id = /failed .*\[seat_id: ([\w-]+)\]/.exec(failedStatus)?.[1]
    assert.equal(seat_id, 'antigravity')
    assert.equal((await hostC('meeting_retry_reviewer', { seat_id: 'unknown' })).isError, true)
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review' }))
    const retries = await Promise.all([hostC('meeting_retry_reviewer', { seat_id }), hostC('meeting_retry_reviewer', { seat_id })])
    assert.equal(retries.filter(result => !result.isError).length, 1, JSON.stringify(retries))
    await until('a single replacement to join the waiting meeting', async () => (await groupOf(meetingC))?.seats[0].verdict === 'reviewing')
    const recovered = (await hostC('meeting_status')).text
    assert.match(recovered, /in the meeting \[seat_id: antigravity\]/)
    assert.doesNotMatch(recovered, /No hidden reviewer joined/)
    assert.equal(worktrees(), 2)
    await hostC('meeting_end')
    assert.equal((await hostC('meeting_retry_reviewer', { seat_id })).isError, true)
    await until('run C to end and leave nothing', async () => (await groupOf(meetingC))?.stage === 'ended' && !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0)

    // Unbound agents cannot launch reviewers by naming a project.
    const unbound = await client('claude-code')
    const refused = await unbound('meeting_start', { topic: 'outside', post: 'Plan D.', folder: repo, reviewers: true })
    assert.equal(refused.isError, true)
    assert.equal(consents.length, 0)

    // 7. The meeting closes while its seat is still starting: the start is cancelled and nothing is left.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review', holdMs: 4000 }))
    const hostE = await client('claude-code', reviewTab.id)
    const meetingE = meetingIdOf((await hostE('meeting_start', { topic: 'early close', post: 'Plan E.', folder: repo, reviewers: true })).text)
    await until('run E to appear', () => groupOf(meetingE))
    await hostE('meeting_end')
    await until('run E to end and leave nothing', async () => (await groupOf(meetingE))?.stage === 'ended' && !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    // 8. Concurrent hidden-reviewer runs in the same workspace: both meetings launch their own hidden reviewers and clean up independently.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review' }))
    const hostF = await client('claude-code', reviewTab.id)
    const meetingF = meetingIdOf((await hostF('meeting_start', { topic: 'first', post: 'Plan F.', folder: repo, reviewers: true })).text)
    await until('run F to appear', () => groupOf(meetingF))
    const hostG = await client('claude-code', reviewTab.id)
    const second = await hostG('meeting_start', { topic: 'second', post: 'Plan G.', folder: repo, reviewers: true })
    assert.equal(second.isError, false)
    assert.match(second.text, /Hidden reviewer sessions for meeting/)
    const meetingG = meetingIdOf(second.text)
    await until('both runs F and G to have reviewing seats', async () => (await groupOf(meetingF))?.seats[0]?.verdict === 'reviewing' && (await groupOf(meetingG))?.seats[0]?.verdict === 'reviewing', 30_000)
    await hostG('meeting_end')
    await hostF('meeting_end')
    await until('everything to be closed', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    // 9. A hidden reviewer that leaves the meeting while its process runs on: the run says so and offers Retry.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'leave-after-reply' }))
    const hostH = await client('claude-code', reviewTab.id)
    const meetingH = meetingIdOf((await hostH('meeting_start', { topic: 'leaves', post: 'Plan H.', folder: repo, reviewers: true })).text)
    const gone = await until('the seat to show as left', async () => { const group = await groupOf(meetingH); return group?.seats[0].verdict === 'incomplete' ? group : null }, 30_000)
    assert.match(gone.seats[0].error, /It left the meeting/)
    assert.ok(gone.seats[0].tabId, 'its tab stays, since its session is still running')
    assert.match((await hostH('meeting_status')).text, /- Antigravity CLI \(workspace-model\): left/)
    assert.match(await nextMessage(hostH), /Stub review: looks fine\./, 'its one review reached the host')
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review' }))
    assert.equal((await hostH('meeting_retry_reviewer', { seat_id: gone.seats[0].id })).isError, false)
    // Retry first closes the old tab and prepares another worktree. The join timer starts after launch.
    await until('a replacement tab for the departed reviewer', async () => {
      const seat = (await groupOf(meetingH))?.seats[0]
      if (seat?.verdict === 'failed') throw new Error(seat.error)
      return seat?.tabId && seat.tabId !== gone.seats[0].tabId
    }, 30_000)
    await until('the retried seat to be in the meeting', async () => {
      const seat = (await groupOf(meetingH))?.seats[0]
      if (seat?.needsAttention) throw new Error(seat.error)
      return seat?.verdict === 'reviewing'
    }, 30_000)
    assert.match((await hostH('meeting_round', { post: 'Plan H, revised.' })).text, /Sent round 2 to 1 reviewer/)
    assert.match(await nextMessage(hostH), /Stub review:/)
    await hostH('meeting_end')
    await until('everything to be closed', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    // 10. Stop while the seat is still starting: the held round opens for the reviewer who joined by id, the hidden
    // seat is never in it, and its session and checkout are gone.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review', holdMs: 5000 }))
    const hostI = await client('claude-code', reviewTab.id)
    const meetingI = meetingIdOf((await hostI('meeting_start', { topic: 'stopped', post: 'Plan I.', folder: repo, reviewers: true })).text)
    const outsiderI = await client('codex-cli')
    await outsiderI('meeting_join', { meeting: meetingI })
    const starting = await until('run I to be starting', async () => { const group = await groupOf(meetingI); return group?.stage === 'starting' && group.seats[0].tabId ? group : null })
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(starting.id)}, 'stop')`)
    const stopped = await groupOf(meetingI)
    assert.equal(stopped.stage, 'ended')
    assert.equal(stopped.outcome, 'stopped')
    assert.match(await nextMessage(outsiderI), /round 1/, 'the meeting goes on for who is there')
    await outsiderI('meeting_reply', { text: 'Only me.' })
    const alone = await nextMessage(hostI)
    assert.match(alone, /Only me\./)
    assert.doesNotMatch(alone, /Stub review/, 'the stopped seat took no part')
    await hostI('meeting_end')
    await until('everything to be closed', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    // Run I delayed joining to exercise Stop during launch. The following pairs should join normally.
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review' }))

    // 11. Use the Settings renderer to save two rows for the same CLI, with one model inherited from the workspace.
    await ui('window.copilotDesktop.openSettings()')
    const settings = await until('Settings to open', () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html')))
    const sui = (code) => settings.webContents.executeJavaScript(code)
    const list = 'section > .reviewer-settings-list'
    const clickSetting = (name, scope = 'document') => sui(`[...${scope}.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(name)}).click()`)
    const choose = (selector, value) => sui(`(() => {
      const select = document.querySelector(${JSON.stringify(selector)})
      select.value = ${JSON.stringify(value)}
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await until('reviewer settings to render', () => sui(`Boolean(document.querySelector('${list}'))`))
    const joinField = 'meetingSeatJoinMinutes'
    const deliveryField = 'meetingSeatDeliveryMinutes'
    const help = field => sui(`document.getElementById('${field}Help').textContent`)
    const editTimeout = async (field, value) => {
      settings.focus()
      await sui(`(() => {
        const input = document.getElementById('${field}')
        input.focus()
        input.value = '${value}'
      })()`)
      // Tab normally focuses Reset. Moving focus to the button must not activate it.
      for (const type of ['keyDown', 'keyUp']) settings.webContents.sendInputEvent({ type, keyCode: 'Tab' })
      await until('Tab to leave ' + field, () => sui(`document.activeElement.id !== '${field}'`))
      return sui(`document.getElementById('${field}').value`)
    }
    const resetDraft = async (field, draft, expected) => {
      const point = await sui(`(() => {
        const input = document.getElementById('${field}')
        input.scrollIntoView({ block: 'center' })
        input.focus()
        input.value = '${draft}'
        const rect = document.getElementById('${field}Reset').getBoundingClientRect()
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
      })()`)
      for (const type of ['mouseDown', 'mouseUp']) settings.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...point })
      await until('Reset to replace the draft', () => sui(`document.getElementById('${field}').value === '${expected}'`))
    }
    const savedTimeouts = (join, delivery) => until('the meeting timeouts to persist', async () => {
      const config = await readDesktopConfig(configPath)
      return config.meetingSeatJoinMinutes === join && config.meetingSeatDeliveryMinutes === delivery
    })
    const joinHelp = await help(joinField)
    assert.match(joinHelp, /COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS overrides the saved value/)
    assert.ok(joinHelp.includes(`Effective ${Number(process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS) / 1000} seconds`))
    assert.match(await help(deliveryField), /COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS is invalid and ignored/)
    assert.doesNotMatch(await help(deliveryField), /invalid-test-value/)
    assert.equal(await editTimeout(joinField, 1.5), '4')
    await resetDraft(joinField, '', 4)
    assert.equal(await editTimeout(joinField, 6), '6')
    await savedTimeouts(6, 3)
    assert.equal(await help(joinField), joinHelp, 'the override is still effective')
    assert.equal(await editTimeout(deliveryField, 9), '9')
    await savedTimeouts(6, 9)
    assert.match(await help(deliveryField), /Effective 9 minutes/)
    await resetDraft(joinField, 12, 4)
    await savedTimeouts(4, 9)
    await editTimeout(joinField, 6)
    await savedTimeouts(6, 9)
    assert.equal(await editTimeout(deliveryField, ''), '9')
    await sui(`document.getElementById('${deliveryField}Reset').click()`)
    await savedTimeouts(6, 3)
    await editTimeout(deliveryField, 5)
    await savedTimeouts(6, 5)
    const capacity = `[...document.querySelectorAll('fieldset')].find(field => field.querySelector('legend')?.textContent === 'Reviewer capacity')`
    const usage = `${capacity}?.querySelector('[role=status]')?.textContent`
    assert.match(await sui(usage), /0 of 12 hidden slots in use.*12 available/)
    const editLimit = (index, value) => sui(`(() => {
      const input = ${capacity}.querySelectorAll('input')[${index}]
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${value}')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await editLimit(0, 1.5)
    assert.ok(await sui(`${capacity}.querySelector('button').disabled`))
    await editLimit(0, 14)
    await editLimit(1, 10)
    await editLimit(2, 9)
    await clickSetting('Save reviewer limits')
    await until('the new reviewer limits to apply', async () => {
      const config = await readDesktopConfig(configPath)
      return config.hiddenReviewerSlots === 14 && config.reviewerListLimit === 10 && config.meetingParticipantLimit === 9
        && /0 of 14 hidden slots in use/.test(await sui(usage))
    })
    await clickSetting('Add reviewer', `document.querySelector('${list}').parentElement`)
    await choose(`${list} li:nth-child(2) select`, 'antigravity')
    await choose(`${list} li:nth-child(2) .model-field select`, '--custom-model')
    await sui(`(() => {
      const input = document.querySelector('${list} li:nth-child(2) input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'custom-reviewer-model')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await clickSetting('Add reviewer', `document.querySelector('${list}').parentElement`)
    await choose(`${list} li:nth-child(3) .model-field + .model-field select`, 'high')
    await clickSetting('Save reviewers')
    await until('the reasoning override to persist', async () => (await readDesktopConfig(configPath)).reviewerEntries[2]?.reasoningEffort === 'high')
    await until('reviewer save to finish', () => sui(`![...document.querySelectorAll('button')].some((button) => button.textContent === 'Save reviewers')`))
    await clickSetting('Remove reviewer', `document.querySelector('${list} li:nth-child(3)')`)
    await clickSetting('Save reviewers')
    const saved = await until('both reviewer rows to be persisted', async () => {
      const config = await readDesktopConfig(configPath)
      return config.reviewerEntries.length === 2 ? config.reviewerEntries : null
    })
    assert.deepEqual(saved.map(({ cli, model }) => [cli, model]), [['antigravity', undefined], ['antigravity', 'custom-reviewer-model']])
    await until('the saved list to reach Settings', () => sui(`![...document.querySelectorAll('button')].some((button) => button.textContent === 'Save reviewers')`))

    // Give the workspace its own list, distinct from the global one: the first global row, then a new row with its own
    // model moved to the front. Turned on for the first time, the override starts from a copy of the global list.
    const toggleOverride = () => sui(`[...document.querySelectorAll('label.settings-row')].find(label => label.textContent.includes('Override the global reviewer list')).querySelector('input').click()`)
    const own = '.settings-card .reviewer-settings-list'
    // Trying the switch and turning it back off leaves no list behind, even when the profile is then saved.
    await toggleOverride()
    await until('the override to show the global list', () => sui(`document.querySelectorAll('${own} li').length === 2`))
    await toggleOverride()
    await until('the editor to collapse with nothing kept', () => sui(`!document.querySelector('${own}') && !document.body.textContent.includes('is kept for when')`))
    await clickSetting('Save profile')
    await until('the untouched override to save as off with no list', async () => {
      const profile = (await readDesktopConfig(configPath)).profiles[0]
      return profile.reviewerOverride === false && profile.inactiveReviewerEntries === undefined && profile.reviewerEntries === undefined
    })
    await until('profile save to finish', () => sui(`[...document.querySelectorAll('button')].some(button => button.textContent === 'Save profile' && !button.disabled)`))
    await toggleOverride()
    await until('the workspace to show its own two reviewer rows', () => sui(`document.querySelectorAll('${own} li').length === 2`))
    await clickSetting('Remove reviewer', `document.querySelector('${own} li:nth-child(2)')`)
    await clickSetting('Add reviewer', `document.querySelector('${own}').parentElement`)
    await choose(`${own} li:nth-child(2) select`, 'antigravity')
    await choose(`${own} li:nth-child(2) .model-field select`, '--custom-model')
    await sui(`(() => {
      const input = document.querySelector('${own} li:nth-child(2) input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'workspace-own-model')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await clickSetting('Move up', `document.querySelector('${own} li:nth-child(2)')`)
    await clickSetting('Save profile')
    const ownList = await until('the workspace override to persist', async () => {
      const profile = (await readDesktopConfig(configPath)).profiles[0]
      return profile.reviewerOverride === true && profile.reviewerEntries?.length === 2 && profile.reviewerEntries[0].model === 'workspace-own-model' ? profile.reviewerEntries : null
    })
    assert.equal(ownList[1].id, saved[0].id)
    assert.notEqual(ownList[0].id, saved[1].id)
    await until('profile save to finish', () => sui(`[...document.querySelectorAll('button')].some(button => button.textContent === 'Save profile' && !button.disabled)`))
    settings.close()

    // With the override on, a meeting starts only the workspace's own list, in its order.
    const hostK = await client('claude-code', reviewTab.id)
    const startK = await hostK('meeting_start', { topic: 'own list', post: 'Plan K.', folder: repo, reviewers: true })
    const meetingK = meetingIdOf(startK.text)
    assert.ok(meetingK, startK.text)
    const ownSeats = await until('the workspace reviewers to join', async () => {
      const group = await groupOf(meetingK)
      if (group?.seats.some(seat => seat.needsAttention)) throw new Error((await hostK('meeting_status')).text)
      return group?.seats.length === 2 && group.seats.every((seat) => seat.verdict === 'reviewing') ? group : null
    }, 30_000)
    assert.deepEqual(ownSeats.seats.map((seat) => seat.id), ownList.map((row) => row.id), 'only the workspace list, in its order')
    const ownTabs = (await getState()).tabs.filter((tab) => tab.tempReviewer?.groupId === ownSeats.id)
    const ownDumps = (await dumps()).filter((dump) => ownTabs.some((tab) => tab.processId === dump.pid))
    assert.deepEqual(ownDumps.map(({ args }) => args[args.indexOf('--model') + 1]).sort(), ['workspace-model', 'workspace-own-model'])
    await hostK('meeting_end')
    await until('the workspace reviewers to clean up', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0)

    // Turned off, the editor collapses and the list is kept apart, where an older build would not run it.
    await ui('window.copilotDesktop.openSettings()')
    const settingsOff = await until('Settings to open again', () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html')))
    const soui = (code) => settingsOff.webContents.executeJavaScript(code)
    await until('the workspace override to render', () => soui(`document.querySelectorAll('${own} li').length === 2`))
    await soui(`[...document.querySelectorAll('label.settings-row')].find(label => label.textContent.includes('Override the global reviewer list')).querySelector('input').click()`)
    await until('the workspace editor to collapse', () => soui(`!document.querySelector('${own}') && document.body.textContent.includes('Its own list (2) is kept')`))
    await soui(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Save profile').click()`)
    await until('the override to turn off with its list kept', async () => {
      const profile = (await readDesktopConfig(configPath)).profiles[0]
      return profile.reviewerOverride === false && profile.reviewerEntries === undefined && JSON.stringify(profile.inactiveReviewerEntries) === JSON.stringify(ownList)
    })
    await until('profile save to finish', () => soui(`[...document.querySelectorAll('button')].some(button => button.textContent === 'Save profile' && !button.disabled)`))
    const hostJ = await client('claude-code', reviewTab.id)
    const startJ = await hostJ('meeting_start', { topic: 'same CLI', post: 'Plan J.', folder: repo, reviewers: true })
    const meetingJ = meetingIdOf(startJ.text)
    assert.ok(meetingJ, startJ.text)
    const pair = await until('both Antigravity reviewers to join', async () => {
      const group = await groupOf(meetingJ)
      return group?.seats.length === 2 && group.seats.every((seat) => seat.verdict === 'reviewing') ? group : null
    }, 30_000)
    await until('Settings to show two occupied slots', async () => /2 of 14 hidden slots in use.*12 available/.test(await soui(usage)))
    assert.deepEqual(pair.seats.map((seat) => seat.id), saved.map((row) => row.id), 'with the override off, only the global list')
    assert.equal(new Set(pair.seats.map((seat) => seat.label)).size, 2)
    const pairTabs = (await getState()).tabs.filter((tab) => tab.tempReviewer?.groupId === pair.id)
    const pairDumps = (await dumps()).filter((dump) => pairTabs.some((tab) => tab.processId === dump.pid))
    assert.equal(new Set(pairDumps.map((dump) => dump.cwd)).size, 2)
    assert.deepEqual(pairDumps.map(({ args }) => args[args.indexOf('--model') + 1]).sort(), ['custom-reviewer-model', 'workspace-model'])
    assert.equal(worktrees(), 3)
    const [firstSeat, secondSeat] = pair.seats
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(pair.id)}, 'retry', ${JSON.stringify(firstSeat.id)})`)
    await until('one reviewer to retry independently', async () => {
      const group = await groupOf(meetingJ)
      return group?.seats[0].verdict === 'reviewing' && group.seats[0].tabId !== firstSeat.tabId && group.seats[1].tabId === secondSeat.tabId
    })
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(pair.id)}, 'dismiss', ${JSON.stringify(firstSeat.id)})`)
    assert.deepEqual((await groupOf(meetingJ)).seats.map((seat) => seat.id), [secondSeat.id])
    await hostJ('meeting_end')
    await until('both reviewers to clean up', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    await until('Settings to show released slots', async () => /0 of 14 hidden slots in use.*14 available/.test(await soui(usage)))
    settingsOff.close()
    await until('Settings to close', () => settingsOff.isDestroyed())

    // 12. Minor-finding deferral, set in Settings: with the round limit and the threshold both at 2, the close vote right
    // after round 2 goes out instead of pausing. An objection still keeps the meeting open (follow-ups or not), and AGREE
    // with follow-ups closes it with the follow-ups on the record.
    await ui('window.copilotDesktop.openSettings()')
    const deferralSettings = await until('Settings to open for deferral', () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html')))
    const dui = (code) => deferralSettings.webContents.executeJavaScript(code)
    const deferralBox = `[...document.querySelectorAll('.settings-row')].find(row => row.textContent.includes('Allow minor findings to be deferred after'))`
    await until('the deferral setting to render', () => dui(`Boolean(${deferralBox})`))
    assert.equal(await dui(`${deferralBox}.querySelector('input[type=checkbox]').checked`), false, 'off by default')
    assert.equal(await dui(`${deferralBox}.querySelector('input[type=number]').disabled`), true, 'its round field waits for the box')
    assert.equal(await dui(`Boolean(${deferralBox}.querySelector('input[type=number]').closest('label'))`), false, 'the round field is not part of the checkbox label')
    await dui(`window.copilotDesktopSettings.updatePreferences({ meetingMaxRounds: 2, minorFindingDeferral: true, minorFindingDeferralRounds: 2 })`)
    await until('the deferral setting to persist', async () => {
      const config = await readDesktopConfig(configPath)
      return config.minorFindingDeferral === true && config.minorFindingDeferralRounds === 2 && config.meetingMaxRounds === 2
    })
    await until('the deferral setting to show', () => dui(`${deferralBox}.querySelector('input[type=checkbox]').checked && ${deferralBox}.querySelector('input[type=number]').value === '2' && !${deferralBox}.querySelector('input[type=number]').disabled`))
    deferralSettings.close()
    const FOLLOW_UP = 'Follow-up: rename `version` — cosmetic, no behaviour change (deferred at round 3)'
    const deferralMeeting = async (topic, votes) => {
      await writeFile(behaviorFile, JSON.stringify({ mode: 'review', reply: 'Stub review: only naming left.', votes }))
      const deferralHost = await client('claude-code', reviewTab.id)
      const opened = await deferralHost('meeting_start', { topic, post: 'Plan v1.', folder: repo, reviewers: true })
      const id = meetingIdOf(opened.text)
      assert.ok(id, opened.text)
      assert.match(await nextMessage(deferralHost, 60_000), /round 1 · replies/)
      await deferralHost('meeting_round', { post: 'Plan v2.' })
      const second = await nextMessage(deferralHost, 60_000)
      assert.match(second, /round 2 · replies/)
      assert.match(second, /Deferring minor findings is on: when only deferred minor points/, 'the host is told from review round 2')
      const proposed = await deferralHost('meeting_propose_close', { items: `- ship plan v2\n- ${FOLLOW_UP}` })
      assert.match(proposed.text, /Sent round 3/, 'the close vote right after the last allowed round goes out')
      return { id, host: deferralHost }
    }
    const objected = await deferralMeeting('deferral objection', [`OBJECT\n- Blocking: the logout race is still open\n${FOLLOW_UP}`])
    const objection = await nextMessage(objected.host, 60_000)
    assert.match(objection, /Not everyone agreed to close/, 'an objection keeps the meeting open, follow-ups or not')
    assert.match((await objected.host('meeting_propose_close', { items: '- ship plan v2' })).text, /reached its limit of 2 rounds/, 'a second proposal past the limit pauses')
    await objected.host('meeting_end')
    await until('the objecting reviewers to clean up', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)
    const agreed = await deferralMeeting('deferral agreement', [`AGREE\n${FOLLOW_UP}`, `AGREE\n${FOLLOW_UP}`])
    const closing = await nextMessage(agreed.host, 60_000)
    assert.match(closing, /All 2 reviewers agreed/)
    // An outside host is pointed at the meeting tool rather than the file.
    assert.match(closing, /Follow-up lines the reviewers added to their votes are in (?:.*round-3.replies\.md|the result of meeting_show\(name: "replies", round: 3\))/)
    const transcript = (await agreed.host('meeting_show', { name: 'transcript' })).text
    assert.ok(transcript.includes(FOLLOW_UP), 'the follow-up is on the record')
    await until('the agreeing reviewers to clean up', async () => !(await getState()).tabs.some((tab) => tab.tempReviewer) && worktrees() === 1 && await leftovers() === 0, 30_000)

    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, meetings: [meetingA, meetingB, meetingC, meetingE, meetingF, meetingH, meetingI, meetingK, meetingJ, objected.id, agreed.id] }, null, 2))
    app.exit(0)
  }

  // A new Desktop process on the profile the first phase left: the workspace override off, its own list kept.
  async function runAfterRestart() {
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
    process.env.CODEX_HOME = join(directory, 'codex-home')
    const repo = join(directory, 'project')
    const { readDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const configPath = join(userData, 'desktop.json')
    const before = (await readDesktopConfig(configPath)).profiles[0]
    assert.equal(before.reviewerOverride, false)
    const ownList = before.inactiveReviewerEntries
    assert.equal(ownList?.length, 2)
    await writeFile(behaviorFile, JSON.stringify({ mode: 'review', reply: 'Stub review after restart.' }))

    const tagged = await (await import('./reviewer-test-host.mjs')).loadReviewerTestHost()
    await app.whenReady()
    let main
    for (let attempt = 0; attempt < 150 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window loaded after the restart')
    const ui = (code) => main.webContents.executeJavaScript(code)
    for (let i = 0; i < 150; i++) { if (await ui('typeof window.copilotDesktop?.getState === "function"').catch(() => false)) break; await delay(100) }
    const getState = () => ui('window.copilotDesktop.getState()')
    const until = async (what, probe, ms = 20_000) => {
      const end = Date.now() + ms
      for (;;) {
        const value = await probe()
        if (value) return value
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
        await delay(150)
      }
    }
    const mcpUrl = await until('the meeting tools', async () => (await getState())?.meetingToolsUrl)
    const client = async (name, tabId) => {
      const init = await mcpPost(tabId ? tagged(mcpUrl, tabId) : mcpUrl, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1.0' } } })
      let id = 2
      return async (tool, args = {}) => {
        const res = await mcpPost(mcpUrl, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: tool, arguments: args } }, init.sessionId)
        return { text: res.json.result.content.map((part) => part.text).join('\n'), isError: res.json.result.isError === true }
      }
    }
    const groupOf = async (meetingId) => (await getState()).tempReviewerGroups?.find((group) => group.meetingId === meetingId) ?? null
    const meetingIdOf = (text) => /Meeting ([0-9A-Z]{4}) is open/.exec(text)?.[1]
    const nextMessage = async (call, ms = 20_000) => until('a meeting message', async () => { const got = await call('meeting_next', { wait_seconds: 1 }); return /^Nothing yet/.test(got.text) ? null : got.text }, ms)

    // Settings after the restart: the override is off and collapsed, and turning it on brings back the same list.
    await ui('window.copilotDesktop.openSettings()')
    const settings = await until('Settings to open', () => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html')))
    const sui = (code) => settings.webContents.executeJavaScript(code)
    const own = '.settings-card .reviewer-settings-list'
    const overrideBox = `[...document.querySelectorAll('label.settings-row')].find(label => label.textContent.includes('Override the global reviewer list'))?.querySelector('input')`
    await until('the workspace settings to render', () => sui(`Boolean(${overrideBox})`))
    const limits = await sui('window.copilotDesktopSettings.get()')
    assert.deepEqual([limits.meetingSeatJoinMinutes, limits.meetingSeatDeliveryMinutes], [6, 5])
    assert.match(await sui("document.getElementById('meetingSeatJoinMinutesHelp').textContent"), /Effective 6 minutes/)
    assert.match(await sui("document.getElementById('meetingSeatDeliveryMinutesHelp').textContent"),
      /Effective 1500\.5 ms\. COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS overrides the saved value/)
    assert.deepEqual([limits.hiddenReviewerSlots, limits.reviewerListLimit, limits.meetingParticipantLimit], [14, 10, 9])
    assert.equal(await sui(`${overrideBox}.checked`), false, 'the override stays off after the restart')
    assert.equal(await sui(`Boolean(document.querySelector('${own}'))`), false, 'its editor stays collapsed')
    await sui(`${overrideBox}.click()`)
    await until('the kept list to show', () => sui(`document.querySelectorAll('${own} li').length === 2`))
    const shown = await sui(`[...document.querySelectorAll('${own} li')].map(li => [li.querySelectorAll('select')[0].value, li.querySelectorAll('select')[1].value])`)
    assert.deepEqual(shown, ownList.map((row) => [row.cli, row.model ?? '']), 'the same entries, order and models come back')
    const save = () => sui(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Save profile').click()`)
    await save()
    await until('the override to turn on with the same list', async () => {
      const profile = (await readDesktopConfig(configPath)).profiles[0]
      return profile.reviewerOverride === true && profile.inactiveReviewerEntries === undefined && JSON.stringify(profile.reviewerEntries) === JSON.stringify(ownList)
    })
    await until('profile save to finish', () => sui(`[...document.querySelectorAll('button')].some(button => button.textContent === 'Save profile' && !button.disabled)`))

    // An empty override is shown as such, and a meeting from this workspace starts no reviewers rather than the global ones.
    for (let index = 0; index < ownList.length; index++) await sui(`[...document.querySelector('${own} li').querySelectorAll('button')].find(button => button.textContent.trim() === 'Remove reviewer').click()`)
    await until('the empty override notice', () => sui(`document.querySelectorAll('${own} li').length === 0 && Boolean(document.querySelector('.reviewer-settings-empty')?.textContent.includes('No reviewers'))`))
    await save()
    await until('the empty override to persist', async () => {
      const profile = (await readDesktopConfig(configPath)).profiles[0]
      return profile.reviewerOverride === true && Array.isArray(profile.reviewerEntries) && profile.reviewerEntries.length === 0
    })
    settings.close()
    await ui("window.copilotDesktop.createTab('new', undefined, 'Review host', { cli: 'antigravity' })")
    const reviewTab = await until('running host', async () => (await getState()).tabs.find(tab => tab.title === 'Review host' && tab.status === 'running'))
    const host = await client('claude-code', reviewTab.id)
    const started = await until('the desktop to answer a start', async () => {
      const answer = await host('meeting_start', { topic: 'empty override', post: 'Plan E.', folder: repo, reviewers: true })
      return /The desktop is starting/.test(answer.text) ? null : answer
    }, 60_000)
    assert.equal(started.isError, true)
    assert.match(started.text, /overrides the global reviewer list with no reviewers/)
    assert.equal((await getState()).tabs.some(tab => tab.tempReviewer), false)
    await writeFile(join(out, 'result-restart.json'), JSON.stringify({ passed: true }, null, 2))
    app.exit(0)
  }
}
