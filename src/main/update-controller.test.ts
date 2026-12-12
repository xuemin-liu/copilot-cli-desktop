import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { updateFormat, type UpdateFormat } from './update-artifact.js'
import { DesktopUpdateController, formatUpdateError, type UpdateAdapter } from './update-controller.js'

const version = '0.2.0'
const deb = 'Copilot-CLI-Desktop-0.2.0-amd64.deb'
const appImage = 'Copilot-CLI-Desktop-0.2.0-x86_64.AppImage'
const exe = 'Copilot-CLI-Desktop-Setup-0.2.0.exe'
const sha512 = createHash('sha512').update('installer').digest('base64')

class FakeUpdateAdapter extends EventEmitter implements UpdateAdapter {
  autoDownload = true
  autoInstallOnAppQuit = true
  checkCalls = 0
  downloadCalls = 0
  installCalls: unknown[][] = []
  available = true
  files = [appImage, deb].map(url => ({ url, sha512 }))
  path = ''
  async checkForUpdates() {
    this.checkCalls++
    return { isUpdateAvailable: this.available, updateInfo: { version, files: this.files } }
  }
  async downloadUpdate() {
    this.downloadCalls++
    this.emit('update-downloaded', { version, downloadedFile: this.path })
    return [this.path]
  }
  quitAndInstall(...args: unknown[]): void { this.installCalls.push(args) }
}

