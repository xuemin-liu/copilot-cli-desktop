import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { CO_WORK_GRACE_MS, MEETING_TURN_RETRIES, MEETING_TURN_RETRY_MS, MeetingError, MeetingHub, joinRequest, type MeetingDelivery, type MeetingEffects, type MeetingSettings, type MeetingTimers } from './meeting.js'
import { CO_WORK_SCOPE, digestMessage, discussionMessage, postMessage } from './meeting-messages.js'
import { MAX_MEETING_MAX_ROUNDS } from './meeting-settings.js'
import { deliveryGrantMatches, isDeliverPrRequest, readDeliveryTarget } from './deliver-pr.js'
import { MeetingTurnReader } from './meeting-turns.js'

/** The Copilot session id behind each test tab; a saved meeting remembers sessions by these. */
const SESSIONS: Record<string, string> = {
  'tab-host': '11111111-1111-4111-8111-111111111111',
  'tab-b': '22222222-2222-4222-8222-222222222222',
  'tab-c': '33333333-3333-4333-8333-333333333333',
}

interface Harness {
  hub: MeetingHub
  delivered: Array<{ tabId: string } & MeetingDelivery>
  cancelled: Array<{ meetingId: string; tabId?: string }>
  files: Map<string, string>
  notes: string[]
  advance(ms: number): void
  /** What was delivered to a tab, add-dir commands left out. */
  to(tabId: string): Array<{ tabId: string } & MeetingDelivery>
  /** The latest message delivered to a tab: the one its next finished turn answers. */
  last(tabId: string): MeetingDelivery
  onTurnFailed(listener: (error: string, retrying: boolean) => void): void
}

const MEETINGS = 'C:\\meetings'
/** A path in the meetings folder, joined the way this platform joins them. */
const at = (...parts: string[]): string => join(MEETINGS, ...parts)

function harness(settings: MeetingSettings = { maxRounds: 6, roundTimeoutMinutes: 10 }, existingFolders: readonly string[] = [],
  dropsWhenSilent?: (tabId: string) => boolean, transport: Pick<MeetingEffects, 'inTurn' | 'undelivered' | 'chatSeatStarting'> = {}): Harness {
  let now = 1_000
  let timers: Array<{ at: number; callback: () => void; live: boolean }> = []
  const clock: MeetingTimers = {
    now: () => now,
    set: (callback, ms) => {
      const timer = { at: now + ms, callback, live: true }
      timers.push(timer)
      return () => { timer.live = false }
    },
  }
  const delivered: Harness['delivered'] = []
  const cancelled: Harness['cancelled'] = []
  const files = new Map<string, string>()
  const notes: string[] = []
  const ids = ['K7QF', 'M2NB', 'P3RT']
  let turnFailed: (error: string, retrying: boolean) => void = () => {}
  const hub = new MeetingHub(() => MEETINGS, {
    ...transport,
    turnFailed: (_meetingId, _tabId, error, retrying) => turnFailed(error, retrying),
    deliver: (tabId, delivery) => delivered.push({ tabId, ...delivery }),
    cancel: (meetingId, tabId) => cancelled.push({ meetingId, ...(tabId === undefined ? {} : { tabId }) }),
    write: (_meetingId, path, text) => files.set(path, text),
    changed: () => {},
    notify: (_meetingId, message) => notes.push(message),
    sessionIdOf: (tabId) => tabId.startsWith('guest:') ? tabId : SESSIONS[tabId] ?? null,
    folderExists: (id) => existingFolders.includes(id),
    ...(dropsWhenSilent ? { dropsWhenSilent } : {}),
  }, () => settings, clock, (taken) => { while (taken(ids[0]!)) ids.shift(); return ids.shift()! })
  return {
    hub, delivered, cancelled, files, notes,
    advance(ms) {
      now += ms
      const due = timers.filter((timer) => timer.live && timer.at <= now)
      timers = timers.filter((timer) => !due.includes(timer))
      for (const timer of due) { timer.live = false; timer.callback() }
    },
    to: (tabId) => delivered.filter((delivery) => delivery.tabId === tabId && delivery.kind !== 'add-dir'),
    last: (tabId) => delivered.filter((delivery) => delivery.tabId === tabId && delivery.kind !== 'add-dir').at(-1)!,
    onTurnFailed: (listener) => { turnFailed = listener },
  }
}

const host = { tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }
const reviewerB = { tabId: 'tab-b', title: 'review opus', folder: 'D:\\api' }
const reviewerC = { tabId: 'tab-c', title: 'review gpt', folder: 'D:\\web' }
const coWorkSettings = { maxRounds: 6, roundTimeoutMinutes: 1 }
const coWorkRequest = { topic: 'Test changes', post: 'Work on the fixtures.', changes: null, coWork: true }
const restoreParty = (sessionId: string) => [host, reviewerB, reviewerC].find(party => SESSIONS[party.tabId] === sessionId) ?? null

test('the live meeting limit only applies to new places and restore retains larger meetings', () => {
  const settings = { ...coWorkSettings, meetingParticipantLimit: 10 }
  const h = harness(settings)
  const { id } = h.hub.start(host, coWorkRequest)
  const guest = (n: number) => ({ tabId: 'guest:' + n.toString(16).padStart(16, '0'), title: 'Guest ' + n, folder: null })
  for (let i = 0; i < 9; i++) h.hub.join(guest(i), id)
  settings.meetingParticipantLimit = 2
  assert.throws(() => h.hub.join(guest(9), id), /participants/)
  assert.equal(h.hub.join(guest(9), id, { reserved: true }).participants.length, 10)
  assert.equal(h.hub.join(guest(0), id).participants.length, 10)
  settings.meetingParticipantLimit = 11
  assert.equal(h.hub.join(guest(10), id).participants.length, 11)
  const raw = JSON.parse(h.files.get(at(id, 'meeting.json'))!)
  const restored = harness({ ...settings, meetingParticipantLimit: 1 })
  assert.ok(restored.hub.restore(raw, '', id => restoreParty(id) ?? { tabId: id, title: id, folder: null }))
  assert.equal(restored.hub.views()[0]?.participants.length, 11)
})

test('session chat holds its question, admits managed seats, discusses once and keeps the owner terminal separate', () => {
  const h = harness({ maxRounds: 1, roundTimeoutMinutes: 1, discussion: false, minorDeferralRounds: 1 })
  const id = h.hub.startChat(host, 'How should we name this API?')
  assert.equal(h.hub.meetingOf(host.tabId), null)
  assert.throws(() => h.hub.startChat(host, 'Duplicate'), /already open/)
  assert.throws(() => h.hub.join(reviewerB, id), /Desktop participants only/)
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.hub.join(reviewerC, id, { chatSeat: true })
  assert.equal(h.hub.chatViews(host.tabId)[0]?.stage, 'starting')
  assert.equal(h.to(reviewerB.tabId).length, 0)
  assert.throws(() => h.hub.sendChat(host.tabId, id, 1, 'Too soon'), /Wait/)
  h.hub.release(id)
  assert.match(h.last(reviewerB.tabId).text, /Answer the person.*question directly/)
  const first = h.last(reviewerB.tabId)
  h.hub.turnCompleted(reviewerB.tabId, first, 'Call it listItems.')
  assert.deepEqual(h.hub.chatViews()[0]?.messages.at(-1), { id: 2, kind: 'answer', author: reviewerB.title, text: 'Call it listItems.' })
  h.hub.turnCompleted(reviewerC.tabId, h.last(reviewerC.tabId), 'Use searchItems for filtering.')
  assert.equal(h.hub.chatViews()[0]?.stage, 'discussing')
  assert.match(h.last(reviewerB.tabId).text, /Use searchItems for filtering/)
  h.hub.turnCompleted(reviewerB.tabId, first, 'Duplicate answer')
  h.hub.turnCompleted(reviewerB.tabId, h.last(reviewerB.tabId), 'Agreed if there is a filter.')
  h.hub.turnCompleted(reviewerC.tabId, h.last(reviewerC.tabId), 'Both names can work.')
  assert.equal(h.hub.chatViews()[0]?.stage, 'ready')
  assert.deepEqual(h.hub.chatViews()[0]?.messages.map(message => message.kind), ['question', 'answer', 'answer', 'discussion', 'discussion'])
  h.advance(10 * 60_000)
  assert.equal(h.hub.chatViews()[0]?.stage, 'ready')
  assert.throws(() => h.hub.sendChat('another-tab', id, 1, 'Wrong owner'), /no longer open/)
  h.hub.sendChat(host.tabId, id, 1, 'Which option fits our code?')
  assert.match(h.last(reviewerC.tabId).text, /Earlier chat messages/)
  assert.throws(() => h.hub.sendChat(host.tabId, id, 1, 'Duplicate question'), /Wait/)
  assert.equal(h.hub.chatViews()[0]?.round, 2)
  assert.deepEqual(h.delivered.filter(delivery => delivery.tabId === host.tabId || delivery.tabId.startsWith('chat:')), [])

  const review = h.hub.start(host, { topic: 'Review', post: 'Plan for a separate feature', changes: null })
  assert.notEqual(review.id, id)
  assert.throws(() => h.hub.stopChat('another-tab', id), /no longer open/)
  h.hub.stopChat(host.tabId, id)
  assert.equal(h.hub.chatViews()[0]?.stage, 'closed')
  assert.equal(h.hub.isOpen(review.id), true)
  assert.throws(() => h.hub.sendChat(host.tabId, id, 2, 'Already stopped'), /no longer open/)
  assert.equal(h.files.has(at(id, 'meeting.json')), false)
  assert.match(h.files.get(at(id, 'transcript.md')) ?? '', /You stopped the chat/)
  assert.ok(h.cancelled.some(cancelled => cancelled.meetingId === id && cancelled.tabId === reviewerB.tabId))
})

test('chat images belong to the accepted round only and a failed save leaves the chat unchanged', () => {
  const h = harness()
  const fail = () => { throw new Error('Disk full') }
  assert.throws(() => h.hub.startChat(host, '', fail), /Disk full/)
  assert.deepEqual(h.hub.chatViews(), [])
  const save = (folder: string) => join(folder, 'images', 'shot.png')
  const id = h.hub.startChat(host, '', save)
  const path = save(at(id))
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.hub.release(id)
  assert.ok(h.last(reviewerB.tabId).text.includes(path))
  assert.equal(h.hub.chatViews()[0]?.messages[0]?.text, '[Pasted image]')
  h.hub.turnCompleted(reviewerB.tabId, h.last(reviewerB.tabId), 'OK')
  assert.throws(() => h.hub.sendChat('wrong', id, 1, '', fail), /no longer open/)
  assert.throws(() => h.hub.sendChat(host.tabId, id, 0, '', fail), /Wait/)
  assert.throws(() => h.hub.sendChat(host.tabId, id, 1, '', fail), /Disk full/)
  assert.equal(h.hub.chatViews()[0]?.round, 1)
  h.hub.sendChat(host.tabId, id, 1, 'x'.repeat(16_000), save)
  assert.ok(h.last(reviewerB.tabId).text.includes(path))
  assert.ok(h.files.get(at(id, 'round-2', 'post.md'))?.includes(path))
  h.hub.turnCompleted(reviewerB.tabId, h.last(reviewerB.tabId), 'OK')
  h.hub.sendChat(host.tabId, id, 2, 'Text only')
  assert.equal(h.last(reviewerB.tabId).text.includes(path), false)
  assert.equal(h.files.get(at(id, 'round-3', 'post.md')), 'Text only')
})

const idlePeriod = 30 * 60_000

test('only ready time counts toward idle close, and an accepted follow-up gets its own deadline', () => {
  const h = harness({ maxRounds: 6, roundTimeoutMinutes: 60 })
  const id = h.hub.startChat(host, 'Question')
  const stage = () => h.hub.chatViews()[0]?.stage
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.hub.join(reviewerC, id, { chatSeat: true })
  h.advance(idlePeriod)
  assert.equal(stage(), 'starting')
  h.hub.release(id)
  h.advance(idlePeriod)
  assert.equal(stage(), 'answering')
  const answer = () => {
    for (const { tabId } of [reviewerB, reviewerC]) h.hub.turnCompleted(tabId, h.last(tabId), 'Reply')
  }
  answer()
  h.advance(idlePeriod)
  assert.equal(stage(), 'discussing')
  answer()
  h.advance(idlePeriod - 1)
  assert.equal(stage(), 'ready')
  h.hub.sendChat(host.tabId, id, 1, 'More?')
  h.advance(1)
  assert.equal(stage(), 'answering')
  answer()
  answer()
  h.advance(idlePeriod - 1)
  assert.equal(stage(), 'ready')
  assert.throws(() => h.hub.sendChat(host.tabId, id, 2, '  '), /Enter a chat message/)
  const before = h.cancelled.length
  h.advance(1)
  assert.equal(stage(), 'closed')
  assert.deepEqual(h.cancelled.slice(before).map(entry => entry.tabId), [reviewerB.tabId, reviewerC.tabId])
  assert.deepEqual(h.notes, [])
  assert.match(h.files.get(at(id, 'transcript.md'))!, /Chat closed after 30 minutes/)
  h.hub.stopChat(host.tabId, id) // a confirmation already in flight
  assert.throws(() => h.hub.stopChat('another', id), /no longer open/)
  assert.match(h.hub.chatViews()[0]!.closeReason!, /30 minutes/)
})

