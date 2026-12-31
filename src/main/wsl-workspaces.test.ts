import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { pickedWorkspace, wslDiscardHint, WslPicker } from '../renderer/components/WslPicker.js'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import type { WorkspaceProfile } from './types.js'
import { WslClient } from './wsl-client.js'
import { WslCliVersions } from './wsl-cli-versions.js'
import { WSL_TOOLS } from './wsl-tools.js'
import type { WslLocation } from './wsl-location.js'
import { encodeFrame, FrameReader, MAX_WSL_SESSION_WORKTREES, validSessionWorktrees, type WslRequest } from './wsl-protocol.js'
import { WslCheckpointAccountUnavailable, WslCheckpoints } from './wsl-checkpoints.js'
import { CLONE_CANCEL_MS, WslWorkspaces } from './wsl-workspaces.js'

const distro = { name: 'Rocky10', guid: '11111111-2222-3333-4444-555555555555' }
const other = { name: 'Ubuntu', guid: '66666666-2222-3333-4444-555555555555' }
const project = { ...distro, root: '/home/user/project' }
const profileId = '0123456789abcdef'
const bundle = Buffer.from('workspace helper')
const startup = Buffer.concat([
  encodeFrame({ event: 'node-found' }), encodeFrame({ event: 'node', version: '24.21.0' }), encodeFrame({ event: 'ready' }),
])
const flush = () => new Promise(resolve => setImmediate(resolve))

/** An answer that the test sends itself, later, with the worker's `send`. */
const LATER = Symbol('no answer yet')

/** Workspaces whose workers are in-memory streams that answer each request with `answer`. */
function workspaces(answer: (request: WslRequest) => unknown, checkDistribution?: typeof import('./wsl-process.js').checkDistribution) {
  const workers: Array<{ exit(): void; requests: WslRequest[]; send(message: object): void }> = []
  const events: [number, string][] = []
  const clients: WslClient[] = []
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill() { child.exitCode = 1 },
    })
    const requests: WslRequest[] = []
    let skip = bundle.length
    const reader = new FrameReader(({ id, request }) => {
      requests.push(request as WslRequest)
      const result = answer(request as WslRequest)
      if (result === LATER) return
      child.stdout.write(encodeFrame(result instanceof Error ? { id, error: result.message } : { id, result }))
    })
    child.stdin.on('data', (chunk: Buffer) => {
      const header = Math.min(skip, chunk.length)
      skip -= header
      if (chunk.length > header) reader.push(chunk.subarray(header))
    })
    queueMicrotask(() => child.stdout.write(startup))
    workers.push({
      requests,
      send(message) { child.stdout.write(encodeFrame(message)) },
      exit() { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0) },
    })
    return child as unknown as ChildProcessWithoutNullStreams
  }
  const wsl = new WslWorkspaces({
    ...(checkDistribution ? { checkDistribution } : {}),
    gitHost: { idle: () => false, confirm: async () => false },
    userData: () => tmpdir(),
    profile: id => id === profileId ? { id, wsl: project } as unknown as WorkspaceProfile : undefined,
    notify(sender, _profile, event) { events.push([sender, event]) },
    disconnected: async () => { throw new Error('WSL disconnected') },
    createClient: (id, target: WslLocation, options) => {
      const client = new (class extends WslClient {
        protected override async prepareWorker() { return { bundle, spawnWorker: spawn } }
      })(id, target, options)
      clients.push(client)
      return client
    },
  })
  return { wsl, workers, clients, events }
}

test('explicit checks get fresh picker workers and discard results for a replaced distribution', async t => {
  let installed = true
  const report = WSL_TOOLS.map(tool => ({ tool, path: '/bin/' + tool, version: '1.2.3', notes: [] }))
  const { wsl, clients, workers } = workspaces(() => report, async target => {
    assert.deepEqual(target, distro)
    if (!installed) throw new Error('replaced')
  })
  t.after(() => wsl.dispose())
  assert.deepEqual(await wsl.inspectTools(distro), report)
  installed = false
  await assert.rejects(wsl.inspectTools(distro), /replaced/)
  assert.equal(clients.length, 2)
  assert.ok(clients.every(c => c.closed && c.target.root === '/' && c.toolSelection === wsl.tools.selection(distro)))
  assert.deepEqual(workers.map(w => w.requests), [[{ op: 'inspect-tools' }], [{ op: 'inspect-tools' }]])
})

test('a storage report is an ordinary WSL Git read: it wakes no guest, reserves nothing, and no cache is moved', async () => {
  const request = '11111111-2222-4333-8444-555555555555'
  const sent: Array<[string, boolean]> = []
  const { wsl, workers, clients } = workspaces(asked => {
    if (asked.op !== 'git') return null
    if (asked.channel !== 'open') sent.push([asked.channel, wsl.reservations.busy(distro.guid, '/')])
    return asked.channel === 'open' ? { repos: [] } : asked.channel === 'worktree-storage' ? { candidates: [] } : null
  })
  const report = () => wsl.git(profileId, 7, 'worktree-storage',
    [profileId, 'repo-1', request, '/home/user/project.worktrees/a', { branch: 'a', headOid: 'a'.repeat(40) }])!
  const cancel = () => wsl.git(profileId, 7, 'worktree-storage-cancel', [profileId, 'repo-1', request])!
  const move = () => wsl.git(profileId, 7, 'worktree-storage-recover', [profileId, 'repo-1', request, [request]])!
  await assert.rejects(report(), (error: Error) => error.message === GIT_SUBSCRIPTION_MISSING)
  assert.equal(await cancel(), undefined)
  await assert.rejects(move(), /^Error: Moving caches is unavailable in WSL\.$/)
  assert.equal(clients.length, 0)
  assert.equal(workers.length, 0)

  await wsl.git(profileId, 7, 'open', [profileId, true])
  assert.deepEqual(await report(), { candidates: [] })
  await cancel()
  await wsl.git(profileId, 7, 'stage', [profileId, 'repo-1', ['file']])
  await assert.rejects(move(), /^Error: Moving caches is unavailable in WSL\.$/)
  // Unlike the write, neither read holds the distribution's checkouts. The move never reaches Linux.
  assert.deepEqual(sent, [['worktree-storage', false], ['worktree-storage-cancel', false], ['stage', true]])
  assert.equal(workers.length, 1)
  wsl.dispose()
})

