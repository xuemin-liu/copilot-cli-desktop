// Opt in with a registered distribution name: node scripts/wsl-side-chat-check.mjs Ubuntu
// Runs the built app against real WSL and the Linux Copilot CLI found there, with a disposable Linux home and project and
// a local mock model inside the distribution. It proves that a WSL session forks into a side chat in the same folder or
// linked worktree, that both keep separate histories, that the side chat only ever offers its model the read and search
// tools (first start, restart and after an app restart), and that either side can be closed.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const [name, phase, workdir, temporary, port] = process.argv.slice(2)
const distro = (await listWslDistributions()).find(d => d.name === name)
if (!distro) throw new Error('Pass the name of a registered WSL distribution.')

/** Runs in Linux Node. */
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, path, extra] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-wslside-') : path
  if (!/^\/tmp\/desktop-wslside-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid test directory.')
  const root = base + '/repo', feature = base + '/repo.worktrees/feature', store = base + '/copilot-home/session-state'
  const running = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
    try {
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      if (cwd !== base && !cwd.startsWith(base + '/')) return []
      return [{ pid, cwd, args: fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean) }]
    } catch { return [] }
  })
  if (action === 'create') try {
    const identity = { GIT_AUTHOR_NAME: 'Check', GIT_AUTHOR_EMAIL: 'check@example.invalid', GIT_COMMITTER_NAME: 'Check', GIT_COMMITTER_EMAIL: 'check@example.invalid' }
    const git = (...args) => execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', ...identity } })
    fs.mkdirSync(root)
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(root + '/a.txt', 'one\n')
    git('add', '.')
    git('commit', '-q', '-m', 'init')
    fs.mkdirSync(base + '/repo.worktrees')
    git('worktree', 'add', '-q', feature, '-b', 'feature')
    fs.mkdirSync(base + '/copilot-home')
    // Trusts only this new disposable fixture.
    fs.writeFileSync(base + '/copilot-home/config.json', JSON.stringify({ trustedFolders: [root, feature] }))
    const bin = base + '/.local/bin'
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    const cli = path || execFileSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).trim()
    if (!cli.startsWith('/')) throw Error('Pass an absolute Linux Copilot CLI path')
    fs.symlinkSync(cli, bin + '/copilot')
    return process.stdout.write(base)
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true })
    throw error
  }
  if (action === 'model') {
    // Ends with its parent: the pipe closes. Notes only what this check asks about, for each request of a model turn.
    process.stdin.resume().on('end', () => process.exit())
    const server = require('node:http').createServer((request, response) => {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk)).on('end', () => {
        let body = {}
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* a probe */ }
        if (body.messages) fs.appendFileSync(base + '/requests.jsonl', JSON.stringify({ tools: (body.tools ?? []).map(tool => tool.function?.name ?? tool.name), text: JSON.stringify(body.messages) }) + '\n')
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        const common = { id: 'r', created: 1, model: 'check-model' }
        if (body.stream) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' })
          for (const [delta, finish] of [[{ role: 'assistant', content: 'Understood.' }, null], [{}, 'stop']]) {
            response.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage } : {}) }) + '\n\n')
          }
          return void response.end('data: [DONE]\n\n')
        }
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(request.method === 'GET' ? { object: 'list', data: [{ id: 'check-model', object: 'model', owned_by: 'local' }] }
          : { ...common, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Understood.' }, finish_reason: 'stop' }], usage }))
      })
    })
    return void server.listen(0, '127.0.0.1', () => process.stdout.write('PORT ' + server.address().port + '\n'))
  }
  const read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
  if (action === 'look') return process.stdout.write(JSON.stringify({ processes: running(), sessions: fs.existsSync(store) ? fs.readdirSync(store) : [],
    requests: read(base + '/requests.jsonl').split('\n').filter(Boolean).map(line => JSON.parse(line)) }))
  if (action === 'log' && /^[0-9a-f-]{36}$/.test(extra)) return process.stdout.write(read(store + '/' + extra + '/events.jsonl'))
  if (action === 'cleanup') {
    for (const entry of running()) try { process.kill(Number(entry.pid), 'SIGKILL') } catch { /* already gone */ }
    return fs.rmSync(base, { recursive: true, force: true })
  }
  throw Error('Unknown action ' + action)
}
function launchLinux(action, path = '', extra = '') {
  return wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, ...[path, extra].filter(Boolean)])
}
function linux(...args) {
  const launch = launchLinux(...args)
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
}
async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(300)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

