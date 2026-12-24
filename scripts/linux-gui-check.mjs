// Run under an outer X server. Each worktree launches the same single-instance GTK app.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { join, dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserWindow, nativeImage } from 'electron'

const python = '/usr/bin/python3'
const fixture = resolve('scripts/linux-gui-fixture.py')
const execute = promisify(execFile)
const read = async file => JSON.parse(await readFile(file, 'utf8'))

function invokeHelper(env, args, input = '') {
  return new Promise((accept, reject) => {
    const child = execFile(python, ['-I', env.COPILOT_DESKTOP_CONTROL_HELPER, ...args.map(String)],
      { env, timeout: 25000, cwd: env.TEST_CWD }, (error, stdout, stderr) => {
        if (error) { reject(new Error(stderr.trim() || error.message)); return }
        try { accept(JSON.parse(stdout)) } catch (e) { reject(e) }
      })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export async function checkVirtualDisplays({ first, click, panel, enabled, settings, create, state, invoke, waitFor, until, run, directory, win, workspace }) {
  const outer = join(directory, 'outer.json')
  const sentinel = spawn(python, ['-I', fixture, outer, 'outer'], { stdio: 'ignore' })
  const second = await create()
  const ids = [first, second]
  const start = async id => {
    await click(id, 'Start display')
    await waitFor(() => enabled(id), 'start virtual display ' + id)
    const tab = (await state()).tabs.find(t => t.id === id)
    const env = { ...process.env, WAYLAND_DISPLAY: 'wayland-invalid', GDK_BACKEND: 'wayland' }
    // Verify actual PTY injection, including process-specific state files.
    const entries = (await readFile('/proc/' + tab.processId + '/environ', 'utf8')).split('\0')
    for (const key of ['COPILOT_DESKTOP_CONTROL_STATE', 'COPILOT_DESKTOP_CONTROL_HELPER']) {
      env[key] = entries.find(item => item.startsWith(key + '='))?.slice(key.length + 1)
      assert.ok(env[key], 'missing ' + key)
    }
    env.TEST_CWD = (await execute('readlink', ['/proc/' + tab.processId + '/cwd'])).stdout.trim()
    assert.ok(env.TEST_CWD.startsWith(workspace + '.worktrees/'))
    // Pace each session separately under the normal ten-actions-per-second limit.
    // The run wrapper makes three calls (launch, status and mapped).
    let next = 0
    const act = async (args, input = '') => {
      await delay(Math.max(0, next - Date.now()))
      next = Date.now() + (args[0] === 'run' ? 375 : 125)
      return invokeHelper(env, args, input)
    }
    const helper = (...args) => act(args)
    const status = await helper('status')
    assert.equal(status.enabled, true)
    assert.notEqual(status.display, process.env.DISPLAY)
    const children = (await readFile('/proc/' + status.worker + '/task/' + status.worker + '/children', 'utf8')).trim().split(/\s+/).map(Number)
    assert.equal(children.length, 3)
    return { env, act, helper, status, children, cli: tab.processId, credential: await read(env.COPILOT_DESKTOP_CONTROL_STATE) }
  }
  const stopped = async session => {
    const pids = [session.status.worker, ...session.children, session.app?.pid].filter(Boolean)
    await waitFor(() => pids.every(pid => !existsSync('/proc/' + pid)) && (!session.root || !existsSync(session.root))
      && !existsSync(session.env.COPILOT_DESKTOP_CONTROL_STATE), 'remove session processes, runtime and credential')
    const { port, token } = session.credential
    const response = await fetch('http://127.0.0.1:' + port + '/desktop/status', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(response.status, 401)
    await response.text()
  }
  try {
    await waitFor(() => existsSync(outer), 'outer sentinel')
    const a = await start(first)
    const b = await start(second)
    assert.notEqual(a.status.display, b.status.display)
    assert.notEqual(a.env.TEST_CWD, b.env.TEST_CWD)
    assert.notEqual(a.env.COPILOT_DESKTOP_CONTROL_STATE, b.env.COPILOT_DESKTOP_CONTROL_STATE)
    console.log('[linux-gui] independent worktrees, displays and helper state')
    const launch = async (session, color) => {
      session.file = join(directory, color + '.json')
      session.app = await session.helper('run', '--', python, '-I', fixture, session.file, color)
      const app = await read(session.file)
      session.root = dirname(app.authority)
      assert.equal(app.pid, session.app.pid)
      assert.equal(app.display, session.status.display)
      assert.equal(app.wayland, null)
      assert.equal(app.tools, false)
      assert.equal(app.home, join(session.root, 'home'))
      assert.equal(app.runtime, join(session.root, 'runtime'))
      assert.equal(app.bus, 'unix:path=' + join(session.root, 'bus'))
      await assert.rejects(execute('xdpyinfo', ['-display', app.display], {
        env: { ...process.env, XAUTHORITY: '/dev/null' },
      }), /unable to open display/)
      const listed = await session.helper('windows')
      assert.deepEqual(listed.windows.map(w => w.pid), [app.pid])
      assert.equal((await session.helper('focus', session.app.window)).focused, true)
      const [x, y, width, height] = listed.windows[0].bounds
      session.x = x + Math.floor(width / 4)
      session.y = y + Math.floor(height / 4)
      session.capture = () => session.helper('screenshot', session.app.window)
    }
    await Promise.all([launch(a, 'red'), launch(b, 'green')])
    assert.notEqual(a.root, b.root)
    await delay(350)
    const [red, green] = await Promise.all([a.capture(), b.capture()])
    const rgb = (session, shot) => {
      const png = nativeImage.createFromPath(shot.path)
      const offset = (session.y * shot.width + session.x) * 4
      return [...png.toBitmap().subarray(offset, offset + 3)].reverse()
    }
    assert.deepEqual(rgb(a, red), [217, 44, 65])
    assert.deepEqual(rgb(b, green), [11, 171, 130])
    await assert.rejects(a.helper('click', green.frameId, a.x, a.y), /fresh screenshot/)
    const interact = async (session, frame, value) => {
      await session.helper('click', frame, session.x, session.y)
      await assert.rejects(session.helper('click', frame, session.x, session.y), /fresh screenshot/)
      const shot = await session.capture()
      await session.act(['type', shot.frameId], value)
      await waitFor(async () => (await read(session.file)).text === value, 'type ' + value)
      const result = await read(session.file)
      assert.equal(result.clicks, 1)
      assert.equal(result.activations, 1)
    }
    await Promise.all([interact(a, red.frameId, 'Red42'), interact(b, green.frameId, 'Green73')])
    const host = await read(outer)
    assert.deepEqual([host.activations, host.clicks, host.text], [1, 0, ''])
    console.log('[linux-gui] cookie rejection, distinct pixels, concurrent click/type and untouched host passed')

    const modal = async () => (await a.helper('windows')).windows.find(w => w.id !== a.app.window)
    await a.helper('key', (await a.capture()).frameId, 'enter')
    let dialog
    await waitFor(async () => (dialog = await modal())?.focused, 'modal above the target')
    const [left, top, width, height] = dialog.bounds
    const inside = [left + Math.floor(width / 2), top + Math.floor(height / 2)]
    await assert.rejects(a.helper('click', (await a.capture()).frameId, ...inside), /Another window/)
    await assert.rejects(a.helper('drag', (await a.capture()).frameId, a.x, a.y, ...inside), /Another window/)
    await assert.rejects(a.act(['type', (await a.capture()).frameId], 'misdirected'), /focus/)
    const dialogFrame = await a.helper('screenshot', dialog.id)
    await a.helper('key', dialogFrame.frameId, 'esc')
    await waitFor(async () => !(await modal()), 'dismiss modal by targeting it directly')
    assert.equal((await read(a.file)).clicks, 1)
    assert.equal((await read(a.file)).text, 'Red42')
    console.log('[linux-gui] covered click, drag endpoint and wrong keyboard focus refused')

    const restack = async order => {
      await writeFile(a.file.replace(/\.json$/, '.stack'), order)
      let clients
      await waitFor(async () => {
        clients = (await a.helper('windows')).windows
        return clients.length === (order === 'close' ? 1 : 2)
          && clients.findIndex(w => w.id === a.app.window && w.focused) === (order === 'above' ? 1 : 0)
      }, 'restack without changing keyboard focus: ' + order)
      return clients
    }
    const above = await restack('above')
    const covered = await a.capture()
    assert.deepEqual(rgb(a, covered), [217, 44, 65])
    const below = await restack('below')
    assert.deepEqual(below, [...above].reverse())
    await assert.rejects(a.helper('click', covered.frameId, a.x, a.y), /display changed/i)
    const raised = await a.capture()
    assert.deepEqual(rgb(a, raised), rgb(a, covered))
    assert.deepEqual(await restack('above'), above)
    await assert.rejects(a.act(['type', raised.frameId], 'stale'), /display changed/i)
    await restack('close')
    assert.equal((await read(a.file)).clicks, 1)
    assert.equal((await read(a.file)).text, 'Red42')
    console.log('[linux-gui] pure stacking changes with identical pixels cancelled click and type')

    const shot = await a.capture()
    const preview = await invoke('desktopControlPreview', first, shot.frameId)
    assert.ok(preview.startsWith('data:image/png;base64,'))
    await writeFile(shot.path, 'not an image')
    assert.equal(await invoke('desktopControlPreview', first, shot.frameId), preview)
    assert.equal(await invoke('desktopControlPreview', second, shot.frameId), null)
    assert.equal(JSON.stringify((await state()).desktopControl).includes('base64'), false)
    const section = await panel(first)
    await until(section + '.querySelector("img")?.naturalWidth === 640', 'actual last-frame preview')
    await writeFile(join(directory, 'linux-panel.png'), (await win.webContents.capturePage()).toPNG())
    await click(first, 'Pause')
    await assert.rejects(a.capture(), /paused/)
    await click(first, 'Resume')
    await assert.rejects(a.helper('click', shot.frameId, a.x, a.y), /fresh screenshot/)
    await invoke('popOutTab', second)
    let pop
    await waitFor(() => (pop = BrowserWindow.getAllWindows().find(w => w !== win && w.webContents.getURL().endsWith('index.html'))), 'second session pop-out')
    await until('document.querySelector(".session-window")', 'pop-out ready', pop.webContents)
    await assert.rejects(run(pop.webContents, 'window.copilotDesktop.desktopControlPreview(' + JSON.stringify(first) + ',' + JSON.stringify(shot.frameId) + ')'), /Invalid session tab/)
    await invoke('dockTab', second)
    await assert.rejects(a.helper('run', '--', '/usr/bin/xterm', '-e', '/bin/sleep', '20'), /terminal/)
    await delay(500)
    await assert.rejects(a.helper('run', '--', '/bin/true'), /exited|changed|No window/)
    assert.ok(await a.capture())
    console.log('[linux-gui] preview scoping, pause, terminal and no-window refusal passed')

    const server = await Promise.all(a.children.map(async pid => [pid, (await readFile('/proc/' + pid + '/comm', 'utf8')).trim()]))
    process.kill(server.find(([, name]) => name === 'Xvfb')[0], 'SIGTERM')
    await stopped(a)
    await assert.rejects(a.capture(), /Start the virtual display/)
    assert.ok(await b.capture())
    await click(second, 'Stop')
    await stopped(b)
    await invoke('restartTab', first)
    const restarted = await start(first)
    assert.notEqual(restarted.env.COPILOT_DESKTOP_CONTROL_STATE, a.env.COPILOT_DESKTOP_CONTROL_STATE)
    await invoke('restartTab', first)
    await stopped(restarted)
    const closing = await start(second)
    await invoke('unloadTab', second)
    await stopped(closing)
    const crashed = await start(first)
    const cliEnv = (await readFile('/proc/' + crashed.cli + '/environ', 'utf8')).split('\0')
    assert.ok(cliEnv.includes('COPILOT_DESKTOP_CONTROL_STATE=' + crashed.env.COPILOT_DESKTOP_CONTROL_STATE))
    process.kill(crashed.cli, 'SIGKILL')
    await stopped(crashed)
    await invoke('restartTab', first)
    const revoked = await start(first)
    await settings(false)
    await stopped(revoked)
    console.log('[linux-gui] daemon loss, Stop, restart, unload, CLI crash and settings cleanup passed', directory)
    await settings(true)
    const quitting = await start(first)
    await launch(quitting, 'red')
    await quitting.capture()
    return [quitting.root, quitting.env.COPILOT_DESKTOP_CONTROL_STATE,
      ...[quitting.status.worker, ...quitting.children, quitting.app.pid].map(pid => '/proc/' + pid)]
  } finally {
    sentinel.kill()
  }
}