test('Linux turn scopes survive removed profiles and offline deletion retries without exposing the previous generation', async t => {
  const data = mkdtempSync(join(tmpdir(), 'wsl-turns-'))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  let fail = true
  let enabled = true
  const owner = 'a'.repeat(64)
  const actions: string[] = []
  const { wsl, clients } = workspaces(request => {
    if (request.op === 'git') return { repos: [], turns: [] }
    if (request.op !== 'checkpoints') return null
    actions.push(request.action)
    if (request.action === 'identity') return owner
    if (request.action === 'clear' && fail) return 'unconfirmed'
    return 'ok'
  })
  t.after(() => wsl.dispose())
  const registry = () => JSON.parse(readFileSync(join(data, 'wsl-checkpoints.json'), 'utf8'))
  const options = {
    userData: () => data, enabled: () => enabled, error: assert.fail, workspaces: wsl,
    installed: async () => [distro], running: async () => false,
  }
  const turns = new WslCheckpoints(options)
  const client = wsl.forProfile(profileId)
  await client.git(7, 'open', [profileId])
  const read = () => turns.read(client, 7, 'turns', [profileId, 'repo-1'])
  await assert.rejects(turns.read(client, 8, 'turns', [profileId, 'repo-1']), { message: GIT_SUBSCRIPTION_MISSING })
  const stale = read()
  const another = client.git(7, 'open', [profileId])
  await assert.rejects(stale, { message: GIT_SUBSCRIPTION_MISSING })
  await another
  assert.deepEqual(actions, [])
  await read()
  const scope = registry()[0].scope
  await turns.prune()
  assert.deepEqual(actions, ['identity', 'open'], 'passive prune did not wake a stopped distribution')
  enabled = false
  await assert.rejects(turns.clear(), /maintained/)
  assert.equal(registry()[0].pending, true)
  assert.deepEqual(await read(), { available: false, turns: [] })
  wsl.remove(profileId)
  enabled = true
  const next = new WslCheckpoints(options)
  const reconnect = wsl.forProfile(profileId)
  await reconnect.git(8, 'open', [profileId])
  await assert.rejects(next.read(reconnect, 8, 'turns', [profileId, 'repo-1']), /confirmed/)
  fail = false
  await next.read(reconnect, 8, 'turns', [profileId, 'repo-1'])
  assert.deepEqual(actions, ['identity', 'open', 'identity', 'clear', 'identity', 'clear', 'identity', 'clear', 'open'])
  assert.notEqual(registry()[0].scope, scope)
  wsl.remove(profileId)
  const before = clients.length
  await next.clear()
  assert.equal(actions.at(-1), 'clear', 'explicit deletion covered an inactive workspace')
  assert.equal(clients.length, before + 1)
  assert.equal(clients[before]!.toolSelection, wsl.tools.selection(distro))
  assert.equal(clients[before]!.closed, true)
  assert.equal(wsl.existing(profileId), undefined)
  assert.deepEqual(registry(), [])
})

const first = { profile: profileId, target: project, owner: 'a'.repeat(64), scope: '1'.repeat(64), pending: false }
const second = { ...first, owner: 'b'.repeat(64), scope: '2'.repeat(64) }

function checkpointWorkspace(t: TestContext, entries: typeof first[]) {
  const data = mkdtempSync(join(tmpdir(), 'wsl-turns-'))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  const file = join(data, 'wsl-checkpoints.json')
  writeFileSync(file, JSON.stringify(entries))
  const registry = (): typeof first[] => JSON.parse(readFileSync(file, 'utf8'))
  const reply = { identity: second.owner as string | Error, clear: () => 'ok' }
  const { wsl, clients, workers } = workspaces(request => {
    if (request.op !== 'checkpoints') return { repos: [], turns: [] }
    if (request.action === 'identity') return reply.identity
    if (request.action === 'clear') return reply.clear()
    return 'ok'
  })
  t.after(() => wsl.dispose())
  const options = {
    userData: () => data, enabled: () => true, error: assert.fail, workspaces: wsl,
    installed: async () => [distro], running: async () => true,
  }
  const turns = new WslCheckpoints(options)
  const client = wsl.forProfile(profileId)
  const read = () => turns.read(client, 7, 'turns', [profileId, 'repo-1'])
  const requests = () => workers.flatMap(w => w.requests).filter(r => r.op === 'checkpoints')
  return { client, turns, registry, reply, read, requests, clients, options, file }
}

test('a different account can capture and read without touching a previous active or pending Linux store', async t => {
  for (const pending of [false, true]) {
    const previous = { ...first, pending }
    const { client, turns, registry, read, requests } = checkpointWorkspace(t, [previous])
    await client.git(7, 'open', [profileId])
    const watch = { launch: 'launch', sessionId: 'session', folder: project.root, boundary: null }
    const release = turns.observe(profileId, project, watch)
    assert.deepEqual(await read(), { repos: [], turns: [] })
    const [old, current] = registry()
    assert.deepEqual(old, previous)
    assert.ok(current && current.owner === second.owner && !current.pending)
    assert.notEqual(current.scope, previous.scope)
    assert.deepEqual(requests(), [
      { op: 'checkpoints', action: 'identity' },
      { op: 'checkpoints', action: 'open', owner: second.owner, scope: current.scope },
      { op: 'checkpoints', action: 'watch', scope: current.scope, watch },
    ])
    release()
  }
})

test('Linux maintenance prunes and clears only the reachable account in either registry order', async t => {
  for (const entries of [[first, second], [second, first]]) {
    const { client, clients, turns, registry, requests } = checkpointWorkspace(t, entries)
    await client.open()
    await turns.prune()
    assert.equal(clients.length, 1, 'passive mismatch did not launch another worker')
    assert.deepEqual(registry(), entries)
    await assert.rejects(turns.clear(), error =>
      error instanceof AggregateError && error.errors.length === 1 && error.errors[0] instanceof WslCheckpointAccountUnavailable)
    assert.equal(clients.length, 2)
    assert.ok(clients[1]!.closed && !client.closed)
    assert.deepEqual(requests().filter(r => 'scope' in r), [
      { op: 'checkpoints', action: 'prune', owner: second.owner, scope: second.scope },
      { op: 'checkpoints', action: 'clear', owner: second.owner, scope: second.scope },
    ])
    assert.deepEqual(registry(), [{ ...first, pending: true }])
  }
})

test('passive maintenance retries pending deletion only for its owner', async t => {
  const foreign = { ...first, pending: true }
  const { turns, registry, requests, clients } = checkpointWorkspace(t, [foreign, { ...second, pending: true }])
  await turns.prune()
  assert.deepEqual(registry(), [foreign])
  assert.deepEqual(requests().filter(r => 'scope' in r), [
    { op: 'checkpoints', action: 'clear', owner: second.owner, scope: second.scope },
  ])
  assert.ok(clients.slice(1).every(c => c.closed))
})

test('an invalid or failed Linux identity cannot rotate, maintain or fall back to another worker', async t => {
  for (const identity of ['invalid', new Error('identity failed')]) {
    const { client, clients, turns, reply, registry, read, requests } = checkpointWorkspace(t, [first])
    reply.identity = identity
    await client.git(7, 'open', [profileId])
    await assert.rejects(read(), /Invalid Linux checkpoint account|identity failed/)
    await assert.rejects(turns.prune(), /maintained/)
    assert.deepEqual(registry(), [first])
    await assert.rejects(turns.clear(), /maintained/)
    assert.deepEqual(registry(), [{ ...first, pending: true }])
    assert.equal(clients.length, 1)
    assert.deepEqual(requests().map(r => r.action), ['identity', 'identity', 'identity'])
  }
})

test('returning to a pending Linux account retries failed clear and failed save before opening a fresh scope', async t => {
  const entries = [first, { ...second, pending: true }]
  const { client, reply, registry, read, requests, options, file } = checkpointWorkspace(t, entries)
  await client.git(7, 'open', [profileId])
  reply.clear = () => 'unconfirmed'
  await assert.rejects(read(), /confirmed/)
  assert.deepEqual(registry(), entries)
  const userData = options.userData
  // Fail the atomic save after Linux has confirmed deletion. The registry file cannot be a directory.
  reply.clear = () => { options.userData = () => file; return 'ok' }
  await assert.rejects(read(), { code: 'EEXIST' })
  assert.deepEqual(registry(), entries)
  options.userData = userData
  reply.clear = () => 'ok'
  await read()
  const [old, current] = registry()
  assert.deepEqual(old, first)
  assert.ok(current && current.owner === second.owner && !current.pending)
  assert.notEqual(current.scope, second.scope)
  const clear = { op: 'checkpoints', action: 'clear', owner: second.owner, scope: second.scope }
  assert.deepEqual(requests().filter(r => 'scope' in r), [
    clear, clear, clear, { op: 'checkpoints', action: 'open', owner: second.owner, scope: current.scope },
  ])
})

