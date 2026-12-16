import assert from 'node:assert/strict'
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { WslClient, type WslRelayEndpoint } from './wsl-client.js'
import { wslLaunch } from './wsl-process.js'
import { encodeFrame, FrameReader } from './wsl-protocol.js'

const target = { name: 'Rocky10', guid: '11111111-2222-3333-4444-555555555555', root: '/' }
const bundle = Buffer.from('workspace helper')
const browse = { op: 'browse', path: null } as const
const found = encodeFrame({ event: 'node-found' })
const version = (value: string) => encodeFrame({ event: 'node', version: value })
const compatible = Buffer.concat([found, version('24.21.0')])
const ready = encodeFrame({ event: 'ready' })

test('only the worker launch writes a binary lookup signal before Node output', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'desktop-picker-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, '.local', 'bin')
  await mkdir(bin, { recursive: true })
  await symlink(process.execPath, join(bin, 'node'))
  const run = (program: string) => {
    const { args } = wslLaunch(target, program, ['--version'])
    return execFileSync('/bin/sh', args.slice(6), { env: { HOME: home }, timeout: 5000 })
  }
  const output = Buffer.from(process.version + '\n')
  assert.deepEqual(run('node'), output)
  assert.deepEqual(run('worker'), Buffer.concat([found, output]))
})

// Exercise WslClient's actual framing, pipe handling, request timers and teardown on every CI OS.
async function start(profile = 'picker', meeting?: WslRelayEndpoint) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, kill() { child.exitCode = 1 },
  })
  let disconnects = 0
  class Fixture extends WslClient {
    protected override async prepareWorker() {
      return { bundle, spawnWorker: () => child as unknown as ChildProcessWithoutNullStreams }
    }
  }
  const client = new Fixture(profile, target, { ...(meeting ? { relay: meeting } : {}), disconnected: () => { disconnects++ } })
  const result = profile === 'tools' ? client.call({ op: 'tools', sessionId: '11111111-2222-4333-8444-555555555555', bundle: { program: '', browserGuide: '' } })
    : meeting ? client.call({ op: 'meeting', cli: 'copilot', sessionId: '11111111-2222-4333-8444-555555555555' })
    : profile === 'picker' ? client.call(browse) : client.call({ op: 'clis' })
  await Promise.resolve() // prepareWorker resolves before any child events.
  function exit(code: number) {
    child.exitCode = code
    child.emit('exit', code)
    child.emit('close', code)
  }
  return { client, child, result, exit, disconnects: () => disconnects }
}

test('send the worker only after the native Node version, then wait for ready before browsing', async () => {
  const { child, result, client, exit, disconnects } = await start()
  child.stdout.write(compatible.subarray(0, -1))
  assert.equal(child.stdin.read(), null)
  child.stdout.write(compatible.subarray(-1))
  assert.deepEqual(child.stdin.read(), bundle)
  child.stdout.write(ready)
  await Promise.resolve()
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 1, request: browse }))
  const directory = { path: '/home/user', folders: [], truncated: false }
  child.stdout.write(encodeFrame({ id: 1, result: directory }))
  assert.deepEqual(await result, directory)
  client.close()
  exit(0)
  assert.equal(disconnects(), 1)
})

test('missing, old and unusable Linux Node diagnostics survive a broken pipe and hide arbitrary output', async () => {
  for (const [frame, expected] of [
    [encodeFrame({ event: 'node-missing' }), /could not find Linux Node.js/],
    [Buffer.concat([found, version('22.18.0')]), /Node.js 22\.18\.0/],
    [found, /could not run it.*exit code 9/],
    [Buffer.concat([found, version('24.0.0\nSECRET')]), /could not run it/],
  ] as const) {
    const { child, result, exit, disconnects } = await start()
    child.stderr.write('SECRET: startup warning')
    child.stdin.emit('error', new Error('write EOF'))
    child.stdout.write(frame)
    exit(9)
    await assert.rejects(result, (error: Error) => {
      assert.match(error.message, expected)
      assert.match(error.message, /Rocky10.*Node\.js 24 or later.*~\/\.local\/bin, \/usr\/local\/bin, \/usr\/bin and \/bin/)
      assert.doesNotMatch(error.message, /SECRET|write EOF|reopen|Copilot/i)
      return true
    })
    assert.equal(child.stdin.read(), null)
    assert.equal(disconnects(), 1)
  }
})

test('spawn failure, Windows launcher output and silent close do not claim a Node version problem', async () => {
  for (const kind of ['spawn', 'utf16', 'silent', 'premature-ready']) {
    const { child, result, exit } = await start()
    if (kind === 'spawn') child.emit('error', new Error('spawn SECRET ENOENT'))
    if (kind === 'utf16') child.stdout.write(Buffer.from('Windows failure SECRET', 'utf16le'))
    if (kind === 'premature-ready') child.stdout.write(ready)
    if (kind !== 'spawn') exit(0xffffffff)
    await assert.rejects(result, (error: Error) => {
      assert.match(error.message, /could not connect to Rocky10 through WSL/)
      assert.doesNotMatch(error.message, /SECRET|Node|reopen/i)
      return true
    })
    assert.equal(child.stdin.read(), null)
  }
})

