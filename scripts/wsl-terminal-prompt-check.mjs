// After building, run node scripts/wsl-terminal-prompt-check.mjs Ubuntu copilot (or codex, claude, antigravity).
// Uses a disposable project and Linux home, two native CLI processes and a real terminal window.
// The baseline probe calls the shared delivery function separately to test the proposed recipient.
// It never enables or simulates success of the disabled terminal action.
// --expect-login separately checks refusal at Antigravity's sign-in menu. It cannot verify a paste.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const [name, cli, mode = '--check', workdir, temporary, port] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
const loginCheck = mode === '--expect-login' && cli === 'antigravity'
assert.ok(loginCheck || ['--baseline', '--check'].includes(mode))
assert.ok(['copilot', 'codex', 'claude', 'antigravity'].includes(cli))
const distro = (await listWslDistributions()).find(d => d.name === name)
assert.ok(distro, 'Pass the name of an installed distribution.')
const key = 'local-terminal-check-0123456789abcdef'

// Runs in Linux. The stand-in listens only on loopback. Even an unintended submission must not reach a model.
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, cli, key, path, mode] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-termquote-') : path
  if (!/^\/tmp\/desktop-termquote-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid test folder')
  const root = base + '/project'
  if (action === 'cleanup') return fs.rmSync(base, { recursive: true, maxRetries: 10, retryDelay: 300 })
  if (action === 'create') try {
    fs.mkdirSync(root)
    execFileSync('git', ['init', '-q'], { cwd: root, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
    const bin = base + '/.local/bin'
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    const command = cli === 'antigravity' ? 'agy' : cli
    const program = execFileSync('sh', ['-c', 'command -v "$1"', 'test', command], { encoding: 'utf8' }).trim()
    if (!program.startsWith('/') || program.startsWith('/mnt/')) throw Error('Install native Linux ' + command)
    fs.symlinkSync(program, bin + '/' + command)
    fs.mkdirSync(base + '/copilot-home')
    fs.writeFileSync(base + '/copilot-home/config.json', JSON.stringify({ trustedFolders: [root] }))
    if (cli === 'antigravity' && mode !== '--expect-login') {
      fs.mkdirSync(base + '/.gemini/antigravity-cli', { recursive: true })
      fs.writeFileSync(base + '/.gemini/antigravity-cli/settings.json', JSON.stringify({
        modelProvider: 'gemini', trustedWorkspaces: [root],
      }))
    }
    if (cli === 'claude') fs.writeFileSync(base + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', autoUpdates: false,
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: { [root]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
    return process.stdout.write(base)
  } catch (error) { fs.rmSync(base, { recursive: true }); throw error }
  if (action === 'model') {
    process.stdin.resume().on('end', () => process.exit())
    const server = require('node:http').createServer((request, response) => {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk)).on('end', () => {
        if (Buffer.concat(chunks).toString().includes('QUOTE_CHECK')) fs.writeFileSync(base + '/sent', 'unexpected submission')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'check-model', object: 'model', owned_by: 'local' }] }))
      })
    })
    return void server.listen(0, '127.0.0.1', () => {
      if (cli === 'codex') {
        fs.mkdirSync(base + '/.codex')
        fs.writeFileSync(base + '/.codex/config.toml', 'model = "gpt-5-codex"\nmodel_provider = "check"\ncheck_for_update_on_startup = false\n'
          + '[model_providers.check]\nname = "Check"\nbase_url = "http://127.0.0.1:' + server.address().port + '/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n'
          + '[projects."' + root + '"]\ntrust_level = "trusted"\n')
      }
      process.stdout.write('PORT ' + server.address().port + '\n')
    })
  }
  if (action === 'sent') return process.stdout.write(String(fs.existsSync(base + '/sent')))
  throw Error('Unknown fixture action')
}