test('a replaced distribution cannot inherit turn snapshots or receive cleanup meant for its old registration', async t => {
  const data = mkdtempSync(join(tmpdir(), 'wsl-turns-'))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  const { wsl, workers } = workspaces(request => request.op === 'checkpoints' ? request.action === 'identity' ? 'a'.repeat(64) : 'ok' : { repos: [] })
  t.after(() => wsl.dispose())
  const turns = new WslCheckpoints({
    userData: () => data, enabled: () => true, error: assert.fail, workspaces: wsl,
    installed: async () => [{ ...distro, guid: other.guid }],
  })
  const client = wsl.forProfile(profileId)
  await client.git(7, 'open', [profileId])
  await turns.read(client, 7, 'turns', [profileId, 'repo-1'])
  wsl.remove(profileId)
  await turns.clear()
  assert.equal(workers.length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'wsl-checkpoints.json'), 'utf8')), [])
})

test('a migration verifies the registration on a dedicated one-shot worker and never reuses a workspace client', async () => {
  const paths = ['/worktrees/a']
  const proof = { identity: '1:2:0', git: 'review', configHash: 'a'.repeat(64), linked: paths }
  let installed = true
  const { wsl, workers, clients } = workspaces(() => proof, async candidate => {
    assert.deepEqual(candidate, project)
    if (!installed) throw new Error('Registration replaced')
  })
  const session = wsl.forProfile(profileId)
  await session.open()
  const controller = new AbortController()
  assert.deepEqual(await wsl.verifyProfile(project, paths, controller.signal), proof)
  installed = false
  await assert.rejects(wsl.verifyProfile(project, paths, controller.signal), /Registration replaced/)
  assert.deepEqual(workers.map(worker => worker.requests), [[], ...Array(2).fill([{ op: 'profile-check', worktrees: paths }])])
  assert.deepEqual(clients.map(client => client.closed), [false, true, true])
  await assert.rejects(session.call({ op: 'profile-check', worktrees: [] }), /Invalid WSL profile check/)
  assert.equal(wsl.existing(profileId), session)
  wsl.dispose()
})

test('a cancelled or invalid migration verification leaves no worker or trusted result', async () => {
  const proof = { identity: '1:2:0', git: 'none', configHash: null, linked: [] }
  const controller = new AbortController()
  let result = {}
  const { wsl, workers, clients } = workspaces(() => result, async () => { controller.abort() })
  for (result of [{ ...proof, linked: ['/unrequested'] }, { ...proof, identity: '' }, { ...proof, git: 'approved' }]) {
    await assert.rejects(wsl.verifyProfile(project, [], controller.signal), /Invalid WSL verification/)
  }
  result = proof
  await assert.rejects(wsl.verifyProfile(project, [], controller.signal), /abort/i)
  await assert.rejects(wsl.verifyProfile(project, [], controller.signal), /abort/i)
  assert.equal(workers.length, 4)
  assert.ok(clients.every(client => client.closed))
  wsl.dispose()
})

const cloneRequest = { input: 'https://github.com/owner/repo.git', folder: 'repo', address: 'https://github.com/owner/repo.git', target: '/home/user/src/repo' }

test('a clone runs on a connection of its own, started in the parent folder, and that connection ends with it', async () => {
  const { wsl, workers, clients } = workspaces(request => request.op === 'clone' ? LATER : null)
  const session = wsl.forProfile(profileId)
  await session.open()
  const progress: unknown[] = []
  const run = (signal = new AbortController().signal) => wsl.clone(distro, '/home/user/src', cloneRequest, signal, (phase, percent) => { progress.push([phase, percent]) })
  const first = run()
  await flush()
  await flush()
  assert.equal(clients.length, 2)
  assert.equal(clients[1]!.profileId, 'clone')
  assert.deepEqual(clients[1]!.target, { ...distro, root: '/home/user/src' })
  assert.deepEqual(workers[1]!.requests, [{ op: 'clone', ...cloneRequest }])
  workers[1]!.send({ id: 1, event: 'clone-progress', phase: 'cloning', percent: 40 })
  workers[1]!.send({ id: 1, result: { status: 'added', notice: null } })
  assert.deepEqual(await first, { status: 'answered', result: { status: 'added', notice: null } })
  assert.deepEqual(progress, [['cloning', 40]])
  assert.equal(clients[1]!.closed, true)

  // An answer that is not a whole clone result proves nothing about the folder.
  const second = run()
  await flush()
  await flush()
  workers[2]!.send({ id: 1, result: { status: 'added' } })
  assert.deepEqual(await second, { status: 'unknown' })
  // Linux answers with an error only before it creates the folder.
  const third = run()
  await flush()
  await flush()
  workers[3]!.send({ id: 1, error: 'Invalid WSL clone request.' })
  const refused = await third
  assert.ok(refused.status === 'refused' && refused.error.message === 'Invalid WSL clone request.')
  // A worker that exits leaves the outcome to whoever looks at the folder.
  const fourth = run()
  await flush()
  await flush()
  workers[4]!.exit()
  assert.deepEqual(await fourth, { status: 'unknown' })
  assert.deepEqual(clients.slice(1).map(client => client.closed), [true, true, true, true])
  assert.equal(session.closed, false, 'the workspace keeps its own connection')
  assert.equal(wsl.existing(profileId), session)

  const signal = new AbortController().signal
  await assert.rejects(wsl.clone({ name: 'Rocky10' }, '/home/user/src', cloneRequest, signal, () => {}), /Choose a WSL distribution/)
  await assert.rejects(wsl.clone(distro, 'src', cloneRequest, signal, () => {}), /Choose a WSL distribution/)
  await assert.rejects(wsl.clone(distro, '/home/user/src', { ...cloneRequest, target: 'repo' }, signal, () => {}), /Choose a WSL distribution/)
  assert.equal(clients.length, 5)
  wsl.dispose()
})

