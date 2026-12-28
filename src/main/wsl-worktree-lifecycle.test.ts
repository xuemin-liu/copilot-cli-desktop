import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { writeFileAtomic } from './atomic-file.js'
import type { DesktopSessionTab, RestoredTab, WorkspaceProfile } from './types.js'
import { WslClient } from './wsl-client.js'
import type { WslRequest, WslResponse } from './wsl-protocol.js'
import { WslWorkspaces } from './wsl-workspaces.js'
import { worktreeHolders, worktreeInUse, WorktreeReservations } from './wsl-worktree-access.js'
import { WslWorktreeLifecycle } from './wsl-worktree-lifecycle.js'
import { closeEligible, WslWorktreeStore, type WorktreePurpose } from './wsl-worktree-store.js'

const id = 'aaaaaaaaaaaaaaaa'
const guid = '11111111-2222-3333-4444-555555555555'
const target = { guid, name: 'Ubuntu', root: '/home/u/App' }
const name = 'desktop-test-123abc'
const path = target.root + '.worktrees/' + name
const plan = { name, path, main: target.root, repository: 'a'.repeat(64), start: 'b'.repeat(40) }
const proof = 'c'.repeat(64)
const worktree = { path, name, branch: name }
const tab = { workspaceProfileId: id, wslDistro: target.name, title: 'Creator', wslWorktree: worktree } as DesktopSessionTab
const profile = { id, wsl: target } as WorkspaceProfile
const other = { ...profile, id: 'bbbbbbbbbbbbbbbb', wsl: { ...target, root: '/home/u/Another' } } as WorkspaceProfile
const foreign = { ...other, id: 'cccccccccccccccc', wsl: { ...target, guid: guid.replace('1', '2') } } as WorkspaceProfile

test('starts, split terminals and removal exclude each other for overlapping Linux paths only', () => {
  const pending = new WorktreeReservations()
  const start = pending.reserve(guid, path)
  const split = pending.reserve(guid, path + '/src')
  assert.throws(() => pending.reserve(guid, path, true))
  start()
  assert.throws(() => pending.reserve(guid, target.root + '.worktrees', true))
  split()
  const release = pending.reserve(guid, path, true)
  assert.throws(() => pending.reserve(guid, path + '/nested'))
  assert.throws(() => pending.reserve(guid, path, true))
  assert.throws(() => pending.reserve(guid, '/'))
  assert.equal(pending.busy(guid, path + '-different'), false)
  assert.equal(pending.busy(guid, path.toLowerCase()), false)
  assert.equal(pending.busy(foreign.wsl!.guid, path), false)
  release()
  assert.equal(pending.busy(guid, path), false)
})

test('WSL holders include dormant fan-out tabs, cold workspaces and terminals across profiles', () => {
  const profiles = [profile, other, foreign]
  const active = { ...tab, fanOutGroupId: 'group', status: 'dormant' as const }
  const saved = { title: 'Cold', wslWorktree: worktree } as RestoredTab
  const holders = worktreeHolders(target, path, profiles, [active, { ...tab, workspaceProfileId: foreign.id },
    { ...tab, wslWorktree: { ...worktree, path: path.toLowerCase() } }],
    p => p.id === other.id ? [saved] : [], key => key === other.id ? { terminals: [path + '/src'], files: [] } : undefined)
  assert.deepEqual(holders.sessions, ['Creator', 'Cold'])
  assert.equal(holders.terminal, true)
  assert.equal(holders.workspace, false)
  assert.match(worktreeInUse({ ...holders, sessions: [] })!, /terminal/)
  const cold = worktreeHolders(target, path, [{ ...other, path: null, wsl: { ...target, root: path + '/subfolder' } }],
    [], () => [], () => undefined)
  assert.match(worktreeInUse(cold)!, /workspace/)
  const unknown = worktreeHolders(target, path, profiles, [], () => [{ title: 'Invalid', invalidWslWorktree: true } as RestoredTab], () => undefined)
  assert.match(worktreeInUse(unknown)!, /cannot be verified/)
})

async function fixtureFile(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'desktop-wsl-store-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  return join(base, 'history.json')
}