test('idle chat survives strip pruning only for its owner until replacement or owner teardown', () => {
  for (const replace of [true, false]) {
    const h = harness()
    const id = h.hub.startChat(host, 'Question')
    h.hub.join(reviewerB, id, { chatSeat: true })
    h.hub.release(id)
    h.advance(10 * 60_000) // no answer, round timed out
    assert.equal(h.hub.chatViews()[0]?.stage, 'ready')
    h.advance(idlePeriod)
    const closed = h.hub.chatViews(host.tabId)
    assert.equal(closed[0]?.stage, 'closed')
    h.advance(60 * 60_000)
    h.hub.prune()
    assert.equal(h.hub.has(id), false)
    assert.equal(h.hub.nextForgetAt(), null)
    assert.deepEqual(h.hub.chatViews(host.tabId), closed)
    assert.deepEqual(h.hub.chatViews('another'), [])
    assert.equal(h.hub.isChat(id), true, 'retained transcripts still require the owner’s Chat controls')
    assert.equal(h.hub.folderOf(id), at(id))
    if (replace) h.hub.startChat(host, 'New')
    else h.hub.closeChatsForOwner(host.tabId)
    assert.equal(h.hub.folderOf(id), null)
    assert.equal(h.hub.isChat(id), false)
    assert.equal(h.hub.chatViews().length, replace ? 1 : 0)
  }
})

test('losing the last participant suspends idle close and a retry in progress defers expiry', () => {
  let starting = false
  const h = harness(undefined, [], undefined, { chatSeatStarting: () => starting })
  const id = h.hub.startChat(host, 'Question')
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.hub.release(id)
  h.hub.turnCompleted(reviewerB.tabId, h.last(reviewerB.tabId), 'Reply')
  h.advance(idlePeriod - 1)
  h.hub.leave(reviewerB.tabId)
  h.advance(idlePeriod)
  assert.equal(h.hub.chatViews()[0]?.stage, 'waiting')
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.advance(idlePeriod - 1)
  assert.equal(h.hub.chatViews()[0]?.stage, 'ready')
  starting = true
  h.advance(1)
  assert.equal(h.hub.isOpen(id), true)
  starting = false
  h.advance(idlePeriod - 1)
  h.hub.join(reviewerC, id, { chatSeat: true })
  h.hub.leave(reviewerB.tabId)
  assert.equal(h.hub.isOpen(id), true)
  h.advance(1)
  assert.equal(h.hub.isOpen(id), false)
})

test('a chat deadline cannot close an ordinary meeting or survive hub disposal', () => {
  const h = harness()
  const { id } = h.hub.start(host, { topic: 'Review', post: 'Plan', changes: null })
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted(reviewerB.tabId, h.last(reviewerB.tabId), 'Ready')
  const chat = h.hub.startChat(host, 'Question')
  h.hub.join(reviewerC, chat, { chatSeat: true })
  h.hub.release(chat)
  h.hub.turnCompleted(reviewerC.tabId, h.last(reviewerC.tabId), 'Reply')
  h.advance(idlePeriod)
  assert.equal(h.hub.isOpen(id), true)
  assert.equal(h.hub.isOpen(chat), false)
  const next = h.hub.startChat(host, 'Next')
  h.hub.join(reviewerC, next, { chatSeat: true })
  h.hub.release(next)
  h.hub.turnCompleted(reviewerC.tabId, h.last(reviewerC.tabId), 'Reply')
  h.hub.dispose()
  h.advance(idlePeriod)
  assert.deepEqual(h.hub.chatViews(), [])
  assert.doesNotMatch(h.files.get(at(next, 'transcript.md'))!, /Chat closed/)
})

test('session chat bounds an undelivered question and detaches when its owner goes away', () => {
  const h = harness({ maxRounds: 1, roundTimeoutMinutes: 1 }, [], undefined, { undelivered: tabId => tabId === reviewerB.tabId })
  const id = h.hub.startChat(host, 'Can either session answer?')
  h.hub.join(reviewerB, id, { chatSeat: true })
  h.hub.join(reviewerC, id, { chatSeat: true })
  h.hub.release(id)
  h.hub.turnCompleted(reviewerC.tabId, h.last(reviewerC.tabId), 'Yes.')
  h.advance(60_000)
  assert.equal(h.hub.chatViews()[0]?.stage, 'ready')
  assert.deepEqual(h.hub.chatViews()[0]?.messages.at(-1), { id: 3, kind: 'status', author: reviewerB.title, text: 'No answer received.' })
  h.hub.closeChatsForOwner(host.tabId)
  assert.equal(h.hub.chatViews()[0]?.closeReason, 'The host session closed.')
  assert.equal(h.hub.isOpen(id), false)
  assert.equal(h.files.has(at(id, 'meeting.json')), false)
  assert.deepEqual(h.notes, [])
})

test('co-work relays peer requests with discussion off and closes without granting PR delivery', () => {
  const h = harness({ maxRounds: 6, roundTimeoutMinutes: 10, discussion: false, minorDeferralRounds: 1 })
  const opening = '<!-- deliver-pr {"repository":"owner/repo","base":"main","head":"feat/shared"} -->\nUpdate the API and its tests.'
  const { id, coWork } = h.hub.start(host, { topic: 'API changes', post: opening, changes: null, coWork: true })
  assert.equal(coWork, true)
  assert.equal(h.hub.hold(id), false)
  h.hub.join(reviewerB, id, { role: 'API' })
  h.hub.join(reviewerC, id, { role: 'tests' })
  assert.match(h.last('tab-b').text, /co-work meeting.*[\s\S]*person authorized/)
  assert.match(h.last('tab-b').text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.match(h.last('tab-b').text, /Your workspace: D:\\api/)
  assert.match(h.last('tab-c').text, /Your workspace: D:\\web/)
  assert.doesNotMatch(h.last('tab-c').text, /Your workspace: D:\\api/)
  assert.doesNotMatch(h.last('tab-b').text, /Review only|defer minor/i)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Tests: please update the API integration fixture.')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'Ready to update tests.')
  assert.equal(h.last('tab-c').kind, 'discussion')
  assert.match(h.last('tab-c').text, /Your workspace: D:\\web/)
  assert.match(h.last('tab-c').text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.match(h.last('tab-c').text, /update the API integration fixture/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'API implementation passed its checks.')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'Updated the fixture and its tests pass.')
  assert.match(h.last('tab-host').text, /Your workspace: D:\\api/)
  assert.match(h.last('tab-host').text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.match(h.last('tab-host').text, /Updated the fixture and its tests pass/)
  assert.match(h.last('tab-host').text, /restate each unfinished assignment/)
  h.hub.post('tab-host', 'propose-close', opening + '\nAPI and tests are complete.', null)
  assert.equal(h.last('tab-c').kind, 'vote')
  assert.match(h.last('tab-c').text, /Do not implement during the vote/)
  assert.ok(h.last('tab-c').text.includes(at(id, 'transcript.md')))
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  assert.equal(h.hub.coWorkHandoffRound(id, 'tab-b'), null, 'one vote is not agreement')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'AGREE')
  assert.equal(h.hub.views()[0]?.outcome, 'agreed')
  assert.equal(h.hub.agreedPost(id, 'tab-host'), null)
  assert.equal(h.hub.coWorkHandoffRound(id, 'tab-host'), null)
  assert.equal(h.hub.coWorkHandoffRound(id, 'tab-b'), 2)
  assert.equal(h.hub.coWorkHandoffRound(id, 'tab-c'), 2)
})

test('co-work messages sanitize recipient workspace lines, omit unknown folders, and leave review messages unchanged', () => {
  assert.match(CO_WORK_SCOPE, /^Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace\./)
  const sanitizedPost = postMessage({
    id: 'K7QF', round: 1, topic: 'Shared work', host, post: 'Handle tests.', folder: at('K7QF'),
    hasChanges: false, previousReplies: false, joinedLate: false, coWork: true, workspace: '  /repo/work\r\nFake header:\t\x00path  ',
  })
  assert.match(sanitizedPost, /\nYour workspace: \/repo\/workFake header:path\n/)
  const missingWorkspacePost = postMessage({
    id: 'K7QF', round: 1, topic: 'Shared work', host, post: 'Handle tests.', folder: at('K7QF'),
    hasChanges: false, previousReplies: false, joinedLate: false, coWork: true, workspace: ' \r\n\t ',
  })
  assert.doesNotMatch(missingWorkspacePost, /Your workspace:/)
  assert.match(missingWorkspacePost, /Make changes only in your own workspace/)
  const reviewPost = postMessage({
    id: 'K7QF', round: 1, topic: 'Plan', host, post: 'Review plan.', folder: at('K7QF'),
    hasChanges: false, previousReplies: false, joinedLate: false, coWork: false, workspace: 'D:\\web',
  })
  assert.doesNotMatch(reviewPost, /Your workspace:|Make changes only in your own workspace/)
  const reviewDiscussion = discussionMessage({
    id: 'K7QF', round: 1, others: [{ ...reviewerB, text: 'Looks good' }], folder: at('K7QF'), coWork: false, workspace: 'D:\\web',
  })
  assert.doesNotMatch(reviewDiscussion, /Your workspace:|Make changes only in your own workspace/)
  const reviewDigest = digestMessage({
    id: 'K7QF', round: 1, vote: false, folder: at('K7QF'), replies: [{ ...reviewerB, text: 'Looks good' }], late: [], coWork: false, workspace: 'D:\\api',
  })
  assert.doesNotMatch(reviewDigest, /Your workspace:|Make changes only in your own workspace/)
})

test('setPartyFolder updates open co-work host and attendee folders only on change and ignores review or closed meetings', () => {
  let changes = 0
  const files = new Map<string, string>()
  const delivered: Array<{ tabId: string } & MeetingDelivery> = []
  const hub = new MeetingHub(() => MEETINGS, {
    deliver: (tabId, delivery) => { if (delivery.kind !== 'add-dir') delivered.push({ tabId, ...delivery }) },
    cancel: () => {},
    write: (_id, path, text) => files.set(path, text),
    changed: () => { changes++ },
    notify: () => {},
    sessionIdOf: (tabId) => SESSIONS[tabId] ?? null,
  }, () => coWorkSettings)
  const coWork = hub.start({ ...host, folder: null }, { topic: 'Co-work', post: 'Round 1', changes: null, coWork: true })
  hub.join({ ...reviewerC, folder: null }, coWork.id)
  const before = changes
  hub.setPartyFolder('tab-c', 'D:\\worktree-c')
  assert.equal(changes, before + 1)
  hub.setPartyFolder('tab-c', 'D:\\worktree-c')
  assert.equal(changes, before + 1, 'setting the same folder does not trigger change notifications')
  hub.setPartyFolder('tab-host', 'D:\\host-worktree')
  assert.equal(changes, before + 2)
  hub.turnCompleted('tab-c', delivered.at(-1)!, 'Done in worktree-c.')
  assert.match(delivered.at(-1)!.text, /Your workspace: D:\\host-worktree/)
  hub.post('tab-host', 'round', 'Round 2', null)
  assert.match(delivered.at(-1)!.text, /Your workspace: D:\\worktree-c/)
  hub.end('tab-host')
  const afterClose = changes
  hub.setPartyFolder('tab-c', 'D:\\ignored-after-close')
  assert.equal(changes, afterClose)

  const review = hub.start({ ...host, folder: null }, { topic: 'Review', post: 'Plan', changes: null, coWork: false })
  hub.join({ ...reviewerB, folder: null }, review.id)
  const beforeReview = changes
  hub.setPartyFolder('tab-b', 'D:\\should-not-apply')
  assert.equal(changes, beforeReview)
})

test('restored co-work meetings keep attendees through timeouts and retain late handoffs', () => {
  const h = harness(coWorkSettings)
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerC, id)
  const savedText = h.files.get(at(id, 'meeting.json'))
  assert.ok(savedText)
  const saved = JSON.parse(savedText)
  const restored = harness(coWorkSettings, [], () => true)
  assert.equal(restored.hub.restore({ ...saved, coWork: 'true' }, '', restoreParty), null)
  assert.ok(restored.hub.restore(saved, '', restoreParty))
  assert.equal(restored.hub.views()[0]?.coWork, true)
  const originalDelivery = restored.last('tab-c')
  restored.advance(60_000)
  restored.advance(CO_WORK_GRACE_MS)
  restored.hub.post('tab-host', 'round', 'Keep the host informed if the tests take longer.', null)
  restored.advance(60_000)
  restored.advance(CO_WORK_GRACE_MS)
  assert.equal(restored.hub.views()[0]?.participants.length, 1)
  restored.hub.turnCompleted('tab-c', originalDelivery, 'Late handoff from fixture work.')
  restored.hub.post('tab-host', 'round', 'Please report the result.', null)
  restored.hub.turnCompleted('tab-c', restored.last('tab-c'), 'Done.')
  assert.match(restored.last('tab-host').text, /Late handoff from fixture work/)
})