function launch(action, path = '') {
  return wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, cli, key, path, mode])
}
function linux(action, path) {
  const { file, args, cwd, env } = launch(action, path)
  return execFileSync(file, args, { cwd, env, encoding: 'utf8', timeout: 30000, windowsHide: true })
}
async function until(check, label, timeout = 30000) {
  for (const end = Date.now() + timeout; Date.now() < end; await delay(200)) {
    const value = await check()
    if (value) return value
  }
  throw Error('Timed out waiting for ' + label)
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-terminal-prompt/' + cli + '-' + Date.now() + '-' + process.pid)
  await mkdir(directory, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const base = linux('create')
  let model
  try {
    const command = launch('model', base)
    model = spawn(command.file, command.args, { cwd: command.cwd, env: command.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    let output = ''
    model.stdout.on('data', chunk => { output += chunk })
    const listening = await until(() => /PORT (\d+)/.exec(output)?.[1], 'loopback server', 15000)
    const child = spawn(electron, [fileURLToPath(import.meta.url), name, cli, mode, directory, base, listening],
      { env, stdio: 'inherit', windowsHide: true, timeout: 210000 })
    assert.equal((await once(child, 'exit'))[0], 0, 'Electron check failed, see ' + directory)
    assert.equal(linux('sent', base), 'false', 'terminal data never reached the model')
    console.log('PASS', name, cli, mode)
  } finally {
    if (model && model.exitCode === null && model.signalCode === null) {
      model.stdin.end()
      const timer = setTimeout(() => model.kill(), 5000)
      try { await once(model, 'exit') } finally { clearTimeout(timer) }
    }
    linux('cleanup', base)
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.match(temporary, /^\/tmp\/desktop-termquote-\w{6}$/)
  assert.match(port, /^\d+$/)
  const root = temporary + '/project'
  const endpoint = 'http://127.0.0.1:' + port
  const variables = ['HOME=' + temporary, 'COPILOT_HOME=' + temporary + '/copilot-home', 'COPILOT_DISABLE_KEYTAR=1',
    'COPILOT_AUTO_UPDATE=false', 'COPILOT_PROVIDER_TYPE=openai', 'COPILOT_PROVIDER_BASE_URL=' + endpoint + '/v1',
    'COPILOT_MODEL=check-model', 'COPILOT_OFFLINE=true', 'OPENAI_API_KEY=' + key, 'ANTHROPIC_BASE_URL=' + endpoint,
    'ANTHROPIC_API_KEY=' + key, 'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1']
  if (cli === 'antigravity' && !loginCheck) variables.push('GEMINI_API_KEY=' + key, 'GOOGLE_GEMINI_BASE_URL=' + endpoint)
  // Only the environment changes. Keep Desktop's real distro, workdir, CLI, PTY and session routing.
  const { registerHooks } = await import('node:module')
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const isolated = 'data:text/javascript,' + encodeURIComponent(`
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      actual.args.splice(index + 1, 0, '/usr/bin/env', ...${JSON.stringify(variables)})
      return actual
    }`)
  registerHooks({ resolve: (specifier, context, nextResolve) => specifier === './wsl-process.js'
    ? { shortCircuit: true, url: isolated } : nextResolve(specifier, context) })
  const data = join(workdir, 'userdata')
  await mkdir(data, { recursive: true })
  app.setPath('userData', data)
  app.setPath('documents', workdir)
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.COPILOT_DESKTOP_MEETING_MCP_PORT = '0'
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  for (const key of ['APPDATA', 'ProgramFiles', 'ProgramW6432']) process.env[key] = workdir
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  const profile = { ...createWorkspaceProfile({ ...distro, root }, 'default', 'new'), manualSessionStart: true }
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  let win, diagnostic = () => '', confirm, questions = 0
  dialog.showErrorBox = (title, detail) => { console.error(title, detail); app.exit(1) }
  dialog.showMessageBox = async (owner, options) => {
    const asked = options ?? owner
    assert.equal(asked.title, 'Add to session prompt', 'Unexpected dialog ' + asked.message)
    assert.equal(asked.defaultId, 0)
    assert.equal(asked.cancelId, 0)
    questions++
    return { response: await confirm(owner, asked) }
  }
  const ui = (code, window = win) => window.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const state = () => ipc('getState')
  const id = profile.id
  const action = request => ipc('toolsAction', id, request)
  const createSession = async title => {
    await ipc('createTab', 'new', id, title, { cli, worktree: false })
    return until(async () => (await state()).tabs.find(t => t.title === title && t.status === 'running'), title + ' session', 60000)
  }
  const add = '[...document.querySelectorAll(".tool-terminal-panel button")].find(b => b.innerText === "Add to prompt")'
  const windowFor = toolId => until(async () => {
    for (const candidate of BrowserWindow.getAllWindows()) {
      if (candidate === win || candidate.isDestroyed() || candidate.webContents.isLoading()) continue
      const info = await ui('window.copilotDesktop?.toolWindowState?.()', candidate).catch(() => null)
      if (info?.tab.id === toolId) return candidate
    }
  }, 'terminal in its own window')
  const run = async () => {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1400, 940)
    await until(() => ui('!!document.querySelector(".workspace-new-session:enabled")'), 'workspace')
    const { managedTabs } = await import('../dist/src/main/main-state.js')
    const { wslLaunchIds } = await import('../dist/src/main/wsl-session.js')
    const { linuxPromptAvailable } = await import('../dist/src/main/main-attachments.js')
    const { deliverPromptToSession } = await import('../dist/src/main/main-tool-windows.js')
    const { taskPasteSequence } = await import('../dist/src/main/session-task.js')
    if (cli === 'antigravity' && !loginCheck) {
      // Complete the theme picker in a separate session, only in the disposable home.
      // Leave data sharing off. Stop on unfamiliar screens without answering other questions.
      const setup = await createSession('Setup')
      const view = () => managedTabs.get(setup.id).session.currentScreenRows?.join('\n') ?? ''
      const press = text => ipc('writeTab', setup.id, text)
      await until(() => view().includes('Choose your color scheme:') && view().includes('[Next]'), 'first-run theme')
      await press('\r')
      const off = () => view().includes('[ ] Yes, I agree to help improve')
      await until(() => off() && view().includes('[Done]'), 'data sharing off')
      await press('\x1b[B')
      await until(() => off() && />\s+Previous/.test(view()), 'setup controls')
      await press('\x1b[C')
      await until(() => off() && />\s+Done/.test(view()), 'Done without data sharing')
      await press('\r')
      await until(() => view().includes('Gemini API key') && view().includes('? for shortcuts'), 'local provider')
      await ipc('closeTab', setup.id)
    }
    const first = await createSession('Owner')
    const session = managedTabs.get(first.id).session
    const launchId = wslLaunchIds.get(session)
    assert.ok(launchId)
    const screen = s => s.screen?.currentRows()?.join('\n') ?? ''
    const rows = s => screen(s).split('\n').map(row => row.trimEnd()).filter(Boolean).join('\n')
    diagnostic = () => JSON.stringify({ activity: session.screenActivity, bracketedPaste: session.bracketedPaste,
      composer: session.composer?.state, screen: rows(session).slice(-1000) })
    const ready = async (target, s) => {
      await until(async () => {
        if (cli === 'antigravity' && /Select login method/i.test(screen(s))) {
          assert.ok(loginCheck, 'Antigravity requires sign-in. No real prompt available.')
          return true
        }
        if (loginCheck) return false
        if (cli === 'claude' && /esc to decline/i.test(screen(s)) && s.composer?.state !== 'empty') {
          await ipc('writeTab', target.id, '\x1b')
          await delay(1000)
        }
        return s.composer?.state === 'empty' && linuxPromptAvailable(target.id, s)
      }, 'idle ' + target.title, 42000)
      await delay(800)
    }
    await ready(first, session)
    console.log(loginCheck ? 'Sign-in menu' : 'Ready', first.title, cli, first.cliVersion, 'bound', !!session.lastSessionId, 'composer', session.composer?.state)
    const terminal = await ipc('toolTerminal', id, { action: 'create', kind: 'wsl' })
    const shared = await ipc('toolTerminal', id, { action: 'create', kind: 'wsl' })
    await action({ type: 'promote', id: shared.id })
    const open = async tab => {
      await action({ type: 'select', id: tab.id })
      const panel = 'document.querySelector(\'.workspace-tools:not([hidden]) [title="Open in new window"]\')'
      const selected = `document.querySelector('.tool-tab.active [data-tab-id="${tab.id}"]')`
      await until(() => ui(selected + ' && ' + panel + ' && ' + add + '?.disabled'), 'disabled docked WSL terminal action')
      await ui(panel + '.click()')
      return windowFor(tab.id)
    }
    const tw = await open(terminal)
    const tool = code => ui(code, tw)
    const info = () => tool('window.copilotDesktop.toolWindowState()')
    const before = await info()
    assert.equal(before.tab.ownerId, first.browserProfileId)
    assert.ok(before.tab.ownerId)
    await until(() => tool('!!document.querySelector(".tool-terminal-panel .xterm")'), 'terminal display')
    const pane = request => tool('window.copilotDesktop.toolTerminal(' + JSON.stringify(id) + ', ' + JSON.stringify(request) + ')')
    const input = 'i=1; while [ "$i" -le 85 ]; do echo QUOTE_CHECK_ROW_$i; i=$((i+1)); done; printf "\\033[8mQUOTE_CHECK_CONCEALED\\033[0m\\nQUOTE_CHECK_VISIBLE\\n"\r'
    await pane({ action: 'write', id: terminal.id, text: input })
    await until(() => tool('document.querySelector(".tool-window .xterm-rows")?.innerText.includes("QUOTE_CHECK_ROW_85")'), 'synthetic output')
    await delay(600)
    const sw = await open(shared)
    const sharedInfo = () => ui('window.copilotDesktop.toolWindowState()', sw)
    assert.equal((await sharedInfo()).tab.ownerId, undefined)
    assert.equal((await sharedInfo()).promptTarget, null)
    const second = await createSession('Other')
    const other = managedTabs.get(second.id).session
    await ready(second, other)
    assert.equal((await state()).activeTabId, second.id)
    assert.equal((await info()).ownerTitle, first.title)
    const writes = []
    const observe = (target, s) => {
      const original = s.write
      s.write = function (data, source) {
        if (!['\x1b[I', '\x1b[O'].includes(data)) writes.push([target.id, data])
        return original.call(this, data, source)
      }
    }
    observe(first, session)
    observe(second, other)
    const discard = async s => {
      const erase = async keys => {
        const start = writes.length
        await ipc('writeTab', first.id, keys)
        assert.deepEqual(writes.splice(start), [[first.id, keys]], 'explicit test input only')
      }
      await erase('\x03')
      if (cli === 'antigravity') {
        // Ctrl+C leaves the draft in place. Erase a single paste chip or the short literal quote.
        await delay(500)
        if (screen(s).includes('[Pasted text')) await erase('\x7f')
        else if (screen(s).includes('QUOTE_CHECK')) await erase('\x7f'.repeat(writes.at(-1)[1].length - 12))
      }
      await ready(first, s)
    }
    const request = { tabId: first.id, text: 'QUOTE_CHECK_TERMINAL' }
    const insert = message => tool('window.copilotDesktop.insertToolPrompt(' + JSON.stringify(message) + ')')
    const preview = async () => {
      await tool(add + '.click()')
      return until(() => tool('document.querySelector(".terminal-quote[open] pre")?.textContent'), 'full preview', 5000)
    }
    const proceed = () => tool('document.querySelector(".terminal-quote .primary-button").click()')
    const cancelPreview = () => tool('document.querySelector(".terminal-quote button").click()')
    let selectSplit
    if (mode === '--baseline') {
      assert.equal(before.promptTarget, null)
      assert.equal(await tool(add + '?.disabled'), true)
      assert.equal((await insert(request)).result, 'refused')
      assert.equal(questions, 0)
      console.log('Baseline: owned WSL terminal disabled docked and detached, direct IPC refused. Shared has no owner or target.')
      // Proxy only. Terminal IPC stays disabled. Exercise the unchanged confirmation/acknowledgment and write path.
      const excerpt = Array.from({ length: 80 }, (_, i) => 'QUOTE_CHECK_' + i).join('\n')
      const paste = taskPasteSequence(excerpt)
      const live = () => managedTabs.get(first.id)?.session === session && wslLaunchIds.get(session) === launchId
      const proxy = () => deliverPromptToSession(tw, id, first.id, paste, live, write => {
        assert.ok(linuxPromptAvailable(first.id, session))
        write()
        return null
      }, () => ready(first, session))
      confirm = (owner, options) => {
        assert.equal(owner, tw)
        assert.ok(options.message.includes(first.title))
        return 0
      }
      assert.equal((await proxy()).result, 'cancelled')
      assert.deepEqual(writes, [])
      confirm = () => 1
      assert.deepEqual(await proxy(), { result: 'pasted' })
      await delay(1300)
      assert.deepEqual(writes, [[first.id, paste]])
      assert.equal((await state()).activeTabId, first.id)
      console.log('Named proxy: cancel wrote nothing, accept wrote one bracketed paste to Owner, no Enter. Screen:', rows(session).slice(-440))
      await discard(session)
    } else {
      assert.equal(before.promptTarget?.id, first.id)
      assert.ok(before.promptTarget.terminalRecipient)
      request.terminal = { recipient: before.promptTarget.terminalRecipient, excerpt: 'selection' }
      assert.equal((await info()).promptTarget.terminalRecipient, request.terminal.recipient)
      assert.equal((await insert({ ...request, tabId: second.id })).result, 'refused')
      if (loginCheck) {
        assert.equal((await insert(request)).result, 'refused')
        await preview()
        await proceed()
        await until(() => tool('document.querySelector(".operation-error, [role=alert]")?.innerText.includes("Linux prompt")'), 'refusal at login')
        assert.equal(questions, 0)
        assert.deepEqual(writes, [])
        assert.equal((await state()).activeTabId, second.id)
        console.log('Sign-in menu refused before confirmation. No paste or Enter.')
        return app.quit()
      }
      const recent = await preview()
      assert.match(recent, /Recent output from the main pane, up to 80 rows/)
      assert.ok(!recent.includes('QUOTE_CHECK_ROW_1\n') && recent.includes('QUOTE_CHECK_ROW_85'))
      assert.ok(recent.includes('QUOTE_CHECK_CONCEALED') && recent.includes('QUOTE_CHECK_VISIBLE'))
      await delay(400)
      await writeFile(join(workdir, 'preview.png'), (await tw.webContents.capturePage()).toPNG())
      await cancelPreview()
      assert.equal(questions, 0)
      confirm = (owner, options) => {
        assert.equal(owner, tw)
        assert.ok(options.message.includes(first.title))
        assert.ok(options.detail.includes('WSL · ' + name))
        assert.equal(options.detail.includes('cannot verify'), !session.lastSessionId)
        return 0
      }
      assert.equal(await preview(), recent)
      await proceed()
      await until(() => questions === 1, 'native Cancel')
      assert.deepEqual(writes, [])
      confirm = () => 1
      assert.equal(await preview(), recent)
      await proceed()
      await until(() => writes.length, 'confirmed recent output', 7000)
      await delay(1300)
      assert.deepEqual(writes, [[first.id, taskPasteSequence(recent)]])
      assert.equal((await state()).activeTabId, first.id)
      console.log('Confirmed exact recent output, including concealed text. Screen:', rows(session).slice(-390))
      await discard(session)
      await delay(2200)
      // Use the mounted xterm, as in the MyTerminal parity check, without adding an app test hook.
      const select = (marker, channel) => tool(`(() => {
        const el = document.querySelector('.terminal-toolbar')
        let fiber = el[Object.keys(el).find(k => k.startsWith('__reactFiber'))]
        while (fiber && !fiber.memoizedProps?.host?.getTerminal) fiber = fiber.return
        const term = fiber.memoizedProps.host.getTerminal(${JSON.stringify(channel)}), marker = ${JSON.stringify(marker)}
        if (!marker) { term.clearSelection(); return }
        for (let i = term.buffer.active.length - 1; i >= 0; i--) {
          const line = term.buffer.active.getLine(i).translateToString(true)
          if (line === marker) {
            term.select(0, i, marker.length)
            if (term.getSelection() !== marker) throw Error('Selection did not match the marker')
            return
          }
        }
        throw Error('Marker missing from the terminal')
      })()`)
      await select('QUOTE_CHECK_VISIBLE')
      const selection = await preview()
      assert.match(selection, /Main pane selection/)
      assert.ok(selection.includes('QUOTE_CHECK_VISIBLE') && !selection.includes('QUOTE_CHECK_CONCEALED'))
      await proceed()
      await until(() => writes.length === 2, 'confirmed selection', 7000)
      await delay(1000)
      assert.deepEqual(writes[1], [first.id, taskPasteSequence(selection)])
      assert.equal(writes.length, 2, 'one paste each and no Enter')
      console.log('Selection only. Both pastes reached the owner without Enter.')
      await discard(session)
      const split = await pane({ action: 'split', id: terminal.id })
      await until(() => tool('document.querySelectorAll(".tool-terminal-panel .xterm").length === 2'), 'split pane')
      await pane({ action: 'write', id: split.id, text: 'printf "QUOTE_CHECK_SPLIT\\n"\r' })
      await until(() => tool('[...document.querySelectorAll(".xterm-rows")].some(el => el.innerText.includes("QUOTE_CHECK_SPLIT"))'), 'split output')
      selectSplit = () => select('QUOTE_CHECK_SPLIT', split.id)
      await select('QUOTE_CHECK_VISIBLE')
      await selectSplit()
      await tool(add + '.click()')
      await until(() => tool('document.querySelector(".tool-terminal-error")?.innerText.includes("only one pane")'), 'ambiguous selection refused')
      assert.equal(questions, 3)
      // The notice resizes the panes, which can clear xterm's selection. Make a fresh selection.
      await tool('document.querySelector(".tool-terminal-error button").click()')
      await delay(500)
      await select('')
      await selectSplit()
      const splitQuote = await preview()
      assert.match(splitQuote, /Split pane selection/)
      assert.ok(splitQuote.includes('QUOTE_CHECK_SPLIT') && !splitQuote.includes('QUOTE_CHECK_VISIBLE'))
    }
    await ipc('restartTab', first.id)
    const next = await until(() => {
      const candidate = managedTabs.get(first.id)?.session
      return candidate && wslLaunchIds.get(candidate) && wslLaunchIds.get(candidate) !== launchId && candidate
    }, 'replacement launch')
    await ready(first, next)
    const fresh = await info()
    assert.equal(fresh.tab.ownerId, before.tab.ownerId)
    assert.equal(fresh.ownerTitle, before.ownerTitle)
    assert.equal((await insert(request)).result, 'refused')
    if (mode === '--check') {
      assert.ok(fresh.promptTarget.terminalRecipient)
      assert.notEqual(fresh.promptTarget.terminalRecipient, request.terminal.recipient)
      assert.equal(await tool('document.querySelector(".terminal-quote .primary-button")?.disabled'), true)
      observe(first, next)
      await cancelPreview()
      await selectSplit()
      const after = await preview()
      assert.match(after, /Split pane selection/)
      assert.ok(after.includes('QUOTE_CHECK_SPLIT') && !after.includes('QUOTE_CHECK_VISIBLE'))
      await proceed()
      await until(() => writes.length === 3, 'fresh confirmation after restart', 7000)
      await delay(1000)
      assert.equal(writes.length, 3)
      assert.deepEqual(writes[2], [first.id, taskPasteSequence(after)])
      console.log('Two selected panes refused. Split selection reached the new launch after fresh confirmation.')
      await discard(next)
    }
    console.log('Restart: same owner and title, new launch, stale request refused.')
    await ipc('closeTab', first.id)
    await until(() => tw.isDestroyed(), 'closing the owner closes its terminal window')
    assert.equal((await sharedInfo()).promptTarget, null)
    assert.equal(managedTabs.get(second.id)?.session, other)
    assert.equal(writes.length, mode === '--check' ? 3 : 1)
    assert.equal(questions, writes.length + 1, 'one confirmation per paste plus Cancel')
    assert.ok(writes.every(([target, data]) => target === first.id && !data.includes('\r')))
    console.log('Close: owned window gone, shared window still untargeted, Other unchanged.')
    app.quit()
  }
  run().catch(async error => {
    console.error(error, diagnostic())
    for (const w of BrowserWindow.getAllWindows()) {
      const notice = await ui('document.querySelector(".tool-window [role=alert], .operation-error")?.innerText', w).catch(() => null)
      if (notice) console.error(notice)
    }
    for (const window of BrowserWindow.getAllWindows()) {
      await writeFile(join(workdir, 'failed-' + window.id + '.png'), (await window.webContents.capturePage()).toPNG()).catch(() => {})
    }
    app.exit(1)
  })
}
