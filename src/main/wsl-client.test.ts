import assert from 'node:assert/strict'
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { CheckoutFailure } from './checkout-failure.js'
import { checkoutBudget, WslCheckoutRequests } from './wsl-checkout.js'
import { WslClient, WslCloneRefusal, WslReadTimeout, WslReviewerCleanupError, type WslRelayEndpoint, type WslGitHost } from './wsl-client.js'
import { wslLaunch } from './wsl-process.js'
import { encodeFrame, FrameReader, WSL_WORKTREE_PARTIAL, type WslRequest, type WslSession } from './wsl-protocol.js'
import { WslTelemetry } from './wsl-telemetry.js'
import { WslToolSelection } from './wsl-tool-settings.js'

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
function createFixture(profile: string, meeting?: WslRelayEndpoint, discard?: WslGitHost, toolSelection = new WslToolSelection([]),
  extra: ConstructorParameters<typeof WslClient>[2] = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, kill() { child.exitCode = 1 },
  })
  let disconnects = 0
  class Fixture extends WslClient {
    launchArgs() { return this.workerLaunch(bundle.length).args }
    protected override async prepareWorker() {
      return { bundle, spawnWorker: () => child as unknown as ChildProcessWithoutNullStreams }
    }
  }
  const client = new Fixture(profile, target, { ...extra, toolSelection, ...(discard ? { gitHost: discard } : {}), ...(meeting ? { relay: meeting } : {}), disconnected: () => { disconnects++ } })
  function exit(code: number) {
    child.exitCode = code
    child.emit('exit', code)
    child.emit('close', code)
  }
  return { client, child, exit, disconnects: () => disconnects }
}

async function start(profile = 'picker', meeting?: WslRelayEndpoint, discard?: WslGitHost) {
  const fixture = createFixture(profile, meeting, discard)
  const { client } = fixture
  const result = profile === 'tools' ? client.call({ op: 'tools', cli: 'copilot', sessionId: '11111111-2222-4333-8444-555555555555', bundle: { program: '', browserGuide: '' } })
    : meeting ? client.call({ op: 'meeting', cli: 'copilot', sessionId: '11111111-2222-4333-8444-555555555555' })
    : profile === 'picker' ? client.call(browse) : client.call({ op: 'clis' })
  await Promise.resolve() // prepareWorker resolves before any child events.
  return { ...fixture, result }
}

test('worker launches pin literal paths across helpers and identify a broken entry before Node starts', async () => {
  const paths = ['/opt/v 24/bin', '/nvm/bin']
  const selection = new WslToolSelection(paths)
  for (const profile of ['picker', 'tools', 'meeting', 'attachments', 'migration', 'reviewer', '0123456789abcdef']) {
    const { client, child } = createFixture(profile, undefined, undefined, selection)
    const args = client.launchArgs()
    assert.deepEqual(args.slice(10, 14), ['worker-dir', paths[0], 'worker-dir', paths[1]])
    assert.deepEqual(args.slice(-4), [profile, '/', target.guid, '2'])
    const opening = client.open()
    await Promise.resolve()
    child.stdout.write(encodeFrame({ event: 'invalid-directory', index: 1 }))
    await assert.rejects(opening, /\/nvm\/bin.*reset/)
    assert.equal(client.closed, true)
    assert.equal(child.stdin.read(), null)
  }
  assert.ok(selection.retireIfIdle())
})

test('attachment channel outlives workspace idle expiry and ends its worker on close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child } = createFixture('attachments')
  const opening = client.open()
  await Promise.resolve()
  child.stdout.write(Buffer.concat([compatible, ready]))
  await opening
  t.mock.timers.tick(60_000)
  assert.equal(client.closed, false)
  client.close()
  assert.equal(child.stdin.writableEnded, true)
})

test('a request joining workspace startup keeps the channel alive until it settles, then idle cleanup resumes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child } = createFixture('0123456789abcdef')
  t.after(() => client.close())
  const opening = client.open()
  const listing = client.call({ op: 'list', path: '/project' })
  await Promise.resolve() // Let prepareWorker attach the pipes.
  child.stdout.write(Buffer.concat([compatible, ready]))
  await opening
  t.mock.timers.tick(31_000)
  child.stdout.write(encodeFrame({ id: 1, result: { entries: [] } }))
  assert.deepEqual(await listing, { entries: [] })
  t.mock.timers.tick(29_999)
  assert.equal(client.closed, false)
  t.mock.timers.tick(1)
  assert.equal(client.closed, true)
})

test('file polling and embedded images cannot start a worker or keep it awake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cold = createFixture('0123456789abcdef').client
  t.after(() => cold.close())
  const poll = { op: 'read', path: 'notes.md', known: 'r1', poll: true } as const
  await assert.rejects(cold.call(poll))
  await assert.rejects(cold.call({ op: 'session-title', automaticProject: '/project',
    source: { cli: 'claude', id: 'session', launchId: 'launch' } }))
  await assert.rejects(cold.call({ op: 'session-summary', project: '/project', source: { cli: 'codex', id: 'session', launchId: 'launch' } }))
  await assert.rejects(cold.call({ op: 'file-worktree', workspace: '/project' }))
  await assert.rejects(cold.call({ op: 'file-asset', path: 'notes.md', href: 'logo.png' }))
  assert.equal(cold.started, false)
  const { client, answer, flush } = await connected(t)
  t.mock.timers.tick(29_000)
  const read = client.call(poll)
  await flush()
  assert.equal(client.inUse, true, 'an outstanding preview read still needs the checkout')
  answer(2, { status: 'unchanged' })
  assert.deepEqual(await read, { status: 'unchanged' })
  assert.equal(client.inUse, false)
  const slow = client.call(poll)
  await flush()
  t.mock.timers.tick(1_000)
  await assert.rejects(slow)
  assert.equal(client.closed, true)
})