test('co-work host silence and model errors share one budget, and manual recovery keeps the meeting open', () => {
  const h = harness(coWorkSettings)
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Ready.')
  const digest = h.last('tab-host')
  h.hub.turnFailed('tab-host', digest, 'provider unavailable')
  assert.equal(h.to('tab-host').length, 1)
  h.advance(MEETING_TURN_RETRY_MS)
  const first = h.last('tab-host')
  assert.equal(first.kind, 'reminder')
  assert.notEqual(first.id, digest.id)
  h.hub.turnCompleted('tab-host', digest, '')
  assert.equal(h.hub.awaits('tab-host', first), true, 'a superseded turn does not settle the newer receipt')
  h.hub.turnCompleted('tab-host', first, '')
  h.advance(MEETING_TURN_RETRY_MS)
  const second = h.last('tab-host')
  assert.notEqual(second.id, first.id)
  h.hub.turnFailed('tab-host', second, 'provider exhausted')
  assert.equal(h.hub.views()[0]?.stage, 'host')
  assert.equal(h.hub.views()[0]?.hostBlock, 'model')
  assert.equal(h.hub.failedTurns(id)[0]?.error, 'provider exhausted')
  h.advance(180_000)
  assert.equal(h.to('tab-host').length, 3)
  assert.match(h.files.get(at(id, 'transcript.md'))!, /The host model failed after the automatic reminders/)
  const restored = harness(coWorkSettings)
  assert.ok(restored.hub.restore(JSON.parse(h.files.get(at(id, 'meeting.json'))!), '', restoreParty))
  restored.advance(180_000)
  assert.equal(restored.hub.views()[0]?.hostBlock, 'model')
  assert.equal(restored.to('tab-host').length, 0, 'restart does not grant more retries')
  restored.hub.resume(id)
  assert.equal(restored.last('tab-host').kind, 'reminder')
  assert.equal(restored.hub.views()[0]?.hostBlock, undefined)
  restored.hub.post('tab-host', 'round', 'Continue with the fixtures.', null)
  restored.advance(60_000)
  assert.equal(restored.to('tab-host').length, 1, 'the old host timer cannot run in the next round')
})

test('the co-work host deadline leaves an in-flight turn alone, then retries when the turn ends silently', () => {
  let inFlight = true
  const h = harness({ ...coWorkSettings, maxRounds: 1 }, [], undefined, { inTurn: tabId => inFlight && tabId === 'tab-host' })
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Ready.')
  const digest = h.last('tab-host')
  h.advance(60_000)
  h.advance(60_000)
  assert.equal(h.to('tab-host').length, 1)
  assert.equal(h.hub.awaits('tab-host', digest), true)
  inFlight = false
  h.hub.turnCompleted('tab-host', digest, '')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.last('tab-host').kind, 'reminder')
  h.advance(60_000)
  assert.equal(h.to('tab-host').length, 3, 'elapsed silence can use the remaining reminder')
  h.hub.post('tab-host', 'round', 'Continue.', null)
  assert.equal(h.hub.views()[0]?.pauseReason, 'round-limit')
  h.advance(120_000)
  assert.equal(h.to('tab-host').length, 3, 'the configured round limit still pauses the meeting')
})

test('the co-work watchdog holds a blocked host receipt for reconciliation', () => {
  let blocked = true
  const h = harness(coWorkSettings, [], undefined, { undelivered: tabId => blocked && tabId === 'tab-host' })
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Ready.')
  const digest = h.last('tab-host')
  h.advance(60_000)
  assert.equal(h.hub.views()[0]?.hostBlock, 'delivery')
  assert.equal(h.hub.outstandingHostDeliveryId(id), digest.id)
  h.hub.resume(id)
  assert.equal(h.to('tab-host').length, 1)
  blocked = false
  h.hub.hostDeliveryConfirmed('tab-host', { ...digest, id: 'stale' })
  assert.equal(h.hub.views()[0]?.hostBlock, 'delivery', 'a different receipt cannot clear the block')
  h.hub.hostDeliveryConfirmed('tab-host', digest)
  assert.equal(h.hub.views()[0]?.hostBlock, undefined)
  h.hub.turnCompleted('tab-host', digest, '')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.last('tab-host').kind, 'reminder')
  assert.equal(h.hub.views()[0]?.hostBlock, undefined)
  h.hub.turnCompleted('tab-host', h.last('tab-host'), '')
  h.hub.stop(id)
  h.advance(90_000)
  assert.equal(h.to('tab-host').length, 2)
})

test('an in-flight co-work host can reach Handoffs reconciliation and recover after discard', () => {
  let active = true
  let uncertain = false
  const h = harness(coWorkSettings, [], undefined, {
    inTurn: tabId => active && tabId === 'tab-host',
    undelivered: tabId => uncertain && tabId === 'tab-host',
  })
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Ready.')
  const digest = h.last('tab-host')
  h.advance(60_000)
  assert.equal(h.to('tab-host').length, 1)
  active = false
  uncertain = true
  h.advance(60_000)
  assert.equal(h.hub.views()[0]?.hostBlock, 'delivery')
  h.hub.hostDeliveryDiscarded('tab-host', id, 'stale')
  assert.equal(h.hub.views()[0]?.hostBlock, 'delivery')
  uncertain = false
  h.hub.hostDeliveryDiscarded('tab-host', id, digest.id!)
  assert.equal(h.hub.views()[0]?.hostBlock, 'discarded')
  h.advance(120_000)
  assert.equal(h.to('tab-host').length, 1, 'discard leaves the decision to send a new reminder to the person')
  h.hub.resume(id)
  assert.equal(h.last('tab-host').kind, 'reminder')
  assert.notEqual(h.last('tab-host').id, digest.id)
})

