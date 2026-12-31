// Opt in with a registered distribution name: node scripts/wsl-clone-check.mjs Ubuntu
// Runs the built app against real WSL and proves Add workspace → Clone repository… → Clone into: WSL end to end:
// the form and its picker, the confirmation, a real HTTPS download by Linux Git, the added WSL workspace, the refusals
// Linux words for itself, Cancel during a download and quitting during one. It needs network access for one small
// public repository. Set WSL_CLONE_CHECK_URL to another public HTTPS clone URL to use that instead.
// Linux Git runs with a disposable home folder, so the person's own Git settings and sign-in are not used or changed.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseCloneSource } from '../dist/src/main/workspace-clone-source.js'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const [name, phase, workdir, temporary, port] = process.argv.slice(2)
assert.equal(process.platform, 'win32', 'This check needs Windows and a local WSL distribution.')
const distro = (await listWslDistributions()).find(d => d.name === name)
if (!distro) throw new Error('Pass the name of a registered WSL distribution.')
const address = process.env.WSL_CLONE_CHECK_URL || 'https://github.com/octocat/Hello-World.git'
const repository = parseCloneSource(address)
assert.equal(repository.protocol, 'https', 'Use a public HTTPS clone URL.')

/** Runs in Linux Node. */
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, path, extra] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-wslclone-') : path
  if (!/^\/tmp\/desktop-wslclone-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid test directory.')
  const running = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
    try {
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      if (cwd !== base && !cwd.startsWith(base + '/')) return []
      return [{ pid, cwd, cmd: fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean).join(' ').slice(0, 300) }]
    } catch { return [] }
  })
  if (action === 'create') try {
    // The Node that the isolated home finds, as a person's own ~/.local/bin would hold it.
    fs.mkdirSync(base + '/.local/bin', { recursive: true })
    fs.symlinkSync(process.execPath, base + '/.local/bin/node')
    fs.mkdirSync(base + '/src/taken', { recursive: true })
    return process.stdout.write(base)
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true })
    throw error
  }
  if (action === 'processes') return process.stdout.write(JSON.stringify(running()))
  // Not named 'inspect': Node starts its debugger for that argument.
  if (action === 'folder') {
    const target = base + '/src/' + extra
    if (extra.includes('/') || !fs.existsSync(target)) return process.stdout.write(JSON.stringify({ present: false }))
    const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args) => { try { return execFileSync('git', args, { cwd: target, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
    return process.stdout.write(JSON.stringify({
      present: true, entries: fs.readdirSync(target).sort(), mode: (fs.statSync(target).mode & 0o777).toString(8),
      real: fs.realpathSync(target), origin: git('config', '--local', '--get-all', 'remote.origin.url'), head: git('rev-parse', '--verify', 'HEAD'),
      tracked: (git('ls-files') ?? '').split('\n').filter(Boolean).length, changed: git('status', '--porcelain'),
      settings: git('config', '--local', '--name-only', '--list'),
    }))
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

/** A Linux server that accepts connections and never answers, so that Git stays in its download until it is stopped. */
async function startSilentServer() {
  const script = `
    const sockets = new Set()
    const server = require('node:net').createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))
    process.stdin.resume().once('end', () => { for (const socket of sockets) socket.destroy(); server.close() })
  `
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', script])
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const listening = String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }))[0]).trim()
    assert.match(listening, /^\d+$/)
    return { port: listening, async close() { child.stdin.end(); await exited } }
  } catch (error) { child.kill(); throw error }
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-clone/run-' + Date.now())
  await mkdir(directory, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const base = linux('create')
  let server
  try {
    server = await startSilentServer()
    const child = spawn(electron, [fileURLToPath(import.meta.url), name, 'run', directory, base, server.port], { env, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => { console.error('Timed out waiting for the app'); child.kill() }, 420_000)
    try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0, 'the app run') }
    finally { clearTimeout(timer) }
    // The app quit while Linux Git was downloading. Nobody is told about it, so Linux has to stop by itself.
    await until(() => JSON.parse(linux('processes', base)).length === 0, 'Linux Git and the clone helper to stop after Desktop quit', 30_000)
    const left = JSON.parse(linux('folder', base, 'quit'))
    console.log('After quitting during a clone: no Linux process is left; the folder ' + (left.present ? 'remains with ' + JSON.stringify(left.entries) : 'was removed') + '.')
    if (left.present) assert.deepEqual(left.entries, ['.git'], 'only what Git had written is left')
    console.log('PASS: clone into WSL in ' + name + ' (form, confirmation, HTTPS download, workspace, refusals, cancel, quit)')
  } finally { await server?.close(); linux('cleanup', base) }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.equal(phase, 'run')
  assert.match(temporary, /^\/tmp\/desktop-wslclone-\w{6}$/)
  assert.match(port, /^\d+$/)
  // Give every Linux process of this run the disposable home: Desktop's own launch is otherwise unchanged.
  const { registerHooks } = await import('node:module')
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const launches = []
  globalThis.wslCloneCheckLaunches = launches
  const isolated = `
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      globalThis.wslCloneCheckLaunches.push({ kind: args[1], profile: args[2]?.[4], root: args[2]?.[5] })
      actual.args.splice(index + 1, 0, '/usr/bin/env', ${JSON.stringify('HOME=' + temporary)}, 'GIT_CONFIG_NOSYSTEM=1')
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
  // A Windows host with no Copilot and no Git of its own: everything this check clones is cloned by Linux.
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  for (const key of ['APPDATA', 'ProgramFiles', 'ProgramW6432']) process.env[key] = workdir
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  dialog.showOpenDialog = async () => { throw new Error('A clone into WSL never opens the Windows folder picker.') }
  const asked = []
  let answer = null
  dialog.showMessageBox = async (owner, options) => {
    const box = options ?? owner
    if (box.title !== 'Clone repository' || answer === null) {
      console.error('Unexpected dialog: ' + JSON.stringify({ title: box.title, message: box.message, detail: box.detail, buttons: box.buttons }))
      return { response: box.cancelId ?? 0, checkboxChecked: false }
    }
    assert.deepEqual(box.buttons, ['Cancel', 'Clone'])
    assert.equal(box.defaultId, 0)
    assert.equal(box.cancelId, 0)
    asked.push({ message: box.message, detail: box.detail })
    const response = answer
    answer = null
    return { response, checkboxChecked: false }
  }
  let win
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const element = (selector, timeout) => until(() => ui('Boolean(' + select(selector) + ')'), selector, timeout)
  const click = async selector => { await element(selector); await ui(select(selector) + '.click()') }
  const set = (selector, value) => ui(`(() => {
    const e = ${select(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)})
    e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const text = selector => ui(select(selector) + '?.innerText ?? null')
  const capture = async file => { await delay(400); await writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG()) }
  const processes = () => JSON.parse(linux('processes', temporary))
  const inspect = folder => JSON.parse(linux('folder', temporary, folder))
  const state = () => ipc('getState')
  const parent = temporary + '/src'
  const hanging = 'https://127.0.0.1:' + port + '/owner/repo.git'
  const submit = '.input-dialog-actions button[type=submit]'
  const alert = '.workspace-clone > [role=alert]'
  const status = '.workspace-clone > [role=status]'

  /** Open the form for a clone into `folder` of the check's parent folder, through the real picker. */
  async function form(source, folder) {
    await click('[aria-label="Add workspace"]')
    await element('input[name="workspace-type"]')
    await ui(`[...document.querySelectorAll('.input-dialog-check')].find(label => label.textContent.includes('Clone repository')).querySelector('input').click()`)
    await element('#clone-source')
    await set('#clone-source', source)
    await set('#clone-folder', folder)
    assert.equal(await text(submit), 'Choose parent folder…', 'this computer is the default destination')
    await set('#clone-where', 'wsl')
    await element('#wsl-distro')
    assert.equal(await ui(select(submit) + '.disabled'), true, 'no clone without a distribution and a parent folder')
    await until(() => ui(`[...${select('#wsl-distro')}.options].some(option => option.value === ${JSON.stringify(distro.guid)})`), 'the distribution list')
    await set('#wsl-distro', distro.guid)
    // The picker opens at the Linux home folder, which is the disposable one here.
    await until(async () => await ui(select('#wsl-folder') + '?.value') === temporary, 'the Linux home folder', 60_000)
    assert.equal(await text('label[for="wsl-folder"]'), 'Linux parent folder')
    // Cloning into the home folder makes ~/<name> the workspace, so the home-folder warning of Add workspace → WSL does not apply.
    assert.equal(await ui('Boolean(document.querySelector(".wsl-discard-hint"))'), false)
    await ui(`[...document.querySelectorAll('.wsl-folders button')].find(button => button.textContent.trim() === 'src').click()`)
    await until(async () => await ui(select('#wsl-folder') + '?.value') === parent, 'the parent folder')
    await until(() => ui(`[...document.querySelectorAll('.wsl-folders button')].some(button => button.textContent.trim() === 'taken')`), 'the parent listing')
    assert.equal(await text(submit), 'Clone into this Linux folder…')
    assert.equal(await ui(select(submit) + '.disabled'), false)
  }
  const idle = () => until(() => ui('Boolean(document.querySelector("#clone-source:enabled"))'), 'the form to be editable again', 60_000)
  const closeForm = async () => {
    await ui(`[...document.querySelectorAll('.input-dialog-actions button')].find(button => button.textContent.trim() === 'Cancel').click()`)
    await until(() => ui('!document.querySelector(".input-dialog")'), 'the dialog to close')
  }
  const downloading = folder => until(async () => (await text(status))?.includes('Downloading')
    && processes().some(entry => entry.cwd === parent + '/' + folder && /\bgit\b/.test(entry.cmd)), 'Linux Git to download into ' + folder, 60_000)

  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    await element('[aria-label="Add workspace"]')
    const before = (await state()).profiles.map(profile => profile.id)
    const target = parent + '/' + repository.folder

    // 1. Cancel at the confirmation: nothing is created in Linux and no workspace is added.
    await form(address, '')
    await capture('1-form')
    answer = 0
    await click(submit)
    await until(() => asked.length === 1, 'the confirmation')
    await idle()
    assert.equal(await text(alert), null)
    assert.match(asked[0].message, new RegExp(name))
    assert.ok(asked[0].detail.includes(address) && asked[0].detail.includes('WSL · ' + name + ' · ' + target), asked[0].detail)
    assert.match(asked[0].detail, /its own sign-in/)
    assert.deepEqual(inspect(repository.folder), { present: false })
    assert.ok(!launches.some(launch => launch.profile === 'clone'), 'Linux was not asked to clone')
    console.log('Verified the confirmation for ' + address + ' and that Cancel creates nothing in Linux')

    // 2. The real download by Linux Git, then the workspace.
    answer = 1
    await click(submit)
    const added = await until(async () => (await state()).profiles.find(profile => profile.wsl?.root === target), 'the cloned WSL workspace', 180_000)
    await until(() => ui('!document.querySelector(".input-dialog")'), 'the dialog to close')
    assert.deepEqual(added.wsl, { ...distro, root: target })
    assert.equal(added.manualSessionStart, true)
    const now = await state()
    assert.equal(now.activeProfileId, added.id)
    assert.deepEqual(now.tabs, [], 'no session was started')
    assert.equal(now.profiles.length, before.length + 1)
    const cloned = inspect(repository.folder)
    assert.equal(cloned.present, true)
    assert.equal(cloned.real, target)
    assert.equal(cloned.origin, address, 'the origin is exactly the confirmed address')
    assert.match(cloned.head, /^[0-9a-f]{40,64}$/)
    assert.ok(cloned.tracked > 0 && cloned.entries.includes('.git') && cloned.entries.length > 1, JSON.stringify(cloned))
    assert.equal(cloned.changed, '', 'the checkout matches the commit')
    assert.equal(cloned.mode, '700')
    assert.doesNotMatch(cloned.settings, /hookspath|insteadof|filter\.|followredirects/i)
    assert.deepEqual(launches.filter(launch => launch.profile === 'clone').map(launch => launch.root), [parent], 'one clone connection, started in the parent folder')
    assert.ok(await ui(`document.body.innerText.includes(${JSON.stringify(repository.folder)})`), 'the workspace is listed')
    await capture('2-workspace')
    console.log('Verified the clone of ' + address + ' at ' + target + ': ' + cloned.tracked + ' tracked files at ' + cloned.head.slice(0, 12) + ', workspace added with no session')

    // 3. The same repository again: the workspace already exists, so Linux is not asked.
    await form(address, '')
    await click(submit)
    assert.match(await until(() => text(alert), 'the duplicate refusal'), /already a workspace/)
    assert.equal(asked.length, 2, 'no confirmation for a duplicate')
    await closeForm()

    // 4. A folder that exists in Linux but is no workspace: Linux refuses in its own words.
    await form(address, 'taken')
    answer = 1
    await click(submit)
    assert.equal(await until(() => text(alert), 'the refusal of an existing folder', 60_000),
      'That destination already exists. Choose a new folder name or use Add workspace → WSL to open an existing folder.')
    assert.deepEqual(inspect('taken').entries, [], 'the existing folder was left alone')
    await capture('4-existing-folder')
    await closeForm()

    // 5. A host that nothing answers at: the fixed text, and the reserved folder is removed again.
    await form('https://127.0.0.1:9/owner/repo.git', 'nohost')
    answer = 1
    await click(submit)
    assert.equal(await until(() => text(alert), 'the unreachable host', 90_000), 'Git could not reach the host. Check the address and network connection.')
    assert.deepEqual(inspect('nohost'), { present: false })
    await closeForm()

    // 6. Cancel while Linux Git downloads: Git stops, and Desktop reports what Linux says is left.
    await form(hanging, 'cancelled')
    answer = 1
    await click(submit)
    await downloading('cancelled')
    await capture('6-downloading')
    assert.equal(await ui(`[...document.querySelectorAll('.input-dialog-actions button')].find(button => button.textContent.trim() === 'Cancel clone').disabled`), false)
    await ui(`[...document.querySelectorAll('.input-dialog-actions button')].find(button => button.textContent.trim() === 'Cancel clone').click()`)
    await idle()
    const stopped = inspect('cancelled')
    const message = await text(alert)
    if (stopped.present) assert.equal(message, 'Clone cancelled. Check for partial files at ' + parent + '/cancelled. No workspace was added.')
    else assert.equal(message, null)
    await until(() => !processes().some(entry => entry.cwd.startsWith(parent + '/cancelled')), 'Linux Git to stop after Cancel')
    console.log('Verified Cancel during a download: Linux Git stopped; ' + (stopped.present ? 'the partial folder was reported: ' + message : 'the empty folder was removed'))
    await closeForm()
    assert.equal((await state()).profiles.length, before.length + 1, 'only the one clone became a workspace')

    // 7. Quit while Linux Git downloads. The launcher then checks that nothing keeps running in Linux.
    await form(hanging, 'quit')
    answer = 1
    await click(submit)
    await downloading('quit')
    console.log('Quitting Desktop during a download')
    app.quit()
  }
  void run().catch(async error => {
    console.error(error)
    console.error('Linux processes: ' + JSON.stringify(processes()))
    console.error('WSL launches: ' + JSON.stringify(launches))
    console.error('Form: ' + JSON.stringify(await ui('document.querySelector(".input-dialog")?.innerText ?? null').catch(() => null)))
    if (win) await capture('failure').catch(() => {})
    app.exit(1)
  })
}