test('a WSL model request stays passive and cancellation and timeouts each discard only their own reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = { op: 'session-model', action: 'summary', project: '/project', timeoutMs: 5000,
    source: { cli: 'codex', id: 'session', launchId: 'launch' },
    selection: { location: 'project', title: true, summary: true, auth: 'gh-cli', model: 'auto', host: 'github.com', login: 'tester' } } as const
  const cold = createFixture('0123456789abcdef').client
  await assert.rejects(cold.call(request))
  assert.equal(cold.started, false)
  cold.close()

  const { client, child, flush, answer } = await connected(t)
  const release = client.retainSession(() => assert.fail('model cancellation disconnected other tabs'))
  const frames: Record<string, unknown>[] = []
  const reader = new FrameReader(frame => frames.push(frame))
  child.stdin.on('data', chunk => reader.push(chunk))
  const already = AbortSignal.abort()
  await assert.rejects(client.call(request, undefined, undefined, already))
  const controller = new AbortController()
  let permitted = true
  Object.assign(client, { verifyDistribution: async () => {} })
  const first = client.call(request, () => { if (!permitted) throw Error('revoked') }, undefined, controller.signal)
  const second = client.call(request)
  await flush()
  const authorize = async (id: number, check: number) => {
    child.stdout.write(encodeFrame({ event: 'history-check', id, check }))
    await flush()
    return frames.find(frame => frame.id === check)?.checkResult
  }
  assert.equal(await authorize(2, 11), true)
  assert.equal(await authorize(3, 12), false, 'no guard registered')
  permitted = false
  assert.equal(await authorize(2, 13), false, 'revoked before disclosure')
  controller.abort()
  await assert.rejects(first, /cancelled/)
  t.mock.timers.tick(6000)
  await assert.rejects(second, WslReadTimeout)
  assert.deepEqual(frames.filter(frame => frame.cancelHistoryModel), [
    { id: 2, cancelHistoryModel: true }, { id: 3, cancelHistoryModel: true },
  ])
  answer(3, { text: 'Late answer' })
  answer(2, { reason: 'changed' })
  const next = client.call(request)
  await flush()
  answer(4, { text: 'Valid preview' })
  assert.deepEqual(await next, { text: 'Valid preview' })
  assert.equal(client.closed, false)
  release()
})

test('a close summary read gives up alone after 30 seconds and leaves the session its connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, flush } = await connected(t)
  const release = client.retainSession(() => assert.fail('the session keeps its connection'))
  let failed: unknown
  const read = client.call({ op: 'session-summary', project: '/project', source: { cli: 'codex', id: 'session', launchId: 'launch' } })
    .catch(error => { failed = error })
  await flush()
  t.mock.timers.tick(29_999)
  await flush()
  assert.equal(failed, undefined)
  t.mock.timers.tick(1)
  await read
  assert.match(String(failed), /did not answer in time/)
  assert.equal(client.closed, false)
  assert.equal(client.started, true)
  release()
})

test('a WSL email is delivered to the host parser as the original bytes', async t => {
  const { client, answer, flush } = await connected(t)
  const raw = Buffer.from('Subject: 雪\r\n\r\nMessage\r\n')
  const result = client.call({ op: 'read', path: '雪.eml', known: null })
  await flush()
  answer(2, { status: 'email-bytes', bytes: raw.toString('base64') })
  assert.deepEqual(await result, { status: 'email-bytes', bytes: raw })
})

test('passive telemetry and name polling never starts a worker and timed out reads preserve shared session channels', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child } = createFixture('0123456789abcdef')
  t.after(() => client.close())
  await assert.rejects(client.call({ op: 'usage', cursor: null }))
  await assert.rejects(client.call({ op: 'quota', cli: 'codex' }))
  const name = { op: 'session-name', id: 'session', launchId: 'launch', project: '/repo', checkIdle: false } as const
  await assert.rejects(client.call(name))
  const edit = { op: 'pending-edit', id: 'session', launchId: 'launch', project: '/repo', since: Date.now() } as const
  await assert.rejects(client.call(edit))
  const versionCheck = { op: 'cli-version', cli: 'codex' } as const
  await assert.rejects(client.call(versionCheck))
  assert.equal(client.started, false)
  const opening = client.open()
  await Promise.resolve()
  child.stdout.write(Buffer.concat([compatible, ready]))
  await opening
  await assert.rejects(client.call(versionCheck))
  const one = client.retainSession(() => {})
  const two = client.retainSession(() => {})
  const pending = client.call({ op: 'usage', cursor: null })
  const polling = client.call(name)
  const preview = client.call(edit)
  const checking = client.call(versionCheck)
  await Promise.resolve()
  t.mock.timers.tick(3100)
  await assert.rejects(pending, WslReadTimeout)
  await assert.rejects(polling, WslReadTimeout)
  await assert.rejects(preview, WslReadTimeout)
  one()
  t.mock.timers.tick(31_000)
  await assert.rejects(checking, WslReadTimeout)
  assert.equal(client.closed, false)
  const late = client.call(versionCheck)
  two()
  await assert.rejects(late)
  await assert.rejects(client.call(versionCheck))
  t.mock.timers.tick(31_000)
  assert.equal(client.closed, true)
  await assert.rejects(client.call(versionCheck))
})

test('WSL discard binds activity and one escaped confirmation to the current request and window', async t => {
  const profile = 'ab'.repeat(8)
  const sender = 12
  let answer!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { answer = resolve })
  let asked = 0
  let observed: AbortSignal | undefined
  let detail = ''
  let idle = false
  const { child, client, result } = await start(profile, undefined, {
    idle: id => id === profile && idle,
    confirm: async (owner, title, text, signal) => {
      assert.equal(owner, sender)
      assert.equal(title, 'Discard 1 change in Rocky10?')
      asked++
      observed = signal
      detail = text
      return pending
    },
  })
  t.after(() => client.close())
  const send = (frame: unknown) => child.stdout.write(encodeFrame(frame))
  const flush = () => new Promise(resolve => setImmediate(resolve))
  child.stdout.write(compatible)
  child.stdin.read()
  child.stdout.write(ready)
  await flush()
  send({ id: 1, result: [] })
  await result
  const opened = client.git(sender, 'open', [profile])
  await flush()
  send({ id: 2, result: { repos: [{ id: 'repo-1', folder: '/project' }] } })
  await opened
  const op = client.git(sender, 'discard', [profile, 'repo-1', ['e1-1'], 1])
  await flush()
  child.stdin.read()
  assert.equal(client.busy, true)
  const prompt = { repo: '/project', tracked: ['a\n\u202efile'], untracked: [] }
  function probe(id: number, check: number, answer: boolean, fields = {}) {
    send({ event: 'git-check', id, check, ...fields })
    assert.deepEqual(child.stdin.read(), encodeFrame({ id: check, checkResult: answer }))
  }
  probe(2, 10, false, { prompt })
  probe(3, 11, false, { prompt: { ...prompt, repo: '/other' } })
  probe(3, 12, false, { prompt: { ...prompt, tracked: ['../unsafe'] } })
  probe(3, 13, false)
  idle = true
  probe(3, 14, true)
  assert.equal(asked, 0)
  send({ event: 'git-check', id: 3, check: 15, prompt })
  assert.ok(detail.includes('a\\u{a}\\u{202e}file'))
  probe(3, 16, false, { prompt })
  assert.equal(asked, 1)
  client.unsubscribe(sender)
  assert.ok(observed?.aborted)
  await flush()
  child.stdin.read()
  answer(true)
  await flush()
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 15, checkResult: false }))
  send({ id: 3, result: false })
  send({ id: 4, result: null })
  assert.equal(await op, false)
  assert.equal(client.busy, false)

  const reopened = client.git(sender, 'open', [profile])
  await flush()
  send({ id: 5, result: { repos: [{ id: 'repo-1', folder: '/project' }] } })
  await reopened
  const next = client.git(sender, 'discard', [profile, 'repo-1', ['e2-1'], 2])
  await flush()
  send({ event: 'git-check', id: 6, check: 17, prompt })
  assert.equal(asked, 2)
  assert.equal(observed?.aborted, false)
  child.emit('close', 1)
  await assert.rejects(next, /disconnected/)
  assert.ok(observed?.aborted)
})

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
    [Buffer.concat([found, encodeFrame({ event: 'node', version: '18.1.2', path: '/home/u/nvm/bin/node' })]), /18\.1\.2 in Rocky10 at \/home\/u\/nvm\/bin\/node/],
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

