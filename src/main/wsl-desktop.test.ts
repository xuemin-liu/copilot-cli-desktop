import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { wslLaunch } from './wsl-process.js'
import { encodeFrame, FrameReader, type WslRequest } from './wsl-protocol.js'

// Exercise the shipped worker, launcher, descendant shell helper and private socket. Only the CLI and the
// Windows responses are stand-ins. No contact with a real session store, Windows desktop or model.
test('WSL desktop helper keeps files on Linux and verifies the sole live Copilot launch', {
  skip: process.platform !== 'linux', timeout: 60_000,
}, async t => {
  const root = await mkdtemp('/tmp/desktop-wsl-')
  const env = { HOME: root, COPILOT_HOME: root, PATH: '/usr/local/bin:/usr/bin:/bin' }
  const id = randomUUID(), launchId = randomUUID()
  const worker = spawn(process.execPath, [fileURLToPath(new URL('./wsl-worker.bundle.mjs', import.meta.url)), 'tools', root], { env })
  t.after(async () => {
    if (worker.exitCode === null && !worker.signalCode) {
      const closed = once(worker, 'close')
      worker.stdin.end()
      await closed
    }
    await rm(root, { recursive: true, force: true })
  })
  const messages = new EventEmitter()
  const ticket = 'b'.repeat(24)
  let polls = 0, shots = 0
  const requests: unknown[] = []
  const reader = new FrameReader(({ event, id, request, result, error }) => {
    if (event === 'ready') return void messages.emit('ready')
    if (event !== 'relay') return void messages.emit('reply', result, error)
    const { tool } = request as { tool: { command: string } }
    requests.push(tool)
    const reply = (value: unknown) => worker.stdin.write(encodeFrame({ id, relayResult: { ok: true, message: JSON.stringify(value) } }))
    if (tool.command === 'status') {
      // Windows must be able to request another proof while the reverse call is outstanding.
      void proof().then(value => reply({ proof: value }))
      return
    }
    const value = tool.command === 'acquire' ? [
      { state: 'waiting', ticket }, { state: 'active', ticket, confirm: true }, { state: 'active', ticket },
    ][polls++] : tool.command === 'screenshot'
      ? { imageBase64: Buffer.from('masked').toString('base64'), frameId: 'f' + String(++shots).padStart(12, '0') }
      : { ok: true }
    reply(value)
  })
  const ready = once(messages, 'ready')
  worker.stdout.on('data', chunk => reader.push(chunk))
  await ready
  let sequence = 0
  const call = async (request: WslRequest) => {
    const reply = once(messages, 'reply')
    worker.stdin.write(encodeFrame({ id: ++sequence, request }))
    const [result, error] = await reply
    assert.equal(error, undefined)
    return result
  }
  const create = async (sessionId: string) => {
    const folder = join(root, 'session-state', sessionId)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: {
      sessionId, startTime: new Date().toISOString(), context: { cwd: root },
    } }) + '\n')
    return folder
  }
  const folder = await create(id)
  const log = join(folder, 'events.jsonl')
  // Resume an existing conversation spanning more than one 16 MiB live page.
  const record = JSON.stringify({ type: 'tool.execution_complete', data: { output: 'x'.repeat(1024 * 1024) } }) + '\n'
  await appendFile(log, record.repeat(17))
  const program = await readFile(new URL('./wsl-tool-helper.bundle.mjs', import.meta.url), 'utf8')
  const { dir } = await call({ op: 'tools', cli: 'copilot', sessionId: id, launchId, bundle: { desktop: true, browserGuide: '', program } })
  const testCli = `
    const helper = process.env.COPILOT_DESKTOP_CONTROL_HELPER
    console.log(JSON.stringify([helper, process.env.COPILOT_DESKTOP_CONTROL_GUIDE, process.env.COPILOT_DESKTOP_CONTROL_STATE]))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { status, stdout, stderr } = require('node:child_process').spawnSync('/bin/sh', [helper, ...JSON.parse(line)], { encoding: 'utf8' })
      console.log(JSON.stringify({ status, stdout, stderr }))
    })
  `
  const launch = wslLaunch({ name: 'Ubuntu', guid: randomUUID(), root }, process.execPath, ['-e', testCli], undefined, undefined, dir, launchId)
  const cli = spawn('/bin/sh', launch.args.slice(6), { env: { ...env, COPILOT_AGENT_SESSION_ID: id, COPILOT_DESKTOP_CONTROL_STATE: 'inherited' } })
  t.after(() => { cli.kill() })
  const lines = createInterface({ input: cli.stdout })
  assert.deepEqual(JSON.parse((await once(lines, 'line'))[0]), [dir + '/desktop.sh', dir + '/desktop.md', null])
  const proof = () => call({ op: 'desktop-current' })
  const lock = 'inuse.' + cli.pid + '.lock'
  assert.equal(await proof(), 'unavailable', 'wait for Copilot to take the lock')
  await appendFile(log, '{"type":"session.resume","data":{}}\n')
  await writeFile(join(folder, lock), '')
  assert.equal(await proof(), 'current', 'verify the full resumed history on the first request')
  await appendFile(log, '{"type":"tool.execution_complete",')
  const duringWrite = proof()
  await delay(100)
  await appendFile(log, '"data":{}}\n')
  assert.equal(await duringWrite, 'current', 'an append completed during verification keeps the same launch')
  const run = async (...args: string[]) => {
    const answer = once(lines, 'line')
    cli.stdin.write(JSON.stringify(args) + '\n')
    const { status, stdout, stderr } = JSON.parse((await answer)[0])
    assert.equal(status, 0, stderr)
    return JSON.parse(stdout)
  }
  assert.deepEqual(await run('status'), { proof: 'current' })
  assert.deepEqual(await run('acquire'), { state: 'active', ticket })
  assert.equal(polls, 3)
  await run('release', ticket)
  await run('cancel')
  const text = join(root, 'input')
  await writeFile(text, 'abc✓')
  await run('type', 'f000000000001', '-File', text)
  assert.deepEqual(requests.at(-1), { kind: 'desktop', command: 'type', args: ['f000000000001'], text: 'abc✓' })
  await symlink(text, text + '.link')
  const before = requests.length
  await assert.rejects(run('type', 'f000000000001', '-File', text + '.link'))
  await writeFile(text, 'a'.repeat(4097))
  await assert.rejects(run('type', 'f000000000001', '-File', text), /oversized/)
  await assert.rejects(run('screenshot', '-OutputPath', '/mnt/c/new.png'), /Linux storage/)
  assert.equal(requests.length, before)
  const path = join(root, 'new.png')
  await run('screenshot', '12', '-OutputPath', path)
  await assert.rejects(run('screenshot', '12', '-OutputPath', path))
  assert.deepEqual(requests.at(-1), { kind: 'desktop', command: 'screenshot', args: ['12'] })
  for (let i = 0; i < 5; i++) {
    const shot = await run('screenshot')
    assert.equal(shot.imageBase64, undefined)
    assert.equal(await readFile(shot.path, 'utf8'), 'masked')
    assert.equal((await lstat(shot.path)).mode & 0o777, 0o600)
  }
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.png')).length, 4)
  assert.equal(await proof(), 'current')
  const retained = await create(randomUUID())
  await writeFile(join(retained, lock), '')
  assert.equal(await proof(), 'changed')
  await rm(join(retained, lock))
  await appendFile(log, '{"type":"session.resume","data":{}}\n')
  assert.equal(await proof(), 'changed', 'a return to the original conversation is a new launch')
})