test('a Cancel before Linux has the request leaves nothing behind, and one after it waits for what Linux says, for 20 seconds', async t => {
  const { wsl, workers, clients } = workspaces(request => request.op === 'clone' ? LATER : null)
  const run = (signal: AbortSignal) => wsl.clone(distro, '/home/user/src', cloneRequest, signal, () => assert.fail('no progress after a cancel'))

  // Already cancelled: no connection at all.
  const before = new AbortController()
  before.abort()
  assert.equal((await run(before.signal)).status, 'unsent')
  assert.equal(clients.length, 0)

  // Cancelled while WSL starts: the connection is closed and the request never written.
  const starting = new AbortController()
  const early = run(starting.signal)
  starting.abort()
  assert.equal((await early).status, 'unsent')
  await flush()
  assert.deepEqual(workers.flatMap(worker => worker.requests), [])
  assert.equal(clients[0]!.closed, true)

  // Cancelled while Linux clones: it is asked to stop, and its own answer about the folder is the result.
  const answered = new AbortController()
  const stopped = run(answered.signal)
  await flush()
  await flush()
  const worker = workers.at(-1)!
  assert.deepEqual(worker.requests.map(request => request.op), ['clone'])
  answered.abort()
  await flush()
  assert.deepEqual(worker.requests.map(request => request.op), ['clone', 'clone-cancel'])
  // Progress that was already on its way is not shown after the cancel.
  worker.send({ id: 1, event: 'clone-progress', phase: 'cloning', percent: 50 })
  const partial = { status: 'failed', message: 'Clone cancelled. Check for partial files at /home/user/src/repo. No workspace was added.' }
  worker.send({ id: 1, result: partial })
  assert.deepEqual(await stopped, { status: 'answered', result: partial })

  // Linux never says what the stop left: after 20 seconds the connection is closed and the outcome is unknown.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const silent = new AbortController()
  const waiting = run(silent.signal)
  await flush()
  await flush()
  silent.abort()
  await flush()
  const client = clients.at(-1)!
  let outcome: unknown
  void waiting.then(value => { outcome = value })
  t.mock.timers.tick(CLONE_CANCEL_MS - 1)
  await flush()
  assert.equal(outcome, undefined)
  assert.equal(client.closed, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await waiting, { status: 'unknown' })
  assert.equal(client.closed, true)
  t.mock.timers.reset()
  wsl.dispose()
})

test('closing Desktop ends a running clone connection, and its outcome is then unknown', async () => {
  const { wsl, workers, clients } = workspaces(request => request.op === 'clone' ? LATER : null)
  const running = wsl.clone(distro, '/home/user/src', cloneRequest, new AbortController().signal, () => {})
  await flush()
  await flush()
  assert.equal(workers[0]!.requests.length, 1)
  wsl.dispose()
  assert.deepEqual(await running, { status: 'unknown' })
  assert.equal(clients[0]!.closed, true)
  await assert.rejects(wsl.clone(distro, '/home/user/src', cloneRequest, new AbortController().signal, () => {}), /Choose a WSL distribution/)
})

test('passive Git cannot boot a cached client, shares a deliberate launch and signals loss to every sender', async () => {
  const { wsl, workers, events, clients } = workspaces(() => ({ repos: [] }))
  const client = wsl.forProfile(profileId)
  wsl.pause(true)
  await wsl.git(profileId, 7, 'close', [profileId])
  wsl.sessionWorktreesChanged(profileId)
  await assert.rejects(wsl.git(profileId, 7, 'open', [profileId])!, /WSL disconnected/)
  assert.equal(workers.length, 0)
  assert.equal(wsl.existing(profileId), undefined)
  const opening = client.open()
  await Promise.all([opening, wsl.git(profileId, 7, 'open', [profileId]), wsl.git(profileId, 8, 'open', [profileId])])
  workers[0]!.exit()
  await flush()
  assert.deepEqual(events, [[7, 'disconnected'], [8, 'disconnected']])
  await assert.rejects(wsl.git(profileId, 7, 'open', [profileId, 'true'])!, /WSL disconnected/)
  assert.equal(clients.length, 1)
  assert.equal(workers.length, 1)
  await wsl.git(profileId, 7, 'open', [profileId, true])
  assert.equal(workers.length, 2)
  assert.deepEqual(workers[1]!.requests, [{ op: 'git', sender: 7, channel: 'open', args: [profileId] }])
  wsl.dispose()
})

const listing = (fields: Record<string, unknown> = {}) => ({ path: '/home/user', folders: ['project'], truncated: false, ...fields })

test('a passive read keeps the checked client if the distro stops before dispatch', async () => {
  const { wsl, workers } = workspaces(() => null)
  await wsl.forProfile(profileId).open()
  const pending = wsl.passive(profileId)
  workers[0]!.exit()
  await flush()
  await assert.rejects((await pending).call({ op: 'list', path: '' }), /disconnected/)
  assert.equal(workers.length, 1)
  assert.deepEqual(workers[0]!.requests, [])
  wsl.dispose()
})

test('after the connection drops, Git requests ask the panel to reopen and never start a worker', async () => {
  const { wsl, workers } = workspaces(request => request.op === 'git' && request.channel === 'open' ? { repos: [] } : null)
  await wsl.git(profileId, 7, 'open', [profileId, true])
  assert.equal(workers.length, 1)
  workers[0]!.exit()
  await flush()
  for (const channel of ['rescan', 'stage', 'turns', 'turn-files', 'turn-diff']) {
    await assert.rejects(wsl.git(profileId, 7, channel, [profileId, 'repo-1', ['file']])!,
      (error: Error) => error.message === GIT_SUBSCRIPTION_MISSING)
  }
  await wsl.git(profileId, 7, 'close', [profileId])
  await wsl.git(profileId, 7, 'cancel', [profileId])
  wsl.pause(true)
  wsl.sessionWorktreesChanged(profileId)
  await flush()
  assert.equal(wsl.existing(profileId), undefined)
  assert.equal(workers.length, 1)
  wsl.dispose()
})

test('the folder picker reuses one connection per distribution until it drops, misbehaves or is disposed', async () => {
  let reply: unknown = listing()
  const { wsl, workers, clients } = workspaces(() => reply)
  await wsl.browse(distro, null)
  await wsl.browse(distro, '/home/user')
  assert.equal(workers.length, 1)
  await wsl.browse(other, null)
  assert.equal(workers.length, 2)
  workers[0]!.exit()
  await flush()
  await wsl.browse(distro, null)
  assert.equal(workers.length, 3)
  reply = listing({ path: 'relative' })
  await assert.rejects(wsl.browse(distro, null), /Invalid Linux folder/)
  assert.equal(clients[2]!.closed, true)
  reply = listing()
  await wsl.browse(distro, null)
  assert.equal(workers.length, 4)
  wsl.dispose()
  assert.deepEqual(clients.map(client => client.closed), [true, true, true, true])
  await assert.rejects(wsl.browse(distro, null), /Choose a WSL distribution/)
})

test('the picker opens a folder typed with a trailing slash, and still refuses anything else that is not one folder', async () => {
  const { wsl, workers } = workspaces(() => listing({ path: '/home/user/app' }))
  assert.equal((await wsl.browse(distro, '/home/user/app/')).target.root, '/home/user/app')
  assert.deepEqual(workers[0]!.requests, [{ op: 'browse', path: '/home/user/app' }])
  for (const path of ['', 'app/', '~/app', '/home//user', '/home/../etc/', '//server/share/', 7]) {
    await assert.rejects(wsl.browse(distro, path), /absolute Linux folder/, String(path))
  }
  wsl.dispose()
})

test('the picker passes on a valid home folder only', async () => {
  let reply: unknown
  const { wsl } = workspaces(() => reply)
  for (const [fields, expected] of [
    [{}, {}],
    [{ home: 'relative', homeLinked: false }, {}],
    [{ home: '/home/user', homeLinked: 'yes' }, {}],
    [{ home: '/home/user', homeLinked: false }, { home: '/home/user', homeLinked: false }],
    [{ home: '/home/user', homeLinked: true }, { home: '/home/user', homeLinked: true }],
  ] as const) {
    reply = listing(fields)
    const result = await wsl.browse(distro, null)
    assert.deepEqual({ home: result.home, homeLinked: result.homeLinked },
      { home: undefined, homeLinked: undefined, ...expected })
  }
  wsl.dispose()
})