/** A workspace channel past startup, answering its first request. Frames go out in call order. */
async function connected(t: { after(fn: () => void): void }, host?: WslGitHost) {
  const fixture = await start('0123456789abcdef', undefined, host)
  const { child, client, result } = fixture
  t.after(() => client.close())
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdin.read()
  child.stdout.write(encodeFrame({ id: 1, result: [] }))
  await result
  const answer = (id: number, value: unknown) => child.stdout.write(encodeFrame({ id, result: value }))
  return { ...fixture, answer, flush: () => new Promise(resolve => setImmediate(resolve)) }
}

const cloneRequest = { op: 'clone', input: 'https://github.com/owner/repo.git', folder: 'repo', address: 'https://github.com/owner/repo.git', target: '/home/me/repo' } as const

/** A clone connection whose one clone has reached Linux and is not answered yet. */
async function cloning(t: { after(fn: () => void): void }) {
  const progress: unknown[] = []
  const fixture = createFixture('clone', undefined, undefined, undefined, { cloneProgress: (phase, percent) => { progress.push([phase, percent]) } })
  const { client, child } = fixture
  t.after(() => client.close())
  let sent = false
  const result = client.call(cloneRequest, () => { sent = true })
  const settled = result.then(value => ({ value }), (error: Error) => ({ error }))
  await Promise.resolve()
  child.stdout.write(Buffer.concat([compatible, ready]))
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.equal(sent, true)
  const send = (message: object) => child.stdout.write(encodeFrame(message))
  return { ...fixture, progress, result, settled, send, flush }
}

test('a clone and its cancel travel only on a clone connection, which carries nothing else', async t => {
  for (const profile of ['picker', '0123456789abcdef', 'migration']) {
    const { client } = createFixture(profile)
    t.after(() => client.close())
    // The migration connection refuses everything but its own check, with its own words.
    const refusal = profile === 'migration' ? /Invalid WSL profile check/ : /Invalid WSL clone request/
    await assert.rejects(client.call(cloneRequest), refusal)
    await assert.rejects(client.call({ op: 'clone-cancel' }), refusal)
    assert.equal(client.started, false, 'nothing was started for it')
  }
  const { client } = createFixture('clone')
  t.after(() => client.close())
  for (const request of [browse, { op: 'clis' }, { op: 'profile-check', worktrees: [] }] as WslRequest[]) {
    await assert.rejects(client.call(request), /Invalid WSL (clone request|profile check)/)
  }
  assert.equal(client.started, false)
  // A change of the Linux tool folders retires idle connections. This one is never idle between its creation and its clone.
  assert.equal(client.usingTools, true)
  assert.equal(createFixture('picker').client.usingTools, false)
})

test('clone progress is passed on for the running clone and never settles it', async t => {
  const { progress, settled, send, flush, client } = await cloning(t)
  send({ id: 1, event: 'clone-progress', phase: 'checking' })
  send({ id: 1, event: 'clone-progress', phase: 'cloning', percent: 0 })
  send({ id: 1, event: 'clone-progress', phase: 'resolving', percent: 100 })
  send({ id: 1, event: 'clone-progress', phase: 'checkout' })
  send({ id: 1, event: 'clone-progress', phase: 'verifying' })
  await flush()
  assert.deepEqual(progress, [['checking', undefined], ['cloning', 0], ['resolving', 100], ['checkout', undefined], ['verifying', undefined]])
  assert.equal(client.closed, false)
  send({ id: 1, result: { status: 'added', notice: null } })
  assert.deepEqual(await settled, { value: { status: 'added', notice: null } })
})

test('progress that Linux may not report closes the connection instead of answering the clone with nothing', async t => {
  const bad: object[] = [
    // Choosing and adding are the host's steps: 'adding' would take Cancel away while the host still checks the folder.
    { id: 1, event: 'clone-progress', phase: 'adding' }, { id: 1, event: 'clone-progress', phase: 'choosing' },
    { id: 1, event: 'clone-progress', phase: 7 }, { id: 1, event: 'clone-progress' },
    { id: 1, event: 'clone-progress', phase: 'cloning', percent: 101 }, { id: 1, event: 'clone-progress', phase: 'cloning', percent: -1 },
    { id: 1, event: 'clone-progress', phase: 'cloning', percent: 1.5 }, { id: 1, event: 'clone-progress', phase: 'cloning', percent: '5' },
    { id: 2, event: 'clone-progress', phase: 'cloning' }, { event: 'clone-progress', phase: 'cloning' },
  ]
  for (const frame of bad) {
    const { progress, settled, send, flush, client } = await cloning(t)
    send(frame)
    await flush()
    assert.equal(client.closed, true, JSON.stringify(frame))
    const outcome = await settled
    assert.ok('error' in outcome && !(outcome.error instanceof WslCloneRefusal), JSON.stringify(frame))
    assert.deepEqual(progress, [])
  }
  // On any other connection the event is refused too, whatever request its id belongs to.
  const { client, child, result } = await start()
  child.stdout.write(Buffer.concat([compatible, ready]))
  await new Promise(resolve => setImmediate(resolve))
  child.stdout.write(encodeFrame({ id: 1, event: 'clone-progress', phase: 'cloning' }))
  await assert.rejects(result)
  assert.equal(client.closed, true)
})

