// Opt in on Windows after building: node scripts/wsl-terminal-update-check.mjs Ubuntu
// Use a distro with interactive Bash and Readline bracketed paste enabled.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const name = process.argv[2]
assert.ok(process.platform === 'win32' && name, 'Supply a registered WSL distribution on Windows')
if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), name],
    { env, windowsHide: true, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill(), 150_000)
  try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0) }
  finally { clearTimeout(timer) }
} else {
  const { app } = await import('electron')
  const directory = resolve('test-results/wsl-terminal-update/' + Date.now())
  await mkdir(directory, { recursive: true })
  app.setPath('userData', directory)
  void run(app, directory).catch(error => { console.error(error); app.exit(1) })
}

async function run(app, directory) {
  await app.whenReady()
  const { terminalDistribution, wslEnvironment } = await import('../dist/src/main/wsl-process.js')
  const { spawnNodePty } = await import('../dist/src/main/node-pty-backend.js')
  const { ToolTerminals } = await import('../dist/src/main/tool-terminal.js')
  const manager = new ToolTerminals((file, args, options) => {
    // Keep this check's commands out of shell history.
    if (file.endsWith('wsl.exe')) {
      options.env.HISTFILE = '/dev/null'
      options.env.WSLENV += ':HISTFILE/u'
    }
    return spawnNodePty(file, args, options)
  })
  const ids = []
  const snapshot = () => {
    const batch = manager.updateTargets()
    assert.equal(batch.targets.length, ids.length, 'Check all panes')
    return batch
  }
  async function ready() {
    for (let i = 0; i < 150; i++) {
      try { return snapshot() } catch { await delay(100) }
    }
    return snapshot()
  }
  try {
    const distro = await terminalDistribution(name)
    assert.ok(distro)
    for (const id of ['workspace', 'standalone']) {
      const workspace = id === 'workspace'
      ids.push(id)
      const shell = await manager.start('p', id, 'wsl', { distro: name }, directory, wslEnvironment(), workspace ? { ...distro, root: '/' } : undefined)
      assert.equal(shell.status, 'running', shell.error)
      const write = text => manager.write('p', id, text)
      const output = () => manager.read('p', id).output
      const batch = await ready()
      await batch.verify()
      write('\x1b[I')
      write('\x1b[O')
      await delay(650)
      batch.check()
      write('\r')
      await ready()
      assert.doesNotMatch(output(), /command not found/)
      write("shopt -q login_shell && echo LOGIN_$((2+3)) || echo INTERACTIVE_$((2+3))\r")
      const beforeResize = await ready()
      assert.match(output(), workspace ? /INTERACTIVE_5/ : /LOGIN_5/)
      manager.resize('p', id, 100, 31)
      assert.throws(beforeResize.check, /activity changed/)
      await ready()
      for (const text of ['draft', '\x1b[A', 'echo "unfinished\r', 'read -e\r', 'sleep 12\r', 'true\rtypeahead']) {
        const consent = await ready()
        write(text)
        assert.throws(consent.check, /activity changed/)
        await delay(800)
        assert.throws(snapshot, /could not verify/, JSON.stringify(text))
        write('\x03')
      }
      await ready()
      write('sleep 20 & check_job=$!\r')
      await assert.rejects((await ready()).verify(), /jobs/)
      write('kill "$check_job" && wait "$check_job"\r')
      const clean = await ready()
      await clean.verify()
      clean.check()
      assert.doesNotMatch(output(), /\]697;/)
      console.log('Verified ' + id + ' prompt, focus, resize, input, foreground and background jobs')
    }
    ids.push('host')
    const windows = await manager.start('p', 'host', 'local', {}, null, {}, { ...distro, root: '/' }, true)
    assert.equal(windows.status, 'running', windows.error)
    const mixed = await ready()
    assert.equal(mixed.mode, 'mixed')
    await mixed.verify()
    mixed.check()
    for (const target of mixed.targets) manager.close(target.profileId, target.id)
    await Promise.all(mixed.targets.map(t => t.exited))
    assert.equal(manager.hasActive(), false)
    console.log('Verified mixed Windows/WSL update and exit events')
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    manager.dispose()
    app.exit(process.exitCode || 0)
  }
}
