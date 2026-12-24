import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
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
const terminal = mode === 'no-job'
  ? (await import('node-pty')).spawn(windowsSystemExecutable('cmd.exe'), ['/d', '/q'], options)
  : natural
    ? await spawnNodePty(process.execPath, ['-e', mode === 'quiet' ? 'process.exitCode=37' : 'console.log("last-marker");process.exitCode=37'], options)
    : await spawnNodePty(windowsSystemExecutable('cmd.exe'), ['/d', '/q'], options)

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function waitFor(check: () => boolean, message: string): Promise<void> {
  const until = Date.now() + 12_000
  while (!check()) {
    if (Date.now() > until) assert.fail(message)
    await delay(20)
  }
}

const exits: number[] = []
let output = ''
terminal.onData(chunk => { output += chunk })
terminal.onExit(event => {
  exits.push(event.exitCode)
  // Both PtySession and tool terminals dispose on natural exit.
  if ('dispose' in terminal) terminal.dispose?.()
})
let child: number | undefined
try {
  const shell = terminal.pid!
  if (!natural) {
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
  if (natural || mode === 'survivor') assert.equal(exits[0], 37)
  if (mode === 'final-output') assert.match(output, /last-marker/)
  await delay(mode === 'survivor' ? 3000 : 250)
  assert.equal(exits.length, 1)
  assert.ok(!alive(shell))
  if (child) assert.equal(alive(child), mode === 'survivor', 'unexpected attached child lifetime')
  console.log('verified PTY exit')
} finally {
  if (child && alive(child)) process.kill(child)
  if ('dispose' in terminal) terminal.dispose?.()
}