test('a clone may take an hour, its cancel request does not end the wait, and only an error from Linux is a refusal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const running = await cloning(t)
  t.mock.timers.tick(59 * 60_000)
  assert.equal(running.client.closed, false)
  const cancel = running.client.call({ op: 'clone-cancel' })
  await running.flush()
  running.send({ id: 2, result: null })
  assert.equal(await cancel, null)
  // The quick answer to the cancel leaves the clone its own limit. The host decides how long it waits after a cancel.
  t.mock.timers.tick(50_000)
  assert.equal(running.client.closed, false)
  t.mock.timers.tick(10_000)
  assert.equal(running.client.closed, true)
  const timedOut = await running.settled
  assert.ok('error' in timedOut && !(timedOut.error instanceof WslCloneRefusal))

  const silent = await cloning(t)
  const unanswered = silent.client.call({ op: 'clone-cancel' }).catch((error: Error) => error)
  await silent.flush()
  t.mock.timers.tick(20_000)
  assert.ok(await unanswered instanceof Error)
  assert.equal(silent.client.closed, true)

  const refused = await cloning(t)
  refused.send({ id: 1, error: 'Invalid WSL clone request.' })
  const refusal = await refused.settled
  assert.ok('error' in refusal && refusal.error instanceof WslCloneRefusal && refusal.error.message === 'Invalid WSL clone request.')
  assert.equal(refused.client.closed, false)

  const lost = await cloning(t)
  lost.exit(1)
  const loss = await lost.settled
  assert.ok('error' in loss && !(loss.error instanceof WslCloneRefusal))
})

test('usage, quota and CLI version reads can outlive the last session without holding the checkout', async t => {
  const { client, answer, flush } = await connected(t)
  const release = client.retainSession(() => assert.fail('a live session must be kept'))
  const usage = client.call({ op: 'usage', cursor: null })
  const quota = client.call({ op: 'quota', cli: 'codex' })
  const version = client.call({ op: 'cli-version', cli: 'codex' })
  const pending = Promise.allSettled([usage, quota, version])
  await flush()
  assert.equal(client.inUse, true)
  release()
  assert.equal(client.inUse, false)
  assert.equal(client.usingTools, true, 'the outstanding version check still uses the active tool selection')
  const files = client.call({ op: 'list', path: '/project' })
  await flush()
  assert.equal(client.inUse, true)
  answer(5, { entries: [] })
  await files
  assert.equal(client.inUse, false)
  client.close()
  assert.deepEqual((await pending).map(result => result.status), ['rejected', 'rejected', 'rejected'])
})

test('a read that times out fails alone; its one late answer is dropped and a second copy closes the channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, answer, flush } = await connected(t)
  const listing = client.call({ op: 'list', path: '/project' })
  await flush()
  t.mock.timers.tick(90_000)
  await assert.rejects(listing, (error: Error) => error instanceof WslReadTimeout && /did not answer in time\. Try again/.test(error.message))
  assert.equal(client.closed, false)
  const clis = client.call({ op: 'clis' })
  await flush()
  answer(2, { entries: [] })
  answer(3, [])
  assert.deepEqual(await clis, [])
  assert.equal(client.closed, false)
  answer(2, { entries: [] })
  await flush()
  assert.equal(client.closed, true)
})

test('a slow automation preflight can expire without interrupting a shared Git write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child, answer, flush } = await connected(t)
  const request = { op: 'rule-preflight', gitReadTimeoutSeconds: 300 } as WslRequest
  const check = client.call(request)
  await flush()
  const budget = checkoutBudget(request)!
  assert.equal(budget.reads, 930_000)
  assert.equal(budget.workerMs, 990_000)
  assert.equal(budget.hostMs, 1_020_000)
  t.mock.timers.tick(budget.hostMs - 1)
  const write = client.call({ op: 'git', sender: 7, channel: 'commit', args: [client.profileId, 'repo'] })
  await flush()
  child.stdin.read()
  t.mock.timers.tick(1)
  await assert.rejects(check, /WSL preflight timed out/)
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 2, cancelCheckout: true }))
  answer(2, { problem: 'timeout' })
  answer(3, { ok: true })
  assert.deepEqual(await write, { ok: true })
  assert.equal(client.closed, false)
  assert.equal(checkoutBudget({ op: 'worktree-prepare', name: 'manual' }), null)
  assert.equal(checkoutBudget({ op: 'worktree', name: 'auto', gitReadTimeoutSeconds: 300,
    timeoutMinutes: 10, plan: {} as never })!.workerMs, 1_530_000)
})

test('only the cancelled checkout receives an abort and only fixed diagnostics cross the worker boundary', async t => {
  const { client, child, answer, flush } = await connected(t)
  const controller = new AbortController()
  const request = { op: 'rule-worktree', cli: 'copilot', gitReadTimeoutSeconds: 30 } as const
  const pending = client.call(request, undefined, undefined, controller.signal)
  const other = client.call(request)
  await flush()
  child.stdin.read()
  controller.abort()
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 2, cancelCheckout: true }))
  const diagnostic = { operation: 'list', reason: 'cancelled', elapsedMs: 145, timeoutMs: 30_000 }
  child.stdout.write(encodeFrame({ id: 2, checkoutFailure: diagnostic }))
  await assert.rejects(pending, (error: unknown) => error instanceof CheckoutFailure && /worktree list.*cancelled.*145 ms/.test(error.message))
  answer(3, { ok: true })
  assert.deepEqual(await other, { ok: true })
  const malformed = client.call(request)
  await flush()
  child.stdout.write(encodeFrame({ id: 4, checkoutFailure: { ...diagnostic, path: '/private' }, error: 'private text' }))
  await assert.rejects(malformed, /^Error: Invalid WSL checkout response\.$/)
  assert.equal(client.closed, false)
})

test('an unresponsive worker cannot hold a cancelled launch until the worktree deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child, answer, flush } = await connected(t)
  const controller = new AbortController()
  const creation = client.call({ op: 'worktree', name: 'auto', gitReadTimeoutSeconds: 300,
    timeoutMinutes: 1440, plan: {} as never }, undefined, undefined, controller.signal)
  const other = client.call({ op: 'session-folder' })
  await flush()
  child.stdin.read()
  controller.abort()
  assert.deepEqual(child.stdin.read(), encodeFrame({ id: 2, cancelCheckout: true }))
  t.mock.timers.tick(8_000)
  await assert.rejects(creation, (error: unknown) => error instanceof CheckoutFailure
    && error.diagnostic.operation === 'create' && error.diagnostic.reason === 'cancelled')
  answer(2, { path: '/late' })
  answer(3, '/safe')
  assert.equal(await other, '/safe')
  await assert.rejects(client.call({ op: 'rule-worktree', cli: 'copilot', gitReadTimeoutSeconds: 30 },
    undefined, undefined, controller.signal), /cancelled/)
  assert.equal(child.stdin.read(), null, 'an already cancelled request is not sent')
  assert.equal(client.closed, false)
})

