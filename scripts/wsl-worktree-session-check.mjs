// Opt in with a registered distribution name: node scripts/wsl-worktree-session-check.mjs Ubuntu
// Add --turns to run a real CLI edit using a Linux loopback model and check Git → Turns and deletion.
// Pass --fan-out as the second argument to exercise the sidebar and two new worktree tabs instead.
// Runs the built app against real WSL and the Linux Copilot CLI found there, with a disposable Linux home and project.
// It proves that a new session started in an existing Linux worktree is a tab of the same WSL workspace: the session,
// its files, its Git panel entry, its owned shell and its restored tab all use the worktree, and no workspace is added.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { stripVTControlCharacters } from 'node:util'
import { taskPasteSequence } from '../dist/src/main/session-task.js'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const [name, phase, workdir, temporary, port] = process.argv.slice(2)
const turns = process.versions.electron ? !!port : phase === '--turns'
const distro = (await listWslDistributions()).find(d => d.name === name)
if (!distro) throw new Error('Pass the name of a registered WSL distribution.')

/** Runs in Linux Node. */
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, path, extra] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-wslwt-') : path
  if (!/^\/tmp\/desktop-wslwt-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid test directory.')
  const root = base + '/repo', feature = base + '/repo.worktrees/feature', other = base + '/repo.worktrees/other'
  const identity = { GIT_AUTHOR_NAME: 'Check', GIT_AUTHOR_EMAIL: 'check@example.invalid', GIT_COMMITTER_NAME: 'Check', GIT_COMMITTER_EMAIL: 'check@example.invalid' }
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', ...identity } })
  const running = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
    try {
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      if (cwd !== base && !cwd.startsWith(base + '/')) return []
      return [{ pid, cwd, cmd: fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean).join(' ').slice(0, 400) }]
    } catch { return [] }
  })
  if (action === 'create') try {
    fs.mkdirSync(root + '/src', { recursive: true })
    git(root, 'init', '-q', '-b', 'main')
    fs.writeFileSync(root + '/src/a.txt', 'in the workspace folder\n')
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'init')
    fs.mkdirSync(base + '/repo.worktrees')
    git(root, 'worktree', 'add', '-q', feature, '-b', 'feature/login')
    fs.writeFileSync(feature + '/src/a.txt', 'in the worktree\n')
    git(feature, 'commit', '-q', '-am', 'feature')
    fs.writeFileSync(feature + '/note.txt', 'untracked in the worktree\n')
    git(root, 'worktree', 'add', '-q', other, '-b', 'other')
    // The Linux CLI and Node the isolated home finds, as a person's own ~/.local/bin would hold them.
    const bin = base + '/.local/bin'
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    // For `create` the one optional argument is the CLI to use.
    const cli = path || execFileSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).trim()
    if (!cli.startsWith('/')) throw Error('Pass an absolute Linux Copilot CLI path')
    fs.symlinkSync(cli, bin + '/copilot')
    return process.stdout.write(base)
  } catch (error) {
    // The caller learns the folder only from a finished setup, so a failed one removes it here.
    fs.rmSync(base, { recursive: true, force: true })
    throw error
  }
  if (action === 'storage') {
    const directory = base + '/.copilot-desktop-checkpoints'
    return process.stdout.write(String(fs.existsSync(directory) ? fs.readdirSync(directory).length : 0))
  }
  if (action === 'trust') {
    fs.mkdirSync(base + '/copilot-home')
    fs.writeFileSync(base + '/copilot-home/config.json', JSON.stringify({ trustedFolders: [root, feature] }))
    return
  }
  if (action === 'processes') return process.stdout.write(JSON.stringify(running()))
  if (action === 'edit-attempt' || action === 'inspect-attempt') {
    if (!/^desktop-attempt-[12]-[a-f0-9]{6}$/.test(extra)) throw Error('Unexpected fan-out name.')
    const folder = root + '.worktrees/' + extra
    const draft = folder + '/draft.txt'
    const present = fs.existsSync(folder)
    if (present && fs.realpathSync(folder) !== folder) throw Error('Unexpected attempt folder.')
    if (action === 'edit-attempt') return fs.writeFileSync(draft, 'keep this draft', { flag: 'wx' })
    return process.stdout.write(JSON.stringify({
      present, registered: git(root, 'worktree', 'list', '--porcelain').split('\n').includes('worktree ' + folder),
      branch: git(root, 'branch', '--list', extra, '--format=%(refname:short)').trim() === extra,
      draft: fs.existsSync(draft) ? fs.readFileSync(draft, 'utf8') : null,
    }))
  }
  if (action === 'edit') return fs.writeFileSync(feature + '/note.txt', 'edited in Linux\n')
  if (action === 'move') return fs.renameSync(feature + '/note.txt', feature + '/moved.txt')
  if (action === 'change-mail') return fs.appendFileSync(feature + '/mail.eml', 'edited')
  if (action === 'previews') {
    fs.writeFileSync(feature + '/guide.md', '![local](雪.png)')
    fs.writeFileSync(feature + '/雪.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
    fs.copyFileSync(feature + '/雪.png', feature + '/photo.jpg')
    fs.symlinkSync(feature + '/雪.png', feature + '/link.png')
    fs.symlinkSync(root + '/src', feature + '/outside')
    fs.writeFileSync(feature + '/mail.eml', [
      'Subject: Linux preview', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=mail', '',
      '--mail', 'Content-Type: text/plain', '', 'Local message', '--mail', 'Content-Type: text/plain',
      'Content-Disposition: attachment; filename=report.txt', 'Content-Transfer-Encoding: base64', '', 'YWJj', '--mail--', '',
    ].join('\r\n'))
    fs.writeFileSync(feature + '/large.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 'x'))
    fs.writeFileSync(feature + '/huge.bin', '')
    fs.truncateSync(feature + '/huge.bin', 50 * 1024 * 1024 + 1)
    fs.writeFileSync(feature + '/script.cmd', 'rem test file')
    fs.writeFileSync(feature + '/bad:name.txt', 'Linux only')
    return
  }
  if (action === 'switch') return void git(feature, 'checkout', '-q', '-b', extra)
  if (action === 'caches' || action === 'caches-done') {
    // A reviewed Git setting, as Husky leaves one, for as long as the storage report is checked.
    if (action === 'caches-done') return void git(root, 'config', '--unset', 'core.hooksPath')
    git(root, 'config', 'core.hooksPath', '.husky/_')
    fs.writeFileSync(other + '/.gitignore', 'node_modules/\n.cache/\n')
    fs.writeFileSync(other + '/package.json', '{}\n')
    fs.mkdirSync(other + '/node_modules/pkg', { recursive: true })
    fs.writeFileSync(other + '/node_modules/.package-lock.json', '{}')
    fs.writeFileSync(other + '/node_modules/pkg/index.js', 'module.exports = 42\n//' + 'a'.repeat(300 * 1024))
    fs.mkdirSync(other + '/.cache')
    fs.writeFileSync(other + '/.cache/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n# Desktop check\n')
    fs.writeFileSync(other + '/.cache/data', Buffer.alloc(100 * 1024, 'b'))
    return
  }
  if (action === 'move-test-cache') {
    // Only the test harness moves a folder, into a fresh sibling of this disposable checkout.
    if (fs.realpathSync(other) !== other) throw Error('Unexpected test checkout.')
    const recovery = fs.mkdtempSync(base + '/repo.worktrees/recovery-')
    fs.renameSync(other + '/node_modules', recovery + '/node_modules')
    return
  }
  if (action === 'cleanup') {
    for (const entry of running()) try { process.kill(Number(entry.pid), 'SIGKILL') } catch { /* already gone */ }
    return fs.rmSync(base, { recursive: true, force: true })
  }
  throw Error('Unknown action ' + action)
}
function linux(action, path = '', extra = '') {
  // Some WSL versions reject empty argv entries. Omit trailing optional arguments.
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, ...[path, extra].filter(Boolean)])
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
}
async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(200)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

