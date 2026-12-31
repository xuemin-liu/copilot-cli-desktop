import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnNodePty } from '../node-pty-backend.js'
import { windowsSystemExecutable } from '../resolve-copilot.js'

// Run only in the isolated test process, with the packaged Electron fork restriction.
const mode = process.argv[2]
Object.defineProperty(process.versions, 'electron', { value: 'fixture' })
Object.defineProperty(process, 'type', { value: 'browser' })
childProcess.fork = () => { throw new Error('Desktop cannot fork a console helper') }

const natural = mode === 'quiet' || mode === 'final-output'
const options = { cols: 120, rows: 24, cwd: process.cwd(), env: process.env }
const terminal = mode === 'no-job' || mode === 'resize-close'
  ? (await import('node-pty')).spawn(windowsSystemExecutable('cmd.exe'), ['/d', '/q'], options)
  : natural
    ? await spawnNodePty(process.execPath, ['-e', mode === 'quiet' ? 'process.exitCode=37' : 'console.log("last-marker");process.exitCode=37'], options)
    : await spawnNodePty(windowsSystemExecutable('cmd.exe'), ['/d', '/q'], options)

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function waitFor(check: () => boolean, message: string | (() => string)): Promise<void> {
  const until = Date.now() + 12_000
  while (!check()) {
    if (Date.now() > until) assert.fail(typeof message === 'string' ? message : message())
    await delay(20)
  }
}