test('as the parent of a clone, the picker says so and judges discard by the folder the clone creates', () => {
  const home = { path: '/home/user', linked: false }
  const hint = (path: string, name?: string) => wslDiscardHint(pickedWorkspace(path, name), home)
  // Cloning into the home folder makes ~/repo the workspace, where discard works. Opening the home folder does not.
  assert.match(hint('/home/user') ?? '', /home folder or a folder that contains it/)
  for (const parent of ['/home/user', '/home/user/', '/home/user/src', '/srv']) assert.equal(hint(parent, 'repo'), null, parent)
  assert.equal(pickedWorkspace('/home/user/', 'repo'), '/home/user/repo')
  assert.equal(pickedWorkspace('/', 'repo'), '/repo')
  // A clone that would itself be the home folder, a linked home and a Windows drive are still explained.
  assert.match(hint('/home', 'user') ?? '', /home folder or a folder that contains it/)
  assert.match(wslDiscardHint(pickedWorkspace('/home/user/src', 'repo'), { ...home, linked: true }) ?? '', /unavailable in this distribution/)
  assert.match(hint('/mnt/c/src', 'repo') ?? '', /Windows drive/)
  // Text that is not a folder yet, and a picker that is not choosing a parent, are left as they are.
  assert.equal(pickedWorkspace('home', 'repo'), 'home')
  assert.equal(pickedWorkspace('/home/user'), '/home/user')

  const render = (cloneName?: string) => renderToStaticMarkup(createElement(WslPicker, {
    disabled: false, distro, path: '/mnt/c/src', change: () => {}, ...(cloneName === undefined ? {} : { cloneName }),
  }))
  assert.match(render(), /<label for="wsl-folder">Linux folder<\/label>/)
  assert.match(render('repo'), /<label for="wsl-folder">Linux parent folder<\/label>/)
  for (const markup of [render(), render('repo')]) assert.match(markup, /Windows drive/)
})

test('the picker explains where discard cannot work', () => {
  const home = { path: '/home/user', linked: false }
  for (const path of ['/home/user', '/home/user/', '/home', '/']) assert.match(wslDiscardHint(path, home) ?? '', /home folder or a folder that contains it/)
  for (const path of ['/home/user/project', '/home/username', '/srv/app']) assert.equal(wslDiscardHint(path, home), null)
  for (const path of ['/mnt/c', '/mnt/c/src/app', '/mnt/D/work']) assert.match(wslDiscardHint(path, home) ?? '', /Windows drive/)
  assert.equal(wslDiscardHint('/mnt/wsl/shared', home), null)
  assert.match(wslDiscardHint('/home/user/project', { ...home, linked: true }) ?? '', /unavailable in this distribution/)
  // Without a home folder from a listing, only the Windows drive hint applies.
  assert.equal(wslDiscardHint('/home/user', null), null)
  assert.match(wslDiscardHint('/mnt/c/x', null) ?? '', /Windows drive/)
  assert.equal(wslDiscardHint('relative', home), null)
})

// ---- Sessions in a worktree of the workspace's repository

const worktree = '/home/user/project.worktrees/feature'
const sibling = '/home/user/project.worktrees/other'
const HASH = 'a'.repeat(64)

interface RigWorker { requests: WslRequest[]; others: Record<string, unknown>[]; send(frame: unknown): void; exit(): void }
interface RigClient { id: string; target: WslLocation; options: ConstructorParameters<typeof WslClient>[2]; client: WslClient; workers: RigWorker[] }

/**
 * Workspaces over in-memory workers, keeping what each connection was created with. `answer` may throw to fail a
 * request, or return `HOLD` to leave it unanswered until the test sends the answer itself.
 */
const HOLD = Symbol('hold')
function rig(answer: (request: WslRequest, worker: RigWorker, id: number) => unknown = () => null) {
  const state = { location: project as WslLocation | undefined, listed: [] as string[], idle: false }
  const made: RigClient[] = []
  const userData = mkdtempSync(join(tmpdir(), 'wsl-workspaces-'))
  const spawnFor = (entry: RigClient) => () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill() { child.exitCode = 1 },
    })
    const worker: RigWorker = {
      requests: [], others: [],
      send(frame) { child.stdout.write(encodeFrame(frame)) },
      exit() { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0) },
    }
    let skip = bundle.length
    const reader = new FrameReader(message => {
      if (!message.request) { worker.others.push(message); return }
      worker.requests.push(message.request as WslRequest)
      let result: unknown
      try { result = answer(message.request as WslRequest, worker, message.id as number) }
      catch (error) { worker.send({ id: message.id, error: (error as Error).message }); return }
      if (result !== HOLD) worker.send({ id: message.id, result })
    })
    child.stdin.on('data', (chunk: Buffer) => {
      const header = Math.min(skip, chunk.length)
      skip -= header
      if (chunk.length > header) reader.push(chunk.subarray(header))
    })
    queueMicrotask(() => child.stdout.write(startup))
    entry.workers.push(worker)
    return child as unknown as ChildProcessWithoutNullStreams
  }
  const wsl = new WslWorkspaces({
    gitHost: { idle: () => state.idle, confirm: async () => false },
    userData: () => userData,
    profile: id => id === profileId && state.location ? { id, wsl: state.location } as unknown as WorkspaceProfile : undefined,
    notify() {},
    sessionWorktrees: id => id === profileId ? state.listed : [],
    createClient: (id, target: WslLocation, options) => {
      const entry: RigClient = { id, target, options, client: undefined as unknown as WslClient, workers: [] }
      entry.client = new (class extends WslClient {
        protected override async prepareWorker() { return { bundle, spawnWorker: spawnFor(entry) } }
      })(id, target, options)
      made.push(entry)
      return entry.client
    },
  })
  const of = (client: WslClient) => made.find(entry => entry.client === client)!
  return { wsl, made, state, of, cleanup: () => { wsl.dispose(); rmSync(userData, { recursive: true, force: true }) } }
}

const ops = (worker: RigWorker | undefined) => (worker?.requests ?? []).map(request => request.op === 'git' ? 'git:' + request.channel : request.op)

test('a pending worktree request pins the same path for every root, then idle workers can be replaced together', async t => {
  const { wsl, of, cleanup } = rig(() => HOLD)
  t.after(cleanup)
  const workspace = wsl.forProfile(profileId)
  const session = wsl.forSession(profileId, worktree)
  const initial = workspace.toolSelection
  assert.equal(session.toolSelection, initial)
  const listing = session.call({ op: 'clis' })
  assert.ok(session.usingTools, 'starting')
  await flush()
  assert.ok(session.usingTools, 'request pending')
  const paths = ['/nvm/bin']
  const save = () => wsl.tools.save(distro, paths, async () => {}, async () => {})
  assert.deepEqual(await save(), { active: [], saved: paths })
  assert.ok(!workspace.closed && !session.closed)
  assert.equal(wsl.forSession(profileId, sibling).toolSelection, initial)
  of(session).workers[0]!.send({ id: 1, result: [] })
  await listing
  assert.deepEqual(await save(), { active: paths, saved: paths })
  assert.ok(workspace.closed && session.closed)
  assert.deepEqual(wsl.forProfile(profileId).toolSelection.directories, paths)
  assert.equal(wsl.forSession(profileId, sibling).toolSelection, wsl.forProfile(profileId).toolSelection)
  assert.deepEqual(wsl.tools.read(other), { active: [], saved: [] })
})