test('a mismatched Linux checkout reports invalid verification only for tagged launches', async () => {
  const requests = new WslCheckoutRequests()
  const request = { op: 'workflow-checkout', repository: 'owner/repo', branch: 'main', head: 'e'.repeat(40) } as const
  assert.equal(await requests.run(1, request, async () => false), false)
  await assert.rejects(requests.run(2, { ...request, gitReadTimeoutSeconds: 20 }, async () => false),
    /WSL checkout verification found an invalid checkout.*limit 90 s/)
})

test('a Linux checkout receives only its own signal, including during repeated preparation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = new WslCheckoutRequests()
  const request = { op: 'worktree-prepare', name: 'auto', gitReadTimeoutSeconds: 5 } as const
  const hold = (id: number) => requests.run(id, request, async context => {
    assert.equal(context?.gitReadTimeoutSeconds, 5)
    await new Promise(resolve => context!.signal!.addEventListener('abort', resolve, { once: true }))
  })
  const first = hold(1), second = hold(2)
  requests.cancel(1)
  await assert.rejects(first, /preparation was cancelled/)
  t.mock.timers.tick(45_000)
  await assert.rejects(second, /preparation timed out/)
})

test('slow turn and notes reads fail alone while the final snapshot drains on the same Linux channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, answer, flush } = await connected(t)
  const ending = client.call({ op: 'checkpoints', action: 'end', launch: 'launch' })
  const reads = ['turns', 'turn-files', 'turn-diff', 'notes-diff'].map(channel =>
    client.call({ op: 'git', sender: 7, channel, args: [client.profileId, 'repo'] }))
  await flush()
  t.mock.timers.tick(90_000)
  for (const read of reads) await assert.rejects(read, WslReadTimeout)
  assert.equal(client.closed, false)
  for (const [index] of reads.entries()) answer(index + 3, {})
  answer(2, 'ok')
  assert.equal(await ending, 'ok')
  assert.equal(client.closed, false)
})

test('a late Git readiness check cannot interrupt the tools connection or authorize the next Ask', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, answer, flush } = await connected(t)
  const first = client.call({ op: 'git-question-readiness' })
  await flush()
  t.mock.timers.tick(3000)
  await assert.rejects(first, WslReadTimeout)
  const second = client.call({ op: 'git-question-readiness' })
  await flush()
  answer(2, { identity: '1'.repeat(64), idle: true })
  answer(3, null)
  assert.equal(await second, null)
  assert.equal(client.closed, false)
})

test('an answer nobody asked for closes the channel', async t => {
  const { client, answer, flush } = await connected(t)
  answer(99, null)
  await flush()
  assert.equal(client.closed, true)
})

test('Linux extension changes stay busy through slow installs and report lost replies', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const request of [
    { op: 'change-pack', cli: 'copilot', explicitOnly: false, target: '/home/user/.copilot/skills', change: { action: 'install', source: '{}' } },
    { op: 'change-plugin', explicitOnly: false, target: '/home/user/.copilot', change: { action: 'install', value: 'org/repo' } },
  ] as const) {
    const { client, exit, flush } = await connected(t)
    const change = client.call(request)
    await flush()
    t.mock.timers.tick(125_000)
    assert.equal(client.busy, true)
    exit(1)
    await assert.rejects(change, /result is unknown.*Linux installation/)
  }
})

test('WSL sync, branch and amend hold the client busy and report unknown writes on timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const channel of ['sync', 'branch', 'amend']) {
    const { client, flush } = await connected(t)
    const write = client.call({ op: 'git', sender: 1, channel, args: [client.profileId, 'repo-1'] })
    await flush()
    t.mock.timers.tick(659_999)
    assert.ok(client.busy)
    t.mock.timers.tick(1)
    await assert.rejects(write, /Its result is unknown/)
    assert.ok(client.closed)
  }
})

test('only the pending switch can prompt once, and Cancel or disconnect revokes the answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const end of ['cancel', 'close'] as const) {
    let answerPrompt!: (answer: boolean) => void
    const decision = new Promise<boolean>(resolve => { answerPrompt = resolve })
    let asked = 0
    let signal: AbortSignal | undefined
    const { client, child, answer, flush } = await connected(t, {
      idle: () => true,
      confirm: async (sender, message, detail, abort, kind) => {
        assert.equal(kind, 'switch')
        assert.equal(sender, 7)
        assert.match(message, /feature/)
        assert.match(detail, /main/)
        assert.doesNotMatch(detail, /\u202e/)
        asked++
        signal = abort
        return decision
      },
    })
    const repo = '/project/\u202eapp'
    const args = [client.profileId, 'repo-1']
    const open = client.git(7, 'open', [client.profileId])
    await flush()
    answer(2, { repos: [{ id: 'repo-1', folder: repo }] })
    await open
    const op = client.git(7, 'branch', [...args, 'switch', 'feature', { branch: 'main', headOid: 'a'.repeat(40) }])
    await flush()
    child.stdin.read()
    const prompt = { repo, from: 'main', to: 'feature', changes: 1 }
    const ask = (check: number, fields: object) => child.stdout.write(encodeFrame({ event: 'git-check', id: 3, check, prompt: fields }))
    for (const fields of [{ repo: '/other' }, { from: 'other' }, { to: 'other' }, { changes: -1 }]) {
      ask(10, { ...prompt, ...fields })
      assert.deepEqual(child.stdin.read(), encodeFrame({ id: 10, checkResult: false }))
    }
    ask(11, prompt)
    ask(12, prompt)
    assert.deepEqual(child.stdin.read(), encodeFrame({ id: 12, checkResult: false }))
    t.mock.timers.tick(700_000)
    assert.equal(asked, 1)
    assert.equal(signal?.aborted, false)
    if (end === 'close') {
      client.close()
      await assert.rejects(op, /unknown/)
    } else {
      const cancel = client.git(7, 'cancel', args)
      await flush()
      child.stdin.read()
      answer(4, null)
      await cancel
      answerPrompt(true)
      await flush()
      assert.deepEqual(child.stdin.read(), encodeFrame({ id: 11, checkResult: false }))
      answer(3, false)
      await op
    }
    assert.ok(signal?.aborted)
  }
})