const exits: number[] = []
let output = ''
const startedAt = performance.now()
const elapsed = () => Math.round(performance.now() - startedAt)
let firstDataMs: number | undefined
terminal.onData(chunk => {
  if (chunk) firstDataMs ??= elapsed()
  output += chunk
})
terminal.onExit(event => {
  exits.push(event.exitCode)
  // Both PtySession and tool terminals dispose on natural exit.
  if ('dispose' in terminal) terminal.dispose?.()
})
let child: number | undefined
let gui: string | undefined
let guiStartedMs: number | undefined
try {
  const shell = terminal.pid!
  if (mode === 'resize-close') {
    assert.ok('pause' in terminal)
    // Hold the first output until the shell is gone so queued layout work
    // runs after the native exit callback.
    const pty = terminal as typeof terminal & { _socket: import('node:net').Socket, _agent: { exitCode?: number } }
    pty.pause()
    await waitFor(() => pty._socket.readableLength > 0, 'missing buffered shell output')
    assert.equal(output, '')
    pty.resize(123, 30)
    process.kill(shell)
    pty.kill()
    await waitFor(() => pty._agent.exitCode !== undefined, 'missing native exit')
    pty.resume()
  } else if (!natural) {
    if (mode === 'kill' || mode === 'dispose' || mode === 'drain') {
      // ConPTY can send setup bytes before cmd processes its first command.
      // Keep the shell's 12 s limit. An early reply leaves the GUI more of the same 24 s total.
      const token = randomUUID().slice(0, 8)
      let shellReadyMs: number | undefined
      let launchMs: number | undefined
      let launchReplyMs: number | undefined
      const checkStartup = (timedOut = false) => {
        const shellAlive = alive(shell)
        const ptyExitReceived = exits.length > 0
        const launchReply = launchMs === undefined ? 'none'
          : output.includes(`pty-refused-${token}`) ? 'refused'
          : output.includes(`pty-sent-${token}`) ? 'sent' : 'none'
        if (launchReply !== 'none') launchReplyMs ??= elapsed()
        if (shellAlive && !ptyExitReceived && launchReply !== 'refused' && !timedOut) return
        const reason = !shellAlive || ptyExitReceived ? 'Shell exited during startup'
          : launchReply === 'refused' ? 'Shell refused GUI launch'
          : firstDataMs === undefined ? 'No PTY output'
          : launchMs === undefined ? 'Shell did not respond' : 'GUI child did not start'
        const now = elapsed()
        assert.fail(`${reason} (elapsedMs=${now}, firstDataMs=${firstDataMs ?? 'none'}, ` +
          `shellReadyMs=${shellReadyMs ?? 'none'}, launchMs=${launchMs ?? 'none'}, ` +
          `launchReply=${launchReply}, launchReplyMs=${launchReplyMs ?? 'none'}, ` +
          `guiWaitMs=${launchMs === undefined ? 'none' : now - launchMs}, ` +
          `shellAlive=${shellAlive}, ptyExitReceived=${ptyExitReceived})`)
      }
      const waitForStartup = async (until: number, ready: () => boolean) => {
        while (!ready()) {
          checkStartup(performance.now() >= until)
          await delay(20)
        }
        checkStartup()
      }

      // Only cmd removes the carets. Echoed commands cannot match the replies.
      terminal.write(`echo pty-^responsive-${token}\r`)
      await waitForStartup(startedAt + 12_000, () => output.includes(`pty-responsive-${token}`))
      shellReadyMs = elapsed()

      // A GUI app launched from the shell shares its watchdog job, but isn't
      // attached to the console. Ask it to acknowledge a file after close.
      gui = mkdtempSync(join(tmpdir(), 'pty-gui-'))
      const script = join(gui, 'windowless.js')
      writeFileSync(script, `
        var fs = new ActiveXObject('Scripting.FileSystemObject');
        var dir = fs.GetParentFolderName(WScript.ScriptFullName);
        fs.CreateTextFile(fs.BuildPath(dir, 'started')).Close();
        var check = fs.BuildPath(dir, 'check');
        while (fs.FolderExists(dir) && !fs.FileExists(check)) WScript.Sleep(50);
        if (!fs.FileExists(check)) WScript.Quit(0);
        fs.CreateTextFile(fs.BuildPath(dir, 'done')).Close();
        fs.MoveFile(fs.BuildPath(dir, 'done'), fs.BuildPath(dir, 'survived'));
      `)
      checkStartup()
      launchMs = elapsed()
      // A synchronous start error can fail fast. A successful return doesn't prove the script ran.
      terminal.write(`start "" "${windowsSystemExecutable('wscript.exe')}" //B //T:35 "${script}"` +
        ` && echo pty-^sent-${token} || echo pty-^refused-${token}\r`)
      await waitForStartup(startedAt + 24_000, () => existsSync(join(gui!, 'started')))
      guiStartedMs = elapsed()
    }
    // start /b leaves a separate console client behind when cmd exits.
    terminal.write(`start "" /b "${process.execPath}" -e "console.log('ready-'+process.pid+'!');setTimeout(()=>{},35000)"\r`)
    const ready = /ready-(\d+)!/
    await waitFor(() => ready.test(output), 'attached child did not start')
    child = Number(ready.exec(output)![1])
    assert.ok(alive(child) && alive(shell))
    if (mode === 'survivor' || mode === 'drain') {
      terminal.write('exit /b 37\r')
      await waitFor(() => !alive(shell), 'shell did not exit')
      assert.ok(alive(child))
      assert.equal(exits.length, 0, 'expected the shell output drain interval')
    }
    if (mode === 'dispose') {
      assert.ok('dispose' in terminal && terminal.dispose)
      terminal.dispose()
    } else if (mode !== 'survivor') {
      terminal.kill()
      if ('dispose' in terminal) terminal.dispose?.()
    }
  }
  await waitFor(() => exits.length > 0, 'missing PTY exit')
  if (mode === 'resize-close') assert.ok(output.length > 0)
  if (natural || mode === 'survivor') assert.equal(exits[0], 37)
  if (mode === 'final-output') assert.match(output, /last-marker/)
  await delay(mode === 'survivor' ? 3000 : 250)
  assert.equal(exits.length, 1)
  assert.ok(!alive(shell))
  if (child) assert.equal(alive(child), mode === 'survivor', 'unexpected attached child lifetime')
  if (gui) {
    writeFileSync(join(gui, 'check'), '')
    // The script's 35 s limit also includes time spent starting up.
    await waitFor(() => existsSync(join(gui!, 'survived')), () =>
      `GUI did not acknowledge terminal close (guiStartedMs=${guiStartedMs}, elapsedMs=${elapsed()})`)
  }
  console.log('verified PTY exit')
} finally {
  if (child && alive(child)) process.kill(child)
  if ('dispose' in terminal) terminal.dispose?.()
  if (gui) await rm(gui, { recursive: true, force: true, maxRetries: 8 })
}