test('live version reads share a CLI across worktrees, ignore late results and stop when the distribution disconnects', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { wsl, of, made, cleanup } = rig(() => HOLD)
  t.after(cleanup)
  let changes = 0
  const versions = new WslCliVersions(() => { changes++ })
  const a = wsl.forProfile(profileId), b = wsl.forSession(profileId, worktree)
  versions.attach('a', a, 'codex', '1.0.0')
  assert.throws(() => versions.recheck('a'), /reconnect/)
  assert.equal(a.started, false)
  await Promise.all([a.open(), b.open()])
  const first = of(a).workers[0]!, second = of(b).workers[0]!
  versions.attach('a', a, 'codex', '1.0.0')
  versions.attach('b', b, 'codex', '1.0.0')
  const view = () => versions.view('b', distro, 'codex')
  assert.equal(versions.view('b', other, 'codex'), undefined)
  assert.equal(versions.view('b', distro, 'copilot'), undefined)
  const upgrade = versions.recheck('a')
  assert.equal(versions.recheck('b'), upgrade)
  await flush()
  assert.deepEqual(view(), { checking: true, version: '1.0.0' })
  assert.deepEqual(first.requests, [{ op: 'cli-version', cli: 'codex' }])
  first.send({ id: 1, result: '1.1.0' })
  await upgrade
  assert.equal(view()?.version, '1.1.0')
  t.mock.timers.tick(120_000)
  await flush()
  assert.equal(first.requests.length, 2)
  assert.equal(second.requests.length, 0)
  versions.attach('b', b, 'codex', '1.2.0')
  first.send({ id: 2, result: '1.0.0' })
  await flush()
  assert.equal(view()?.version, '1.2.0')
  const invalid = versions.recheck('b')
  await flush()
  second.send({ id: 1, result: 'unknown output' })
  await invalid
  assert.equal(view()?.version, null)
  const last = versions.recheck('b')
  await flush()
  second.exit()
  await last
  assert.equal(view(), undefined)
  assert.equal(versions.view('a', distro, 'codex')?.version, null)
  first.exit()
  assert.equal(versions.view('a', distro, 'codex'), undefined)
  assert.throws(() => versions.recheck('b'), /reconnect/)
  t.mock.timers.tick(240_000)
  await flush()
  assert.equal(made.length, 2)
  assert.equal(first.requests.length, 2)
  assert.equal(second.requests.length, 2)
  assert.ok(changes > 0)
})

test('a session in a worktree gets a connection of its own, rooted there, with no Git panel, discard or notifications', async () => {
  const { wsl, made, of, cleanup } = rig()
  try {
    const workspace = wsl.forProfile(profileId)
    // No folder, or the workspace's own: the workspace's connection.
    assert.equal(wsl.forSession(profileId), workspace)
    assert.equal(wsl.forSession(profileId, null), workspace)
    assert.equal(wsl.forSession(profileId, project.root), workspace)
    assert.equal(wsl.existingSession(profileId, worktree), undefined, 'asking for an open one never makes one')
    assert.equal(made.length, 1)

    const session = wsl.forSession(profileId, worktree)
    assert.notEqual(session, workspace)
    assert.deepEqual(session.target, { ...distro, root: worktree })
    assert.equal(wsl.forSession(profileId, worktree), session, 'one connection per folder')
    assert.equal(wsl.existingSession(profileId, worktree), undefined, 'an allocated client cannot service passive reads')
    const other = wsl.forSession(profileId, sibling)
    assert.notEqual(other, session)
    assert.equal(made.length, 3)

    // What a session's connection is given: Git trust to answer read checks of its own folder, and nothing of the panel's.
    const options = of(session).options!
    assert.ok(options.trust, 'trust store')
    assert.equal(options.trust, of(workspace).options!.trust, 'the distribution\'s one store')
    assert.equal(options.notify, undefined)
    assert.equal(options.gitHost, undefined)
    assert.equal(options.sessionWorktrees, undefined)
    assert.equal(typeof of(workspace).options!.sessionWorktrees, 'function')

    // It carries its session's requests in its own worker, and the workspace's worker sees none of them.
    await session.call({ op: 'review-revision' })
    assert.equal(await wsl.passive(profileId, worktree), session)
    assert.deepEqual(ops(of(session).workers[0]), ['review-revision'])
    assert.equal(of(workspace).workers.length, 0)
    // Git panel requests never go to it.
    await wsl.git(profileId, 7, 'open', [profileId, true])
    assert.deepEqual(ops(of(workspace).workers[0]), ['git:open'])
    assert.deepEqual(ops(of(session).workers[0]), ['review-revision'])

    for (const bad of ['/', 'relative', 'C:\\repo', '/home/user/../x', '/home/user/project.worktrees/feature/']) {
      assert.throws(() => wsl.forSession(profileId, bad), /Invalid Linux worktree/, bad)
    }
    assert.throws(() => wsl.forSession('ffffffffffffffff', worktree), /unavailable/)

    // A closed one is replaced by the next call; the workspace's connection is untouched.
    session.close()
    assert.equal(wsl.existingSession(profileId, worktree), undefined)
    const again = wsl.forSession(profileId, worktree)
    assert.notEqual(again, session)
    assert.equal(wsl.forProfile(profileId), workspace)
    assert.equal(workspace.closed, false)
  } finally { cleanup() }
})

test('a workspace that moves, is removed or is disposed closes its sessions\' connections too', async () => {
  const { wsl, state, cleanup } = rig()
  try {
    const workspace = wsl.forProfile(profileId)
    const session = wsl.forSession(profileId, worktree)
    // Another folder in the same distribution: the worktree belonged to the old folder's repository.
    state.location = { ...distro, root: '/home/user/elsewhere' }
    assert.equal(wsl.existingSession(profileId, worktree), undefined, 'not offered for the new folder')
    const moved = wsl.forProfile(profileId)
    assert.notEqual(moved, workspace)
    assert.equal(workspace.closed, true)
    assert.equal(session.closed, true)
    const fresh = wsl.forSession(profileId, worktree)
    assert.notEqual(fresh, session)
    assert.equal(fresh.closed, false)

    // The same folder in another distribution.
    state.location = { ...other, root: '/home/user/elsewhere' }
    const elsewhere = wsl.forSession(profileId, worktree)
    assert.equal(fresh.closed, true)
    assert.equal(elsewhere.target.guid, other.guid)

    wsl.remove(profileId)
    assert.equal(elsewhere.closed, true)
    const last = wsl.forSession(profileId, worktree)
    wsl.dispose()
    assert.equal(last.closed, true)
    assert.throws(() => wsl.forSession(profileId, worktree), /unavailable/)
  } finally { cleanup() }
})