test('a change that times out or loses its connection reports an unknown result and closes the channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const ending of ['timeout', 'exit'] as const) {
    const { client, exit, flush } = await connected(t)
    const copy = client.call({ op: 'import-skills', skills: [], explicitOnly: false })
    const read = client.call({ op: 'clis' })
    await flush()
    if (ending === 'timeout') t.mock.timers.tick(90_000)
    else exit(1)
    await assert.rejects(copy, ending === 'timeout'
      ? /^Error: WSL timed out during this change\. Its result is unknown\. Rescan before trying again\.$/
      : /^Error: WSL disconnected during this change\. Its result is unknown\. Rescan before trying again\.$/)
    // Reads lose the connection as before: they changed nothing.
    await assert.rejects(read, ending === 'timeout' ? /WSL timed out\. Check the Linux workspace/ : /WSL disconnected\. Reopen the tab/)
    assert.equal(client.closed, true)
  }
})

for (const op of ['side-fork', 'antigravity-fork'] as const) test(op + ' may take three minutes and warns about a possible copy on failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const ending of ['timed out', 'disconnected'] as const) {
    const { client, exit, flush } = await connected(t)
    const sourceId = '45e2a568-f602-49c7-952b-00ce0012cd89'
    const fork = client.call(op === 'side-fork' ? { op, cli: 'copilot', sourceId, own: true, title: 'Side' }
      : { op, sourceId, launchId: '55555555-5555-4555-8555-555555555555' })
    await flush()
    assert.equal(client.busy, true, 'an update waits for it')
    t.mock.timers.tick(180_000 - 1)
    await flush()
    assert.equal(client.closed, false)
    if (ending === 'timed out') t.mock.timers.tick(1)
    else exit(1)
    await assert.rejects(fork, { message: `WSL ${ending} during the fork. A copy may have been saved: check the Linux CLI's session list before forking again.` })
    assert.equal(client.closed, true)
  }
})

test('creating a worktree waits as long as worktrees are allowed, and an unknown result says what to look at', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const name = 'desktop-fix-login-abcdef'
  // The same advice as the worker gives when Git itself is stopped part-way.
  assert.match(WSL_WORKTREE_PARTIAL, /Git may still be running.*Branches.*folder, locks and branch/)
  const plan = { name, main: '/home/u/repo', path: '/home/u/repo.worktrees/' + name, repository: 'a'.repeat(64), start: 'b'.repeat(40) }
  const lost = (ending: string) => ({ message: `WSL ${ending} while creating the worktree ${name}. ${WSL_WORKTREE_PARTIAL}` })
  for (const [timeoutMinutes, waits] of [[25, 26], [0, 11], [1e9, 11]] as const) {
    const { client, flush } = await connected(t)
    const made = client.call({ op: 'worktree', name, plan, timeoutMinutes })
    await flush()
    assert.equal(client.busy, true, 'an update or a second Git change waits for it')
    // A checkout is not cut off at the limit of an ordinary request, or of a Git change.
    t.mock.timers.tick(waits * 60_000 - 1)
    await flush()
    assert.equal(client.closed, false)
    t.mock.timers.tick(1)
    await assert.rejects(made, lost('timed out'))
    assert.equal(client.closed, true)
  }
  const { client, exit, answer, flush } = await connected(t)
  const made = client.call({ op: 'worktree', name, plan, timeoutMinutes: 10 })
  await flush()
  exit(1)
  await assert.rejects(made, lost('disconnected'))
  assert.equal(client.closed, true)
  // The answer is what Linux reports. The host checks it before opening anything.
  const next = await connected(t)
  const done = next.client.call({ op: 'worktree', name, plan, timeoutMinutes: 10 })
  await next.flush()
  next.answer(2, { path: '/home/u/repo.worktrees/' + name })
  assert.deepEqual(await done, { path: '/home/u/repo.worktrees/' + name })
  void answer
})

test('worktree and file read timeouts leave the shared WSL channel open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, flush } = await connected(t)
  const name = 'desktop-clean-abcdef'
  const plan = { name, main: '/home/repo', path: '/home/repo.worktrees/' + name, repository: 'a'.repeat(64), start: 'b'.repeat(40) }
  const attempt = { plan, proof: 'c'.repeat(64) }
  const reads: WslRequest[] = [
    { op: 'fan-out-base', session: { cli: 'copilot', title: null, preset: 'default', launch: DEFAULT_SESSION_LAUNCH_CONFIG, resumeMode: 'new', id: null } },
    { op: 'fan-out-inspect', name },
    { op: 'worktree-prepare', name }, { op: 'worktree-evidence', attempt }, { op: 'worktree-preview', attempt },
    { op: 'git', channel: 'worktrees', sender: 1, args: [client.profileId, 'repo'] },
    // A storage report that Linux never answers fails alone too: it changes nothing.
    { op: 'git', channel: 'worktree-storage', sender: 1, args: [client.profileId, 'repo', 'c'.repeat(36), plan.path, { branch: name, headOid: plan.start }] },
    { op: 'git', channel: 'worktree-storage-cancel', sender: 1, args: [client.profileId, 'repo', 'c'.repeat(36)] },
    { op: 'worktrees' }, { op: 'worktrees', path: plan.path }, { op: 'file-proof', path: 'file.txt', revision: '0'.repeat(64) },
    { op: 'file-worktree', workspace: plan.main }, { op: 'file-asset', path: 'notes.md', href: 'logo.png' },
    { op: 'quote-source', path: 'notes.md', revision: 'r1' }, { op: 'reveal-size', path: 'notes.md', revision: 'r1' },
  ]
  const timeouts = reads.map(request => assert.rejects(client.call(request), WslReadTimeout))
  await flush()
  t.mock.timers.tick(90_000)
  await Promise.all(timeouts)
  assert.equal(client.closed, false)
})

test('WSL cleanup requires a reservation, counts as a write and reports an unknown outcome on timeout or disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const name = 'desktop-clean-abcdef'
  const plan = { name, main: '/home/repo', path: '/home/repo.worktrees/' + name, repository: 'a'.repeat(64), start: 'b'.repeat(40) }
  const request = { op: 'worktree-cleanup', attempt: { plan, proof: 'c'.repeat(64) },
    expected: { head: plan.start, stamp: 'd'.repeat(64) }, deleteBranch: false } as const
  for (const timedOut of [true, false]) {
    const { client, exit, flush } = await connected(t)
    await assert.rejects(client.call(request), /reservation/)
    const removing = client.call(request, () => {})
    await flush()
    assert.equal(client.busy, true)
    t.mock.timers.tick(90_000)
    assert.equal(client.closed, false)
    if (timedOut) t.mock.timers.tick(570_000)
    else exit(1)
    await assert.rejects(removing, /while removing the worktree.*unknown/i)
    assert.equal(client.closed, true)
  }
})

