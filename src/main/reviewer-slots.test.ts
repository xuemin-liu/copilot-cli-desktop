import assert from 'node:assert/strict'
import test from 'node:test'
import type { PtyLike } from './pty-backend.js'
import { PtySession } from './pty-session.js'
import { observeReviewerPty, ReviewerReleaseHistory, type ReviewerSlot } from './reviewer-slots.js'

const active: ReviewerSlot = { run: 'Meeting ABCD', reviewer: 'Claude', held: true, state: 'Active', reason: 'Running.' }

test('release latency starts with the first failure and survives repeated exit, inspection and closure', () => {
  const history = new ReviewerReleaseHistory()
  const observe = (at: number, ...seats: ReviewerSlot[]) => history.observe(new Map(seats.map(s => [s.run, s])), at)
  const failed = { ...active, state: 'Failed' as const }
  const retained = { ...active, state: 'Retained for inspection' as const, held: false }
  assert.equal(observe(1, active).hiddenReviewerSlotsInUse, 1)
  assert.equal(observe(10, failed).reviewerSlots[0]?.finishedAt, 10)
  assert.equal(observe(30, failed).reviewerSlots[0]?.finishedAt, 10)
  const result = observe(42, retained)
  assert.equal(result.hiddenReviewerSlotsInUse, 0)
  assert.deepEqual(result.recentReleases, [{ ...retained, finishedAt: 10, releasedAt: 42 }])
  assert.deepEqual(observe(45, retained), result)
  assert.deepEqual(observe(50).recentReleases, result.recentReleases)
  assert.equal(observe(55, active).reviewerSlots[0]?.finishedAt, null)
  assert.equal(observe(60).recentReleases[0]?.finishedAt, 60)
  assert.equal(observe(61).recentReleases.length, 2)
})

test('an ambiguous Linux disconnect keeps its own hold, distinct from a replacement and bounded history', () => {
  const history = new ReviewerReleaseHistory()
  history.observe(new Map([['seat', active]]), 10)
  history.transfer('seat', 'previous')
  const prior = { ...active, state: 'Disconnected' as const }
  const result = history.observe(new Map<string, ReviewerSlot>([['previous', prior], ['seat', active]]), 12)
  assert.equal(result.hiddenReviewerSlotsInUse, 2)
  assert.equal(result.recentReleases.length, 0)
  for (let i = 0; i < 25; i++) {
    history.observe(new Map<string, ReviewerSlot>([['seat', { ...active, state: 'Completed' }], ['previous', prior]]), 100)
    history.observe(new Map([['previous', prior]]), 90)
  }
  const final = history.observe(new Map([['previous', prior]]), 120)
  assert.equal(final.hiddenReviewerSlotsInUse, 1)
  assert.equal(final.recentReleases.length, 20)
  assert.ok(final.recentReleases.every(item => item.releasedAt! >= item.finishedAt!))
})

function backend() {
  const exits = new Set<(event: { exitCode: number }) => void>()
  const pty: PtyLike = {
    pid: undefined, onData() {}, onExit(listener) { exits.add(listener) }, resize() {}, write() {}, kill() {},
  }
  return { pty, exit: () => { for (const listener of exits) listener({ exitCode: 0 }) } }
}

test('a timed-out stop and removing session listeners leave a late PTY exit observable exactly once', async () => {
  const { pty, exit } = backend()
  let started = 0, released = 0
  const session = new PtySession({
    file: 'test', args: [], cwd: process.cwd(), env: {}, forceKillTimeoutMs: 5,
    spawnPty: observeReviewerPty(() => pty, () => { started++; return () => { released++ } }),
  })
  await session.start()
  assert.equal(started, 1)
  await session.stop()
  session.removeAllListeners()
  assert.equal(released, 0)
  exit()
  exit()
  assert.equal(released, 1)
})

test('cancelling while a reviewer is spawning still tracks the returned process until exit', async () => {
  const { pty, exit } = backend()
  let released = false
  let spawned!: (value: PtyLike) => void
  const pending = new Promise<PtyLike>(resolve => { spawned = resolve })
  const session = new PtySession({
    file: 'test', args: [], cwd: process.cwd(), env: {},
    spawnPty: observeReviewerPty(() => pending, () => () => { released = true }),
  })
  const started = assert.rejects(session.start(), /cancelled/)
  const stopped = session.stop()
  spawned(pty)
  await Promise.all([started, stopped])
  assert.equal(released, false)
  exit()
  assert.equal(released, true)
})

test('a failed spawn or rejected backend readiness releases without requiring a process exit', async () => {
  for (const throws of [true, false]) {
    const { pty, exit } = backend()
    let releases = 0
    const session = new PtySession({
      file: 'test', args: [], cwd: process.cwd(), env: {},
      spawnPty: observeReviewerPty(() => {
        if (throws) throw new Error('no program')
        return { ...pty, ready: Promise.reject(new Error('no program')) }
      }, () => () => { releases++ }),
    })
    await assert.rejects(session.start(), /no program/)
    assert.equal(releases, 1)
    exit()
    assert.equal(releases, 1)
  }
})