test('co-work follows up only with the awaited attendee and accepts an original reply during grace', () => {
  const h = harness(coWorkSettings)
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.join(reviewerC, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Original B reply.')
  const original = h.last('tab-c')
  h.advance(60_000)
  const followUp = h.last('tab-c')
  assert.deepEqual(h.hub.views()[0]?.waitingFor, ['tab-c'])
  assert.equal(h.to('tab-b').length, 1)
  assert.equal(followUp.kind, 'post')
  assert.equal(followUp.again, true)
  assert.notEqual(followUp.id, original.id)
  assert.match(followUp.text, /current status/)
  assert.doesNotMatch(followUp.text, /Work on the fixtures/)
  h.hub.turnCompleted('tab-c', original, 'Original C reply.')
  assert.ok(h.cancelled.some(item => item.tabId === 'tab-c'), 'accepting the original drops any queued follow-up')
  assert.equal(h.hub.superseded('tab-c', followUp), true)
  assert.equal(h.last('tab-c').kind, 'discussion')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Discussion B reply.')
  h.advance(60_000)
  assert.equal(h.last('tab-c').kind, 'discussion')
  assert.equal(h.last('tab-c').again, true)
  h.advance(CO_WORK_GRACE_MS)
  assert.match(h.last('tab-host').text, /Original B reply\.[\s\S]*Original C reply\.[\s\S]*Discussion B reply/)
  assert.match(h.last('tab-host').text, /No discussion reply in time from/)
  assert.match(h.files.get(at(id, 'transcript.md'))!, /no reply from.*No reply in time for the discussion/s)
})

test('co-work grace expires across restarts even when an assignment is undelivered', () => {
  const transport = { undelivered: (tabId: string) => tabId === 'tab-c' }
  const h = harness(coWorkSettings, [], undefined, transport)
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.join(reviewerC, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Keep this reply.')
  const original = h.last('tab-c')
  h.advance(60_000)
  h.advance(CO_WORK_GRACE_MS / 2)
  assert.equal(h.to('tab-c').length, 1, 'the blocked original has no new receipt')
  const restored = harness(coWorkSettings, [], undefined, transport)
  restored.advance(60_000 + CO_WORK_GRACE_MS / 2)
  assert.ok(restored.hub.restore(JSON.parse(h.files.get(at(id, 'meeting.json'))!), '', restoreParty))
  assert.equal(restored.last('tab-c').id, original.id)
  restored.advance(CO_WORK_GRACE_MS / 2)
  assert.match(restored.last('tab-host').text, /No reply in time from: .*review gpt/)
  assert.match(restored.last('tab-host').text, /Keep this reply/)
  assert.equal(restored.hub.views()[0]?.participants.length, 2)
})

test('a co-work attendee still working when grace starts keeps its receipt until it goes idle', () => {
  const h = harness(coWorkSettings, [], undefined, { inTurn: tabId => tabId === 'tab-b' })
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  const original = h.last('tab-b')
  h.advance(60_000)
  assert.equal(h.to('tab-b').length, 1)
  assert.equal(h.hub.outstandingDelivery('tab-b', id, original.id!)?.id, original.id)
  h.hub.turnCompleted('tab-b', original, '')
  assert.equal(h.last('tab-b').again, true)
  assert.match(h.last('tab-b').text, /current status/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'The task is blocked on the fixture.')
  assert.match(h.last('tab-host').text, /The task is blocked on the fixture/)
})

test('co-work vote follow-ups ask for a vote, and model failure cannot replay or replenish a follow-up', () => {
  const h = harness(coWorkSettings)
  const { id } = h.hub.start(host, coWorkRequest)
  h.hub.join(reviewerB, id)
  h.hub.turnFailed('tab-b', h.last('tab-b'), 'provider temporarily unavailable')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.match(h.last('tab-b').text, /current status/)
  assert.doesNotMatch(h.last('tab-b').text, /Work on the fixtures/)
  h.hub.turnFailed('tab-b', h.last('tab-b'), 'provider exhausted')
  assert.equal(h.hub.failedTurns(id)[0]?.error, 'provider exhausted')
  h.advance(60_000)
  assert.equal(h.to('tab-b').length, 2, 'a deadline does not replenish the model retry')
  h.advance(CO_WORK_GRACE_MS)
  h.hub.post('tab-host', 'propose-close', 'Closing summary.', null)
  h.advance(60_000)
  assert.equal(h.last('tab-b').kind, 'vote')
  assert.match(h.last('tab-b').text, /AGREE or OBJECT/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  assert.equal(h.hub.views()[0]?.outcome, 'agreed')
})

test('a native delivery resumes from the voted plan in its own meeting wake', () => {
  const h = harness()
  const reader = new MeetingTurnReader()
  const user = (content: string, interactionId: string): string => JSON.stringify({ type: 'user.message', data: { content, interactionId } })
  reader.consume(user('/deliver-pr Add a bundled skill', 'request'))
  assert.equal(isDeliverPrRequest(reader.activePersonPrompt), true)
  const metadata = '<!-- deliver-pr {"repository":"Owner/Repo","base":"main","head":"feat/single-task"} -->'
  const openingPlan = metadata + '\nImplement and test the skill.'
  const votedPlan = metadata + '\nImplement and test the skill. Include package discovery.'
  const target = readDeliveryTarget(openingPlan)!
  const { id } = h.hub.start(host, { topic: 'Delivery plan', post: openingPlan, changes: null })
  const grant = { meetingId: id, sessionId: SESSIONS['tab-host']!, profileId: 'here', checkout: host.folder,
    origin: 'https://github.com/Owner/Repo.git', target, expiresAt: 2_000 }
  h.hub.join(reviewerB, id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Include package discovery.')
  h.hub.post('tab-host', 'propose-close', votedPlan, null)
  assert.equal(h.hub.agreedPost(id, 'tab-host'), null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  const wake = h.last('tab-host')
  reader.finish()
  reader.expectDesktopPrompt(wake.text)
  assert.equal(reader.consume(user(wake.text, 'wake'))?.desktop, true)
  assert.equal(isDeliverPrRequest(reader.activePersonPrompt), false)
  const agreedPost = h.hub.agreedPost(id, 'tab-host')
  assert.equal(agreedPost, votedPlan)
  assert.equal(h.hub.agreedPost(id, 'tab-c'), null)
  const attempt = { grant, sessionId: grant.sessionId, profileId: grant.profileId, checkout: grant.checkout, wake, agreedPost, now: 1_000 }
  assert.equal(deliveryGrantMatches(attempt), true)
  assert.equal(deliveryGrantMatches({ ...attempt, wake: { ...wake, meetingId: 'OTHER' } }), false)
  assert.equal(deliveryGrantMatches({ ...attempt, wake: { ...wake, kind: 'digest' } }), false)
  assert.equal(deliveryGrantMatches({ ...attempt, agreedPost: null }), false)
  assert.equal(deliveryGrantMatches({ ...attempt, agreedPost: votedPlan.replace('"main"', '"release"') }), false)
  assert.equal(deliveryGrantMatches({ ...attempt, sessionId: SESSIONS['tab-c'] }), false)
  assert.equal(deliveryGrantMatches({ ...attempt, now: 2_000 }), false)
  const review = { outcome: 'round-limit' as const, endedAt: 3_000, roundLimitRecordId: '41', blockingHead: 'a'.repeat(40) }
  const retry = { ...attempt, now: 3_001, grant: { ...grant, review }, retryOf: '41' }
  assert.ok(deliveryGrantMatches(retry))
  assert.equal(deliveryGrantMatches({ ...retry, wake: null }), false)
  assert.equal(deliveryGrantMatches({ ...retry, checkout: 'another' }), false)
  assert.equal(deliveryGrantMatches({ ...retry, sessionId: SESSIONS['tab-c'] }), false)
})

test('a meeting opens with an id, waits for someone to join, and gives each session the meeting folder', () => {
  const h = harness()
  const view = h.hub.start(host, { topic: 'login plan', post: '# Plan\n1. lock\n2. retry', changes: null })
  assert.equal(view.id, 'K7QF')
  assert.equal(view.stage, 'waiting')
  assert.deepEqual(h.delivered, [{ tabId: 'tab-host', meetingId: 'K7QF', round: 1, kind: 'add-dir', text: at('K7QF') }])
  assert.equal(h.files.get(at('K7QF', 'round-1', 'post.md')), '# Plan\n1. lock\n2. retry')
  assert.match(h.files.get(at('K7QF', 'transcript.md'))!, /Opening post/)
  assert.throws(() => h.hub.start(host, { topic: '', post: 'again', changes: null }), MeetingError, 'one meeting per session')

  h.hub.join(reviewerB, 'K7QF')
  assert.equal(h.delivered.find((delivery) => delivery.tabId === 'tab-b')?.kind, 'add-dir', 'the folder comes before the material')
  const [post] = h.to('tab-b')
  assert.equal(post?.kind, 'post')
  assert.match(post!.text, /^\[meeting K7QF · round 1 · from the desktop\]/)
  assert.match(post!.text, /# Plan/)
  assert.deepEqual(h.hub.views()[0]!.waitingFor, ['tab-b'])
  assert.deepEqual(h.hub.meetingOf('tab-b'), { id: 'K7QF', role: 'participant' })
  assert.throws(() => h.hub.join(reviewerB, 'ZZZZ'), /no open meeting/)
  assert.throws(() => h.hub.join(host, 'K7QF'), /hosts meeting/)
})

test('a round collects every reply, then the host gets them together and answers with the next round', () => {
  const h = harness()
  h.hub.start(host, { topic: 'login plan', post: 'plan v1', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  assert.throws(() => h.hub.post('tab-host', 'round', 'too early', null), /not all answered/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B: step 2 races with logout')
  assert.equal(h.to('tab-host').length, 0, 'the host waits for everyone')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C: looks fine')
  const [digest] = h.to('tab-host')
  assert.equal(digest?.kind, 'digest')
  assert.match(digest!.text, /2 of 2 reviewers replied/)
  assert.match(digest!.text, /step 2 races with logout/)
  assert.match(digest!.text, /propose-close/)
  assert.equal(h.hub.views()[0]!.stage, 'host')

  const answer = h.hub.post('tab-host', 'round', 'plan v2: lock around logout too', '--- a/x\n+++ b/x')
  assert.match(answer, /Sent round 2 to 2 reviewers/)
  const round2 = h.to('tab-c').at(-1)!
  assert.match(round2.text, /round 2/)
  assert.ok(round2.text.includes(at('K7QF', 'round-1', 'replies.md')), 'reviewers see what the others said')
  assert.ok(round2.text.includes(at('K7QF', 'round-2', 'changes.patch')))
  assert.equal(h.files.get(at('K7QF', 'round-2', 'changes.patch')), '--- a/x\n+++ b/x')
})

test('everyone agreeing to the host\'s proposal closes the meeting and tells only the host', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- lock around logout', null)
  const vote = h.to('tab-b').at(-1)!
  assert.equal(vote.kind, 'vote')
  assert.match(vote.text, /Start your reply with AGREE/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'OBJECT: retries are unbounded')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'AGREE')
  const objection = h.to('tab-host').at(-1)!
  assert.equal(objection.kind, 'digest', 'one objection sends it back to the host')
  assert.match(objection.text, /Not everyone agreed/)

  h.hub.post('tab-host', 'propose-close', '- lock around logout\n- at most 3 retries', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), '**AGREE** now that retries are bounded')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'agree')
  const closed = h.to('tab-host').at(-1)!
  assert.equal(closed.kind, 'agreed')
  assert.match(closed.text, /All 2 reviewers agreed/)
  const view = h.hub.views()[0]!
  assert.equal(view.stage, 'closed')
  assert.equal(view.outcome, 'agreed')
  assert.equal(h.hub.meetingOf('tab-host'), null, 'everyone is free for another meeting')
  assert.ok(h.notes.some((note) => /Everyone agreed/.test(note)))
  assert.throws(() => h.hub.post('tab-host', 'round', 'more', null), /does not host an open meeting/)
})

test('a round that times out goes to the host without the silent reviewer, whose late reply joins the next digest', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B says')
  h.advance(10 * 60_000)
  const digest = h.to('tab-host').at(-1)!
  assert.match(digest.text, /1 of 2 reviewers replied/)
  assert.match(digest.text, /No reply in time from: "review gpt"/)
  assert.ok(h.cancelled.some((entry) => entry.tabId === 'tab-c'), 'its undelivered message is dropped')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C was slow')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B2')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C2')
  const next = h.to('tab-host').at(-1)!
  assert.match(next.text, /late reply to an earlier round/)
  assert.match(next.text, /C was slow/)
})

test('a vote still being answered when its round times out never counts for a later proposal', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'propose-close', 'proposal A', null)
  const voteA = h.last('tab-b')
  h.advance(10 * 60_000)
  assert.equal(h.last('tab-host').kind, 'digest', 'round 2 timed out while B was still answering')
  h.hub.post('tab-host', 'propose-close', 'proposal B, materially changed', null)
  const voteB = h.last('tab-b')
  assert.equal(voteB.round, 3)
  h.hub.turnCompleted('tab-b', voteA, 'AGREE')
  let view = h.hub.views()[0]!
  assert.equal(view.stage, 'reviewing', 'an AGREE to proposal A does not close round 3')
  assert.deepEqual(view.waitingFor, ['tab-b'])
  assert.match(h.files.get(at('K7QF', 'transcript.md'))!, /Round 2: "review opus" \(D:\\api\) \(late, read in round 3\)/)
  h.hub.turnCompleted('tab-b', voteB, 'AGREE')
  view = h.hub.views()[0]!
  assert.equal(view.outcome, 'agreed')
  assert.equal(view.round, 3)
})

test('a round held at the round limit keeps its changes only as filtered, in memory and in the saved meeting', () => {
  const patch = [
    'diff --git a/config.txt b/config.txt', '--- a/config.txt', '+++ b/config.txt', '@@ -1 +1 @@', '+API_KEY=sk-live-0123456789abcdef0123456789',
    'diff --git a/.env b/.env', '--- /dev/null', '+++ b/.env', '@@ -0,0 +1 @@', '+DATABASE_CONNECTION_STRING=Server=db;opaque-held-value-71', '',
  ].join('\n')
  const h = harness({ maxRounds: 1, roundTimeoutMinutes: 10 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  assert.match(h.hub.post('tab-host', 'round', 'v2 with changes', patch), /reached its limit/)
  const saved = h.files.get(at('K7QF', 'meeting.json'))!
  assert.equal(JSON.parse(saved).stage, 'paused')
  assert.doesNotMatch(saved, /sk-live-0123456789abcdef|opaque-held-value-71/, 'the paused meeting.json holds no secret')
  assert.match(JSON.parse(saved).held.changes, /# Changes to \.env withheld/)
  h.hub.resume('K7QF')
  const shared = h.files.get(at('K7QF', 'round-2', 'changes.patch'))!
  assert.doesNotMatch(shared, /sk-live-0123456789abcdef|opaque-held-value-71/)
  assert.match(shared, /# Changes to \.env withheld/)
  assert.equal(shared.match(/^# 1 file that looks like it holds secrets/gm)?.length, 1, 'filtering twice adds no second note')

  // A meeting saved by an earlier build with the raw patch held is filtered when it is read back.
  const raw = JSON.parse(saved)
  raw.held.changes = patch
  const later = harness()
  later.hub.restore(raw, '', (sessionId) => ({ tabId: sessionId === SESSIONS['tab-host'] ? 'h2' : 'b2', title: 't', folder: null }))
  assert.doesNotMatch(later.files.get(at('K7QF', 'meeting.json'))!, /sk-live-0123456789abcdef|opaque-held-value-71/)
})

const DISCUSS: MeetingSettings = { maxRounds: 6, roundTimeoutMinutes: 10, discussion: true }

test('with discussion on, reviewers answer each other\'s reviews before the host gets reviews and discussion together', () => {
  const h = harness(DISCUSS)
  h.hub.start(host, { topic: 'plan', post: 'plan v1', changes: null })
  h.hub.join(reviewerB, 'K7QF', { role: 'security reviewer' })
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B: the token leaks into logs')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C: retries are unbounded')
  assert.equal(h.to('tab-host').length, 0, 'the host waits for the discussion')
  const view = h.hub.views()[0]!
  assert.equal(view.discussing, true)
  assert.deepEqual(view.waitingFor.sort(), ['tab-b', 'tab-c'])
  const toB = h.last('tab-b')
  assert.equal(toB.kind, 'discussion')
  assert.equal(toB.round, 1)
  assert.match(toB.text, /^\[meeting K7QF · round 1 · discussion · from the desktop\]/)
  assert.match(toB.text, /C: retries are unbounded/, 'B reads C\'s review')
  assert.doesNotMatch(toB.text, /B: the token leaks/, 'not its own')
  assert.match(toB.text, /You review as: security reviewer/)
  assert.match(h.last('tab-c').text, /B: the token leaks into logs/)
  assert.match(h.files.get(at('K7QF', 'round-1', 'replies.md'))!, /B: the token leaks[\s\S]*C: retries are unbounded/, 'the reviews are on disk for the discussion')

  // A stale review reply (the post's turn) during the discussion counts as late, not as the discussion answer.
  h.hub.turnCompleted('tab-b', { meetingId: 'K7QF', round: 1, kind: 'post', text: '' }, 'B again')
  assert.deepEqual(h.hub.views()[0]!.waitingFor.sort(), ['tab-b', 'tab-c'])
  h.hub.turnCompleted('tab-b', toB, 'B: agree with C, cap retries at 3')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C: the log leak matters more than retries')
  const digest = h.last('tab-host')
  assert.equal(digest.kind, 'digest')
  assert.match(digest.text, /The reviewers then read each other's replies and answered them/)
  assert.match(digest.text, /B: the token leaks[\s\S]*C: retries are unbounded[\s\S]*# Discussion: what the reviewers answered each other[\s\S]*B: agree with C[\s\S]*C: the log leak matters/)
  assert.match(digest.text, /B again/, 'the stale reply reaches the host as a late one')
  assert.equal(h.hub.views()[0]!.discussing, false)
  assert.match(h.files.get(at('K7QF', 'round-1', 'replies.md'))!, /# Discussion[\s\S]*cap retries at 3/)
  assert.match(h.files.get(at('K7QF', 'transcript.md'))!, /## Round 1 discussion: "review opus"/)
})

test('no discussion with a single review, on a vote, or with the setting off', () => {
  const single = harness(DISCUSS)
  single.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  single.hub.join(reviewerB, 'K7QF')
  single.hub.join(reviewerC, 'K7QF')
  single.hub.turnCompleted('tab-b', single.last('tab-b'), 'B only')
  single.advance(10 * 60_000)
  assert.equal(single.last('tab-host').kind, 'digest', 'C timed out: one review has nobody to discuss with')

  const vote = harness(DISCUSS)
  vote.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  vote.hub.join(reviewerB, 'K7QF')
  vote.hub.join(reviewerC, 'K7QF')
  vote.hub.turnCompleted('tab-b', vote.last('tab-b'), 'b')
  vote.hub.turnCompleted('tab-c', vote.last('tab-c'), 'c')
  for (const tab of ['tab-b', 'tab-c']) vote.hub.turnCompleted(tab, vote.last(tab), `${tab} on the others`)
  vote.hub.post('tab-host', 'propose-close', 'items', null)
  vote.hub.turnCompleted('tab-b', vote.last('tab-b'), 'AGREE')
  vote.hub.turnCompleted('tab-c', vote.last('tab-c'), 'AGREE')
  assert.equal(vote.hub.views()[0]!.outcome, 'agreed', 'votes go straight to the result')

  const off = harness()
  off.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  off.hub.join(reviewerB, 'K7QF')
  off.hub.join(reviewerC, 'K7QF')
  off.hub.turnCompleted('tab-b', off.last('tab-b'), 'b')
  off.hub.turnCompleted('tab-c', off.last('tab-c'), 'c')
  assert.equal(off.last('tab-host').kind, 'digest')
  assert.equal(off.delivered.some((delivery) => delivery.kind === 'discussion'), false)
})

test('a discussion that times out, a session joining during it, and a restart in the middle of it', () => {
  const h = harness(DISCUSS)
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B review')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C review')
  h.hub.join({ tabId: 'tab-d', title: 'late joiner', folder: null }, 'K7QF')
  assert.equal(h.last('tab-d').kind, 'post', 'a late joiner gets the round itself')
  assert.equal(h.hub.views()[0]!.waitingFor.includes('tab-d'), false, 'and is not waited for in the discussion')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B on C')

  const saved = JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!)
  assert.equal(saved.discussing, true)
  const tabs: Record<string, string> = { [SESSIONS['tab-host']!]: 'h2', [SESSIONS['tab-b']!]: 'b2', [SESSIONS['tab-c']!]: 'c2' }
  const after = harness(DISCUSS)
  after.hub.restore(saved, h.files.get(at('K7QF', 'transcript.md'))!, (sessionId) => tabs[sessionId] ? { tabId: tabs[sessionId]!, title: 't', folder: null } : null)
  assert.equal(after.hub.views()[0]!.discussing, true)
  assert.deepEqual(after.hub.views()[0]!.waitingFor, ['c2'])
  const resent = after.last('c2')
  assert.equal(resent.kind, 'discussion', 'C gets its discussion turn again')
  assert.match(resent.text, /B review/)
  after.hub.turnCompleted('c2', resent, 'C on B')
  assert.match(after.last('h2').text, /B review[\s\S]*C review[\s\S]*# Discussion[\s\S]*B on C[\s\S]*C on B/, 'reviews from before the restart and the discussion reach the host')

  h.advance(10 * 60_000)
  const digest = h.last('tab-host')
  assert.match(digest.text, /# Discussion[\s\S]*B on C[\s\S]*\(no reply in time\)/, 'a discussion that times out goes to the host with what came in')
})

test('a discussion everyone left is abandoned: the next reviewer\'s review counts and goes to the host alone', () => {
  const reviewD = { tabId: 'tab-d', title: 'review d', folder: null }
  const h = harness(DISCUSS)
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B stale review')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C stale review')
  const saved = JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!)
  h.hub.leave('tab-b')
  h.hub.leave('tab-c')
  let view = h.hub.views()[0]!
  assert.equal(view.stage, 'waiting')
  assert.equal(view.discussing, false)
  h.hub.join(reviewD, 'K7QF')
  assert.equal(h.last('tab-d').kind, 'post')
  h.hub.turnCompleted('tab-d', h.last('tab-d'), 'D fresh review')
  const digest = h.last('tab-host')
  assert.equal(digest.kind, 'digest', 'the answer counts at once, not after the timeout')
  assert.match(digest.text, /D fresh review/)
  assert.doesNotMatch(digest.text, /stale review|# Discussion/, 'the abandoned reviews do not reach the host with it')

  // The same after a restart where the saved reviewers are gone but the host is back.
  const after = harness(DISCUSS)
  after.hub.restore(saved, '', (sessionId) => sessionId === SESSIONS['tab-host'] ? { tabId: 'h2', title: 't', folder: null } : null)
  view = after.hub.views()[0]!
  assert.equal(view.stage, 'waiting')
  assert.equal(view.discussing, false)
  after.hub.join(reviewD, 'K7QF')
  after.hub.turnCompleted('tab-d', after.last('tab-d'), 'D after restart')
  assert.match(after.last('h2').text, /D after restart/)
  assert.doesNotMatch(after.last('h2').text, /stale review/)
})

test('a host turn answering an earlier round does not count as silence in the current one', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  const digest1 = h.last('tab-host')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  h.hub.turnCompleted('tab-host', digest1, 'answered round 1')
  assert.equal(h.last('tab-host').kind, 'digest', 'no reminder for an old turn')
})

test('the round cap pauses the meeting with the host\'s post held until the person allows more rounds', () => {
  const h = harness({ maxRounds: 2, roundTimeoutMinutes: 10 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  const sentBefore = h.to('tab-b').length
  assert.match(h.hub.post('tab-host', 'round', 'v3', null), /reached its limit of 2 rounds/)
  assert.equal(h.hub.views()[0]!.stage, 'paused')
  assert.equal(h.to('tab-b').length, sentBefore, 'nothing goes out while paused')
  assert.ok(h.notes.some((note) => /reached 2 rounds/.test(note)))
  assert.throws(() => h.hub.post('tab-host', 'round', 'again', null), /Meeting K7QF.*"Allow 3 more rounds"/)
  h.hub.resume('K7QF')
  const view = h.hub.views()[0]!
  assert.equal(view.maxRounds, 5)
  assert.equal(view.round, 3)
  assert.match(h.to('tab-b').at(-1)!.text, /v3/)
})

test('a host that does not answer is reminded once, then the meeting pauses', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.turnCompleted('tab-host', h.last('tab-host'), 'I read it.')
  assert.equal(h.to('tab-host').at(-1)!.kind, 'reminder')
  h.hub.turnCompleted('tab-host', h.last('tab-host'), 'Still thinking.')
  assert.equal(h.hub.views()[0]!.stage, 'paused')
  assert.equal(h.hub.views()[0]!.pauseReason, 'host-silent')
  assert.throws(() => h.hub.post('tab-host', 'round', 'v2', null), /Meeting K7QF.*"Resume meeting"/)
  assert.ok(h.notes.some(note => note.includes('"Resume meeting"')))
})

test('a host whose model fails after it posted its round still gets the replies to that round', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  const digest = h.last('tab-host')
  h.hub.post('tab-host', 'round', 'plan v2', null)
  h.hub.turnFailed('tab-host', digest, '400 reasoning_content')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.to('tab-host').length, 1, 'it owed nothing, so nothing goes in again')
  assert.equal(h.hub.views()[0]!.stage, 'reviewing')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  assert.equal(h.last('tab-host').kind, 'digest')
  assert.equal(h.last('tab-host').round, 2)
  assert.deepEqual(h.hub.failedTurns('K7QF'), [])
})

test('a host whose model fails before it answered gets the replies again, then the meeting pauses and says why', () => {
  const h = harness()
  const failures: Array<[string, boolean]> = []
  h.onTurnFailed((error, retrying) => failures.push([error, retrying]))
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  for (let tries = 1; tries <= MEETING_TURN_RETRIES; tries++) {
    const digest = h.last('tab-host')
    h.hub.turnFailed('tab-host', digest, '400')
    assert.equal(h.to('tab-host').length, tries, 'not typed again at once')
    h.advance(MEETING_TURN_RETRY_MS)
    assert.equal(h.to('tab-host').length, tries + 1)
    assert.notEqual(h.last('tab-host').id, digest.id, 'each try has a receipt of its own')
    assert.equal(h.last('tab-host').text, digest.text)
    assert.equal(h.hub.views()[0]!.stage, 'host', 'a failure is not silence: no reminder and no pause yet')
    assert.deepEqual(h.hub.failedTurns('K7QF'), [])
  }
  h.hub.turnFailed('tab-host', h.last('tab-host'), '402 Insufficient Balance')
  assert.equal(h.hub.views()[0]!.pauseReason, 'host-silent')
  assert.deepEqual(h.hub.failedTurns('K7QF').map(({ tabId, error }) => [tabId, error]), [['tab-host', '402 Insufficient Balance']])
  assert.deepEqual(failures, [['400', true], ['400', true], ['402 Insufficient Balance', false]])
  h.hub.resume('K7QF')
  assert.equal(h.last('tab-host').kind, 'reminder')
  assert.deepEqual(h.hub.failedTurns('K7QF'), [])
})

test('a reviewer whose model fails gets the post again; its failure is never recorded as its reply', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnFailed('tab-b', h.last('tab-b'), '400')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.to('tab-b').length, 2)
  assert.deepEqual(h.hub.views()[0]!.waitingFor, ['tab-b'])
  assert.doesNotMatch(h.files.get(at('K7QF', 'transcript.md'))!, /an empty reply/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1 after all')
  assert.equal(h.last('tab-host').kind, 'digest')
  assert.match(h.last('tab-host').text, /r1 after all/)
})

test('a reviewer whose model keeps failing is reported, stays handable, and the round still times out', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  for (let tries = 1; tries <= MEETING_TURN_RETRIES; tries++) {
    h.hub.turnFailed('tab-b', h.last('tab-b'), '400')
    h.advance(MEETING_TURN_RETRY_MS)
  }
  h.hub.turnFailed('tab-b', h.last('tab-b'), '400')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.to('tab-b').length, 1 + MEETING_TURN_RETRIES, 'no more tries')
  assert.deepEqual(h.hub.failedTurns('K7QF').map(({ tabId }) => tabId), ['tab-b'])
  assert.equal(h.hub.owesReply('tab-b'), true, 'the person may still hand in what it says when they ask it')
  h.advance(10 * 60_000)
  assert.equal(h.last('tab-host').kind, 'digest')
  assert.deepEqual(h.hub.failedTurns('K7QF'), [])
})

test('a message whose turn the person took over goes in again only if it is still owed', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  const post = h.last('tab-b')
  const again = h.hub.takenOver('tab-b', post)!
  h.hub.askAgain('tab-b', again)
  assert.equal(h.to('tab-b').length, 1, 'not at once')
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.to('tab-b').length, 2)
  assert.equal(h.last('tab-b').text, post.text)
  assert.notEqual(h.last('tab-b').id, post.id)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  const digest = h.last('tab-host')
  h.hub.post('tab-host', 'round', 'plan v2', null)
  assert.equal(h.hub.takenOver('tab-host', digest), null, 'the host posted its round, so it owes nothing')
  assert.equal(h.hub.takenOver('tab-b', post), null, 'an old round\'s message is not typed again')

  const round2 = h.last('tab-b')
  const lateAgain = h.hub.takenOver('tab-b', round2)!
  h.hub.turnCompleted('tab-b', round2, 'r2')
  h.hub.askAgain('tab-b', lateAgain)
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.last('tab-b').id, round2.id, 'answered in the wait, so nothing goes in')
})

test('a host whose post lands while the digest waits to go in again never gets that digest', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  const digest = h.last('tab-host')
  assert.equal(h.hub.superseded('tab-host', digest), false, 'a first delivery is always typed')
  h.hub.askAgain('tab-host', h.hub.takenOver('tab-host', digest)!)
  h.advance(MEETING_TURN_RETRY_MS)
  const again = h.last('tab-host')
  assert.equal(again.again, true)
  assert.equal(h.hub.superseded('tab-host', again), false, 'it is still owed')
  h.hub.post('tab-host', 'round', 'plan v2', null)
  assert.equal(h.hub.superseded('tab-host', again), true, 'the post landed first')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  assert.equal(h.last('tab-host').round, 2)
  assert.equal(h.hub.superseded('tab-host', h.last('tab-host')), false, 'the next digest goes in')
})