test('timed-out reads count against the busy limit, and one more past the expired limit closes the channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, flush } = await connected(t)
  const first = Array.from({ length: 64 }, () => client.call({ op: 'clis' }).catch((error: Error) => error))
  await flush()
  t.mock.timers.tick(90_000)
  for (const error of await Promise.all(first)) assert.ok(error instanceof WslReadTimeout)
  assert.equal(client.closed, false)
  const release = client.retainSession(() => {})
  await assert.rejects(client.call({ op: 'cli-version', cli: 'copilot' }), /disconnected/)
  release()
  const second = Array.from({ length: 64 }, () => client.call({ op: 'clis' }).catch((error: Error) => error))
  await flush()
  await assert.rejects(client.call({ op: 'clis' }), /WSL is busy/)
  t.mock.timers.tick(90_000)
  assert.equal(client.closed, true)
  for (const error of await Promise.all(second)) assert.match(String(error), /WSL timed out\. Check the Linux workspace/)
})

test('a limit check leaves the last expired slots alone, so timed checks cannot close a silent channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, flush } = await connected(t)
  const release = client.retainSession(() => {})
  t.after(release)
  const limits = { op: 'limits', cli: 'claude' } as const
  // A worker that stopped answering: 59 reads time out, and limit checks still fit.
  const reads = Array.from({ length: 59 }, () => client.call({ op: 'clis' }).catch((error: Error) => error))
  await flush()
  t.mock.timers.tick(90_000)
  for (const error of await Promise.all(reads)) assert.ok(error instanceof WslReadTimeout)
  const sixtieth = client.call(limits)
  await flush()
  t.mock.timers.tick(65_000)
  await assert.rejects(sixtieth, WslReadTimeout)
  // From here every further check is refused before it is sent, however many follow.
  for (let i = 0; i < 8; i++) await assert.rejects(client.call(limits), /disconnected/)
  assert.equal(client.closed, false)
  // The last slots stay for reads someone asked for.
  const asked = client.call({ op: 'clis' })
  await flush()
  t.mock.timers.tick(90_000)
  await assert.rejects(asked, WslReadTimeout)
  assert.equal(client.closed, false)
})

test('a discovery check that times out keeps its scan, so the channel does not idle out until it is cancelled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, answer, flush } = await connected(t)
  const scan = { op: 'discovery', key: 'scan-1', cli: 'codex' } as const
  const started = client.discovery({ ...scan, action: 'start' })
  await flush()
  answer(2, { snapshot: [] })
  assert.deepEqual(await started, { snapshot: [] })
  const check = client.discovery({ ...scan, action: 'check' })
  await flush()
  t.mock.timers.tick(90_000)
  await assert.rejects(check, WslReadTimeout)
  t.mock.timers.tick(60_000)
  assert.equal(client.closed, false)
  const cancel = client.discovery({ ...scan, action: 'cancel' })
  await flush()
  answer(3, null)
  answer(4, null)
  assert.equal(await cancel, null)
  t.mock.timers.tick(30_000)
  assert.equal(client.closed, true)
})

test('a discovery that fails to start lets the channel idle out again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, child, flush } = await connected(t)
  const started = client.discovery({ op: 'discovery', key: 'scan-1', cli: 'codex', action: 'start' })
  await flush()
  child.stdout.write(encodeFrame({ id: 2, error: 'Folder changed.' }))
  await assert.rejects(started, /Folder changed/)
  t.mock.timers.tick(30_000)
  assert.equal(client.closed, true)
})

test('only a Linux reviewer-close response confirms a failed cleanup', async t => {
  for (const replied of [true, false]) {
    const { child, client, result, exit } = await start('reviewer')
    t.after(() => client.close())
    child.stdout.write(Buffer.concat([compatible, ready]))
    await Promise.resolve()
    child.stdout.write(encodeFrame({ id: 1, result: [] }))
    await result
    const close = client.call({ op: 'reviewer-close' })
    const checked = assert.rejects(close, error => (error instanceof WslReviewerCleanupError) === replied)
    await new Promise(resolve => setImmediate(resolve))
    if (replied) child.stdout.write(encodeFrame({ id: 2, error: 'Could not remove the private checkout.' }))
    else exit(1)
    await checked
    assert.equal(client.closed, !replied)
    if (replied) { client.close(); exit(0) }
  }
})

test('a private Linux reviewer stays connected between review rounds until explicitly stopped', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, client, result, exit } = await start('reviewer')
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdout.write(encodeFrame({ id: 1, result: [] }))
  await result
  t.mock.timers.tick(120_000)
  assert.equal(client.closed, false)
  client.close()
  exit(0)
})

test('meeting transport outlasts a 20 minute round, ignores READ renewals and allows cleanup after timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, client, result, exit } = await start('reviewer')
  t.after(() => { client.close(); exit(0) })
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdout.write(encodeFrame({ id: 1, result: [] }))
  await result
  const turn = { kind: 'post', round: 1, post: '', replies: '', changes: '', snapshot: '' } as const
  const first = client.call({ op: 'reviewer-turn', roundTimeoutMinutes: 20, turn })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(20 * 60_000)
  child.stdout.write(encodeFrame({ id: 2, result: 'local reply' }))
  assert.equal(await first, 'local reply')
  const second = client.call({ op: 'reviewer-turn', roundTimeoutMinutes: 30, turn: { ...turn, mode: 'meeting' } })
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(31 * 60_000)
  child.stdout.write(encodeFrame({ event: 'review-step', id: 3, step: 1 }))
  t.mock.timers.tick(60_000)
  // Fail on the next event loop turn if READ reset the timer. No real-time
  // test timeout should be needed to detect a still-pending request.
  const byNextTurn = Promise.race([second, new Promise(resolve => setImmediate(resolve))])
  await assert.rejects(byNextTurn, /WSL timed out waiting 32 minutes/)
  assert.equal(client.closed, false)
  const closed = client.call({ op: 'reviewer-close' })
  await new Promise(resolve => setImmediate(resolve))
  child.stdout.write(encodeFrame({ id: 3, result: 'stale' }))
  child.stdout.write(encodeFrame({ id: 4, result: null }))
  await closed
})

