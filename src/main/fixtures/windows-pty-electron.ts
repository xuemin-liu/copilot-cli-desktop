import { app } from 'electron'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnNodePty } from '../node-pty-backend.js'
import { PtySession } from '../pty-session.js'
import type { PtyLike } from '../pty-backend.js'
import { stopBackgroundExec } from '../background-exec.js'
import { killWindowsProcessTree, taskkill } from '../process-tree.js'
import { windowsSystemExecutable } from '../resolve-copilot.js'
import { hasWindowsPtys, stopWindowsPtys } from '../windows-pty.js'
import { hasConsoleClient, windowsProcessInventory } from '../windows-process-watchdog.js'
import { confirmShell, type ShellCase, StartupCheckError } from './windows-pty-startup.js'
import { ConsoleCheckError, observeConsole } from './windows-pty-console.js'
import { checkFallbackTarget, FallbackCheckError, spawnFallbackTarget } from './windows-pty-fallback.js'

const root = process.argv[2]!
const node = process.argv[4]!
const report = (value: object): void => {
  writeFileSync(join(root, 'tmp'), JSON.stringify(value))
  renameSync(join(root, 'tmp'), join(root, 'report'))
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean, what: string | (() => string)): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!check()) {
    if (Date.now() >= deadline) {
      if (typeof what === 'function') throw new ConsoleCheckError(what())
      assert.fail(what)
    }
    await delay(25)
  }
}
const options = { cwd: root, cols: 120, rows: 24, env: process.env }
const cmd = windowsSystemExecutable('cmd.exe')
async function startShell(mode: ShellCase) {
  const pty = await spawnNodePty(cmd, ['/d', '/q'], options)
  let output = ''
  pty.onData(data => { output += data })
  let exited = false
  const done = new Promise<number>(resolve => pty.onExit(event => { exited = true; resolve(event.exitCode) }))
  pty.resize(112, 30)
  const launchGui = await confirmShell(mode, {
    write: command => pty.write(command), output: () => output, alive: () => alive(pty.pid!), exited: () => exited,
  })
  return { pty, done, output: () => output, launchGui }
}

async function shell(mode: ShellCase) {
  const started = await startShell(mode)
  const helper = [...windowsProcessInventory()].find(([, children]) => children.some(child => child.pid === started.pty.pid))![0]
  assert.notEqual(helper, process.pid)
  return { ...started, helper }
}