test('a durable intent never confers ownership and stale refresh cannot retire a promoted record', async t => {
  const file = await fixtureFile(t)
  const store = new WslWorktreeStore(file)
  const [one, two] = await Promise.allSettled([store.begin(target, plan, 'session'), store.begin(target, plan, 'session')])
  assert.equal(one.status, 'fulfilled')
  assert.equal(two.status, 'rejected')
  const [intent] = await new WslWorktreeStore(file).list(target)
  assert.ok(intent)
  assert.equal(closeEligible(intent, intent.id), false)
  const record = await store.promote(intent, proof)
  await store.forget(intent)
  assert.deepEqual(await new WslWorktreeStore(file).list(target), [record])
  assert.deepEqual(await store.list({ ...target, name: 'Another' }), [])
  assert.deepEqual(await store.list(foreign.wsl!), [])
  assert.equal(closeEligible(record, 'tab-1'), false)
  for (const purpose of ['session', 'delivery', 'review', 'investigation'] as const) {
    assert.equal(closeEligible({ ...record, purpose }, record.id), ['session', 'delivery'].includes(purpose))
  }
  await store.forget(record)
  assert.deepEqual(await store.list(target), [])
  await writeFile(file, JSON.stringify([{ ...record, plan: { ...plan, path: '/home/u/../' + name } }]))
  await assert.rejects(store.list(target), /cannot be verified/)
})

async function harness(t: TestContext, failWrite = 0) {
  const file = await fixtureFile(t)
  let writes = 0
  const store = new WslWorktreeStore(file, async (...args) => {
    if (++writes === failWrite) throw new Error('disk full')
    await writeFileAtomic(...args)
  })
  const calls: string[] = [], warnings: string[] = []
  const state = { profile, registered: true, mode: 'safe' as 'safe' | 'ask' | 'keep', confirm: async () => true,
    files: [] as string[], saved: [] as RestoredTab[], worktrees: [] as string[], hold: () => () => {},
    evidence: { directory: false, registration: false, locked: false, linked: false, owned: false, branch: true } }
  class Client extends WslClient {
    override get started() { return !this.closed }
    override async git() { return [{ main: true, path: target.root, branch: 'main', head: plan.start }] }
    override async call<T extends WslRequest>(request: T, beforeSend?: () => void): Promise<WslResponse<T>> {
      beforeSend?.()
      calls.push(request.op)
      const answer = () => {
        switch (request.op) {
          case 'worktree-prepare': return plan
          case 'worktree':
            assert.ok(wsl.reservations.busy(guid, path))
            return { path, proof }
          case 'worktree-evidence': return state.evidence
          case 'worktree-preview': return { head: plan.start, stamp: proof }
          case 'worktree-cleanup':
            assert.ok(wsl.reservations.busy(guid, path, true))
            assert.throws(() => wsl.forSession(id, path))
            return { branchDeleted: request.deleteBranch }
          default: throw new Error('Unexpected request')
        }
      }
      return answer() as WslResponse<T>
    }
  }
  const wsl = new WslWorkspaces({
    profile: () => state.profile, userData: () => tmpdir(), gitHost: { idle: () => true, confirm: async () => false },
    sessionWorktrees: () => state.worktrees,
    notify: () => {}, createClient: (...args) => new Client(...args),
  })
  t.after(() => wsl.dispose())
  const lifecycle = new WslWorktreeLifecycle({
    profile: () => state.profile, wsl, store: () => store, mode: () => state.mode, stopped: () => false,
    notify: message => warnings.push(message), hold: () => state.hold(),
    distribution: async () => { if (!state.registered) throw new Error('Registration changed') },
    holders: (location, folder) => worktreeHolders(location, folder, [profile, other], [], p => p.id === id ? state.saved : [],
      key => key === other.id ? { terminals: [], files: state.files } : undefined),
    confirm: () => state.confirm(),
  })
  const create = (purpose: WorktreePurpose = 'session') => lifecycle.create(id, target, name, undefined, 1, purpose,
    () => {}, async (_path, owner) => owner)
  return { calls, create, lifecycle, store, state, warnings, wsl }
}