test('a Linux source read renews the invocation timer once and replayed progress cannot keep it alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, client, result } = await start('reviewer')
  t.after(() => client.close())
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdout.write(encodeFrame({ id: 1, result: [] }))
  await result
  const request = { op: 'reviewer-turn', turn: { mode: 'pr', kind: 'post', round: 1,
    post: '', replies: '', changes: '', snapshot: '' } } as const
  for (const id of [2, 3]) {
    const answer = client.call(request)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(360_000)
    const progress = encodeFrame({ event: 'review-step', id, step: 1 })
    child.stdout.write(progress)
    t.mock.timers.tick(360_000)
    assert.equal(client.closed, false)
    if (id === 2) {
      child.stdout.write(encodeFrame({ id, result: 'done' }))
      assert.equal(await answer, 'done')
    } else {
      child.stdout.write(progress)
      t.mock.timers.tick(310_000)
      await assert.rejects(answer, /timed out/)
    }
  }
})

test('Linux publication checks the live reviewer after the forge read and ignores stale requests', async t => {
  const { child, client, result } = await start('0123456789abcdef')
  t.after(() => client.close())
  child.stdout.write(Buffer.concat([compatible, ready]))
  await Promise.resolve()
  child.stdout.write(encodeFrame({ id: 1, result: [] }))
  await result
  child.stdin.read()
  const request = { op: 'pull-publish', actor: '7', body: 'review', pull: { url: 'https://example.org/org/app/pulls/1',
    head: 'a'.repeat(40), base: 'b'.repeat(40) } } as const
  await assert.rejects(client.call(request), /authorization/)
  const frames: unknown[] = []
  const reader = new FrameReader(value => frames.push(value))
  child.stdin.on('data', bytes => reader.push(bytes))
  let active = true
  const write = client.call(request, undefined, async () => active)
  await new Promise(resolve => setImmediate(resolve))
  active = false
  child.stdout.write(encodeFrame({ event: 'publish', id: 2 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(frames.at(-1), { id: 2, publishResult: false })
  child.stdout.write(encodeFrame({ id: 2, error: 'cancelled' }))
  await assert.rejects(write, /cancelled/)
  active = true
  frames.length = 0
  child.stdout.write(encodeFrame({ event: 'publish', id: 2 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(frames, [{ id: 2, publishResult: false }])
})

test('a slow start keeps its launch connection for usage and limits, and a failed or cancelled one lets it go', async t => {
  // The real preparation and session. Only the terminal and the look for an installed distribution are replaced.
  const outfile = resolve('test-results/wsl-slow-start', randomUUID() + '.mjs')
  t.after(() => rm(outfile, { force: true }))
  const boundaries: Record<string, string> = {
    './node-pty-backend.js': 'export const terminal = {}; export const spawnNodePty = (...args) => terminal.spawn(...args)',
    './wsl-process.js': `export * from ${JSON.stringify(resolve('src/main/wsl-process.ts'))}; export async function checkDistribution() {}`,
  }
  await build({ stdin: { contents: 'export { prepareWslSession } from "./wsl-session.ts"; export { terminal } from "./node-pty-backend.js"', resolveDir: resolve('src/main') },
    outfile, bundle: true, packages: 'external', platform: 'node', format: 'esm', plugins: [{ name: 'boundaries', setup(builder) {
      // This test bundles source files. Load the same generated Unicode tables as Electron.
      builder.onResolve({ filter: /^\.\/copilot-unicode\.js$/ }, () => ({ path: resolve('dist/src/main/copilot-unicode.js') }))
      builder.onResolve({ filter: /^\.\/(node-pty-backend|wsl-process)\.js$/ }, args => ({ path: args.path, namespace: 'boundary' }))
      builder.onLoad({ filter: /.*/, namespace: 'boundary' }, args => ({ loader: 'js', contents: boundaries[args.path]!, resolveDir: resolve('src/main') }))
    } }] })
  const { prepareWslSession, terminal } = await import(pathToFileURL(outfile).href) as {
    prepareWslSession: typeof import('./wsl-session.js').prepareWslSession
    terminal: { spawn: () => Promise<unknown> }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done)) }
  const id = '45e2a568-f602-49c7-952b-00ce0012cd89'
  const request: WslSession = { cli: 'codex', title: null, preset: 'default', launch: DEFAULT_SESSION_LAUNCH_CONFIG, resumeMode: 'auto-resume', id }

  for (const ending of ['started', 'failed', 'cancelled'] as const) {
    const { client, child } = createFixture('0123456789abcdef')
    t.after(() => client.close())
    const asked: string[] = []
    const reader = new FrameReader(message => {
      const { id: call, request } = message as { id: number; request: WslRequest }
      asked.push(request.op)
      child.stdout.write(encodeFrame({ id: call, result: request.op === 'launch'
        ? { program: '/usr/bin/codex', args: ['resume', id], sessionId: id, version: '1', warning: null } : null }))
    })
    const opening = client.open()
    await Promise.resolve()
    child.stdout.write(Buffer.concat([compatible, ready]))
    await opening
    // The bootstrap and bundle come before the first frame.
    child.stdin.read()
    child.stdin.on('data', bytes => reader.push(bytes))
    const telemetry = new WslTelemetry(() => null, () => {})
    telemetry.setEnabled(true)
    let exit = () => {}
    let open!: (pty: unknown) => void, fail!: (error: Error) => void
    terminal.spawn = () => new Promise((resolve, reject) => { open = resolve; fail = reject })
    const { session } = await prepareWslSession(client, request, undefined as never, undefined, undefined, undefined, undefined, undefined, undefined,
      (_session, live, cli) => telemetry.attach('tab', live, cli, id))
    const starting = session.start()
    starting.catch(() => {})
    await settle()
    t.mock.timers.tick(31_000)
    assert.equal(client.closed, false, 'still starting: ' + ending)

    if (ending === 'cancelled') void session.stop()
    if (ending === 'failed') fail(new Error('No terminal'))
    else {
      const exits: (() => void)[] = []
      exit = () => { for (const listener of exits) listener() }
      open({ pid: undefined, onData() {}, onExit(listener: (event: object) => void) { exits.push(() => listener({ exitCode: 0 })) }, write() {}, resize() {}, kill() {}, dispose() {} })
    }
    if (ending === 'started') {
      await starting
      await settle()
      assert.ok(asked.includes('quota'))
      t.mock.timers.tick(31_000)
      assert.equal(client.closed, false)
      exit()
    } else await assert.rejects(starting)
    await settle()
    t.mock.timers.tick(31_000)
    assert.equal(client.closed, true, ending)
    assert.equal(asked.includes('quota'), ending === 'started')
  }
})