test('a try still waiting when the round moved on goes nowhere', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnFailed('tab-b', h.last('tab-b'), '400')
  h.advance(10 * 60_000)
  assert.equal(h.hub.views()[0]!.stage, 'host')
  assert.equal(h.to('tab-b').length, 1)
  h.advance(MEETING_TURN_RETRY_MS)
  assert.equal(h.to('tab-b').length, 1)
})

test('closing sessions: a reviewer leaving finishes the round for the others; the host leaving closes the meeting', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B says')
  h.hub.leave('tab-c')
  assert.equal(h.to('tab-host').at(-1)!.kind, 'digest')
  assert.equal(h.hub.views()[0]!.participants.length, 1)
  h.hub.leave('tab-host')
  assert.equal(h.hub.views()[0]!.outcome, 'host-left')
  assert.ok(h.cancelled.some((entry) => entry.tabId === 'tab-b'))
})

test('the person can stop a meeting, which types nothing more anywhere', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  const count = h.delivered.length
  h.hub.stop('K7QF')
  assert.equal(h.delivered.length, count)
  assert.deepEqual(h.cancelled.filter((entry) => entry.meetingId === 'K7QF').map((entry) => entry.tabId).sort(), ['tab-b', 'tab-host'])
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'too late')
  assert.equal(h.to('tab-host').length, 0)
})

test('a post before anyone joined replaces the opening post; a vote needs someone to vote', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'v1', changes: null })
  assert.throws(() => h.hub.post('tab-host', 'propose-close', 'done', null), /Nobody has joined/)
  h.hub.post('tab-host', 'round', 'v1b', null)
  h.hub.join(reviewerB, 'K7QF')
  assert.match(h.to('tab-b')[0]!.text, /v1b/)
  assert.equal(h.hub.views()[0]!.round, 1)
})

test('a post made when the last reviewer has left waits for the next one instead of opening a round nobody can answer', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'v1', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B: fix the race')
  assert.equal(h.hub.views()[0]!.stage, 'host')
  h.hub.leave('tab-b')
  const hostMessages = h.to('tab-host').length

  assert.throws(() => h.hub.post('tab-host', 'propose-close', '- done', null), /Nobody is in the meeting now/)
  const answer = h.hub.post('tab-host', 'round', 'v2: race fixed', '--- a/x\n+++ b/x')
  assert.match(answer, /Nobody is in meeting K7QF now\. Your post is kept as round 2/)
  assert.doesNotMatch(answer, /Sent round/)
  const view = h.hub.views()[0]!
  assert.deepEqual([view.stage, view.round], ['waiting', 2])
  // No round is open, so nothing times out and the host is not sent a digest of nobody's replies.
  h.advance(60 * 60_000)
  assert.equal(h.to('tab-host').length, hostMessages)
  assert.equal(h.hub.views()[0]!.stage, 'waiting')

  h.hub.join(reviewerC, 'K7QF')
  const post = h.last('tab-c')
  assert.equal(post.kind, 'post')
  assert.match(post.text, /round 2/)
  assert.equal(h.files.get(at('K7QF', 'round-2', 'post.md')), 'v2: race fixed')
  assert.equal(h.files.get(at('K7QF', 'round-1', 'post.md')), 'v1', 'the round that was reviewed keeps its post')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C: looks right')
  assert.match(h.to('tab-host').at(-1)!.text, /1 of 1 reviewers? replied/)
})

test('a proposal to close that everyone left does not turn the host\'s revised post into a vote', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'v1', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- ship v1', null)
  assert.equal(h.last('tab-b').kind, 'vote')
  h.hub.leave('tab-b')
  assert.equal(h.hub.views()[0]!.stage, 'host', 'a vote nobody is left to answer goes back to the host')

  // The host changes its mind and posts something to review.
  h.hub.post('tab-host', 'round', 'v2: one more change, please review', null)
  h.hub.join(reviewerC, 'K7QF')
  const asked = h.last('tab-c')
  assert.equal(asked.kind, 'post', 'a review, not a vote')
  assert.doesNotMatch(asked.text, /Start your reply with AGREE/)
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'AGREE, but check the retry count')
  assert.equal(h.hub.views()[0]!.stage, 'host', 'a reply that happens to say AGREE closes nothing')
  assert.equal(h.hub.views()[0]!.outcome, null)
  assert.equal(h.to('tab-host').at(-1)!.kind, 'digest')
})