/** The console that comes with node-pty, as a Claude Code tab uses it: who answers, and how it ends. */
async function checkReports(): Promise<void> {
  const start = async (file: string, args: string[]) => {
    let pty: PtyLike | undefined
    const session = new PtySession({ file, args, cwd: root, cols: 112, rows: 30, sessionId: null, screenCli: 'claude', reportsStatus: true,
      monitorSessionPermissions: false, detectApprovals: false,
      spawnPty: async (...given) => pty = await spawnNodePty(...given) })
    let output = ''
    session.on('log', (text: string) => { output += text })
    const exit = new Promise<number>(resolve => session.once('exit', (event: { exitCode: number }) => resolve(event.exitCode)))
    await session.start()
    assert.equal(pty!.passesQueries, true)
    // Only once it has answered: a program is not attached to its console from the first moment.
    const children = () => observeConsole(process.pid, pty!.pid!, windowsProcessInventory, hasConsoleClient)
    return { session, pty: pty!, exit, output: () => output, children }
  }
  // Asks as Claude Code does, and then reports only if the first answer is about status reports.
  writeFileSync(join(root, 'program.cjs'), `
    process.stdin.setRawMode(true)
    let got = ''
    process.stdin.on('data', data => {
      got += data
      if (got.endsWith('q')) { console.log('last-' + 'marker'); process.exit(37) }
      if (/\\x1b\\[\\?[\\d;]+c$/.test(got)) {
        console.log('got-' + JSON.stringify(got).replaceAll('\\\\', '/'))
        process.stdout.write('\\x1b]7501;state=working:app=claude-code\\x1b\\\\')
        got = ''
      }
    })
    process.stdout.on('resize', () => console.log('size-' + process.stdout.columns))
    process.stdout.write('\\x1b]7501;?\\x1b\\\\\\x1b[c')
  `)
  const started = performance.now()
  const program = await start(node, ['program.cjs'])
  await until(() => program.session.reportedActivity === 'working', () => 'no report after ' + JSON.stringify(program.output()))
  // Unanswered, the console waits three seconds before it shows anything.
  assert.ok(performance.now() - started < 3_000, 'the console waited for an answer')
  assert.match(program.output(), /got-"\/u001b\]7501;\?\/u001b\/\/\/u001b\[\?1;2c"/)
  const children = program.children()
  program.session.resize(90, 24)
  await until(() => program.output().includes('size-90'), 'the program was not told about the new size')
  program.session.write('q')
  assert.equal(await program.exit, 37)
  assert.match(program.output(), /last-marker/)
  assert.equal(program.session.reportedActivity, null)
  await until(children.gone, children.failure)

  await assert.rejects(spawnNodePty(join(root, 'missing.exe'), [], { ...options, passQueries: true }))
  for (const way of ['stop', 'kill', 'lost'] as const) {
    const shell = await start(cmd, ['/d', '/q'])
    shell.session.write('echo typed-^after-start\r')
    await until(() => shell.output().includes('typed-after-start'), 'the shell did not answer')
    const children = shell.children()
    const helper = [...windowsProcessInventory()].find(([, children]) => children.some(child => child.pid === shell.pty.pid))![0]
    if (way === 'stop') await shell.session.stop()
    else if (way === 'kill') shell.pty.kill()
    else process.kill(helper)
    await shell.exit
    await until(children.gone, children.failure)
  }
  await until(() => !hasWindowsPtys(), 'a helper stayed behind')
  await stopBackgroundExec()
  report({ ok: true })
  app.exit(0)
}

