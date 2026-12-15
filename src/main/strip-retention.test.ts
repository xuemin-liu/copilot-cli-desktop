import assert from 'node:assert/strict'
import test from 'node:test'
import type { MeetingView } from './meeting.js'
import { STRIP_LINGER_MS, StripRetention, parseStripHideRequest, windowReviewerGroups, type StripTimers } from './strip-retention.js'
import type { TempReviewerGroupView } from './types.js'

function fakeTimers(start = 1_000): StripTimers & { at: number; advance(ms: number): void; pending(): number } {
  let at = start
  let next = 1
  const timers = new Map<number, { due: number; callback: () => void }>()
  return {
    get at() { return at },
    now: () => at,
    setTimeout(callback, ms) {
      const id = next++
      timers.set(id, { due: at + ms, callback })
      return id
    },
    clearTimeout(handle) { timers.delete(handle as number) },
    advance(ms) {
      at += ms
      for (const [id, timer] of [...timers].sort((a, b) => a[1].due - b[1].due)) {
        if (timer.due > at) continue
        timers.delete(id)
        timer.callback()
      }
    },
    pending: () => timers.size,
  }
}

const meeting = (id: string, stage: MeetingView['stage']): MeetingView => ({ id, stage } as MeetingView)

const group = (id: string, extra: Partial<TempReviewerGroupView> = {}): TempReviewerGroupView => ({
  id, hostTabId: 'tab-1', profileId: 'p1', repository: 'o/r', prLabel: `PR ${id}`, prNumber: 1, prUrl: null,
  round: 1, head: 'a'.repeat(40), base: 'b'.repeat(40), stage: 'active', outcome: null, seats: [], notice: null, ...extra,
})

test('a hide request carries every member at once, and nothing malformed', () => {
  assert.deepEqual(parseStripHideRequest({ meetings: ['K7QF', 'K7QF'], groups: ['g1'] }), { meetings: ['K7QF'], groups: ['g1'] })
  assert.deepEqual(parseStripHideRequest({ groups: ['g1'] }), { meetings: [], groups: ['g1'] })
  assert.throws(() => parseStripHideRequest({}), /Nothing to remove/)
  assert.throws(() => parseStripHideRequest(null), /Nothing to remove/)
  assert.throws(() => parseStripHideRequest({ meetings: 'K7QF' }), /Invalid/)
  assert.throws(() => parseStripHideRequest({ groups: [''] }), /Invalid/)
  assert.throws(() => parseStripHideRequest({ groups: Array.from({ length: 201 }, (_, index) => `g${index}`) }), /Invalid/)
})

test('removed meetings leave only when closed, and their runs go with them', () => {
  const retention = new StripRetention(fakeTimers())
  retention.hide({ meetings: ['DONE', 'OPEN'], groups: [] })
  const shown = retention.meetings([meeting('DONE', 'closed'), meeting('OPEN', 'reviewing'), meeting('KEEP', 'closed')])
  assert.deepEqual(shown.map((view) => view.id), ['OPEN', 'KEEP'], 'an open meeting is never left out')
  const known = (): boolean => true
  const runs = retention.groups([group('r1', { meetingId: 'DONE', stage: 'ended', endedAt: 1 }), group('r2', { meetingId: 'KEEP', stage: 'ended', endedAt: 1 })], known)
  assert.deepEqual(runs.map((run) => run.id), ['r2'], 'a removed meeting takes its runs with it, so no half comes back alone')
})

test('a meeting run follows its meeting; a PR run leaves the strip 30 minutes after it ended', () => {
  const timers = fakeTimers(10_000)
  const retention = new StripRetention(timers)
  const meetingKnown = (id: string): boolean => id === 'OPEN'
  const runs = [
    group('pr-old', { stage: 'ended', endedAt: 10_000 - STRIP_LINGER_MS }),
    group('pr-new', { stage: 'ended', endedAt: 9_000 }),
    group('pr-live'),
    group('meeting-run', { meetingId: 'OPEN', stage: 'ended', endedAt: 0 }),
    // Its meeting is forgotten: it falls back to its own clock (the registry drops it on the same pass anyway).
    group('forgotten-run', { meetingId: 'GONE', stage: 'ended', endedAt: 10_000 - STRIP_LINGER_MS }),
  ]
  assert.deepEqual(retention.groups(runs, meetingKnown).map((run) => run.id), ['pr-new', 'pr-live', 'meeting-run'],
    'an ended run of a meeting still held stays (its details keep it); a PR run past its linger time leaves')
  assert.equal(retention.nextGroupDeadline(runs, meetingKnown), 9_000 + STRIP_LINGER_MS, 'only shown PR runs set a deadline')
  retention.hide({ meetings: [], groups: ['pr-new'] })
  assert.deepEqual(retention.groups(runs, meetingKnown).map((run) => run.id), ['pr-live', 'meeting-run'])
  assert.equal(retention.nextGroupDeadline(runs, meetingKnown), null)
})

test('removed ids are kept only while their record is', () => {
  const retention = new StripRetention(fakeTimers())
  retention.hide({ meetings: ['AAAA', 'BBBB'], groups: ['g1', 'g2'] })
  retention.prune({ meeting: (id) => id === 'AAAA', group: (id) => id === 'g2' })
  assert.equal(retention.meetingHidden('AAAA'), true)
  assert.equal(retention.meetingHidden('BBBB'), false, 'a reused id is not hidden once the old meeting is forgotten')
  const runs = retention.groups([group('g1', { stage: 'ended', endedAt: 999 }), group('g2', { stage: 'ended', endedAt: 999 })], () => false)
  assert.deepEqual(runs.map((run) => run.id), ['g1'])
})

test('one timer refreshes the windows when the next item is due, with no other event', () => {
  const timers = fakeTimers(0)
  const retention = new StripRetention(timers)
  let refreshed = 0
  const refresh = (): void => { refreshed++ }
  retention.arm(1_000, refresh)
  retention.arm(1_000, refresh)
  assert.equal(timers.pending(), 1, 'arming again for the same moment keeps the one timer')
  retention.arm(500, refresh)
  assert.equal(timers.pending(), 1, 're-arming for an earlier moment replaces it')
  timers.advance(499)
  assert.equal(refreshed, 0)
  timers.advance(100)
  assert.equal(refreshed, 1)
  assert.equal(timers.pending(), 0)
  retention.arm(5_000, refresh)
  retention.arm(null, refresh)
  timers.advance(10_000)
  assert.equal(refreshed, 1, 'nothing due: no timer')
})

test("another owner's chat run keeps its hidden tabs out of this window even once the strip no longer shows it", () => {
  const retention = new StripRetention(fakeTimers(10 * STRIP_LINGER_MS))
  const mine = group('chat-mine', { sessionChat: true, hostTabId: 'tab-me', meetingId: 'MINE' })
  const theirs = group('chat-theirs', { sessionChat: true, hostTabId: 'tab-them', meetingId: 'THEM', stage: 'ended', endedAt: 0 })
  const expiredPr = group('pr-old', { stage: 'ended', endedAt: 0 })
  retention.hide({ meetings: [], groups: ['chat-theirs'] })
  const { otherChatGroups, shown } = windowReviewerGroups([mine, theirs, expiredPr], 'tab-me', retention, () => false)
  assert.deepEqual([...otherChatGroups], ['chat-theirs'], 'worked out from the full list, before the display filter')
  assert.deepEqual(shown.map((run) => run.id), ['chat-mine'])
})