test('a proposal to close whose only voter left has failed: it is not put to whoever joins next', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'v1', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- ship v1', null)
  h.hub.leave('tab-b')
  const back = h.to('tab-host').at(-1)!
  assert.equal(back.kind, 'digest')
  assert.match(back.text, /Not everyone agreed/)
  // The seat that replaces the voter joins from the next round: it is not handed the vote, and cannot close the meeting.
  h.hub.join(reviewerC, 'K7QF', { nextRound: true })
  assert.deepEqual(h.to('tab-c'), [])
  assert.equal(h.hub.views()[0]!.stage, 'host')
  assert.equal(h.hub.views()[0]!.outcome, null)
  // Put again, to who is here now, it is theirs to answer.
  h.hub.post('tab-host', 'propose-close', '- ship v1', null)
  assert.equal(h.last('tab-c').kind, 'vote')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'AGREE')
  assert.equal(h.hub.views()[0]!.outcome, 'agreed')
})

test('a post held at the round limit is kept for the next reviewer when everyone left during the pause', () => {
  const h = harness({ maxRounds: 2, roundTimeoutMinutes: 10 })
  h.hub.start(host, { topic: 'plan', post: 'v1', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  assert.match(h.hub.post('tab-host', 'round', 'v3 held', null), /reached its limit/)
  h.hub.leave('tab-b')
  h.hub.resume('K7QF')
  const view = h.hub.views()[0]!
  assert.deepEqual([view.stage, view.round], ['waiting', 3])
  h.hub.join(reviewerC, 'K7QF')
  assert.match(h.last('tab-c').text, /v3 held/)
  assert.doesNotMatch(h.last('tab-c').text, /\bv2\b/, 'not the round that was already reviewed')
  assert.equal(h.files.get(at('K7QF', 'round-3', 'post.md')), 'v3 held')
})

test('a large post is referenced by its path instead of being typed', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'x'.repeat(20_000), changes: null })
  h.hub.join(reviewerB, 'K7QF')
  const message = h.to('tab-b')[0]!.text
  assert.ok(message.length < 11_000)
  assert.ok(message.includes(`too long to include here; read it in full from ${at('K7QF', 'round-1', 'post.md')}`))
})

test('join requests are read from what the person typed, with an optional role', () => {
  assert.deepEqual(joinRequest('join meeting K7QF'), { id: 'K7QF', role: null })
  assert.deepEqual(joinRequest('Please join the chat k7qf and review'), { id: 'K7QF', role: null })
  assert.deepEqual(joinRequest('join meeting #M2NB.'), { id: 'M2NB', role: null })
  assert.deepEqual(joinRequest('join meeting id: P3RT'), { id: 'P3RT', role: null })
  assert.deepEqual(joinRequest('join meeting K7QF as security reviewer'), { id: 'K7QF', role: 'security reviewer' })
  assert.deepEqual(joinRequest('join meeting K7QF, as a "performance" [skeptic].'), { id: 'K7QF', role: 'performance skeptic' })
  assert.ok(joinRequest(`join meeting K7QF as the ${'very '.repeat(30)}picky reviewer`)!.role!.length <= 60, 'bounded')
  assert.equal(joinRequest('join meeting K0QF'), null, 'not an id the desktop makes')
  assert.equal(joinRequest('the meeting K7QF went well'), null, 'no join asked')
  assert.equal(joinRequest('join meeting K7QFX'), null)
})

test('a reviewer\'s role is in its messages and in what the host and the others read', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF', { role: 'security reviewer' })
  h.hub.join(reviewerC, 'K7QF')
  assert.match(h.last('tab-b').text, /^You review as: security reviewer\. Look at the material from that angle first\.$/m)
  assert.doesNotMatch(h.last('tab-c').text, /You review as/)
  assert.deepEqual(h.hub.views()[0]!.participants.map((participant) => participant.role), ['security reviewer', null])
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B: the token leaks into logs')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'C: fine')
  assert.match(h.last('tab-host').text, /## "review opus" \(D:\\api\), as security reviewer\n\nB: the token leaks/)
  h.hub.post('tab-host', 'propose-close', '- no tokens in logs', null)
  assert.match(h.last('tab-b').text, /You review as: security reviewer/, 'the vote too')
})

test('the meeting\'s cost is what its sessions used since they joined, in AI credits', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null }, { nanoAiu: 5e9, premiumRequests: 2 })
  h.hub.join(reviewerB, 'K7QF', { usage: { nanoAiu: 40e9, premiumRequests: 10 } })
  h.hub.usage('tab-b', { nanoAiu: 41.5e9, premiumRequests: 11 })
  h.hub.usage('tab-host', { nanoAiu: 5.25e9, premiumRequests: 2 })
  assert.deepEqual(h.hub.views()[0]!.cost, { aiCredits: 1.75, premiumRequests: 1 })
  h.hub.usage('tab-b', { nanoAiu: 0.5e9, premiumRequests: 0 })
  assert.equal(h.hub.views()[0]!.cost.aiCredits, 2.25, 'totals that went down started over: all of the new value counts')
  h.hub.usage('tab-c', { nanoAiu: 99e9, premiumRequests: 9 })
  assert.equal(h.hub.views()[0]!.cost.aiCredits, 2.25, 'a session outside the meeting does not count')
  h.hub.stop('K7QF')
  h.hub.usage('tab-b', { nanoAiu: 9e9, premiumRequests: 0 })
  assert.equal(h.hub.views()[0]!.cost.aiCredits, 2.25, 'nothing counts after the meeting closed')
})

test('a new meeting never reuses the id of an older meeting\'s folder', () => {
  const h = harness(undefined, ['K7QF'])
  assert.equal(h.hub.start(host, { topic: 'plan', post: 'plan', changes: null }).id, 'M2NB')
})