test('a conversation lookup follows its session\'s folder, and conversation IDs are claimed for the whole workspace', () => {
  const { wsl, cleanup } = rig()
  try {
    const atRoot = wsl.discoverySource(profileId, () => ['a'])
    const inWorktree = wsl.discoverySource(profileId, () => ['a'], worktree)
    assert.equal(atRoot.existing(), undefined)
    assert.equal(inWorktree.existing(), undefined)
    assert.equal(atRoot.current(), wsl.forProfile(profileId))
    assert.equal(inWorktree.current(), wsl.forSession(profileId, worktree))
    assert.equal(inWorktree.existing(), undefined, 'no launch yet')
    assert.notEqual(inWorktree.current(), atRoot.current())
    assert.equal(inWorktree.claims, atRoot.claims, 'one set of claims, whichever folder a session runs in')
  } finally { cleanup() }
})

test('the worker is told which worktrees the sessions run in before the Git request that follows, once per change', async () => {
  let fail = false
  const { wsl, state, of, cleanup } = rig(request => {
    if (request.op === 'session-worktrees' && fail) throw new Error('refused')
    return request.op === 'git' && request.channel === 'open' ? { repos: [] } : null
  })
  try {
    // Nothing to tell while no session runs in a worktree, and telling never starts a worker.
    wsl.sessionWorktreesChanged(profileId)
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const workspace = wsl.forProfile(profileId)
    const worker = () => of(workspace).workers[0]!
    assert.deepEqual(ops(worker()), ['git:open'])

    state.listed = [sibling, worktree, worktree]
    // Two requests in one turn share the one message, and it is written before both.
    await Promise.all([wsl.git(profileId, 7, 'status', [profileId, 'r']), wsl.git(profileId, 7, 'status', [profileId, 'r'])])
    assert.deepEqual(ops(worker()), ['git:open', 'session-worktrees', 'git:status', 'git:status'])
    assert.deepEqual(worker().requests[1], { op: 'session-worktrees', paths: [worktree, sibling] }, 'each once, in a stable order')
    await wsl.git(profileId, 7, 'status', [profileId, 'r'])
    assert.equal(ops(worker()).filter(op => op === 'session-worktrees').length, 1, 'not told again while nothing changed')

    // A tab closed: an open connection is told at once, without waiting for the panel's next request.
    state.listed = [worktree]
    wsl.sessionWorktreesChanged(profileId)
    await flush(); await flush()
    assert.deepEqual(worker().requests.at(-1), { op: 'session-worktrees', paths: [worktree] })

    // A message the worker refused is forgotten, so the next request sends the list again.
    state.listed = []
    fail = true
    await wsl.git(profileId, 7, 'status', [profileId, 'r'])
    fail = false
    const before = ops(worker()).filter(op => op === 'session-worktrees').length
    await wsl.git(profileId, 7, 'status', [profileId, 'r'])
    assert.equal(ops(worker()).filter(op => op === 'session-worktrees').length, before + 1)
    assert.deepEqual(worker().requests.findLast(request => request.op === 'session-worktrees'), { op: 'session-worktrees', paths: [] })

    // A list the worker would refuse is not sent as it is: nothing outside the workspace is offered then.
    state.listed = ['/', worktree]
    await wsl.git(profileId, 7, 'status', [profileId, 'r'])
    assert.equal(ops(worker()).filter(op => op === 'session-worktrees').length, before + 1, 'still the empty list')

    // A new connection knows nothing: it is told before its first Git request.
    state.listed = [worktree]
    worker().exit()
    await flush()
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const next = of(wsl.forProfile(profileId)).workers[0]!
    assert.deepEqual(ops(next), ['session-worktrees', 'git:open'])

    // With no connection open, a change is not told to anyone and starts nothing.
    next.exit()
    await flush()
    const workers = () => wsl.existing(profileId)
    assert.equal(workers(), undefined)
    wsl.sessionWorktreesChanged(profileId)
    await flush()
    assert.equal(wsl.existing(profileId), undefined)
  } finally { cleanup() }
})

test('a closed tab\'s worktree is withdrawn from a worker that has as many requests waiting as it may', async () => {
  const { wsl, state, of, cleanup } = rig(request => {
    if (request.op !== 'git') return null
    return request.channel === 'open' ? { repos: [] } : HOLD
  })
  try {
    state.listed = [worktree]
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const worker = of(wsl.forProfile(profileId)).workers[0]!
    const status = () => Promise.resolve(wsl.git(profileId, 7, 'status', [profileId, 'r']))
    for (let index = 0; index < 128; index++) void status().catch(() => {})
    await flush()
    assert.equal(ops(worker).filter(op => op === 'git:status').length, 128)
    await assert.rejects(status(), /WSL is busy/)
    // One of the waiting requests may be a write in the worktree whose tab now closes.
    state.listed = []
    wsl.sessionWorktreesChanged(profileId)
    await flush(); await flush()
    assert.deepEqual(worker.requests.at(-1), { op: 'session-worktrees', paths: [] })
  } finally { cleanup() }
})

test('a discard is told no session is working only while the worker holds the current worktree list', async () => {
  let mode: 'answer' | 'hold' | 'refuse' = 'answer'
  let discardId = 0
  const { wsl, state, of, cleanup } = rig((request, _worker, id) => {
    if (request.op === 'git' && request.channel === 'discard') { discardId = id; return HOLD }
    if (request.op === 'git') return request.channel === 'open' ? { repos: [] } : null
    if (request.op !== 'session-worktrees' || mode === 'answer') return null
    if (mode === 'refuse') throw new Error('WSL is busy. Try again.')
    return HOLD
  })
  try {
    state.idle = true
    state.listed = [worktree]
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const client = wsl.forProfile(profileId)
    const worker = of(client).workers[0]!
    void Promise.resolve(wsl.git(profileId, 7, 'discard', [profileId, 'r', ['e1'], 1])).catch(() => {})
    await flush()
    assert.ok(discardId > 0)
    let check = 100
    // What the worker asks before it writes: is any session working under this workspace's folders?
    const idle = async (): Promise<unknown> => {
      worker.send({ event: 'git-check', id: discardId, check: ++check })
      await flush(); await flush()
      return (worker.others.find(message => message.id === check) as { checkResult?: unknown } | undefined)?.checkResult
    }
    assert.equal(await idle(), true, 'the worker holds the list')

    // The worktree's tab closes and the message that says so is refused: the worker still lists the folder, and the
    // closed tab's worktree is no longer among the folders whose sessions count. No write may go on then.
    state.listed = []
    mode = 'refuse'
    wsl.sessionWorktreesChanged(profileId)
    await flush(); await flush()
    assert.equal(await idle(), false)

    // The next Git request sends the list again. Once it is on its way the answer follows it, so the worker reads the
    // list first.
    mode = 'hold'
    void Promise.resolve(wsl.git(profileId, 7, 'status', [profileId, 'r'])).catch(() => {})
    await flush()
    assert.deepEqual(worker.requests.findLast(request => request.op === 'session-worktrees'), { op: 'session-worktrees', paths: [] })
    assert.equal(await idle(), true)

    // A session really working is still a no.
    state.idle = false
    assert.equal(await idle(), false)
  } finally { cleanup() }
})