test('intent failure stops Git, promotion failure keeps the attempt and withholds creator cleanup', async t => {
  const before = await harness(t, 1)
  await assert.rejects(before.create(), /disk full/)
  assert.deepEqual(before.calls, ['worktree-prepare'])
  assert.equal(before.wsl.reservations.busy(guid, path), false)
  const after = await harness(t, 2)
  assert.equal(await after.create(), undefined)
  assert.match(after.warnings[0]!, /disk full/)
  const [attempt] = await after.store.list(target)
  assert.ok(attempt && !attempt.proof)
  await after.lifecycle.closed({ ...tab, wslWorktreeOwner: attempt.id })
  assert.deepEqual(after.calls, ['worktree-prepare', 'worktree'])
})

test('issue inspection never forgets an unverified Linux checkout, even when no artifact is visible', async t => {
  const { lifecycle, store, state, calls } = await harness(t)
  await store.begin(target, plan, 'delivery')
  state.evidence.branch = false
  assert.equal(await lifecycle.inspectRecorded(id, target, candidate => candidate === name), true)
  assert.equal((await store.list(target)).length, 1)
  assert.deepEqual(calls, ['worktree-evidence'])
})

test('a branch-only attempt appears without a linked row, and only complete absence retires it', async t => {
  const { lifecycle, store, state, wsl } = await harness(t)
  const list = () => lifecycle.git(id, 1, 'worktrees', [id, 'repo']) as Promise<{ path: string; linux: { recovery: string } }[]>
  await assert.rejects(list())
  wsl.forProfile(id)
  await store.begin(target, plan, 'session')
  const entry = (await list()).find(row => row.path === path)
  assert.match(entry!.linux.recovery, /branch desktop-test-123abc present/)
  state.evidence.branch = false
  state.evidence.locked = true
  assert.match((await list())[1]!.linux.recovery, /lock present/)
  state.evidence.locked = false
  state.evidence.linked = true
  assert.match((await list())[1]!.linux.recovery, /Could not check/, 'inconsistent worker evidence cannot retire an attempt')
  state.evidence.linked = false
  const starting = wsl.reservations.reserve(guid, path)
  assert.equal((await list()).length, 2)
  starting()
  assert.equal((await list()).length, 1)
  assert.deepEqual(await store.list(target), [])
})

test('a saved WSL side chat keeps the checkout when its parent closes and never owns cleanup', async t => {
  const { state, lifecycle, calls, create, store } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  const creator = { ...tab, wslWorktreeOwner: owner }
  state.saved.push({ title: 'Side', sideChat: true, wslWorktree: worktree } as RestoredTab)
  await assert.rejects(lifecycle.closed(creator), /session uses this checkout/)
  state.saved = []
  // Even stale owner metadata on a side chat must never authorize removal.
  await lifecycle.closed({ ...creator, sideChat: true })
  assert.equal(calls.includes('worktree-preview'), false)
  assert.equal(calls.includes('worktree-cleanup'), false)
  assert.equal((await store.list(target)).length, 1)
})

test('a File tab can outlive its session or open during confirmation and still protect its checkout', async t => {
  const { state, lifecycle, calls, create, store } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  const creator = { ...tab, wslWorktreeOwner: owner }
  state.files = [path]
  await assert.rejects(lifecycle.closed(creator), /File tab/)
  assert.equal(calls.includes('worktree-preview'), false)
  state.files = [path.toLowerCase(), path + '-other']
  state.mode = 'ask'
  state.confirm = async () => { state.files.push(path); return true }
  await assert.rejects(lifecycle.closed(creator), /File tab/)
  assert.equal(calls.includes('worktree-preview'), true)
  assert.equal(calls.includes('worktree-cleanup'), false)
  assert.equal((await store.list(target)).length, 1)
})

test('close waits for the last turn in this checkout and rechecks users before preview', async t => {
  const { state, lifecycle, calls, create, wsl } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  const creator = { ...tab, wslWorktreeOwner: owner }
  const client = wsl.forProfile(id)
  state.worktrees = [path, path.toLowerCase()]
  const finish = client.retainCheckpointFolder(path)
  const other = client.retainCheckpointFolder(path.toLowerCase())
  state.worktrees = []
  assert.equal(wsl.pendingCheckpoints(guid, path).length, 1)
  assert.equal(wsl.pendingCheckpoints(foreign.wsl!.guid, path).length, 0)
  assert.throws(() => wsl.releaseWorktree(guid, path), /checkpoint/)

  let waiting!: () => void
  const started = new Promise<void>(resolve => { waiting = resolve })
  const pending = wsl.pendingCheckpoints.bind(wsl)
  t.mock.method(wsl, 'pendingCheckpoints', (guid: string, folder: string) => {
    waiting()
    return pending(guid, folder)
  })
  const closing = lifecycle.closed(creator)
  await started
  // Let the mock distribution check and preview run if cleanup skipped the wait.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls.includes('worktree-preview'), false, 'the final turn is still reading the checkout')
  assert.equal(wsl.reservations.busy(guid, path), false)
  state.files = [path]
  finish()
  await assert.rejects(closing, /File tab/)
  assert.equal(calls.includes('worktree-preview'), false)

  state.files = []
  await lifecycle.closed(creator)
  assert.equal(calls.at(-1), 'worktree-cleanup')
  other()
})