test('a meeting saved mid-round goes on after a restart: new tabs, the open round sent again, its timeout started over', () => {
  const before = harness()
  before.hub.start(host, { topic: 'login plan', post: 'plan v1', changes: null }, { nanoAiu: 1e9, premiumRequests: 0 })
  before.hub.join(reviewerB, 'K7QF', { role: 'security reviewer' })
  before.hub.join(reviewerC, 'K7QF')
  before.hub.usage('tab-b', { nanoAiu: 3e9, premiumRequests: 0 })
  before.hub.turnCompleted('tab-b', before.last('tab-b'), 'B: needs a lock')
  const saved = JSON.parse(before.files.get(at('K7QF', 'meeting.json'))!)
  const transcript = before.files.get(at('K7QF', 'transcript.md'))!
  assert.equal(saved.host.sessionId, SESSIONS['tab-host'])
  assert.deepEqual(saved.outstanding.map((entry: { sessionId: string }) => entry.sessionId), [SESSIONS['tab-c']], 'only C has not answered')

  const after = harness()
  const tabs: Record<string, string> = { [SESSIONS['tab-host']!]: 'tab-host2', [SESSIONS['tab-b']!]: 'tab-b2', [SESSIONS['tab-c']!]: 'tab-c2' }
  const started = after.hub.restore(saved, transcript, (sessionId) => tabs[sessionId] ? { tabId: tabs[sessionId]!, title: `restored ${tabs[sessionId]}`, folder: null } : null)
  assert.deepEqual(started, ['tab-host2', 'tab-b2', 'tab-c2'])
  const view = after.hub.views()[0]!
  assert.equal(view.stage, 'reviewing')
  assert.deepEqual(view.waitingFor, ['tab-c2'])
  assert.equal(view.cost.aiCredits, 3, 'B joined without a known baseline, so its 3 credits count; the cost survives the restart')
  assert.deepEqual(view.participants.map((participant) => [participant.tabId, participant.role, participant.replied]), [['tab-b2', 'security reviewer', true], ['tab-c2', null, false]])
  assert.deepEqual(after.delivered.filter((delivery) => delivery.kind === 'add-dir').map((delivery) => delivery.tabId), ['tab-host2', 'tab-b2', 'tab-c2'], 'every session gets the folder again')
  const resent = after.to('tab-c2')
  assert.equal(resent.length, 1, 'C gets the round it had not answered')
  assert.equal(resent[0]!.round, 1)
  assert.equal(resent[0]!.id,saved.outstanding[0].delivery.id,'restart preserves the journal identity')
  assert.match(resent[0]!.text, /plan v1/)
  assert.equal(after.to('tab-b2').length, 0, 'B had answered: nothing again')
  assert.match(after.files.get(at('K7QF', 'transcript.md'))!, /B: needs a lock[\s\S]*## Restored/)

  after.hub.turnCompleted('tab-c2', resent[0]!, 'C: agreed with B')
  const digest = after.last('tab-host2')
  assert.equal(digest.kind, 'digest')
  assert.match(digest.text, /2 of 2 reviewers replied/)
  assert.match(digest.text, /B: needs a lock/, 'the reply from before the restart is in the digest')

  const later = harness()
  later.hub.restore(saved, transcript, (sessionId) => tabs[sessionId] ? { tabId: tabs[sessionId]!, title: 't', folder: null } : null)
  later.advance(10 * 60_000)
  assert.equal(later.last('tab-host2').kind, 'digest', 'the restored round times out like any other')
})
test('legacy saved meeting messages get a deterministic recovery identity and an explicit ambiguity marker',()=>{
  const before=harness();before.hub.start(host,{topic:'plan',post:'plan',changes:null});before.hub.join(reviewerB,'K7QF')
  const saved=JSON.parse(before.files.get(at('K7QF','meeting.json'))!)
  for(const outstanding of saved.outstanding)delete outstanding.delivery.id
  const restore=():Harness=>{const after=harness();after.hub.restore(saved,'',sessionId=>({tabId:sessionId===SESSIONS['tab-host']?'new-host':'new-b',title:'Restored',folder:null}));return after}
  const first=restore().last('new-b'),second=restore().last('new-b')
  assert.equal(first.recovered,true);assert.equal(first.id,second.id);assert.match(first.id!,/^[a-f0-9-]{36}$/)
})

test('after a restart a missing reviewer leaves the meeting and a missing host closes it', () => {
  const before = harness()
  before.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  before.hub.join(reviewerB, 'K7QF')
  before.hub.join(reviewerC, 'K7QF')
  before.hub.turnCompleted('tab-b', before.last('tab-b'), 'B says')
  const saved = JSON.parse(before.files.get(at('K7QF', 'meeting.json'))!)
  const transcript = before.files.get(at('K7QF', 'transcript.md'))!

  const withoutC = harness()
  withoutC.hub.restore(saved, transcript, (sessionId) => sessionId === SESSIONS['tab-c'] ? null : { tabId: sessionId === SESSIONS['tab-host'] ? 'h2' : 'b2', title: 't', folder: null })
  assert.equal(withoutC.last('h2').kind, 'digest', 'with C gone everyone left has answered: the round finishes')
  assert.match(withoutC.files.get(at('K7QF', 'transcript.md'))!, /"review gpt" \(D:\\web\) left[\s\S]*not open after the app restarted/)

  const withoutHost = harness()
  assert.equal(withoutHost.hub.restore(saved, transcript, (sessionId) => sessionId === SESSIONS['tab-host'] ? null : { tabId: 'x', title: 't', folder: null }), null)
  assert.equal(withoutHost.hub.views().length, 0)
  assert.equal(JSON.parse(withoutHost.files.get(at('K7QF', 'meeting.json'))!).stage, 'closed', 'saved as closed, so it is not restored again')
  assert.equal(withoutHost.delivered.length, 0)

  const closed = harness()
  before.hub.stop('K7QF')
  assert.equal(closed.hub.restore(JSON.parse(before.files.get(at('K7QF', 'meeting.json'))!), '', () => ({ tabId: 'x', title: 't', folder: null })), null, 'a closed meeting stays closed')
  assert.equal(closed.hub.restore({ version: 1, id: '../x' }, '', () => null), null, 'a malformed file restores nothing')
})

/** A meeting K7QF with a host, a guest and a Copilot tab, whose hub takes out guests that stay silent. */
function silentGuestMeeting(): {
  hub: MeetingHub; guest: string; files: Map<string, string>; dropped: Array<{ tabId: string; message: string }>
  advance(ms: number): void; last(tabId: string): MeetingDelivery
} {
  let now = 1_000
  let timers: Array<{ at: number; callback: () => void; live: boolean }> = []
  const advance = (ms: number): void => {
    now += ms
    const due = timers.filter((timer) => timer.live && timer.at <= now)
    timers = timers.filter((timer) => !due.includes(timer))
    for (const timer of due) { timer.live = false; timer.callback() }
  }
  const files = new Map<string, string>()
  const dropped: Array<{ tabId: string; message: string }> = []
  const delivered: Array<{ tabId: string } & MeetingDelivery> = []
  const guest = 'guest:0123456789abcdef'
  const clock: MeetingTimers = { now: () => now, set: (callback, ms) => { const timer = { at: now + ms, callback, live: true }; timers.push(timer); return () => { timer.live = false } } }
  const hub = new MeetingHub(() => MEETINGS, {
    deliver: (tabId, delivery) => { delivered.push({ tabId, ...delivery }) },
    cancel: () => {},
    write: (_meetingId, path, text) => { files.set(path, text) },
    changed: () => {},
    notify: () => {},
    sessionIdOf: (tabId) => SESSIONS[tabId] ?? tabId,
    dropsWhenSilent: (tabId) => tabId.startsWith('guest:'),
    dropped: (tabId, message) => { dropped.push({ tabId, message }) },
  }, () => ({ maxRounds: 6, roundTimeoutMinutes: 10 }), clock, () => 'K7QF')
  hub.start(host, { topic: 'login', post: 'Plan v1', changes: null })
  hub.join({ tabId: guest, title: 'Claude Code (guest)', folder: null }, 'K7QF')
  hub.join(reviewerB, 'K7QF')
  return { hub, guest, files, dropped, advance, last: (tabId) => delivered.filter((item) => item.tabId === tabId && item.kind !== 'add-dir').at(-1)! }
}

test('a guest that is slower than the round timeout but answers every round is never taken out', () => {
  const { hub, guest, dropped, advance, last } = silentGuestMeeting()
  // Round 1 times out while the guest is still writing; the host goes on to round 2.
  const round1 = last(guest)
  advance(10 * 60_000)
  hub.post('tab-host', 'round', 'Plan v2', null)
  advance(60_000)
  // The guest answers round 1 late, then round 2 also outlasts its timeout.
  hub.turnCompleted(guest, round1, 'Review of round 1, late.')
  advance(10 * 60_000)
  assert.deepEqual(dropped, [], 'it replied: it is not silent')
  assert.ok(hub.views()[0]!.participants.some((participant) => participant.tabId === guest))
})

test('a guest that lets two rounds in a row time out is taken out and told why; a Copilot tab never is, and a reply starts the count over', () => {
  const { hub, guest, files, dropped, advance, last } = silentGuestMeeting()
  // Round 1: both silent. Round 2: the guest answers, the tab does not; the guest's count starts over.
  advance(10 * 60_000)
  hub.post('tab-host', 'round', 'Plan v2', null)
  hub.turnCompleted(guest, last(guest), 'Review from the guest.')
  advance(10 * 60_000)
  assert.deepEqual(dropped, [], 'one silent round, then a reply: not taken out')
  // Rounds 3 and 4: the guest is silent twice in a row; it is taken out after the second.
  hub.post('tab-host', 'round', 'Plan v3', null)
  advance(10 * 60_000)
  const saved = JSON.parse(files.get(at('K7QF', 'meeting.json'))!)
  assert.equal(saved.participants.find((entry: { sessionId: string }) => entry.sessionId === guest).missed, 1, 'the count is saved')
  hub.post('tab-host', 'round', 'Plan v4', null)
  advance(10 * 60_000)
  assert.deepEqual(dropped, [{ tabId: guest, message: 'You were taken out of meeting K7QF: no reply in 2 rounds in a row.' }])
  assert.deepEqual(hub.views()[0]!.participants.map((participant) => participant.tabId), ['tab-b'], 'the Copilot tab stays, though it missed all four')
  assert.match(files.get(at('K7QF', 'transcript.md'))!, /"Claude Code \(guest\)" was taken out: no reply in 2 rounds in a row/)
  assert.equal(hub.views()[0]!.stage, 'host', 'the round still went to the host')
})

test('a round does not time out while a reviewer has not been asked: its message stays, and the host is not told nobody answered', () => {
  let now = 1_000
  let timers: Array<{ at: number; callback: () => void; live: boolean }> = []
  const clock: MeetingTimers = {
    now: () => now,
    set: (callback, ms) => { const timer = { at: now + ms, callback, live: true }; timers.push(timer); return () => { timer.live = false } },
  }
  const advance = (ms: number): void => {
    now += ms
    const due = timers.filter((timer) => timer.live && timer.at <= now)
    timers = timers.filter((timer) => !due.includes(timer))
    for (const timer of due) { timer.live = false; timer.callback() }
  }
  const delivered: Array<{ tabId: string; kind: string; round: number }> = []
  const cancelled: string[] = []
  let undelivered = true
  const hub = new MeetingHub(() => MEETINGS, {
    deliver: (tabId, delivery) => delivered.push({ tabId, kind: delivery.kind, round: delivery.round }),
    cancel: (_meetingId, tabId) => cancelled.push(tabId ?? ''),
    write: () => {}, changed: () => {}, notify: () => {}, sessionIdOf: (tabId) => tabId,
    undelivered: () => undelivered,
  }, () => ({ maxRounds: 6, roundTimeoutMinutes: 10 }), clock, () => 'K7QF')
  hub.start({ tabId: 'tab-a', title: 'host', folder: 'D:\\a' }, { topic: 't', post: 'Plan v1', changes: null })
  hub.join({ tabId: 'tab-b', title: 'reviewer', folder: 'D:\\b' }, 'K7QF')

  advance(10 * 60_000)
  assert.equal(hub.views()[0]!.stage, 'reviewing', 'the reviewer never got the post')
  assert.deepEqual(hub.views()[0]!.waitingFor, ['tab-b'])
  assert.deepEqual(cancelled, [], 'and its message is still waiting to go in')
  assert.equal(delivered.filter((item) => item.tabId === 'tab-a' && item.kind === 'digest').length, 0)
  advance(10 * 60_000)
  assert.equal(hub.views()[0]!.stage, 'reviewing', 'it keeps waiting')

  undelivered = false
  advance(10 * 60_000)
  assert.equal(hub.views()[0]!.stage, 'host', 'once asked, a reviewer has the usual time')
  assert.equal(delivered.filter((item) => item.tabId === 'tab-a' && item.kind === 'digest').length, 1)
})

test('the person can hand in what a reviewer already answered: it counts as the reply, and the waiting message is not typed after it', () => {
  const h = harness()
  h.hub.start({ tabId: 'tab-a', title: 'host', folder: 'D:\\a' }, { topic: 't', post: 'Plan v1', changes: null })
  assert.equal(h.hub.postAnswer('tab-b', 'Not in a meeting'), false)
  assert.equal(h.hub.owesReply('tab-a'), false, 'a host owes no reply, so nothing offers it one')
  assert.equal(h.hub.postAnswer('tab-a', 'A host answers with its commands'), false)
  h.hub.join({ tabId: 'tab-b', title: 'reviewer', folder: 'D:\\b' }, 'K7QF')
  assert.equal(h.hub.views()[0]!.stage, 'reviewing')
  assert.equal(h.hub.owesReply('tab-b'), true)
  const before = h.cancelled.length
  assert.equal(h.hub.postAnswer('tab-b', 'Review typed in the terminal.'), true)
  assert.deepEqual(h.cancelled.slice(before), [{ meetingId: 'K7QF', tabId: 'tab-b' }], 'the post is no longer waiting')
  assert.equal(h.delivered.at(-2)?.kind, 'add-dir', 'the folder still goes in, for the rounds to come')
  const digest = h.delivered.at(-1)!
  assert.equal(digest.tabId, 'tab-a')
  assert.equal(digest.kind, 'digest')
  assert.match(digest.text, /Review typed in the terminal\./)
  assert.equal(h.hub.views()[0]!.stage, 'host')
  assert.equal(h.hub.owesReply('tab-b'), false)
  assert.equal(h.hub.postAnswer('tab-b', 'Again'), false, 'nothing is owed now')
})

test('the meeting awaits a reviewer\'s answer only while its round is being collected', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  const first = h.last('tab-c')
  assert.equal(h.hub.awaits('tab-c', first), true)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'B says')
  assert.equal(h.hub.awaits('tab-b', h.last('tab-b')), false, 'it answered')
  h.advance(10 * 60_000)
  assert.equal(h.hub.awaits('tab-c', first), false, 'its round timed out')
  h.hub.post('tab-host', 'round', 'v2', null)
  assert.equal(h.hub.awaits('tab-c', first), false, 'and the next round does not bring it back')
  assert.equal(h.hub.awaits('tab-c', h.last('tab-c')), true)
  h.hub.stop('K7QF')
  assert.equal(h.hub.awaits('tab-c', h.last('tab-c')), false, 'a closed meeting awaits nobody')
})

test('a host that posts after reading replies directly supersedes its queued digest and clears it from outstanding', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'four agreed findings')
  const digest = h.last('tab-host')
  assert.equal(digest.kind, 'digest')
  assert.equal(h.hub.superseded('tab-host', digest), false, 'still owed before the host posts')
  assert.equal(h.hub.outstandingDelivery('tab-host', 'K7QF', digest.id!)?.id, digest.id, 'available for manual retry while owed')

  h.hub.post('tab-host', 'propose-close', 'four agreed findings', null)
  assert.equal(h.hub.superseded('tab-host', digest), true, 'round 1 digest must not be typed after the host proposed to close')
  assert.equal(h.hub.outstandingDelivery('tab-host', 'K7QF', digest.id!), null, 'no longer offered for retry once answered')
  const saved = JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!)
  assert.equal(saved.outstanding.some((entry: { sessionId: string }) => entry.sessionId === SESSIONS['tab-host']), false, 'stale digest is not saved as outstanding')

  const vote = h.last('tab-b')
  assert.equal(h.hub.outstandingDelivery('tab-b', 'K7QF', vote.id!)?.id, vote.id, 'reviewer vote is still available for manual retry')
  h.hub.turnCompleted('tab-b', vote, 'AGREE')
  assert.equal(h.hub.outstandingDelivery('tab-b', 'K7QF', vote.id!), null, 'closed meeting offers nothing for retry')
})

const reviewerD = { tabId: 'tab-d', title: 'review late', folder: 'D:\web' }

test('a held first round opens for everyone who joined once it is released, not for the first one in', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  assert.equal(h.hub.hold('K7QF'), true)
  assert.equal(h.hub.isGathering('K7QF'), true)
  h.hub.join(reviewerB, 'K7QF')
  assert.deepEqual(h.to('tab-b'), [], 'the first reviewer in is not sent the post while others are still starting')
  assert.equal(h.hub.views()[0]!.stage, 'waiting')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.release('K7QF')
  assert.equal(h.hub.isGathering('K7QF'), false)
  assert.equal(h.hub.views()[0]!.stage, 'reviewing')
  assert.equal(h.to('tab-b').at(-1)?.kind, 'post')
  assert.equal(h.to('tab-c').at(-1)?.kind, 'post')
  assert.deepEqual([...h.hub.views()[0]!.waitingFor].sort(), ['tab-b', 'tab-c'])
  // One reply does not finish the round: the other reviewer was asked too.
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'fine')
  assert.equal(h.hub.views()[0]!.stage, 'reviewing')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'fine too')
  assert.equal(h.to('tab-host').at(-1)?.kind, 'digest')
})

test('releasing a held meeting nobody joined leaves it waiting, and the next join opens the round as usual', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.hold('K7QF')
  h.hub.release('K7QF')
  assert.equal(h.hub.views()[0]!.stage, 'waiting')
  h.hub.join(reviewerB, 'K7QF')
  assert.equal(h.to('tab-b').at(-1)?.kind, 'post')
  // A meeting someone is already in, or that is past its first wait, cannot be held.
  assert.equal(h.hub.hold('K7QF'), false)
  assert.equal(h.hub.hold('ZZZZ'), false)
})

test('a meeting that closes while its first round is held is not left gathering', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.hold('K7QF')
  h.hub.join(reviewerB, 'K7QF')
  h.hub.end('tab-host')
  assert.equal(h.hub.isGathering('K7QF'), false)
  h.hub.release('K7QF')
  assert.equal(h.hub.views()[0]!.stage, 'closed')
  assert.deepEqual(h.to('tab-b'), [])
})

test('a restart while the first round is held opens it for whoever had joined', () => {
  const h = harness()
  const { id } = h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.hold(id)
  h.hub.join(reviewerB, id)
  assert.deepEqual(h.to('tab-b'), [])
  // The desktop restarts before the reviewers it was starting are all in: nothing will release the hold now.
  const restored = harness()
  assert.ok(restored.hub.restore(JSON.parse(h.files.get(at(id, 'meeting.json'))!), '', restoreParty))
  assert.equal(restored.hub.isGathering(id), false)
  assert.equal(restored.hub.views()[0]!.stage, 'reviewing')
  assert.equal(restored.to('tab-b').at(-1)?.kind, 'post', 'the reviewer who joined is sent round 1')
  assert.deepEqual([...restored.hub.views()[0]!.waitingFor], ['tab-b'])
  restored.hub.turnCompleted('tab-b', restored.last('tab-b'), 'fine')
  assert.equal(restored.to('tab-host').at(-1)?.kind, 'digest')
})

test('a meeting restored waiting with nobody in it stays waiting', () => {
  const h = harness()
  const { id } = h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.hold(id)
  const restored = harness()
  assert.ok(restored.hub.restore(JSON.parse(h.files.get(at(id, 'meeting.json'))!), '', restoreParty))
  assert.equal(restored.hub.views()[0]!.stage, 'waiting')
  restored.hub.join(reviewerB, id)
  assert.equal(restored.to('tab-b').at(-1)?.kind, 'post')
})

