// Optional part of migration-electron-check.mjs. Only the native archive dialog is stubbed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, readDesktopConfig, writeDesktopConfig } from '../dist/src/main/desktop-config.js'
import { writeMigrationArchive } from '../dist/src/main/migration-archive.js'
import { fileEntry, portableDesktop } from '../dist/src/main/migration-inventory.js'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'
import { WslWorkspaces } from '../dist/src/main/wsl-workspaces.js'

/** Run by Linux Node, in its own home with no inherited Git settings. */
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, path] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-migration-') : path
  if (!/^\/tmp\/desktop-migration-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid fixture directory')
  const folder = base + '/Project one', moved = base + '/project one'
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
  if (action === 'create') try {
    fs.mkdirSync(folder)
    git(folder, 'init', '-q', '-b', 'main')
    git(folder, '-c', 'user.name=Check', '-c', 'user.email=check@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture')
    git(folder, 'worktree', 'add', '-q', '-b', 'feature', base + '/feature')
    fs.symlinkSync(folder, base + '/alias')
    return process.stdout.write(base)
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true })
    throw error
  }
  if (action === 'move') {
    fs.renameSync(folder, moved)
    git(moved, 'worktree', 'repair')
    git(moved, 'config', 'include.path', '../review-this-file')
    return
  }
  if (action === 'cleanup') return fs.rmSync(base, { recursive: true, force: true })
  throw Error('Unexpected fixture action')
}

export async function checkWslMigration(name, { root, output, settings, dialog, click, evaluate, waitFor }) {
  const distro = (await listWslDistributions()).find(d => d.name === name)
  assert.ok(distro, 'Pass the name of a registered WSL test distribution')
  const linux = (action, ...args) => {
    const command = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, ...args])
    return execFileSync(command.file, command.args, { cwd: command.cwd, env: command.env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
  }
  const desktop = join(root, 'desktop'), config = join(desktop, 'desktop.json')
  const zip = join(root, 'wsl.zip'), originalDialog = dialog.showOpenDialog
  const clients = new WslWorkspaces({ userData: () => desktop, profile: () => undefined, notify: () => assert.fail(),
    gitHost: { idle: () => false, confirm: async () => assert.fail() } })
  const registered = async () => (await readDesktopConfig(config)).profiles.filter(p => p.wsl)
  const search = text => evaluate("(() => { const input = document.querySelector('.settings-search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, " + JSON.stringify(text) + "); input.dispatchEvent(new Event('input', {bubbles:true})) })()")
  const enabled = label => waitFor(() => evaluate("[...document.querySelectorAll('button')].some(b => b.textContent === " + JSON.stringify(label) + " && !b.disabled)"), label)
  const capture = async filename => {
    await evaluate(`(() => {
      const control = document.querySelector('.migration-wsl select')
      const card = control.closest('.settings-card')
      const pane = document.querySelector('.settings-app')
      pane.scrollTop += card.getBoundingClientRect().top - 110
    })()`)
    await waitFor(() => evaluate(`(() => {
      const control = document.querySelector('.migration-wsl select')
      const card = control.closest('.settings-card')
      const { top, bottom } = control.getBoundingClientRect()
      return top > document.querySelector('.settings-search-bar').getBoundingClientRect().bottom
        && bottom < innerHeight && card.scrollWidth <= card.clientWidth
    })()`), 'WSL form is visible without horizontal scrolling')
    // Ask the hidden window to paint the newly scrolled controls before taking its screenshot.
    settings.webContents.invalidate()
    await settings.webContents.capturePage()
    await new Promise(resolve => setTimeout(resolve, 350))
    await writeFile(join(output, filename), (await settings.webContents.capturePage()).toPNG())
  }
  const choose = async path => {
    await waitFor(() => evaluate("[...document.querySelectorAll('.migration-wsl select:enabled option')].some(o => o.value === " + JSON.stringify(distro.guid) + ")"), 'distribution list')
    await evaluate("(() => { const select = document.querySelector('.migration-wsl select'); select.value = " + JSON.stringify(distro.guid) + "; select.dispatchEvent(new Event('change', {bubbles:true})) })()")
    if (path) await evaluate("(() => { const input = document.querySelector('.migration-wsl input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, " + JSON.stringify(path) + "); input.dispatchEvent(new Event('input', {bubbles:true})) })()")
  }
  const base = linux('create')
  try {
    const source = { ...distro, root: base + '/Project one' }, target = { ...distro, root: base + '/project one' }
    const verify = location => clients.verifyProfile(location, [base + '/feature'], new AbortController().signal)
    const before = await verify(source)
    assert.deepEqual(before.linked, [base + '/feature'])
    await assert.rejects(verify({ ...source, root: base + '/alias' }), /physical Linux folder/)
    await assert.rejects(verify({ ...source, guid: '00000000-0000-0000-0000-000000000000' }), /missing or was replaced/)
    const file = join(root, 'source.json')
    await writeDesktopConfig(file, { ...DEFAULT_DESKTOP_CONFIG, profiles: [createWorkspaceProfile(source)] })
    await writeMigrationArchive(zip, { version: 1, createdAt: new Date().toISOString(), platform: 'win32', appVersion: 'test',
      cliVersion: null, warnings: [], projects: [], entries: [] }, [fileEntry('desktop/preferences.json', 'desktop', await portableDesktop(file))])
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [zip] })
    await search('Desktop preferences and workspaces')
    await evaluate("(() => { const box = [...document.querySelectorAll('#migration-title ~ fieldset label')].find(l => l.textContent.includes('Desktop preferences')).querySelector('input'); if (!box.checked) box.click() })()")
    await click('Choose archive…')
    await enabled('Map WSL profile…')
    await click('Map WSL profile…')
    await choose()
    await enabled('Review import changes')
    await click('Review import changes')
    await enabled('Import selected')
    assert.ok(await evaluate("document.querySelector('.wsl-verification').textContent.includes('Verified')"))
    assert.equal((await registered()).length, 0)
    await capture('wsl-import.png')
    await search('')
    await click('Import selected')
    await enabled('Repair WSL workspace…')
    const [profile] = await registered()
    assert.deepEqual(profile.wsl, source)
    assert.deepEqual(profile.tabs, [])
    assert.ok(profile.manualSessionStart)
    linux('move', base)
    const after = await verify(target)
    assert.equal(after.git, 'includes')
    assert.deepEqual(after.linked, before.linked)
    for (const cancel of [true, false]) {
      await click('Repair WSL workspace…')
      await search('Repair WSL workspace')
      await choose(target.root)
      await enabled('Review repair')
      await click('Review repair')
      await enabled('Confirm repair')
      assert.ok(await evaluate("document.querySelector('.migration-wsl').textContent.includes('Review Git includes')"))
      if (cancel) await capture('wsl-repair.png')
      await search('')
      await click(cancel ? 'Cancel repair' : 'Confirm repair')
      await enabled('Repair WSL workspace…')
      const saved = await registered()
      assert.equal(saved.length, 1)
      assert.equal(saved[0].id, profile.id)
      assert.deepEqual(saved[0].wsl, cancel ? source : target)
      assert.deepEqual(saved[0].tabs, [])
    }
    console.log('[migration-check] Verified WSL ZIP mapping, linked checkout, Git trust preview, cancellation and repair in ' + name)
  } finally {
    clients.dispose()
    dialog.showOpenDialog = originalDialog
    linux('cleanup', base)
  }
}