// Linux Node runs outside the linked checkout. Compile its dependency repeatedly without changing
// anything in the tree being measured. Each dot acknowledges a successful build at the same path.
function buildDependency() {
  const fs = require('node:fs')
  const { Script } = require('node:vm')
  const cache = 'repo.worktrees/other/node_modules'
  const inode = () => fs.statSync(cache, { bigint: true }).ino
  const original = inode()
  function compile() {
    const source = fs.readFileSync(cache + '/pkg/index.js', 'utf8')
    fs.writeFileSync('compiled.bin', new Script(source).createCachedData())
    process.stdout.write('.')
  }
  const timer = setInterval(compile, 100)
  process.stdin.resume().once('end', () => {
    clearInterval(timer)
    // Always attempt one read after the parent finishes inspection or the test rename.
    compile()
    if (inode() !== original) throw Error('The dependency folder was replaced.')
  })
}

async function checkDuringBuild(base, inspect) {
  const launch = wslLaunch({ ...distro, root: base }, 'node', ['-e', '(' + buildDependency.toString() + ')()'])
  for (const move of [false, true]) {
    const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, timeout: 150_000 })
    let builds = 0, errors = '', failure
    child.once('error', error => { failure = error })
    const closed = new Promise(resolve => child.once('close', resolve))
    child.stdout.on('data', data => { if (/^\.+$/.test(data)) builds += data.length })
    child.stderr.on('data', data => { errors += data })
    const nextBuild = async () => {
      const before = builds
      await until(() => {
        if (failure) throw failure
        if (child.exitCode !== null || child.signalCode) throw Error('External build stopped early. ' + errors)
        return builds > before
      }, 'the external Linux build to compile the dependency')
    }
    let code
    try {
      await nextBuild()
      if (move) linux('move-test-cache', base)
      else {
        await inspect()
        await nextBuild()
      }
    } finally {
      child.stdin.end()
      code = await closed
    }
    if (failure) throw failure
    if (move) {
      assert.equal(code, 1, errors)
      assert.match(errors, /ENOENT.*node_modules\/pkg\/index\.js/)
      console.log('Test harness rename during the external build reproduced ENOENT on the next dependency read.')
    } else {
      assert.equal(code, 0, errors)
      console.log('External build continued with the same dependency folder after Desktop refused recovery.')
    }
  }
}