test('a worktree list that failed, timed out or was overtaken is sent again, also when the list is back to what was confirmed', async () => {
  // What the worker holds, as a real one would: it takes a list when the message arrives, whatever becomes of the answer.
  let held: string[] = []
  let mode: 'answer' | 'hold' | 'refuse-unread' | 'fail-after-applying' = 'answer'
  const waiting: (() => void)[] = []
  const { wsl, state, of, cleanup } = rig((request, worker, id) => {
    if (request.op !== 'session-worktrees') return request.op === 'git' && request.channel === 'open' ? { repos: [] } : null
    // Refused before it is read, as when too many requests wait.
    if (mode === 'refuse-unread') throw new Error('WSL is busy. Try again.')
    held = request.paths
    // Applied, but the host never learns it, as when the answer comes too late.
    if (mode === 'fail-after-applying') throw new Error('The answer was lost')
    if (mode !== 'hold') return null
    waiting.push(() => worker.send({ id, result: null }))
    return HOLD
  })
  try {
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const client = wsl.forProfile(profileId)
    const sent = () => ops(of(client).workers[0]!).filter(op => op === 'session-worktrees').length
    const status = () => wsl.git(profileId, 7, 'status', [profileId, 'r'])

    // The worker applies a list whose answer is still on its way. The tab then closes, and the message that says so is
    // refused. The first answer arrives afterwards. The host's list is empty again, as it was last confirmed.
    state.listed = [worktree]
    mode = 'hold'
    void client.syncSessionWorktrees().catch(() => {})
    await flush()
    assert.deepEqual(held, [worktree])
    state.listed = []
    mode = 'refuse-unread'
    await assert.rejects(client.syncSessionWorktrees(), /WSL is busy/)
    waiting.shift()!()
    await flush()
    assert.deepEqual(held, [worktree], 'the worker still lists the closed tab\'s worktree')
    mode = 'answer'
    const before = sent()
    await status()
    assert.equal(sent(), before + 1, 'so the next Git request says again that there is none')
    assert.deepEqual(held, [])
    await status()
    assert.equal(sent(), before + 1, 'and once it is confirmed, not again')

    // A list the worker applied but whose answer was lost, then the tab closes.
    state.listed = [worktree]
    mode = 'fail-after-applying'
    await assert.rejects(client.syncSessionWorktrees(), /The answer was lost/)
    assert.deepEqual(held, [worktree])
    state.listed = []
    mode = 'answer'
    await status()
    assert.deepEqual(held, [], 'the empty list is sent although it is what was last confirmed')

    // The other way round: the worker never got the list of a tab that still runs.
    state.listed = [worktree]
    mode = 'refuse-unread'
    await assert.rejects(client.syncSessionWorktrees(), /WSL is busy/)
    mode = 'answer'
    await status()
    assert.deepEqual(held, [worktree])
  } finally { cleanup() }
})

test('Git approvals outside the workspace are answered for exactly a listed session worktree, and writes only for the panel\'s own request', async () => {
  let duringTrust: ((worker: RigWorker, id: number) => void) | undefined
  const { wsl, state, of, cleanup } = rig((request, worker, id) => {
    if (request.op === 'git' && request.channel === 'open') return { repos: [{ id: 'wt', folder: worktree }, { id: 'main', folder: project.root }] }
    if (request.op === 'git' && request.channel === 'trust' && duringTrust) { duringTrust(worker, id); return HOLD }
    return null
  })
  /** Asks as the worker does and returns what the host answered: null is a refusal, false an unapproved folder. */
  const ask = async (worker: RigWorker, action: string, folder: string, hash = HASH): Promise<unknown> => {
    const id = 1000 + worker.others.length
    worker.send({ event: 'approval', id, action, folder, hash })
    // Granting an approval writes the trust file, which takes longer than a few turns of the loop.
    for (let turn = 0; turn < 400 && !worker.others.some(frame => frame.id === id); turn++) await new Promise(resolve => setTimeout(resolve, 5))
    const frame = worker.others.find(entry => entry.id === id)
    assert.ok(frame, 'the host answers every approval')
    return frame.approvalResult
  }
  try {
    await wsl.git(profileId, 7, 'open', [profileId, true])
    const workspace = of(wsl.forProfile(profileId)).workers[0]!
    // No session runs in a worktree: only the workspace's own folders are answered.
    assert.equal(await ask(workspace, 'isTrusted', project.root), false)
    assert.equal(await ask(workspace, 'isTrusted', project.root + '/nested'), false)
    assert.equal(await ask(workspace, 'isTrusted', worktree), null)

    state.listed = [worktree]
    assert.equal(await ask(workspace, 'isTrusted', worktree), false, 'exactly the listed folder')
    assert.equal(await ask(workspace, 'isTrusted', worktree + '/vendor/lib'), null, 'never a folder below it')
    assert.equal(await ask(workspace, 'isTrusted', sibling), null)
    assert.equal(await ask(workspace, 'isTrusted', '/home/user'), null)
    assert.equal(await ask(workspace, 'areHooksApproved', worktree), false)
    // A write approval the panel did not ask for is refused, in the worktree as in the workspace.
    assert.equal(await ask(workspace, 'trust', worktree), null)
    assert.equal(await ask(workspace, 'approveHooks', worktree), null)

    // The panel's own request to trust that repository, for that hash: approved while the request is waiting.
    let approved: unknown, wrongHash: unknown, wrongFolder: unknown
    duringTrust = (worker, id) => {
      void (async () => {
        wrongHash = await ask(worker, 'trust', worktree, 'b'.repeat(64))
        wrongFolder = await ask(worker, 'trust', project.root)
        approved = await ask(worker, 'trust', worktree)
        worker.send({ id, result: null })
      })()
    }
    await wsl.git(profileId, 7, 'trust', [profileId, 'wt', HASH])
    duringTrust = undefined
    assert.equal(wrongHash, null)
    assert.equal(wrongFolder, null, 'the request names the worktree\'s repository, not the workspace\'s')
    assert.equal(approved, true)
    assert.equal(await ask(workspace, 'isTrusted', worktree), true)

    // The session's own connection is rooted in the worktree: it reads that folder's approval and can grant nothing.
    const session = wsl.forSession(profileId, worktree)
    await session.call({ op: 'review-revision' })
    const own = of(session).workers[0]!
    assert.equal(await ask(own, 'isTrusted', worktree), true)
    assert.equal(await ask(own, 'isTrusted', worktree, 'c'.repeat(64)), false)
    assert.equal(await ask(own, 'isTrusted', project.root), null, 'the workspace folder is outside it')
    assert.equal(await ask(own, 'isTrusted', sibling), null)
    assert.equal(await ask(own, 'trust', worktree, 'c'.repeat(64)), null)
    assert.equal(await ask(own, 'approveIncludes', worktree), null)

    // The last tab in the worktree closed: the workspace's connection stops answering for it.
    state.listed = []
    assert.equal(await ask(workspace, 'isTrusted', worktree), null)
  } finally { cleanup() }
})

test('the list of session worktrees is checked on both sides', () => {
  assert.equal(validSessionWorktrees([]), true)
  assert.equal(validSessionWorktrees([worktree, sibling]), true)
  assert.equal(validSessionWorktrees(Array.from({ length: MAX_WSL_SESSION_WORKTREES }, (_, index) => '/wt/' + index)), true)
  for (const value of [null, undefined, worktree, { 0: worktree, length: 1 }, [worktree, worktree], ['/'], ['relative'], ['C:\\wt'], ['/a/../b'], ['/a/'], [42], [null],
    ['/a\nb'], Array.from({ length: MAX_WSL_SESSION_WORKTREES + 1 }, (_, index) => '/wt/' + index)]) {
    assert.equal(validSessionWorktrees(value), false, JSON.stringify(value))
  }
})
