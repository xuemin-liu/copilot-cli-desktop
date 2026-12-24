import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BashPrompt, idleShells, terminalUpdateBlocked, verifyShells } from './terminal-update.js'
import { ToolTerminals } from './tool-terminal.js'

test('only an uninterrupted primary Bash prompt with fresh readline evidence can qualify', async () => {
  assert.equal(BashPrompt.forLaunch('/bin/bash', { PROMPT_COMMAND: 'existing hook' }), undefined)
  assert.equal(BashPrompt.forLaunch('/usr/local/bin/bash', {}), undefined)
  const prompt = new BashPrompt()
  const nonce = prompt.command.match(/[0-9a-f-]{36}/)![0]
  const begin = `\x1b]697;${nonce};A\x07`, end = `\x1b]697;${nonce};B\x07`
  const text = '\x1b[?2004hcustom $ '
  const frame = begin + text + end
  const trials = [
    '\x1b]133;B\x07$ ', frame.replaceAll(nonce, 'fake'), text + end, begin + '$ ' + end,
    frame + 'draft', frame + '\x1b[?2004l', frame.slice(0, -1),
  ].map(data => { const other = new BashPrompt(); other.output(data.replaceAll(nonce, other.command.match(/[0-9a-f-]{36}/)![0])); return other })
  const wrapped = ['\x1b[K', '\x1b[0K'].map(clear => {
    const other = new BashPrompt()
    other.output(frame.replaceAll(nonce, other.command.match(/[0-9a-f-]{36}/)![0]) + clear)
    return other
  })
  assert.equal([...frame].map(c => prompt.output(c)).join(''), text)
  assert.equal(prompt.idle, false, 'allow queued PTY output to settle')
  await delay(550)
  assert.equal(prompt.idle, true)
  for (const other of wrapped) assert.equal(other.idle, true)
  for (const other of trials) assert.equal(other.idle, false)
  for (const input of ['draft', '\x1b[A', '\t', '\x12', '\x1b[200~text\x1b[201~', '\x1b[I', '\x1b[2;4R', 'cmd\rdraft']) {
    prompt.input(input)
    prompt.output(frame)
  }
  await delay(550)
  assert.equal(prompt.idle, false, 'input arriving ahead of a buffered prompt is still dirty')
  prompt.input('\r')
  prompt.output(text + end)
  await delay(550)
  assert.equal(prompt.idle, false, 'redraw alone cannot clear input')
})

test('process evidence requires a sleeping foreground leader alone in its tty, group and session', async () => {
  const shell = { pid: 71, start: '111' }
  const root = `71 ${process.pid} 71 71 71 pts/3 S`
  const unrelated = '82 1 82 82 82 pts/4 S'
  assert.equal(idleShells(root + '\n' + unrelated, [shell]), true)
  assert.equal(idleShells(root + '\n' + unrelated.replace(' S', ' t'), [shell]), true)
  for (const row of ['', unrelated, root.replace(' S', ' t'), 'bad', root.replace(' S', ' T'), root.replace(' S', ' R'), root.replace('pts/3', '?'),
    root.replace('71 pts', '82 pts'), '71 1 71 71 71 pts/3 S']) assert.equal(idleShells(row, [shell]), false, row)
  for (const row of ['bad', root, '82 71 82 82 -1 ? S', '82 1 71 82 -1 ? S', '82 1 82 71 -1 ? T', '82 1 82 82 82 pts/3 S']) {
    assert.equal(idleShells(root + '\n' + row, [shell]), false, row)
  }
  await assert.rejects(verifyShells([{ pid: -1, start: '111' }]), { message: terminalUpdateBlocked })
})

