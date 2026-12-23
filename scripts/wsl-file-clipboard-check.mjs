// Opt in with a registered test distribution. Writes synthetic files to the live Windows clipboard.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkDistribution, listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9Qz8DAwMDEAAUAGxEBgQ8XrCQAAAAASUVORK5CYII='
const name = process.argv[2]
assert.ok(process.platform === 'win32' && name, 'Pass a Windows WSL test distribution name.')

// Run in native Linux Node, with all writes confined to a new private directory.
function fixture() {
  const fs = require('node:fs')
  const [, action, base, image] = process.argv
  if (action === 'create') {
    process.stdout.write(fs.mkdtempSync('/tmp/desktop-file-copy-'))
    return
  }
  if (!/^\/tmp\/desktop-file-copy-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Unexpected fixture')
  const root = base + '/project files/'
  if (action === 'remove') return fs.rmSync(base, { recursive: true })
  if (action === 'replace') {
    fs.renameSync(root + 'report.txt', root + 'old.txt')
    return fs.writeFileSync(root + 'report.txt', 'original')
  }
  if (action === 'delete') return fs.unlinkSync(root + 'report.txt')
  fs.mkdirSync(root)
  fs.writeFileSync(root + 'Test image.png', Buffer.from(image, 'base64'), { mode: 0o444 })
  fs.writeFileSync(root + 'Read me #100%.txt', 'Synthetic text\n', { mode: 0o444 })
  fs.writeFileSync(root + 'A.txt', 'Upper')
  fs.writeFileSync(root + 'a.txt', 'lower')
  fs.writeFileSync(root + 'report.txt', 'original')
  fs.writeFileSync(root + 'CON.txt', 'device')
  fs.symlinkSync('report.txt', root + 'alias.txt')
  for (const size of [3 * 1024 ** 2, 50 * 1024 ** 2, 50 * 1024 ** 2 + 1]) {
    fs.writeFileSync(root + size + '.txt', '')
    fs.truncateSync(root + size + '.txt', size)
  }
}

const distro = (await listWslDistributions()).find(item => item.name === name)
assert.ok(distro, 'Unknown WSL distribution')
const linux = (action, base = '') => {
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, base, png])
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
}

if (!process.versions.electron) {
  const base = linux('create')
  try {
    linux('populate', base)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    execFileSync((await import('electron')).default, [fileURLToPath(import.meta.url), name, base], { stdio: 'inherit', env, timeout: 240000, windowsHide: true })
  } finally {
    await checkDistribution(distro)
    linux('remove', base)
  }
} else {
  const { app, BrowserWindow, clipboard } = await import('electron')
  const base = process.argv[3]
  const root = base + '/project files'
  const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
  const directory = resolve('test-results/wsl-file-copy')
  await mkdir(directory, { recursive: true })
  const data = await mkdtemp(join(directory, 'run-'))
  app.setPath('userData', data)
  process.env.COPILOT_HOME = join(data, 'home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  const profile = { ...createWorkspaceProfile({ ...distro, root }), manualSessionStart: true }
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
    trayEnabled: false, automaticUpdateChecks: false, notifications: false, closeBehavior: 'quit' })
  void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })

  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    const until = async (check, label) => {
      const end = Date.now() + 30000
      while (Date.now() < end) {
        const value = await check()
        if (value) return value
        await new Promise(done => setTimeout(done, 50))
      }
      throw Error('Timed out waiting for ' + label)
    }
    const win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    const ui = code => win.webContents.executeJavaScript(code)
    const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
    await until(async () => (await ipc('getState')).activeProfileId === profile.id, 'active WSL profile')
    const receiver = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } })
    await receiver.loadURL('data:text/html,<div contenteditable autofocus>Paste here</div>')
    const panel = '.tool-file-host:not([hidden])'
    const button = label => `[...document.querySelectorAll('${panel} button')].find(b => b.textContent === '${label}')`
    const open = async path => {
      const result = await ipc('openFile', { profileId: profile.id, folder: root }, path, null)
      assert.deepEqual(result, { ok: true })
      await until(() => ui(`document.querySelector('${panel} .file-panel-title strong')?.textContent === ${JSON.stringify(path)} && !!${button('Copy file')}`), path)
      return (await ipc('toolsState')).projects.find(p => p.profileId === profile.id).activeId
    }
    for (const [path, expected] of [['Test image.png', Buffer.from(png, 'base64')], ['Read me #100%.txt', Buffer.from('Synthetic text\n')],
      ['A.txt', Buffer.from('Upper')], ['a.txt', Buffer.from('lower')], ['3145728.txt', null], ['52428800.txt', null]]) {
      await clipboard.writeText('before copy')
      await open(path)
      assert.equal(await clipboard.readText(), 'before copy')
      assert.equal(await ui(button('Copy file') + '.disabled'), false)
      await ui(button('Copy file') + '.click()')
      const notice = await until(() => ui(`document.querySelector('${panel} .file-panel-notice')?.textContent`), 'copy result')
      assert.equal(notice, 'File copied')
      const [item] = await clipboard.read()
      assert.equal(fileURLToPath((await (await item.getType('text/uri-list')).text()).trim()),
        '\\\\wsl.localhost\\' + name + (root + '/' + path).replaceAll('/', '\\'))
      const wc = receiver.webContents
      await wc.executeJavaScript(`
        document.querySelector('div').focus()
        window.result = new Promise(resolve => {
          addEventListener('paste', async event => {
            event.preventDefault()
            const files = event.clipboardData.files
            if (files.length !== 1) return resolve(null)
            const file = files[0]
            const data = new Uint8Array(await file.arrayBuffer())
            resolve([file.name, file.size, data.length < 1024 ? [...data] : data.every(byte => byte === 0)])
          }, { once: true })
          setTimeout(() => resolve('timeout'), 15000)
        })
        true`)
      wc.paste()
      assert.deepEqual(await wc.executeJavaScript('window.result'), [path, expected?.length ?? parseInt(path), expected ? [...expected] : true])
      await ui(button('Copy path') + '.click()')
      await until(async () => await clipboard.readText() === root + '/' + path, 'Linux path text')
      console.log('PASS native WSL paste', path)
    }
    const refused = async (path, message) => {
      const id = await open(path)
      assert.equal(await ui(button('Copy file') + '.disabled'), true)
      const { revision } = await ipc('fileRead', profile.id, id, null)
      await clipboard.writeText('sentinel')
      await assert.rejects(ipc('fileCommand', profile.id, id, 'copy-file', revision), message)
      assert.equal(await clipboard.readText(), 'sentinel')
      return id
    }
    const tooLarge = await refused('52428801.txt', /50 MiB/)
    await refused('CON.txt', /cannot be copied/)
    await ipc('toolsAction', profile.id, { type: 'select', id: tooLarge })
    await until(() => ui(`document.querySelector('${panel} .file-panel-title strong')?.textContent === '52428801.txt'`), 'oversized tab')
    assert.equal(await ui(button('Copy file') + '.disabled'), true)
    assert.equal((await ipc('openFile', { profileId: profile.id, folder: root }, 'alias.txt', null)).ok, false)
    const id = await open('report.txt')
    const { revision } = await ipc('fileRead', profile.id, id, null)
    await clipboard.writeText('sentinel')
    for (const action of ['replace', 'delete']) {
      linux(action, base)
      await assert.rejects(ipc('fileCommand', profile.id, id, 'copy-file', revision), /changed|unavailable/)
      assert.equal(await clipboard.readText(), 'sentinel')
    }
    console.log('PASS WSL limits, unsafe names, links, equal-byte replacement and missing file')
  }
}