async function check(): Promise<void> {
  if (process.argv[3] === 'reports') return checkReports()
  if (process.argv[3] === 'crash') {
    const { helper, pty } = await shell('crash')
    report({ helper, pid: pty.pid })
    return
  }
  // Before any successful native lookup populates the browser's job API.
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
  await checkFallbackTarget({
    start: () => spawnFallbackTarget(node),
    koffi, killTree: killWindowsProcessTree, alive,
    created: pid => windowsProcessInventory().get(process.pid)?.find(child => child.pid === pid)?.created,
    confirmGone: pid => until(() => !alive(pid), 'fallback left a child running without koffi'),
  })
  await assert.rejects(spawnNodePty(join(root, 'missing.exe'), [], options))
  const plain = await startShell('plain')
  const children = observeConsole(process.pid, plain.pty.pid!, windowsProcessInventory, hasConsoleClient)
  plain.pty.write('echo last-^marker & exit 37\r')
  assert.equal(await plain.done, 37)
  if (!plain.output().includes('last-marker')) throw new StartupCheckError('Missing final shell reply (mode=plain)')
  assert.ok(!hasWindowsPtys())
  await until(children.gone, children.failure)

  const lost = await shell('lost')
  process.kill(lost.helper)
  assert.equal(await lost.done, 1)
  assert.ok(!alive(lost.pty.pid!))

  const survivor = await shell('survivor')
  survivor.pty.write('start "" /b "' + node + '" -e "console.log(\'client-\'+process.pid+\'!\');setTimeout(()=>{},7000)"\r')
  const ready = /client-(\d+)!/
  await until(() => ready.test(survivor.output()), 'no attached client')
  const client = Number(ready.exec(survivor.output())![1])
  survivor.pty.write('exit 37\r')
  assert.equal(await survivor.done, 37)
  assert.ok(alive(client) && alive(survivor.helper))
  await until(() => !hasWindowsPtys(), 'owner retained after last client left')

  // Unlike start /b, this child has its own console. Its host and the child
  // are both in the job, but neither needs the original PTY to stay open.
  writeFileSync(join(root, 'separate.cjs'), "require('fs').writeFileSync('independent', String(process.pid));setTimeout(()=>{},60000)")
  const ps = windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe')
  const separate = await spawnNodePty(ps, ['-NoProfile', '-NonInteractive', '-Command',
    "Start-Process -FilePath $env:TEST_NODE -ArgumentList separate.cjs -WindowStyle Hidden; exit 37"],
    { ...options, env: { ...process.env, TEST_NODE: node } })
  separate.onData(() => {})
  const done = new Promise<number>(resolve => separate.onExit(event => resolve(event.exitCode)))
  await until(() => existsSync(join(root, 'independent')) && !!readFileSync(join(root, 'independent'), 'utf8'), 'missing independent console')
  const separatePid = Number(readFileSync(join(root, 'independent'), 'utf8'))
  try {
    assert.equal(await done, 37)
    assert.ok(!hasWindowsPtys(), 'separate console retained the PTY helper')
    assert.ok(alive(separatePid))
  } finally { if (alive(separatePid)) process.kill(separatePid) }

  // Withhold credits by attaching no listener, then stop the paused program.
  const flood = await spawnNodePty(node, ['-e', "require('fs').writeFileSync('printing','');process.stdout.write('A'.repeat(2000000));setInterval(()=>{},1000)"], options)
  await until(() => existsSync(join(root, 'printing')), 'output producer did not start')
  await delay(1500)
  let received = 0
  flood.onData(text => { received += text.length })
  assert.ok(received > 0 && received <= 384 * 1024, String(received))
  await flood.stopTree!()
  assert.ok(!alive(flood.pid!))

  await stopBackgroundExec()
  const fallback = await shell('fallback')
  assert.ok(await taskkill(fallback.pty.pid!))
  await fallback.done
  assert.ok(!alive(fallback.pty.pid!))

  for (const mode of ['tree', 'console'] as const) {
    const { pty, done, launchGui } = await shell(mode)
    const path = join(root, mode + '.js')
    writeFileSync(path, `
      var fs = new ActiveXObject('Scripting.FileSystemObject');
      var dir = fs.GetParentFolderName(WScript.ScriptFullName);
      fs.CreateTextFile(fs.BuildPath(dir, '${mode}-ready')).Close();
      while (fs.FolderExists(dir) && !fs.FileExists(fs.BuildPath(dir, 'check'))) WScript.Sleep(50);
      if (!fs.FolderExists(dir)) WScript.Quit(0);
      fs.CreateTextFile(fs.BuildPath(dir, '${mode}-done')).Close();
      fs.MoveFile(fs.BuildPath(dir, '${mode}-done'), fs.BuildPath(dir, '${mode}-alive'));
    `)
    // cmd /c is a short-lived intermediary. The independent GUI outlives the session.
    await launchGui('cmd /d /c start "" "' + windowsSystemExecutable('wscript.exe') + '" //B //T:90 "' + path + '"',
      () => existsSync(join(root, mode + '-ready')))
    if (mode === 'tree') await pty.stopTree!()
    else { pty.kill(); pty.dispose!() }
    await done
    assert.ok(!alive(pty.pid!))
  }
  await stopWindowsPtys()
  assert.ok(!hasWindowsPtys())
  report({ ok: true })
  app.exit(0)
}
app.setPath('userData', join(root, 'data'))
app.disableHardwareAcceleration()
void app.whenReady().then(check).catch(error => {
  const diagnostic = error instanceof FallbackCheckError || error instanceof ConsoleCheckError || error instanceof StartupCheckError
  report({ error: diagnostic ? error.message : String(error.stack) })
  app.exit(1)
})