test('a final turn started during confirmation prevents removal until Linux releases that folder', async t => {
  const { state, lifecycle, calls, create, wsl } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  state.mode = 'ask'
  let finish!: () => void
  state.confirm = async () => {
    state.worktrees = [path]
    finish = wsl.forProfile(id).retainCheckpointFolder(path)
    state.worktrees = []
    return true
  }
  await assert.rejects(lifecycle.closed({ ...tab, wslWorktreeOwner: owner }), /checkpoint/)
  assert.equal(calls.includes('worktree-cleanup'), false)
  assert.equal(wsl.reservations.busy(guid, path), false)
  finish()
})

test('a failed tool path check releases the removal reservation for the next attempt', async t => {
  const { state, lifecycle, calls, create, wsl } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  const creator = { ...tab, wslWorktreeOwner: owner }
  const hold = state.hold
  state.hold = () => { throw new Error('Linux tool paths changed') }
  await assert.rejects(lifecycle.closed(creator), /tool paths changed/)
  assert.equal(wsl.reservations.busy(guid, path), false)
  assert.equal(calls.includes('worktree-cleanup'), false)
  state.hold = hold
  await lifecycle.closed(creator)
  assert.equal(calls.at(-1), 'worktree-cleanup')
})

test('queued closes cannot turn a pending Ask into automatic removal when preferences change', async t => {
  const { state, lifecycle, calls, create, store } = await harness(t)
  const owner = await create()
  assert.ok(owner)
  const first = { ...tab, wslWorktreeOwner: owner }
  const name = 'desktop-other-abc123'
  const path = target.root + '.worktrees/' + name
  const second = await store.promote(await store.begin(target, { ...plan, name, path }, 'session'), proof)
  const next = { ...tab, wslWorktree: { name, branch: name, path }, wslWorktreeOwner: second.id }
  state.mode = 'ask'
  state.confirm = async () => { state.mode = 'safe'; return true }
  const closing = lifecycle.closed(first)
  const queued = lifecycle.closed(next)
  await assert.rejects(closing, /changed/)
  await queued
  assert.equal(calls.filter(op => op === 'worktree-preview').length, 1)
  assert.equal(calls.includes('worktree-cleanup'), false)
  assert.equal((await store.list(target)).length, 2)
})

test('close rechecks creator, mode, profile, registration and reservations after asking', async t => {
  const { state, lifecycle, wsl, calls, create } = await harness(t)
  const owner = await create('delivery')
  assert.ok(owner)
  const creator = { ...tab, wslWorktreeOwner: owner }
  await lifecycle.closed(tab)
  await lifecycle.closed({ ...creator, wslWorktreeOwner: 'tab-1' })
  state.mode = 'keep'
  await lifecycle.closed(creator)
  assert.deepEqual(calls, ['worktree-prepare', 'worktree'])
  state.mode = 'ask'
  state.confirm = async () => { state.profile = foreign; return true }
  await assert.rejects(lifecycle.closed(creator), /changed/)
  state.profile = profile
  state.confirm = async () => { state.registered = false; return true }
  await assert.rejects(lifecycle.closed(creator), /Registration/)
  state.registered = true
  let release: (() => void) | undefined
  state.confirm = async () => { release = wsl.reservations.reserve(guid, path); return true }
  await assert.rejects(lifecycle.closed(creator), /in use/)
  release?.()
  assert.equal(calls.includes('worktree-cleanup'), false)
  state.mode = 'safe'
  await lifecycle.closed(creator)
  assert.equal(calls.at(-1), 'worktree-cleanup')
  assert.equal(wsl.reservations.busy(guid, path), false)
})