test('a failed bundle write reports helper startup failure even when EPIPE precedes close', async () => {
  const { child, result, exit } = await start()
  child.stdout.write(compatible)
  child.stdin.emit('error', new Error('write EPIPE'))
  child.stderr.write('SECRET: data URL stack')
  exit(7)
  await assert.rejects(result, /workspace helper could not start in Rocky10 \(exit code 7\)/)
})

test('an exit after ready while browsing offers a retry, but a workspace tab still needs reopening', async () => {
  for (const profile of ['picker', '0123456789abcdef']) {
    const { child, result, exit } = await start(profile)
    child.stdout.write(Buffer.concat([compatible, ready]))
    await Promise.resolve()
    assert.ok(child.stdin.readableLength > bundle.length)
    exit(0)
    await assert.rejects(result, profile === 'picker' ? /lost its connection to Rocky10 \(exit code 0\). Try again/ : /Reopen the tab/)
  }
})

test('startup, stalled pipes and browsing have bounded, distinct timeouts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [frame, expected] of [
    [Buffer.alloc(0), /Timed out waiting for WSL startup/],
    [found, /Timed out waiting for Linux Node.js/],
    [compatible, /Timed out waiting for the WSL workspace helper/],
    [Buffer.concat([compatible, ready]), /Timed out reading folders in Rocky10/],
  ] as const) {
    const { child, result, exit } = await start()
    child.stdout.write(frame)
    await Promise.resolve()
    t.mock.timers.tick(90_000)
    await assert.rejects(result, expected)
    exit(0)
  }
  const { child, result } = await start()
  child.stdin.emit('error', new Error('write EOF'))
  t.mock.timers.tick(1000)
  await assert.rejects(result, /could not connect to Rocky10 through WSL/)
})

test('explicit close settles all waiting callers immediately and ignores late worker messages', async () => {
  const { client, child, result, exit, disconnects } = await start()
  const second = client.call(browse)
  client.close(new Error('Picker closed'))
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.all([assert.rejects(result, /Picker closed/), assert.rejects(second, /Picker closed/)])
  assert.equal(child.stdin.read(), null)
  exit(0)
  assert.equal(disconnects(), 1)
})

test('the session tools channel transmits large replies within the frame limit and cancels in-flight work', async () => {
  const message = 'a'.repeat(1024 * 1024 - 1) + '🌎' + 'b'.repeat(16 * 1024 * 1024)
  let active: AbortSignal | undefined
  const { child, result, exit } = await start('tools', {
    async request(_value, signal) { active = signal; return { ok: true, message } },
    close() {},
  })
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdin.read()
  child.stdout.write(encodeFrame({ id: 1, result: '/tmp/copilot-tools-123abc' }))
  await result
  const parts: string[] = []
  const reader = new FrameReader(({ id, toolChunk, relayResult }) => {
    assert.equal(id, 1)
    parts.push(typeof toolChunk === 'string' ? toolChunk : (relayResult as { message: string }).message)
  })
  // PassThrough can apply backpressure after a single chunk. Consume the stream like the worker.
  child.stdin.on('data', (chunk: Buffer) => reader.push(chunk))
  child.stdout.write(encodeFrame({ event: 'relay', id: 1, request: {} }))
  await new Promise<void>(done => setImmediate(done))
  assert.equal(parts.length, 18)
  assert.equal(parts.join('') === message, true)
  child.stdout.write(encodeFrame({ event: 'relay', id: 2, request: {} }))
  child.stdout.write(encodeFrame({ event: 'cancel', id: 2 }))
  await Promise.resolve()
  assert.equal(active?.aborted, true)
  assert.equal(parts.length, 18)
  exit(0)
})

test('a dedicated meeting channel stays alive when idle, cancels one poll at a time and leaves on disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals: AbortSignal[] = []
  let closed = 0
  const { child, client, result, exit } = await start('meeting', {
    async request(value, signal) {
      signals.push(signal)
      if ((value as { command: string }).command === 'next') await new Promise(done => signal.addEventListener('abort', done, { once: true }))
      return { ok: true, message: 'answer' }
    },
    close() { closed++ },
  })
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdin.read()
  child.stdout.write(encodeFrame({ id: 1, result: '/tmp/copilot-meeting-123abc' }))
  await result
  t.mock.timers.tick(120_000)
  assert.equal(closed, 0)
  const poll = (id: number) => child.stdout.write(encodeFrame({ event: 'relay', id, request: { command: 'next' } }))
  poll(1)
  child.stdout.write(encodeFrame({ event: 'cancel', id: 1 }))
  child.stdout.write(encodeFrame({ event: 'relay', id: 2, request: { command: 'status' } }))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(signals[0]?.aborted, true)
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 2, relayResult: { ok: true, message: 'answer' } }))
  poll(3)
  child.stdout.write(encodeFrame({ event: 'cancel', id: 1 }))
  assert.equal(signals[2]?.aborted, false)
  exit(1)
  client.close()
  assert.equal(signals[2]?.aborted, true)
  assert.equal(closed, 1)
  await Promise.resolve()
  assert.equal(child.stdin.read(), null)
})