// --turns runs the installed CLI against a loopback model with no sign-in. Only the CLI edits the file.
async function startModel() {
  const source = await readFile(new URL('./check-model-server.mjs', import.meta.url), 'utf8')
  const script = source + '\n' + `
    const server = createCheckModelServer({ delayMs: 1200, toolCall: { name: 'bash', arguments: {
      command: 'printf "updated by Linux Copilot\\\\n" > src/a.txt', description: 'Update the worktree fixture',
    } } })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))
    process.stdin.resume().once('end', () => { server.closeAllConnections(); server.close() })
  `
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['--input-type=module', '-e', script])
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const port = String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }))[0]).trim()
    assert.match(port, /^\d+$/)
    return { port, async close() { child.stdin.end(); await exited } }
  } catch (error) { child.kill(); throw error }
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-worktree-session/run-' + Date.now())
  await mkdir(directory, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const base = linux('create', process.env.WSL_CHECK_COPILOT ?? '')
  let model
  try {
    if (turns) { linux('trust', base); model = await startModel() }
    const steps = phase === '--fan-out' ? ['fan-out'] : turns ? ['open'] : ['open', 'restore']
    for (const step of steps) {
      if (step === 'restore') {
        // A session's own tools belong to its own window: the second start uses one window per session.
        const file = join(directory, 'userdata', 'desktop.json')
        const saved = JSON.parse(await readFile(file, 'utf8'))
        const tabs = saved.profiles.flatMap(profile => profile.tabs ?? [])
        console.log('Saved tabs: ' + JSON.stringify(tabs.map(tab => ({ title: tab.title, wslWorktree: tab.wslWorktree?.path ?? null }))))
        assert.equal(saved.profiles.length, 1, 'only the one workspace was saved')
        await writeFile(file, JSON.stringify({ ...saved, multipleDocuments: true }))
      }
      const child = spawn(electron, [fileURLToPath(import.meta.url), name, step, directory, base, ...(model ? [model.port] : [])], { env, stdio: 'inherit', windowsHide: true })
      const timer = setTimeout(() => { console.error('Timed out waiting for phase ' + step); child.kill() }, 300_000)
      try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0, 'phase ' + step) }
      finally { clearTimeout(timer) }
      await until(() => JSON.parse(linux('processes', base)).length === 0, 'Linux sessions and helpers to stop', 30_000)
    }
    if (turns) console.log('PASS: Linux CLI turn and worktree diff in ' + name)
    else if (phase === '--fan-out') console.log('PASS: WSL sidebar fan-out in ' + name)
    else console.log('PASS: a WSL worktree session is a tab of the workspace it was started from in ' + name + ' (session, files, Git panel, branch, shell, restore)')
  } finally { await model?.close(); linux('cleanup', base) }
} else {
  const { app, BrowserWindow, dialog, shell } = await import('electron')
  const revealed = [], external = []
  shell.showItemInFolder = path => { revealed.push(path) }
  shell.openPath = async path => { external.push(path); return '' }
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.match(temporary, /^\/tmp\/desktop-wslwt-\w{6}$/)
  // Run the real CLI with a disposable Linux home for its session state. Insert /usr/bin/env after --exec in this test
  // process only. The production executable, argv and folder are kept, and the folder is what this check is about.
  const { registerHooks } = await import('node:module')
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const launches = []
  globalThis.wslWorktreeCheckLaunches = launches
  // Always offline, so that no sign-in or network is involved. Only --turns sends a message, so only it needs a listening model.
  const provider = ['COPILOT_OFFLINE=true', 'COPILOT_PROVIDER_TYPE=openai',
    'COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:' + (port ?? '1') + '/v1', 'OPENAI_API_KEY=local-check-only', 'COPILOT_MODEL=ui-check-model']
  const isolated = `
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      globalThis.wslWorktreeCheckLaunches.push({ root: args[0]?.root, kind: args[1] })
      actual.args.splice(index + 1, 0, '/usr/bin/env', ${JSON.stringify('HOME=' + temporary)}, 'COPILOT_DISABLE_KEYTAR=1', 'COPILOT_AUTO_UPDATE=false', ...${JSON.stringify(provider)}, ${JSON.stringify('COPILOT_HOME=' + temporary + '/copilot-home')})
      return actual
    }`
  const isolatedUrl = 'data:text/javascript,' + encodeURIComponent(isolated)
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './wsl-process.js') return { shortCircuit: true, url: isolatedUrl }
      return nextResolve(specifier, context)
    },
  })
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
  const root = temporary + '/repo', feature = temporary + '/repo.worktrees/feature', other = temporary + '/repo.worktrees/other'
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  if (phase !== 'restore') await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    profiles: [{ ...createWorkspaceProfile({ ...distro, root }, turns ? 'full-auto' : 'default'), manualSessionStart: true }],
    worktreeCleanup: 'safe', closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  // No question is expected. One that appears is printed and declined, so the check fails on what it then misses.
  dialog.showMessageBox = async (owner, options) => {
    const asked = options ?? owner
    console.error('Unexpected dialog: ' + JSON.stringify({ title: asked.title, message: asked.message, detail: asked.detail, buttons: asked.buttons }))
    return { response: asked.cancelId ?? 0, checkboxChecked: false }
  }
  let win
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const element = selector => until(() => ui('Boolean(' + select(selector) + ')'), selector)
  const click = async selector => { await element(selector); await ui(select(selector) + '.click()') }
  const set = (selector, value) => ui(`(() => {
    const e = ${select(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)})
    e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const capture = async file => writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG())
  const processes = () => JSON.parse(linux('processes', temporary))
  /** The Linux CLI processes of sessions, by the folder they run in. Shells and helpers are told apart by their command. */
  const clis = folder => processes().filter(p => p.cwd === folder && /copilot/.test(p.cmd) && !/wsl-worker|bash|\bsh\b/.test(p.cmd.split(' ')[0]))
  const state = () => ipc('getState')
  const tabOf = async id => (await state()).tabs.find(tab => tab.id === id)
  const fileTabs = async id => (await ipc('toolsState', 800)).projects.find(project => project.profileId === id).tabs.filter(tab => tab.kind === 'file')
  const key = folder => 'wsl:' + distro.guid + ':' + folder

  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    await element('[aria-label="Add workspace"]')
    const profile = await until(async () => (await state()).profiles.find(p => p.wsl?.root === root), 'WSL workspace')
    const id = profile.id
    assert.deepEqual(profile.wsl, { ...distro, root })
    const workspaces = async () => (await state()).profiles.map(p => ({ id: p.id, root: p.wsl?.root ?? p.path }))

    if (phase === 'fan-out') {
      await click('[aria-label="More workspace actions"]')
      await element('.sidebar-more-menu')
      await ui(`[...document.querySelectorAll('.sidebar-more-menu [role="menuitem"]')].find(item => item.textContent.includes('Fan out into sessions')).click()`)
      await element('#fan-out-count')
      await set('#fan-out-count', '2')
      await set('#input-dialog-value', 'Compare the two implementations')
      assert.match(await ui('document.querySelector(".input-dialog").innerText'), /Preview for 2 sessions/)
      await delay(500) // Let the native window paint the dialog before capturing it.
      await capture('fan-out-dialog')
      await click('.input-dialog-actions button[type=submit]:enabled')
      const report = await until(() => ui('document.querySelector(".wsl-fan-out-report, .input-dialog-error")?.innerText'), 'fan-out report', 120_000)
      console.log(report)
      assert.match(report, /Started 2 of 2 sessions/)
      const tabs = (await state()).tabs
      assert.equal(tabs.length, 2)
      assert.equal(new Set(tabs.map(t => t.wslWorktree.path)).size, 2)
      assert.ok(tabs.every(t => t.wslWorktreeOwner))
      assert.equal(new Set(tabs.map(t => t.wslWorktreeOwner)).size, 2)
      assert.ok(tabs[0].fanOutGroupId)
      for (const tab of tabs) {
        assert.equal(tab.fanOutGroupId, tabs[0].fanOutGroupId)
        assert.equal(tab.workspaceProfileId, id)
        assert.equal(tab.wslDistro, name)
        assert.equal(tab.wslWorktree.branch, tab.wslWorktree.name)
        assert.ok(report.includes(tab.wslWorktree.path))
        await until(() => clis(tab.wslWorktree.path).length, 'Linux CLI in ' + tab.wslWorktree.path, 60_000)
      }
      assert.deepEqual(await workspaces(), [{ id, root }])
      await capture('fan-out-results')
      const [edited, clean] = tabs
      const inspect = tab => JSON.parse(linux('inspect-attempt', temporary, tab.wslWorktree.name))
      linux('edit-attempt', temporary, edited.wslWorktree.name)
      assert.deepEqual(inspect(clean), { present: true, registered: true, branch: true, draft: null })
      // Closing the changed attempt first also checks that its refusal cannot block the next cleanup.
      await ipc('closeTab', edited.id)
      await ipc('closeTab', clean.id)
      await until(() => {
        const after = inspect(clean)
        return !after.present && !after.registered && !after.branch
      }, 'removal of only the clean fan-out attempt', 60_000)
      assert.deepEqual(inspect(edited), { present: true, registered: true, branch: true, draft: 'keep this draft' })
      console.log('Verified independent fan-out cleanup, including the retained draft, checkout and branch')
      app.quit()
      return
    }

    if (phase === 'open') {
      assert.deepEqual(await workspaces(), [{ id, root }])
      assert.equal((await state()).tabs.length, 0)
      // 1. The Start in list of the real dialog offers the existing worktrees of the workspace's repository.
      const offered = await until(async () => { const list = await ipc('listSessionWorktrees', id); return list.length ? list : null }, 'the worktrees Linux Git lists', 60_000)
      assert.deepEqual(offered.map(w => [w.path, w.branch]).sort(), [[feature, 'feature/login'], [other, 'other']])
      await click('.workspace-new-session:enabled')
      await until(() => ui(`Boolean(${select('#new-session-start-in option[value=' + JSON.stringify('existing:' + feature) + ']')})`), 'the worktree in the Start in list', 60_000)
      const options = await ui('Array.from(document.querySelectorAll("#new-session-start-in option")).map(o => o.textContent)')
      console.log('Start in offers: ' + JSON.stringify(options))
      await set('#new-session-start-in', 'existing:' + feature)
      await capture('1-dialog')
      const dialogText = await ui('document.querySelector(".input-dialog").innerText')
      assert.match(dialogText, /as a tab of this workspace/)
      await click('.input-dialog-actions button[type=submit]:enabled')

      // 2. It starts as a tab of the same workspace: no workspace is added, and the selected workspace does not change.
      const tab = await until(async () => (await state()).tabs.find(t => t.workspaceProfileId === id && t.wslWorktree?.path === feature && t.status === 'running'),
        'a running session tab in the worktree', 180_000)
      assert.deepEqual(await workspaces(), [{ id, root }], 'the workspace list is unchanged')
      assert.equal((await state()).activeProfileId, id)
      assert.equal((await state()).activeTabId, tab.id)
      assert.deepEqual(tab.wslWorktree, { path: feature, name: 'feature', branch: 'feature/login' })
      console.log('Verified: the session is a tab of the same workspace; workspaces: ' + JSON.stringify(await workspaces()))

      // 3. The Linux CLI process of that session runs in the worktree, and none runs in the workspace's folder.
      const inFeature = await until(() => { const found = clis(feature); return found.length ? found : null }, 'the Linux CLI running in the worktree', 60_000)
      assert.deepEqual(clis(root), [], 'no session CLI runs in the workspace folder')
      console.log('Verified: Linux CLI pid ' + inFeature[0].pid + ' has cwd ' + inFeature[0].cwd)
      assert.ok(launches.some(l => l.root === feature), 'a connection rooted in the worktree was started')

      // 4. The tab shows the worktree's branch.
      await until(() => ui('document.body.innerText.includes("feature/login")'), 'the branch on the tab')
      await capture('2-session')

      // 5. A relative path printed by the session opens the worktree's file, not the workspace's.
      assert.deepEqual(await ipc('openFile', { tabId: tab.id }, 'src/a.txt', null), { ok: true })
      const opened = (await fileTabs(id)).find(t => t.file?.path === 'src/a.txt')
      assert.equal(opened.file.root, key(feature))
      const read = await ipc('fileRead', id, opened.id)
      assert.equal(read.status, 'ok')
      assert.equal(read.text, 'in the worktree\n')
      assert.deepEqual(await ipc('openFile', { tabId: tab.id }, root + '/src/a.txt', null), { ok: true })
      const atRoot = (await fileTabs(id)).find(t => t.file?.root === key(root))
      assert.equal((await ipc('fileRead', id, atRoot.id)).text, 'in the workspace folder\n')
      assert.equal((await ipc('openFile', { tabId: tab.id }, other + '/src/a.txt', null)).ok, false, 'a worktree no session runs in is not opened')
      console.log('Verified: the session\'s file link reads ' + JSON.stringify(read.text) + ' from ' + opened.file.root)

      // 6. The workspace's Git panel lists the worktree, with its own branch and changes.
      const view = await until(async () => {
        const current = await ipc('gitOpen', id)
        return current.repos.some(repo => repo.kind === 'worktree') ? current : (await ipc('gitRescan', id), null)
      }, 'the worktree in the Git panel', 60_000)
      const linked = view.repos.filter(repo => repo.kind === 'worktree')
      assert.equal(linked.length, 1, JSON.stringify(view.repos.map(repo => [repo.kind, repo.folder])))
      assert.equal(linked[0].folder, feature)
      let repo = linked[0]
      if (repo.state === 'needs-review') repo = (await ipc('gitTrust', id, repo.id, repo.configHash)).repos.find(r => r.id === repo.id)
      assert.equal(repo.state, 'ready', repo.error)
      assert.equal(repo.branch, 'feature/login')
      const status = await ipc('gitStatus', id, repo.id)
      assert.deepEqual(status.untracked.map(entry => entry.path), ['note.txt'])
      assert.ok(view.repos.some(r => r.kind !== 'worktree' && r.folder === root), 'the workspace\'s own repository is still listed')
      let main = view.repos.find(r => r.folder === root)
      if (main.state === 'needs-review') main = (await ipc('gitTrust', id, main.id, main.configHash)).repos.find(r => r.id === main.id)
      const worktrees = () => ipc('gitWorktrees', id, main.id)
      const rows = await worktrees()
      const using = rows.find(row => row.path === feature)
      assert.equal(using.linux.origin, 'existing')
      assert.deepEqual(using.linux.sessions, [tab.title])
      assert.equal(rows.find(row => row.path === other).linux.origin, 'existing')
      console.log('Verified: Git panel lists ' + repo.folder + ' on ' + repo.branch + ' with untracked ' + JSON.stringify(status.untracked.map(e => e.path)))

      if (turns) {
        console.log('Checking Git Turns with Linux Copilot', tab.cliVersion, tab.sessionPermissionPreset)
        await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'the Copilot prompt', 60_000)
        const prompt = 'Update src/a.txt in this worktree. wsl-turn-check'
        await ipc('writeTab', tab.id, taskPasteSequence(prompt))
        await until(async () => stripVTControlCharacters((await ipc('getTabSnapshot', tab.id)).data).replace(/\s/g, '').includes('wsl-turn-check'), 'prompt echo')
        await delay(450)
        await ipc('writeTab', tab.id, '\r')
        const done = await until(async () => {
          const list = await ipc('gitTurns', id, repo.id)
          assert.ok(!list.warning && list.available, JSON.stringify(list))
          const record = list.turns[0]
          return record && record.state !== 'open' ? record : null
        }, 'the completed Linux turn', 60_000)
        assert.equal(done.label, prompt)
        assert.equal(done.diffable, true, JSON.stringify(done))
        assert.equal(done.unchanged, false)
        const main = view.repos.find(r => r.folder === root)
        assert.deepEqual((await ipc('gitTurns', id, main.id)).turns, [])
        await ipc('gitClose', id)
        await ipc('toolsAction', id, { type: 'add', kind: 'git' })
        await element('.git-repo-switch')
        await ui('[...document.querySelectorAll(".git-repo")].find(r => r.textContent.includes("feature/login")).click()')
        await element('.git-tabs')
        await ui('[...document.querySelectorAll(".git-tabs [role=tab]")].find(t => t.textContent === "Turns").click()')
        await element('.git-turns .git-log-subject')
        assert.equal(await ui('document.querySelector(".git-turns .git-log-subject").textContent'), prompt)
        assert.match(await ui('document.querySelector(".git-turns").innerText'), /\/new.*\/resume.*New tab/)
        await click('.git-turns .git-log-subject')
        await element('.git-turns .git-commit-file')
        assert.deepEqual(await ui('[...document.querySelectorAll(".git-turns .git-commit-file")].map(f => f.textContent)'), ['src/a.txt'])
        await click('.git-turns .git-commit-file')
        await until(() => ui('document.querySelector(".git-turns").innerText.includes("updated by Linux Copilot")'), 'the patch')
        assert.match(await ui('document.querySelector(".git-turns").innerText'), /in the worktree/)
        await capture('3-turn')
        assert.equal(linux('storage', temporary), '1')
        await ipc('openSettings')
        const settings = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/settings.html')), 'Settings')
        await until(() => settings.webContents.executeJavaScript('!!window.copilotDesktopSettings'), 'Settings ready')
        await settings.webContents.executeJavaScript('window.copilotDesktopSettings.updatePreferences({turnCheckpoints:false})')
        assert.equal(linux('storage', temporary), '0')
        await until(() => ui('!document.querySelector(".git-turns .git-log-subject")'), 'Turns to clear')
        console.log('Verified disabling Turn checkpoints removed the Linux store and cleared the panel.')
        app.quit()
        return
      }

      // Use the real folder, Linux worker and Windows share. Capture the final shell calls without starting any viewers.
      const tools = action => ipc('toolsAction', id, action)
      const panel = (await tools({ type: 'add', kind: 'folder' })).projects.find(p => p.profileId === id)
      const folder = panel.tabs.find(t => t.id === panel.activeId && t.kind === 'folder')
      await element('.workspace-folder-panel:not([hidden]) .workspace-folder-entries')
      const listing = await ipc('listWorkspaceFolder', id, folder.id, '', false, key(feature))
      assert.ok(listing.entries.some(item => item.name === 'note.txt'))
      const openHere = async path => {
        await tools({ type: 'select', id: folder.id })
        assert.equal((await ipc('openWorkspaceFolderFile', id, folder.id, path, key(feature))).ok, true, path)
        const file = (await fileTabs(id)).find(t => t.file?.root === key(feature) && t.file.path === path)
        assert.ok(file, path)
        return { file, view: await ipc('fileRead', id, file.id) }
      }
      const active = '.tool-file-host:not([hidden]) '
      const shows = (selector, text) => until(() => ui(select(active + selector) + '?.textContent.includes(' + JSON.stringify(text) + ')'), text)
      const note = await openHere('note.txt')
      await shows('.file-code', 'untracked in the worktree')
      const command = (entry, action) => ipc('fileCommand', id, entry.file.id, action, entry.view.revision)
      const unc = path => '\\\\wsl.localhost\\' + name + feature.replaceAll('/', '\\') + '\\' + path
      await command(note, 'reveal')
      await command(note, 'open')
      assert.deepEqual(revealed, [unc('note.txt')])
      assert.deepEqual(external, [unc('note.txt')])
      linux('edit', temporary)
      await shows('.file-code', 'edited in Linux')
      await assert.rejects(command(note, 'open'), /changed|Reload/)
      linux('move', temporary)
      await shows('.file-panel-status', 'moved, deleted')
      assert.equal(await ui('Boolean(' + select(active + '.file-code') + ')'), false)
      linux('previews', temporary)
      await tools({ type: 'select', id: folder.id })
      assert.equal((await ipc('openWorkspaceFolderFile', id, folder.id, 'outside/a.txt', key(feature))).ok, false)
      const guide = await openHere('guide.md')
      assert.match(await ipc('fileAsset', id, guide.file.id, '雪.png'), /^data:image\/png;base64,/)
      assert.equal(await ipc('fileAsset', id, guide.file.id, 'photo.jpg'), null)
      assert.equal(await ipc('fileAsset', id, guide.file.id, 'link.png'), null)
      assert.equal(await ipc('fileAsset', id, guide.file.id, 'https://example.invalid/雪.png'), null)
      await element(active + 'img[src^="data:image/png"]')
      const renamed = await openHere('photo.jpg')
      assert.match(renamed.view.dataUrl, /^data:image\/png;base64,/)
      assert.equal(renamed.view.openable, false)
      await assert.rejects(command(renamed, 'open'), /cannot be opened/)
      const mail = await openHere('mail.eml')
      assert.equal(mail.view.email.subject, 'Linux preview')
      const attachment = () => ipc('fileOpenEmailAttachment', id, mail.file.id, mail.view.digest, 0)
      assert.equal(external.length, 1, 'preview did not open an attachment')
      await attachment()
      const staged = external.pop()
      assert.ok(staged.startsWith(data) && staged.endsWith('attachment.txt'))
      assert.equal(await readFile(staged, 'utf8'), 'abc')
      linux('change-mail', temporary)
      await assert.rejects(attachment(), /Reload the email/)
      const large = await openHere('large.txt')
      assert.equal(large.view.reason, 'too-large')
      assert.equal(large.view.openable, true)
      await shows('.file-card', '2 MiB')
      await command(large, 'open')
      assert.equal(external.pop(), unc('large.txt'))
      const huge = await openHere('huge.bin')
      assert.ok(!huge.view.openable && !huge.view.copyable)
      await command(huge, 'reveal')
      assert.equal(revealed.pop(), unc('huge.bin'))
      const script = await openHere('script.cmd')
      assert.equal(script.view.openable, false)
      await assert.rejects(command(script, 'open'), /cannot be opened/)
      const incompatible = await openHere('bad:name.txt')
      assert.match(incompatible.view.windowsPathError, /compatible/)
      await assert.rejects(command(incompatible, 'reveal'), /Windows cannot use/)
      const image = await openHere('雪.png')
      assert.equal(image.view.openable, true)
      await tools({ type: 'pop-out', id: image.file.id })
      const detached = await until(() => BrowserWindow.getAllWindows().find(w => w !== win && w.getTitle().includes('雪.png')), 'a detached WSL File window')
      await until(() => detached.webContents.executeJavaScript('Boolean(document.querySelector(".file-image img"))'), 'the detached preview')
      await detached.webContents.executeJavaScript('window.copilotDesktop.fileCommand(...' + JSON.stringify([id, image.file.id, 'open', image.view.revision]) + ')')
      assert.deepEqual(external, [unc('note.txt'), unc('雪.png')])
      assert.deepEqual(revealed, [unc('note.txt')])
      detached.close()
      console.log('Verified Files, live Linux edits, moved files, assets, email and guarded Windows paths in the worktree.')

      // 7. The branch is switched in Linux: the tab follows within the refresh interval.
      linux('switch', temporary, 'feature/renamed')
      await until(async () => (await tabOf(tab.id))?.wslWorktree?.branch === 'feature/renamed', 'the tab to show the new branch', 60_000)
      await until(() => ui('document.body.innerText.includes("feature/renamed")'), 'the new branch on screen')
      console.log('Verified: the tab follows the branch to feature/renamed')

      // 8. A session at the workspace's folder still starts there, in the same workspace, beside the worktree's.
      await ipc('createTab', 'new', id, 'At the workspace folder', {})
      const plain = await until(async () => (await state()).tabs.find(t => t.workspaceProfileId === id && !t.wslWorktree && t.status === 'running'), 'a session at the workspace folder', 180_000)
      await until(() => clis(root).length > 0, 'the Linux CLI running in the workspace folder', 60_000)
      assert.ok(clis(feature).length > 0, 'the worktree session keeps running')
      const plainFolder = (await tools({ type: 'add', kind: 'folder' })).projects.find(p => p.profileId === id).activeId
      const plainListing = await ipc('listWorkspaceFolder', id, plainFolder, '', false, key(root))
      assert.ok(!plainListing.entries.some(entry => entry.name === 'moved.txt'))
      assert.equal((await ipc('openWorkspaceFolderFile', id, plainFolder, 'src/a.txt', key(feature))).reason, 'canceled')
      assert.equal((await state()).tabs.filter(t => t.workspaceProfileId === id).length, 2)
      assert.deepEqual(await workspaces(), [{ id, root }])
      console.log('Verified: a second session (' + plain.id + ') runs at ' + root + ' in the same workspace')
      // The dialog now says which session uses the worktree.
      await click('.workspace-new-session:enabled')
      await until(() => ui('Array.from(document.querySelectorAll("#new-session-start-in option")).some(o => /used by/.test(o.textContent))'), 'the "used by" note in Start in')
      await capture('3-used-by')
      await ui('document.querySelector(".input-dialog-actions button[type=button]")?.click()')
      await capture('4-two-sessions')
      // An actual CLI launch, PTY shutdown and cleanup in the original distribution. This workspace
      // also has a session at its root and another in a hand-made checkout, both of which must survive.
      await ipc('createTab', 'new', id, 'Cleanup check', { worktree: true })
      const creator = await until(async () => (await state()).tabs.find(t => t.wslWorktreeOwner && t.status === 'running'),
        'a running creator session', 120_000)
      const checkout = creator.wslWorktree
      assert.equal(checkout.path, root + '.worktrees/' + checkout.name)
      const before = (await worktrees()).find(row => row.path === checkout.path)
      assert.equal(before.linux.origin, 'desktop')
      assert.deepEqual(before.linux.sessions, [creator.title])
      await ipc('closeTab', creator.id)
      const after = await until(async () => {
        const current = await worktrees()
        return current.some(row => row.path === checkout.path) ? null : current
      }, 'safe cleanup of the verified checkout and branch')
      assert.deepEqual(after.map(row => row.path).sort(), [root, feature, other].sort())
      assert.equal((await state()).tabs.length, 2)
      console.log('Verified clean creator close and retention of existing worktrees in ' + distro.name)

      // 9. The storage report of an unused linked checkout is read in Linux and is read-only, also in a repository
      //    with a reviewed Git setting. The checkout a session runs in offers none, and Linux refuses one too.
      linux('caches', temporary)
      await until(async () => (await ipc('gitRescan', id)).repos.find(r => r.folder === root).state === 'needs-review',
        'the reviewed Git setting of the repository', 60_000)
      const gitTab = (await tools({ type: 'add', kind: 'git' })).projects.find(p => p.profileId === id).tabs.filter(t => t.kind === 'git').at(-1)
      const shownRepo = () => ui("document.querySelector('.git-panel .git-repo-switch span')?.textContent ?? ''")
      await element('.git-panel .git-repo-switch')
      if (await shownRepo() !== 'repo') {
        await click('.git-panel .git-repo-switch')
        await ui("[...document.querySelectorAll('.git-panel .git-repos .git-repo')].find(b => b.querySelector('.git-repo-name').textContent === 'repo').click()")
        await until(async () => await shownRepo() === 'repo', 'the workspace repository in the Git panel')
      }
      await click('.git-panel .git-review .primary-button:enabled')
      await until(() => ui("Boolean(document.querySelector('.git-panel .git-tabs'))"), 'the trusted repository in the Git panel', 60_000)
      await ui("[...document.querySelectorAll('.git-panel .git-tabs [role=tab]')].find(b => b.textContent === 'Branches').click()")
      const rowOf = path => "[...document.querySelectorAll('.git-panel .git-worktree-row')].find(li => li.querySelector('.git-worktree-path')?.title === " + JSON.stringify(path) + ')'
      const inspectOf = path => '[...(' + rowOf(path) + "?.querySelectorAll('.git-worktree-storage button') ?? [])].find(b => b.textContent === 'Inspect storage')"
      await until(() => ui('Boolean(' + rowOf(other) + ')'), 'the worktrees in the Git panel', 60_000)
      await checkDuringBuild(temporary, async () => {
        assert.deepEqual([await ui('Boolean(' + inspectOf(other) + ')'), await ui('Boolean(' + inspectOf(feature) + ')'), await ui('Boolean(' + inspectOf(root) + ')')],
          [true, false, false], 'only the unused linked checkout offers Inspect storage')
        assert.match(await ui(rowOf(feature) + '.innerText'), /used by/)
        assert.doesNotMatch(await ui(rowOf(other) + '.innerText'), /used by/)
        await ui(inspectOf(other) + '.click()')
        const shown = await until(() => ui('(() => { const li = ' + rowOf(other) + "; return li?.querySelector('.git-storage-report')?.innerText || li?.querySelector('.git-worktree-storage [role=alert]')?.innerText || '' })()"),
          'the storage report from Linux', 90_000)
        await ui(rowOf(other) + ".scrollIntoView({ block: 'center', behavior: 'instant' })")
        await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        await capture('5-storage-report')
        assert.match(shown, /Moving caches is unavailable in WSL\. This report is read-only\./, shown)
        assert.match(shown, /node_modules\/ · \d[\s\S]*Reinstall with the project/)
        assert.match(shown, /\.cache\/ · \d[\s\S]*CACHEDIR\.TAG/)
        assert.doesNotMatch(shown, /Move selected|Inspection incomplete/)
        assert.equal(await ui(rowOf(other) + ".querySelectorAll('input[type=checkbox]').length"), 0)
        assert.match(await ui("document.querySelector('.git-panel').innerText"), /Cache cleanup is unavailable in WSL\. Storage reports are read-only\./)
        // Asked directly, Linux refuses the checkout a session runs in, and nothing in WSL moves a cache.
        const selected = (await ipc('gitRescan', id)).repos.find(r => r.folder === root)
        const busy = (await ipc('gitWorktrees', id, selected.id)).find(r => r.path === feature)
        const request = crypto.randomUUID()
        await assert.rejects(ipc('gitWorktreeStorage', id, selected.id, request, feature, { branch: busy.branch, headOid: busy.head }),
          /A Desktop session or terminal uses this worktree/)
        await assert.rejects(ipc('gitWorktreeStorageRecover', id, selected.id, request, [crypto.randomUUID()]), /Moving caches is unavailable in WSL/)
        await ui('[...' + rowOf(other) + ".querySelectorAll('.git-worktree-storage button')].find(b => b.textContent === 'Dismiss').click()")
        await until(() => ui('!' + rowOf(other) + "?.querySelector('.git-storage-report')"), 'the dismissed storage report')
        console.log('Verified the read-only storage report of ' + other + ' from Linux: ' + JSON.stringify(shown.replace(/\s+/g, ' ').slice(0, 400)))
      }).catch(async error => { await capture('5-storage-failed'); throw error })
      linux('caches-done', temporary)
      await tools({ type: 'close', id: gitTab.id })
      app.quit()
      return
    }

    // After quitting and starting again: the saved tab still names its worktree, and starts there after Linux confirms it.
    assert.deepEqual(await workspaces(), [{ id, root }])
    const saved = await until(async () => (await state()).tabs.find(t => t.workspaceProfileId === id && t.wslWorktree?.path === feature), 'the restored worktree tab')
    assert.equal(saved.wslWorktree.name, 'feature')
    const all = (await state()).tabs.filter(t => t.workspaceProfileId === id)
    assert.equal(all.length, 2, 'both sessions were restored as tabs of the one workspace')
    if (saved.status !== 'running' && saved.status !== 'starting') await ipc('restartTab', saved.id)
    const live = await until(async () => { const t = await tabOf(saved.id); return t?.status === 'running' ? t : null }, 'the restored session to run', 180_000)
    assert.deepEqual(live.wslWorktree, { path: feature, name: 'feature', branch: 'feature/renamed' }, 'with the branch the worktree has now')
    const cli = await until(() => { const found = clis(feature); return found.length ? found : null }, 'the restored Linux CLI in the worktree', 60_000)
    console.log('Verified: after a restart of the app the tab runs again in ' + cli[0].cwd + ' (pid ' + cli[0].pid + ')')

    // A shell owned by that session starts in the worktree. Session-owned tools exist with one window per session.
    await ipc('popOutTab', saved.id)
    const own = await until(() => BrowserWindow.getAllWindows().find(w => w !== win && w.webContents.getURL().endsWith('index.html')), 'the session\'s own window')
    const inOwn = (method, ...args) => own.webContents.executeJavaScript('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
    const ownFolder = (await inOwn('toolsAction', id, { type: 'add', kind: 'folder' })).projects.find(p => p.profileId === id).activeId
    const ownListing = await inOwn('listWorkspaceFolder', id, ownFolder, '', false, key(feature))
    assert.ok(ownListing.entries.some(entry => entry.name === 'moved.txt'))
    const term = request => inOwn('toolTerminal', id, request)
    const shell = await term({ action: 'create', kind: 'wsl' })
    assert.equal(shell.kind, 'wsl')
    await term({ action: 'write', id: shell.id, text: 'printf "SHELL-%s %s END\\n" "$$" "$PWD"\r' })
    const where = await until(async () => (await term({ action: 'read', id: shell.id })).output.match(/SHELL-(\d+) (\S+) END/), 'the owned shell to answer', 60_000)
    assert.equal(where[2], feature, 'the session\'s shell starts in its worktree')
    console.log('Verified: the session\'s own shell (pid ' + where[1] + ') starts in ' + where[2])
    await term({ action: 'write', id: shell.id, text: 'exit\r' })
    await until(async () => (await term({ action: 'read', id: shell.id })).status === 'exited', 'the shell to exit')
    await term({ action: 'close', id: shell.id })
    await writeFile(join(workdir, '5-restored.png'), (await own.webContents.capturePage()).toPNG())
    app.quit()
  }
  void run().catch(async error => {
    console.error(error)
    console.error('Linux processes: ' + JSON.stringify(processes()))
    console.error('WSL launches: ' + JSON.stringify(launches))
    if (win) await capture('failure').catch(() => {})
    app.exit(1)
  })
}