async function fixture(t: TestContext, format: UpdateFormat = 'deb') {
  const dir = await mkdtemp(join(tmpdir(), 'update-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const adapter = new FakeUpdateAdapter()
  if (format === 'exe') adapter.files = [{ url: exe, sha512 }]
  adapter.path = join(dir, format === 'deb' ? deb : format === 'AppImage' ? appImage : exe)
  await writeFile(adapter.path, 'installer')
  const controller = new DesktopUpdateController(adapter, '0.1.0', format)
  return { dir, adapter, controller }
}

test('only packaged supported formats update, and inherited AppImage variables cannot target another app', () => {
  const root = tmpdir()
  const resources = join(root, 'resources')
  const image = { APPIMAGE: join(root, 'Desktop.AppImage'), APPDIR: root }
  assert.equal(updateFormat(true, 'linux', 'x64', resources, image, 'deb'), 'AppImage')
  assert.equal(updateFormat(true, 'linux', 'x64', resources, { ...image, APPDIR: join(root, 'other') }, 'deb'), 'deb')
  assert.equal(updateFormat(true, 'linux', 'x64', resources, {}, 'rpm'), null)
  assert.equal(updateFormat(true, 'linux', 'arm64', resources, {}, 'deb'), null)
  assert.equal(updateFormat(true, 'darwin', 'x64', resources, {}, ''), null)
  assert.equal(updateFormat(true, 'win32', 'x64', resources, {}, ''), 'exe')
  assert.equal(updateFormat(false, 'win32', 'x64', resources, {}, ''), null)
  assert.equal(new DesktopUpdateController(null, version, null).snapshot.canCheck, false)
})

test('check-only and opt-out during a background check leave manual download available', async t => {
  const { adapter, controller } = await fixture(t)
  assert.equal(adapter.autoDownload, false)
  assert.equal(adapter.autoInstallOnAppQuit, false)
  adapter.available = false
  assert.equal((await controller.check()).status, 'up-to-date')
  adapter.available = true
  let enabled = true
  const pending = controller.check(() => enabled)
  enabled = false
  assert.equal((await pending).canDownload, true)
  assert.equal(adapter.downloadCalls, 0)
  await controller.download()
  assert.equal(controller.snapshot.canInstall, true)
})

test('re-enabling automatic checks after a manual check picks up an available release', async t => {
  const { adapter, controller } = await fixture(t)
  assert.equal((await controller.check()).status, 'available')
  assert.equal((await controller.check(() => true)).status, 'downloaded')
  assert.equal(adapter.downloadCalls, 1)
})

test('automatic downloads serialize, verify before ready and never invoke a deb installer', async t => {
  const { adapter, controller, dir } = await fixture(t)
  const states: string[] = []
  controller.on('state-changed', () => states.push(controller.snapshot.status))
  const auto = () => controller.check(() => true)
  await Promise.all([auto(), auto(), controller.download()])
  await auto()
  assert.deepEqual(states, ['checking', 'available', 'downloading', 'downloaded'])
  assert.equal(adapter.checkCalls, 1)
  assert.equal(adapter.downloadCalls, 1)
  const copy = await controller.prepareInstall(join(dir, 'Downloads'))
  assert.ok(copy && copy !== adapter.path)
  assert.equal(basename(copy), deb)
  assert.equal(await readFile(copy, 'utf8'), 'installer')
  assert.throws(() => controller.install())
  assert.deepEqual(adapter.installCalls, [])
})

test('missing, ambiguous, wrong architecture or invalid digest refuses before download', async t => {
  const { adapter, controller } = await fixture(t)
  for (const files of [[{ url: appImage, sha512 }], [{ url: deb, sha512: '' }], [{ url: deb, sha512: 'broken' }],
    [{ url: deb.replace('amd64', 'arm64'), sha512 }], [{ url: deb, sha512 }, { url: deb, sha512 }]]) {
    adapter.files = files
    assert.equal((await controller.check(() => true)).status, 'error')
  }
  assert.equal(adapter.downloadCalls, 0)
})

test('a bad download event or modified cache cannot authorize an install', async t => {
  const { adapter, controller } = await fixture(t)
  await writeFile(adapter.path, 'corrupt')
  assert.equal((await controller.check(() => true)).status, 'error')
  await assert.rejects(lstat(adapter.path), { code: 'ENOENT' })
  await writeFile(adapter.path, 'installer')
  assert.equal((await controller.check(() => true)).status, 'downloaded')
  await writeFile(adapter.path, 'substituted')
  await assert.rejects(controller.prepareInstall(tmpdir()), /checksum/)
  assert.equal(controller.snapshot.canInstall, false)
  await assert.rejects(lstat(adapter.path), { code: 'ENOENT' })
  await writeFile(adapter.path, 'installer')
  assert.equal((await controller.check(() => true)).status, 'downloaded')
})

test('an unexpected filename cannot authorize deletion', async t => {
  const { adapter, controller, dir } = await fixture(t)
  adapter.path = join(dir, 'unrelated.deb')
  await writeFile(adapter.path, 'other')
  assert.equal((await controller.check(() => true)).status, 'error')
  assert.equal(await readFile(adapter.path, 'utf8'), 'other')
})

test('a symlink is not a regular installer', { skip: process.platform === 'win32' }, async t => {
  const { adapter, controller, dir } = await fixture(t)
  await rm(adapter.path)
  await writeFile(join(dir, 'target'), 'installer')
  await symlink(join(dir, 'target'), adapter.path)
  assert.equal((await controller.check(() => true)).status, 'error')
  await assert.rejects(lstat(adapter.path), { code: 'ENOENT' })
  assert.equal(await readFile(join(dir, 'target'), 'utf8'), 'installer')
})

test('Windows and AppImage restart only on request and recover from a no-op installer', async t => {
  for (const format of ['exe', 'AppImage'] as const) {
    const { adapter, controller, dir } = await fixture(t, format)
    assert.throws(() => controller.install(), /No downloaded update/)
    await controller.check()
    assert.equal(adapter.downloadCalls, 0)
    await controller.download()
    assert.equal(await controller.prepareInstall(dir), null)
    assert.deepEqual(adapter.installCalls, [])
    controller.install()
    assert.deepEqual(adapter.installCalls, [[false, true]])
    controller.installationDidNotQuit()
    assert.equal(controller.snapshot.canCheck, true)
    assert.match(controller.snapshot.message, /did not close/)
  }
})

test('formatUpdateError redacts query strings and maps common network errors', () => {
  assert.match(formatUpdateError(new Error('Request failed: 404')), /No published desktop release/)
  assert.match(formatUpdateError(new Error('getaddrinfo ENOTFOUND example.com')), /could not be reached/)
  assert.doesNotMatch(
    formatUpdateError(new Error('https://example.com/download?token=secret123')),
    /secret123/,
  )
})