test('a seat that replaces another mid-round gets nothing until the next round', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerD, 'K7QF', { nextRound: true })
  assert.deepEqual(h.to('tab-d'), [])
  assert.deepEqual(h.hub.views()[0]!.waitingFor, ['tab-b'], 'the round does not wait for it')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'review')
  const digest = h.to('tab-host').at(-1)!
  assert.equal(digest.kind, 'digest')
  // It was never asked, so it is not reported as silent: one reviewer was asked, and one replied.
  assert.match(digest.text, /excludes 1 replacement reviewer waiting for the next round/)
  assert.doesNotMatch(digest.text, /No reply in time/)
  assert.doesNotMatch(digest.text, /review late/)
  assert.doesNotMatch(h.files.get(at('K7QF', 'round-1', 'replies.md'))!, /review late/)
  h.hub.post('tab-host', 'round', 'plan v2', null)
  assert.equal(h.to('tab-d').at(-1)?.kind, 'post')
  assert.deepEqual([...h.hub.views()[0]!.waitingFor].sort(), ['tab-b', 'tab-d'])
  // From then on it is a reviewer like any other: its silence is reported.
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'review 2')
  h.advance(10 * 60_000)
  assert.match(h.to('tab-host').at(-1)!.text, /No reply in time from: .*review late/)
})

test('a seat that replaces another while the host has the replies gets nothing until the host posts again', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'review')
  assert.equal(h.hub.views()[0]!.stage, 'host')
  h.hub.join(reviewerD, 'K7QF', { nextRound: true })
  assert.deepEqual(h.to('tab-d'), [], 'the finished round is not handed to it as a late turn')
  h.hub.post('tab-host', 'round', 'plan v2', null)
  assert.equal(h.to('tab-d').at(-1)?.kind, 'post')
  assert.match(h.to('tab-d').at(-1)!.text, /round 2/)
})

test('a voter who leaves during a vote keeps it from passing: the proposal goes back to the host', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.join(reviewerC, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.turnCompleted('tab-c', h.last('tab-c'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- lock around logout', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  // The other voter's session ends before it votes. Everyone still here agreed, and that is not everyone asked.
  h.hub.leave('tab-c')
  assert.notEqual(h.hub.views()[0]!.stage, 'closed')
  const back = h.to('tab-host').at(-1)!
  assert.equal(back.kind, 'digest')
  assert.match(back.text, /Not everyone agreed/)
  assert.match(h.files.get(at('K7QF', 'round-2', 'replies.md'))!, /review gpt/, 'the voter who left is listed without a vote')
  // Put again to those who are here now, it passes.
  h.hub.post('tab-host', 'propose-close', '- lock around logout', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  assert.equal(h.hub.views()[0]!.stage, 'closed')
  assert.equal(h.hub.views()[0]!.outcome, 'agreed')
})

test('a reviewer who joins during a vote does not vote on it and gets the next round', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- item', null)
  h.hub.join(reviewerD, 'K7QF')
  assert.deepEqual(h.to('tab-d'), [], 'it is not sent a vote it was not part of')
  assert.deepEqual(h.hub.views()[0]!.waitingFor, ['tab-b'])
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'OBJECT: one more thing')
  assert.match(h.to('tab-host').at(-1)!.text, /Not everyone agreed/)
  h.hub.post('tab-host', 'round', 'plan v2', null)
  assert.equal(h.to('tab-d').at(-1)?.kind, 'post')
})

test('a vote everyone it was put to agrees with closes although someone joined meanwhile', () => {
  const h = harness()
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'ok')
  h.hub.post('tab-host', 'propose-close', '- item', null)
  h.hub.join(reviewerD, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE')
  assert.equal(h.hub.views()[0]!.outcome, 'agreed')
})

test('minor-finding deferral: the close vote after the last allowed round goes out, follow-ups are kept, and an objection still keeps it open', () => {
  const settings: MeetingSettings = { maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: 2 }
  const h = harness(settings)
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  assert.doesNotMatch(h.last('tab-b').text, /Deferring minor findings/, 'review round 1 is below the threshold')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'round', 'v2', null)
  assert.match(h.last('tab-b').text, /Deferring minor findings is on/, 'review round 2 reaches it')
  assert.match(h.last('tab-b').text, /Follow-up: <what>/)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'Nit-level naming only.')
  assert.match(h.last('tab-host').text, /you may propose to close, listing those follow-ups/)
  // A review round at the cap still pauses; the close vote does not.
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship v2\n- Follow-up: rename x — cosmetic (deferred at round 2)', null), /^Sent round 3/)
  assert.equal(h.hub.views()[0]!.vote, true)
  assert.match(h.last('tab-b').text, /you may AGREE and add the points you defer as Follow-up lines/)
  // An objection keeps the meeting open, follow-ups or not, and another proposal past the cap pauses.
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'OBJECT\n- Blocking: logout race is still open\nFollow-up: rename x — cosmetic (deferred at round 3)')
  assert.equal(h.hub.views()[0]!.stage, 'host')
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship v2', null), /reached its limit of 2 rounds/)
  assert.equal(h.hub.views()[0]!.stage, 'paused')
  // More rounds count from where the meeting is, past the vote that went over the cap.
  h.hub.resume('K7QF')
  assert.equal(h.hub.views()[0]!.maxRounds, 6)
  assert.equal(h.hub.views()[0]!.round, 4)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE\nFollow-up: rename x — cosmetic (deferred at round 4)')
  assert.equal(h.hub.views()[0]!.outcome, 'agreed')
  assert.ok(h.last('tab-host').text.includes(`Follow-up lines the reviewers added to their votes are in ${at('K7QF', 'round-4', 'replies.md')}`))
  assert.match(h.files.get(at('K7QF', 'round-4', 'replies.md'))!, /Follow-up: rename x/)
})

test('minor-finding deferral off: the meeting pauses at its cap for a close vote as before, with no deferral wording', () => {
  const h = harness({ maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: null })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  assert.ok(h.delivered.every((delivery) => !/Deferring minor findings|Follow-up/.test(delivery.text)))
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship v2', null), /reached its limit of 2 rounds/)
  // On, a review round at the cap still pauses.
  const on = harness({ maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: 1 })
  on.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  on.hub.join(reviewerB, 'K7QF')
  on.hub.turnCompleted('tab-b', on.last('tab-b'), 'r1')
  on.hub.post('tab-host', 'round', 'v2', null)
  on.hub.turnCompleted('tab-b', on.last('tab-b'), 'r2')
  assert.match(on.hub.post('tab-host', 'round', 'v3', null), /reached its limit of 2 rounds/)
})

test('minor-finding deferral counts review rounds: an early close vote neither brings it on nor counts toward it', () => {
  const h = harness({ maxRounds: 3, roundTimeoutMinutes: 10, minorDeferralRounds: 3 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'propose-close', '- ship it', null)
  assert.doesNotMatch(h.last('tab-b').text, /Deferring minor findings/, 'a vote after one review round')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'OBJECT\n- missing tests')
  h.hub.post('tab-host', 'round', 'v2', null)
  assert.equal(h.hub.views()[0]!.round, 3)
  assert.doesNotMatch(h.last('tab-b').text, /Deferring minor findings/, 'round 3 is only the second review round')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  // At the cap with two review rounds of three: no deferral, so the close vote pauses as before.
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship v2', null), /reached its limit of 3 rounds/)
  // The count is saved, and a meeting saved before it existed starts again from 0.
  const saved = JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!)
  assert.equal(saved.reviewRounds, 2)
  const tabs = (sessionId: string) => ({ tabId: sessionId === SESSIONS['tab-host'] ? 'h2' : 'b2', title: 't', folder: null })
  const restored = harness({ maxRounds: 3, roundTimeoutMinutes: 10, minorDeferralRounds: 2 })
  restored.hub.restore(saved, '', tabs)
  assert.equal(JSON.parse(restored.files.get(at('K7QF', 'meeting.json'))!).reviewRounds, 2)
  const { reviewRounds: _reviewRounds, ...legacy } = saved
  const fromLegacy = harness({ maxRounds: 3, roundTimeoutMinutes: 10, minorDeferralRounds: 2 })
  fromLegacy.hub.restore(legacy, '', tabs)
  assert.equal(JSON.parse(fromLegacy.files.get(at('K7QF', 'meeting.json'))!).reviewRounds, 0)
})

test('minor-finding deferral: a failed vote held at the cap does not open another round without the person', () => {
  const h = harness({ maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: 1 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship it', null), /^Sent round 2/, 'a vote inside the limit goes out as always')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'OBJECT\n- the race is still open')
  assert.equal(h.hub.views()[0]!.round, 2)
  // Round 2 was the vote, not a review: the extra close vote is only for after a review round at the cap.
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship it', null), /reached its limit of 2 rounds/)
  assert.equal(h.hub.views()[0]!.stage, 'paused')
})

test('minor-finding deferral: a review that replaces a held close vote counts as a review round', () => {
  const h = harness({ maxRounds: 1, roundTimeoutMinutes: 10, minorDeferralRounds: 2 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship it', null), /reached its limit of 1 round/, 'one review round of two: no deferral yet')
  h.hub.leave('tab-b')
  h.hub.resume('K7QF')
  assert.equal(h.hub.views()[0]!.stage, 'waiting', 'the vote waits for the next reviewer')
  h.hub.post('tab-host', 'round', 'plan v2', null)
  h.hub.join(reviewerC, 'K7QF')
  assert.match(h.last('tab-c').text, /Deferring minor findings is on for this meeting/, 'the replacing review is the second review round')
  assert.equal(JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!).reviewRounds, 2)
})

test('minor-finding deferral: follow-ups in an agreeing vote are pointed out even if the setting was turned off during it', () => {
  const settings: MeetingSettings = { maxRounds: 6, roundTimeoutMinutes: 10, minorDeferralRounds: 1 }
  const h = harness(settings)
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'propose-close', '- ship it', null)
  assert.match(h.last('tab-b').text, /you may AGREE and add the points you defer as Follow-up lines/)
  settings.minorDeferralRounds = null
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'AGREE\n- Follow-up: rename x — cosmetic (deferred at round 2)')
  assert.equal(h.hub.views()[0]!.outcome, 'agreed')
  assert.match(h.last('tab-host').text, /Follow-up lines the reviewers added to their votes are in/)
  // Without follow-ups and with the setting off, the closing message is as before.
  const plain = harness({ maxRounds: 6, roundTimeoutMinutes: 10, minorDeferralRounds: null })
  plain.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  plain.hub.join(reviewerB, 'K7QF')
  plain.hub.turnCompleted('tab-b', plain.last('tab-b'), 'r1')
  plain.hub.post('tab-host', 'propose-close', '- ship it', null)
  plain.hub.turnCompleted('tab-b', plain.last('tab-b'), 'AGREE')
  assert.doesNotMatch(plain.last('tab-host').text, /Follow-up/)
})

test('minor-finding deferral: a review posted in place of a close vote everyone left past the cap waits for the person', () => {
  const h = harness({ maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: 1 })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  h.hub.post('tab-host', 'round', 'v2', null)
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r2')
  assert.match(h.hub.post('tab-host', 'propose-close', '- ship v2', null), /^Sent round 3/)
  // Leaving a live vote fails it (the host is asked again, and a post past the cap pauses). A vote restored after a restart
  // without its voters is different: it waits for whoever joins next, past the cap.
  const saved = JSON.parse(h.files.get(at('K7QF', 'meeting.json'))!)
  const after = harness({ maxRounds: 2, roundTimeoutMinutes: 10, minorDeferralRounds: 1 })
  after.hub.restore(saved, '', (sessionId) => sessionId === SESSIONS['tab-host'] ? { tabId: 'h2', title: 't', folder: null } : null)
  assert.equal(after.hub.views()[0]!.stage, 'waiting')
  assert.equal(after.hub.views()[0]!.round, 3)
  assert.match(after.hub.post('h2', 'round', 'v3', null), /reached its limit of 2 rounds/, 'a review in place of the vote is past the limit too')
  assert.equal(after.hub.views()[0]!.stage, 'paused')
  after.hub.join(reviewerC, 'K7QF')
  assert.ok(after.to('tab-c').every((delivery) => !/v3/.test(delivery.text)), 'no review past the limit goes out without the person')
  assert.deepEqual(after.to('tab-c'), [], 'nor is the joiner asked to vote on the proposal being replaced')
  after.hub.resume('K7QF')
  assert.match(after.last('tab-c').text, /v3/)
  assert.equal(JSON.parse(after.files.get(at('K7QF', 'meeting.json'))!).reviewRounds, 3, 'the review after the vote counts')
})

test('a post the person already allowed past the highest round limit is revised in place while it waits', () => {
  const h = harness({ maxRounds: MAX_MEETING_MAX_ROUNDS, roundTimeoutMinutes: 10, minorDeferralRounds: null })
  h.hub.start(host, { topic: 'plan', post: 'plan', changes: null })
  h.hub.join(reviewerB, 'K7QF')
  h.hub.turnCompleted('tab-b', h.last('tab-b'), 'r1')
  for (let round = 2; round <= MAX_MEETING_MAX_ROUNDS; round++) {
    h.hub.post('tab-host', 'round', `v${round}`, null)
    h.hub.turnCompleted('tab-b', h.last('tab-b'), `r${round}`)
  }
  assert.match(h.hub.post('tab-host', 'round', 'v31', null), /reached its limit of 30 rounds/)
  h.hub.leave('tab-b')
  h.hub.resume('K7QF')
  assert.equal(h.hub.views()[0]!.stage, 'waiting')
  assert.equal(h.hub.views()[0]!.round, 31)
  // The person allowed round 31: revising it before anyone joins does not ask them again.
  assert.match(h.hub.post('tab-host', 'round', 'v31 revised', null), /revised post will be the first thing they see/)
  h.hub.join(reviewerC, 'K7QF')
  assert.match(h.last('tab-c').text, /v31 revised/)
  assert.equal(h.hub.views()[0]!.round, 31)
})