if (!process.versions.electron) {
  // Both distributions may be checked at the same time.
  const directory = resolve('test-results/wsl-side-chat/run-' + Date.now() + '-' + process.pid)
  await mkdir(directory, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const base = linux('create', process.env.WSL_CHECK_COPILOT ?? '')
  const launch = launchLinux('model', base)
  const model = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  try {
    let printed = ''
    model.stdout.on('data', chunk => { printed += chunk })
    const listening = await until(() => /PORT (\d+)/.exec(printed)?.[1], 'the mock model', 15_000)
    for (const step of ['open', 'restore']) {
      const child = spawn(electron, [fileURLToPath(import.meta.url), name, step, directory, base, listening], { env, stdio: 'inherit', windowsHide: true })
      const timer = setTimeout(() => { console.error('Timed out waiting for phase ' + step); child.kill() }, 240_000)
      try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0, 'phase ' + step) }
      finally { clearTimeout(timer) }
      await until(() => JSON.parse(linux('look', base)).processes.length === 0, 'Linux sessions and helpers to stop')
    }
    console.log('PASS: WSL side chats in ' + name + ' (workspace and linked worktree, separate histories, read and search tools only, restart, app restart, closing either side)')
  } finally {
    model.stdin.end()
    linux('cleanup', base)
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.match(temporary, /^\/tmp\/desktop-wslside-\w{6}$/)
  assert.match(port, /^\d+$/)
  // Run the real CLI with a disposable Linux home and the mock model. Insert /usr/bin/env after --exec in this test
  // process only. The production executable, argv and folder are kept.
  const { registerHooks } = await import('node:module')
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const variables = ['HOME=' + temporary, 'COPILOT_HOME=' + temporary + '/copilot-home', 'COPILOT_DISABLE_KEYTAR=1', 'COPILOT_AUTO_UPDATE=false',
    'COPILOT_PROVIDER_TYPE=openai', 'COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:' + port + '/v1', 'COPILOT_MODEL=check-model', 'OPENAI_API_KEY=local-check-only', 'COPILOT_OFFLINE=true']
  const isolatedUrl = 'data:text/javascript,' + encodeURIComponent(`
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      actual.args.splice(index + 1, 0, '/usr/bin/env', ...${JSON.stringify(variables)})
      return actual
    }`)
  registerHooks({ resolve: (specifier, context, nextResolve) => specifier === './wsl-process.js' ? { shortCircuit: true, url: isolatedUrl } : nextResolve(specifier, context) })
  const data = join(workdir, 'userdata')
  await mkdir(data, { recursive: true })
  app.setPath('userData', data)
  app.setPath('documents', workdir)
  // A Windows host with no Copilot of its own. The distribution and its native tools are the real ones.
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  for (const key of ['APPDATA', 'ProgramFiles', 'ProgramW6432']) process.env[key] = workdir
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const root = temporary + '/repo', feature = temporary + '/repo.worktrees/feature'
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  // Full access for the workspace's own sessions, so a side chat that inherited it would show.
  if (phase === 'open') await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    profiles: [{ ...createWorkspaceProfile({ ...distro, root }, 'full-access', 'new'), manualSessionStart: true }],
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  dialog.showMessageBox = async (owner, options) => {
    const asked = options ?? owner
    console.error('Unexpected dialog: ' + JSON.stringify({ title: asked.title, message: asked.message, detail: asked.detail, buttons: asked.buttons }))
    return { response: asked.cancelId ?? 0, checkboxChecked: false }
  }
  let win
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    await until(() => ui('Boolean(' + select(selector) + ')'), selector)
    await ui(select(selector) + '.click()')
  }
  const capture = async file => writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG())
  const look = () => JSON.parse(linux('look', temporary))
  const log = id => linux('log', temporary, id)
  const state = () => ipc('getState')
  const tabOf = async id => (await state()).tabs.find(tab => tab.id === id)
  const runs = id => until(async () => { const tab = await tabOf(id); return tab?.status === 'running' ? tab : null }, 'session ' + id + ' to run', 90_000)
  const processOf = id => look().processes.find(p => p.args.some(arg => arg.endsWith('=' + id)))

  /** Types a prompt and waits until the conversation has stored it and its answer. Returns what the model was sent. */
  async function say(tab, text) {
    const ready = Date.now() + 60_000
    let stored = ''
    // The CLI takes a moment to draw its prompt, and drops what is typed before.
    while (!stored.includes(text) && Date.now() < ready) {
      await delay(2500)
      await ipc('writeTab', tab.id, text)
      await delay(700)
      await ipc('writeTab', tab.id, '\r')
      for (let i = 0; i < 10 && !stored.includes(text); i++) { await delay(500); stored = log(tab.lastSessionId) }
    }
    assert.ok(stored.includes(text), 'the prompt reached ' + tab.title)
    return until(() => {
      const after = log(tab.lastSessionId).split('\n').filter(Boolean).map(line => JSON.parse(line))
      const asked = after.findLastIndex(record => record.type === 'user.message' && JSON.stringify(record).includes(text))
      if (!after.slice(asked).some(record => record.type === 'assistant.message')) return null
      return look().requests.findLast(request => request.text.includes(text) && request.tools.length > 0) ?? null
    }, 'the answer to ' + text, 45_000)
  }
  const READ_ONLY = ['ask_user', 'glob', 'grep', 'view']
  async function restricted(side, folder, text, history) {
    const sent = await say(side, text)
    assert.deepEqual([...new Set(sent.tools)].filter(tool => !READ_ONLY.includes(tool)), [], 'only read and search tools are offered')
    assert.ok(sent.tools.includes('view'))
    for (const earlier of history) assert.ok(sent.text.includes(earlier), 'the side chat knows ' + earlier)
    const cli = processOf(side.lastSessionId)
    assert.ok(cli, 'the side chat has a Linux process')
    assert.equal(cli.cwd, folder)
    assert.ok(cli.args.includes('--available-tools=view,glob,grep,ask_user') && cli.args.includes('--resume=' + side.lastSessionId))
    assert.ok(!cli.args.some(arg => /allow-all|yolo|autopilot/.test(arg)), cli.args.join(' '))
    console.log('Verified: side chat ' + side.id + ' runs in ' + cli.cwd + ' and offers ' + JSON.stringify([...new Set(sent.tools)].sort()))
  }

  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    const profile = await until(async () => (await state()).profiles.find(p => p.wsl?.root === root), 'WSL workspace')

    if (phase === 'open') {
      for (const folder of [root, feature]) {
        const place = folder === root ? 'workspace' : 'worktree'
        const marker = 'marker-' + place + '-42'
        if (folder === root) await ipc('createTab', 'new', profile.id, 'Main ' + place, {})
        else {
          await click('.workspace-new-session:enabled')
          await until(() => ui(`Boolean(${select('#new-session-start-in option[value=' + JSON.stringify('existing:' + feature) + ']')})`), 'the worktree in Start in', 60_000)
          await ui(`(() => { const e = ${select('#new-session-start-in')}
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, ${JSON.stringify('existing:' + feature)})
            e.dispatchEvent(new Event('change', { bubbles: true })) })()`)
          await click('.input-dialog-actions button[type=submit]:enabled')
        }
        const created = await until(async () => (await state()).tabs.find(t => !t.sideChat && (t.wslWorktree?.path ?? root) === folder), 'the main tab', 90_000)
        const main = await runs(created.id)
        assert.equal(main.canFork, true, 'this Copilot CLI (' + main.cliVersion + ') can fork')
        const full = await say(main, marker)
        assert.ok(full.tools.some(tool => !READ_ONLY.includes(tool)), 'the main session keeps its other tools')

        // The button and the dialog a person uses.
        await ipc('activateTab', main.id)
        const before = look().sessions
        const source = log(main.lastSessionId)
        await click('.session-pane-visible .session-fork:enabled')
        await until(() => ui(select('#fork-source-id') + '?.value === ' + JSON.stringify(main.lastSessionId)), 'the source ID in the dialog')
        await capture(place + '-1-dialog')
        await click('.input-dialog-actions button[type=submit]:enabled')
        const opened = await until(async () => {
          const error = await ui('document.querySelector(".input-dialog [role=alert]")?.textContent ?? null')
          if (error) throw new Error('The fork failed: ' + error)
          return (await state()).tabs.find(t => t.sideParentTabId === main.id)
        }, 'the side chat', 90_000)
        const side = await runs(opened.id)
        assert.deepEqual([side.sideChat, side.canFork, side.wslWorktree?.path ?? root], [true, false, folder])
        assert.deepEqual(look().sessions.filter(id => !before.includes(id)), [side.lastSessionId], 'one new conversation and no staging folder')
        assert.ok(log(main.lastSessionId).startsWith(source), 'the source history only grows by its own messages')
        await restricted(side, folder, 'question-only-in-side-' + place, [marker])
        await capture(place + '-2-pair')
        await say(main, 'later-only-in-main-' + place)
        assert.ok(!log(main.lastSessionId).includes('question-only-in-side'), 'the main session does not see the side chat')
        assert.ok(!log(side.lastSessionId).includes('later-only-in-main'), 'the side chat does not see later messages')
        console.log('Verified: separate histories in the ' + place)

        await ipc('restartTab', side.id)
        const again = await runs(side.id)
        assert.equal(again.lastSessionId, side.lastSessionId)
        await restricted(again, folder, 'after-restart-' + place, [marker, 'question-only-in-side-' + place])

        // The main tab and its side chat share a checkout. Only the main conversation belongs in Git → Turns.
        const project = await ipc('gitOpen', profile.id)
        try {
          const repo = project.repos.find(r => r.folder === folder)
          assert.ok(repo, 'Git lists the ' + place)
          const { turns, warning } = await ipc('gitTurns', profile.id, repo.id)
          assert.equal(warning, undefined, 'opening a side chat must not interrupt main turn capture')
          // A slow prompt can receive the same text twice when say() retries.
          assert.ok(turns.some(turn => turn.label.includes(marker)), 'Git lists the main prompt')
          assert.ok(turns.every(turn => turn.sessionId === main.lastSessionId), 'side chat prompts stay out of Turns')
        } finally { await ipc('gitClose', profile.id) }
        if (folder === root) continue

        // Closing the side chat leaves the main session. Closing the main session leaves its next side chat.
        await ipc('closeTab', side.id)
        assert.equal((await tabOf(main.id)).status, 'running')
        await until(() => !processOf(side.lastSessionId), 'the closed side chat to end')
        assert.ok(processOf(main.lastSessionId), 'the main session keeps running')
        // A typed ID of a conversation from another folder is refused, and nothing opens.
        const elsewhere = (await state()).tabs.find(t => !t.sideChat && !t.wslWorktree)
        await assert.rejects(ipc('forkSideChat', main.id, elsewhere.lastSessionId, 'Wrong folder'), /Could not verify/)
        assert.equal((await state()).tabs.filter(t => t.sideParentTabId === main.id).length, 0)
        const next = (await ipc('forkSideChat', main.id, main.lastSessionId, 'Second')).tabs.find(t => t.sideParentTabId === main.id)
        await runs(next.id)
        await ipc('closeTab', main.id)
        await until(() => !processOf(main.lastSessionId), 'the closed main session to end')
        assert.equal((await tabOf(next.id)).status, 'running')
        assert.ok(processOf(next.lastSessionId), 'its side chat keeps running')
        console.log('Verified: either side closes without the other')
      }
      await capture('3-before-quit')
      app.quit()
      return
    }

    // After quitting and starting again: the pair is linked, everything is asleep, and a resumed side chat is restricted.
    const tabs = await until(async () => { const { tabs } = await state(); return tabs.length === 3 ? tabs : null }, 'the three saved tabs')
    assert.ok(tabs.every(tab => tab.status === 'dormant'), JSON.stringify(tabs.map(tab => tab.status)))
    const main = tabs.find(tab => !tab.sideChat)
    const pair = tabs.find(tab => tab.sideChat && !tab.wslWorktree), alone = tabs.find(tab => tab.sideChat && tab.wslWorktree)
    assert.equal(pair.sideParentTabId, main.id)
    assert.equal(alone.sideParentTabId, undefined)
    assert.deepEqual(look().processes, [], 'restoring starts nothing')
    for (const [tab, folder, history] of [[pair, root, ['marker-workspace-42', 'after-restart-workspace']], [alone, feature, ['marker-worktree-42']]]) {
      await ipc('activateTab', tab.id)
      await ipc('restartTab', tab.id)
      await restricted(await runs(tab.id), folder, 'after-app-restart-' + tab.id, history)
    }
    await capture('4-restored')
    const saved = JSON.parse(await readFile(join(data, 'desktop.json'), 'utf8'))
    assert.equal(saved.profiles.length, 1)
    app.quit()
  }
  void run().catch(async error => {
    console.error(error)
    try { console.error('Linux processes: ' + JSON.stringify(look().processes)) } catch { /* reported above */ }
    if (win) await capture('failure').catch(() => {})
    app.exit(1)
  })
}
