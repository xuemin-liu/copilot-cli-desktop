import { app } from 'electron'
import assert from 'node:assert/strict'
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnNodePty } from '../node-pty-backend.js'
import { stopBackgroundExec } from '../background-exec.js'
import { taskkill } from '../process-tree.js'
import { windowsSystemExecutable } from '../resolve-copilot.js'
import { hasWindowsPtys, stopWindowsPtys } from '../windows-pty.js'
import { windowsProcessInventory } from '../windows-process-watchdog.js'

const root = process.argv[2]!
const node = process.argv[4]!
const report = (value: object): void => {
  writeFileSync(join(root, 'tmp'), JSON.stringify(value))
  renameSync(join(root, 'tmp'), join(root, 'report'))
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!check()) { assert.ok(Date.now() < deadline, what); await delay(25) }
}
const options = { cwd: root, cols: 120, rows: 24, env: process.env }
const cmd = windowsSystemExecutable('cmd.exe')
async function shell() {
  const pty = await spawnNodePty(cmd, ['/d', '/q'], options)
  let output = ''
  pty.onData(data => { output += data })
  const done = new Promise<number>(resolve => pty.onExit(event => resolve(event.exitCode)))
  pty.resize(112, 30)
  pty.write('echo hello-pty\r')
  await until(() => output.includes('hello-pty'), 'missing shell output')
  const helper = [...windowsProcessInventory()].find(([, children]) => children.some(child => child.pid === pty.pid))![0]
  assert.notEqual(helper, process.pid)
  return { pty, done, helper, output: () => output }
}

async function check(): Promise<void> {
  if (process.argv[3] === 'crash') {
    const { helper, pty } = await shell()
    report({ helper, pid: pty.pid })
    return
  }
  await assert.rejects(spawnNodePty(join(root, 'missing.exe'), [], options))
  const plain = await shell()
  const children = windowsProcessInventory().get(plain.helper)!
  plain.pty.write('echo last-marker & exit 37\r')
  assert.equal(await plain.done, 37)
  assert.match(plain.output(), /last-marker/)
  assert.ok(!hasWindowsPtys())
  await until(() => children.every(child => !alive(child.pid)), 'console host left behind')

  const lost = await shell()
  process.kill(lost.helper)
  assert.equal(await lost.done, 1)
  assert.ok(!alive(lost.pty.pid!))

  const survivor = await shell()
  survivor.pty.write('start "" /b "' + node + '" -e "console.log(\'client-\'+process.pid+\'!\');setTimeout(()=>{},7000)"\r')
  const ready = /client-(\d+)!/
  await until(() => ready.test(survivor.output()), 'no attached client')
  const client = Number(ready.exec(survivor.output())![1])
  survivor.pty.write('exit 37\r')
  assert.equal(await survivor.done, 37)
  assert.ok(alive(client) && alive(survivor.helper))
  await until(() => !hasWindowsPtys(), 'owner retained after last client left')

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
  const fallback = await shell()
  assert.ok(await taskkill(fallback.pty.pid!))
  await fallback.done
  assert.ok(!alive(fallback.pty.pid!))

  for (const mode of ['tree', 'console']) {
    const { pty, done } = await shell()
    const path = join(root, mode + '.js')
    writeFileSync(path, `
      var fs = new ActiveXObject('Scripting.FileSystemObject');
      var dir = fs.GetParentFolderName(WScript.ScriptFullName);
      fs.CreateTextFile(fs.BuildPath(dir, '${mode}-ready')).Close();
      while (!fs.FileExists(fs.BuildPath(dir, 'check'))) WScript.Sleep(50);
      fs.CreateTextFile(fs.BuildPath(dir, '${mode}-done')).Close();
      fs.MoveFile(fs.BuildPath(dir, '${mode}-done'), fs.BuildPath(dir, '${mode}-alive'));
    `)
    // cmd /c is a short-lived intermediary. The independent GUI outlives the session.
    pty.write('cmd /d /c start "" "' + windowsSystemExecutable('wscript.exe') + '" //B //T:90 "' + path + '"\r')
    await until(() => existsSync(join(root, mode + '-ready')), 'GUI app did not start')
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
void app.whenReady().then(check).catch(error => { report({ error: String(error.stack) }); app.exit(1) })