test('Linux Bash PTYs require an empty prompt, no jobs and unchanged consent across workspaces', {
  skip: process.platform !== 'linux', timeout: 30_000,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'desktop-update-'))
  const previous = process.env.SHELL
  process.env.SHELL = '/bin/bash'
  const manager = new ToolTerminals()
  const start = (profile: string, id: string) => manager.start(profile, id, 'local', {}, home, { HOME: home, PATH: '/usr/bin:/bin', HISTFILE: '/dev/null' })
  const write = (text: string) => manager.write('a', 'root', text)
  const ready = async () => {
    for (let i = 0; i < 100; i++) {
      try { return manager.updateTargets() } catch { await delay(50) }
    }
    return manager.updateTargets()
  }
  try {
    const starting = start('a', 'root')
    assert.throws(() => manager.updateTargets(), /could not verify/)
    const root = await starting
    assert.equal(root.status, 'running', root.error ?? 'Bash failed to start')
    await start('b', 'split')
    const initial = await ready()
    assert.equal(initial.targets.length, 2)
    await initial.verify()
    initial.check()
    assert.doesNotMatch(manager.read('a', 'root').output, /\]697;/)
    manager.resize('a', 'root', 115, 31)
    await delay(650)
    assert.throws(initial.check, /activity changed/, 'a redraw invalidates previous consent')
    const resized = await ready()
    const probing = resized.verify()
    write('draft')
    await probing
    assert.throws(resized.check, /activity changed/)
    assert.throws(() => manager.updateTargets(), /could not verify/)
    write('\x03')
    await ready()
    write('echo ' + 'x'.repeat(140) + '\r')
    const next = await ready()
    await next.verify()
    assert.throws(initial.check, /activity changed/)
    await assert.rejects(verifyShells([{ pid: root.pid!, start: '0' }]), /could not verify/)
    for (const command of ['read -e', "echo 'unfinished", 'sleep 5']) {
      write(command + '\r')
      await delay(650)
      assert.throws(() => manager.updateTargets(), /could not verify/, command)
      write('\x03')
      await ready()
    }
    const clean = await ready()
    await clean.verify()
    const split = clean.targets.find(target => target.id === 'split')!
    assert.ok('identity' in split)
    manager.write('b', 'split', 'exec sleep 15\r')
    const executable = () => readlink(`/proc/${split.identity.pid}/exe`)
    for (let i = 0; i < 100 && !(await executable()).endsWith('/sleep'); i++) await delay(25)
    assert.match(await executable(), /\/sleep$/)
    await assert.rejects(verifyShells([split.identity]), /could not verify/, 'exec preserves the PID and start time')
    manager.close('b', 'split')
    await start('b', 'split')
    await ready()
    const replacement = manager.updateTargets()
    manager.close('b', 'split')
    await start('b', 'split')
    await ready()
    assert.throws(replacement.check, /activity changed/, 'same tab with a new shell')
    const last = manager.updateTargets()
    write('exit\r')
    await last.targets.find(target => target.id === 'root')!.exited
    assert.throws(last.check, /activity changed/)
    assert.equal(manager.updateTargets().targets.length, 1)
    // Keep job notifications separate from checks for a clean prompt.
    manager.close('a', 'root')
    await start('a', 'root')
    await ready()
    write('sleep 20 &\r')
    await assert.rejects((await ready()).verify(), /could not verify/)
    write('kill -STOP %1; sleep .1; jobs -s\r')
    // Bash may report a job state change after the prompt. Either that
    // extra output or the process snapshot must keep installation blocked.
    await delay(800)
    assert.match(manager.read('a', 'root').output, /Stopped/)
    await assert.rejects(async () => manager.updateTargets().verify(), /could not verify/)
    // Bash can return early from wait for a stopped job. Confirm it sent
    // the signal, then let normal fixture disposal close the shell.
    write("kill -KILL %1 && printf 'job-%s' killed\r")
    for (let i = 0; i < 100 && !manager.read('a', 'root').output.includes('job-killed'); i++) await delay(25)
    assert.match(manager.read('a', 'root').output, /job-killed/)
  } finally {
    manager.dispose()
    if (previous === undefined) delete process.env.SHELL
    else process.env.SHELL = previous
    await rm(home, { recursive: true, force: true })
  }
})
