import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MeetingReviewerError, MeetingReviewerRegistry, meetingReviewerBrief, meetingReviewerConsentDetail, meetingReviewerPromptLine, meetingSeatStallReason,
} from './meeting-reviewers.js'

import { sessionCliLabel, type ReviewerCli } from './session-cli.js'
import type { ResolvedReviewer } from './reviewer-settings.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'

const resolvedReviewers = (clis: readonly ReviewerCli[]): ResolvedReviewer[] => clis.map((cli) => {
  const name = sessionCliLabel(cli)
  const identity = { id: cli, name, label: name }
  return cli === 'copilot'
    ? { ...identity, cli, launch: DEFAULT_SESSION_LAUNCH_CONFIG, permissionPreset: 'full-access' }
    : { ...identity, cli, config: {} }
})

const run = (registry: MeetingReviewerRegistry, meetingId = 'K7QF', profileId = 'p1', clis: readonly ('claude' | 'codex' | 'antigravity' | 'copilot')[] = ['claude', 'codex']) =>
  registry.create({ meetingId, hostTabId: 'tab-1', profileId, projectPath: 'D:\\api', reviewers: resolvedReviewers(clis), allowAll: false })

test('a run is recorded before anything starts, one per meeting, and multiple meetings can run in the same workspace', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  assert.equal(group.stage, 'consent', 'recorded while the person is still being asked')
  assert.equal(group.allowAll, false, 'the permission mode is recorded before consent')
  assert.deepEqual([...group.seats.keys()], ['claude', 'codex'])
  assert.equal(registry.forMeeting('K7QF'), group)
  assert.throws(() => run(registry, 'K7QF', 'p2'), /already has hidden reviewers/)
  assert.throws(() => run(registry, 'M2MM', 'p2', []), MeetingReviewerError)
  // Another meeting in the same workspace runs concurrently and both count toward active seats.
  const sameWorkspace = run(registry, 'M2MM', 'p1')
  assert.equal(sameWorkspace.meetingId, 'M2MM')
  assert.equal(registry.forMeeting('M2MM'), sameWorkspace)
  assert.equal(registry.activeSeatCount(), 4)
  // Another workspace, another meeting: fine.
  assert.equal(run(registry, 'N3NN', 'p2').meetingId, 'N3NN')
  registry.end(group.id, 'closed')
  assert.equal(registry.forMeeting('K7QF'), null)
  assert.equal(registry.forMeeting('M2MM'), sameWorkspace)
  assert.equal(run(registry, 'P4PP', 'p1').meetingId, 'P4PP')
})

test('a run made with the question turned off never says the person is being asked', () => {
  const registry = new MeetingReviewerRegistry()
  const asked = run(registry)
  assert.equal(asked.ask, true, 'asks unless told otherwise')
  assert.match(registry.statusText('K7QF'), /waiting for the person to allow them/)
  const quiet = registry.create({ meetingId: 'M2MM', hostTabId: 'tab-2', profileId: 'p2', projectPath: 'D:\\web', reviewers: resolvedReviewers(['codex']), allowAll: true, ask: false })
  assert.equal(quiet.stage, 'consent')
  assert.match(registry.statusText('M2MM'), /^Hidden reviewers: preparing to start\./)
  assert.doesNotMatch(registry.statusText('M2MM'), /allow them/)
  assert.throws(() => registry.replace(quiet.id, 'codex'), /Wait until the hidden reviewers have started/)
  assert.throws(() => registry.replace(asked.id, 'claude'), /Answer the question about hidden reviewers first/)
})

test('a seat is joined only by its own meeting seat, and the run is settled when no seat is still starting', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  group.stage = 'starting'
  const claude = group.seats.get('claude')!
  const codex = group.seats.get('codex')!
  claude.guestSeatId = 'guest:aaaaaaaaaaaaaaaa'
  codex.guestSeatId = 'guest:bbbbbbbbbbbbbbbb'
  assert.equal(registry.settled(group), false)
  assert.equal(registry.seatJoined('guest:cccccccccccccccc'), false, 'a seat the desktop did not make is not a managed one')
  assert.equal(registry.seatJoined('guest:aaaaaaaaaaaaaaaa'), true)
  assert.equal(claude.lifecycle, 'joined')
  assert.equal(registry.seatJoined('guest:aaaaaaaaaaaaaaaa'), false, 'joining twice changes nothing')
  assert.equal(registry.settled(group), false, 'the other seat is still starting')
  assert.equal(registry.failSeat(codex, codex.generation, 'It did not join in time.'), true)
  assert.equal(registry.settled(group), true)
  assert.equal(registry.joinedCount(group), 1)
  // A seat that already failed cannot join late, and a seat that joined cannot be failed by a late timer.
  assert.equal(registry.seatJoined('guest:bbbbbbbbbbbbbbbb'), false)
  assert.equal(registry.failSeat(claude, claude.generation, 'late timer'), false)
  assert.equal(claude.lifecycle, 'joined')
})

test('events of an earlier launch of a seat do not touch the launch that replaced it', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  group.stage = 'active'
  const first = group.seats.get('claude')!
  first.guestSeatId = 'guest:aaaaaaaaaaaaaaaa'
  registry.seatJoined('guest:aaaaaaaaaaaaaaaa')
  assert.equal(registry.seatExited(first, first.generation, 'Its session ended.'), true)
  assert.equal(first.lifecycle, 'left')
  const { previous, next } = registry.replace(group.id, 'claude')
  assert.equal(previous, first)
  assert.equal(next.replacement, true, 'a replacement joins from the next round')
  assert.notEqual(next.generation, first.generation)
  assert.equal(group.seats.get('claude'), next)
  assert.equal(next.lifecycle, 'starting')
  // The old launch's timer or exit, arriving late, names the old generation.
  assert.equal(registry.failSeat(next, first.generation, 'old timer'), false)
  assert.equal(registry.seatExited(next, first.generation, 'old exit'), false)
  assert.equal(next.lifecycle, 'starting')
  // A session that ends before it joined is a failed start, not one that left.
  assert.equal(registry.seatExited(next, next.generation, 'Its session ended before it joined.'), true)
  assert.equal(next.lifecycle, 'failed')
})

test('a host retries only the selected failed or departed seat, once per launch, even with identical CLI labels', () => {
  const registry = new MeetingReviewerRegistry()
  const reviewers = resolvedReviewers(['claude', 'claude']).map((reviewer, i) => ({ ...reviewer, id: `entry-${i}` }))
  const group = registry.create({ meetingId: 'K7QF', hostTabId: null, profileId: 'p1', projectPath: '/repo', reviewers, allowAll: false })
  const [other, initial] = [group.seats.get('entry-0')!, group.seats.get('entry-1')!]
  assert.throws(() => registry.replace(group.id, initial.id, 'host'), /question/)
  group.stage = 'active'
  registry.failSeat(initial, initial.generation, 'CLI exited')
  registry.failSeat(other, other.generation, 'No join')
  group.notice = 'No hidden reviewer joined'
  assert.match(registry.statusText('K7QF'), /Claude Code: failed \(CLI exited\) \[seat_id: entry-1\]/)
  assert.throws(() => registry.replace(group.id, 'unknown', 'host'), /not in this run/)
  const { next } = registry.replace(group.id, initial.id, 'host')
  assert.equal(next.id, initial.id)
  assert.equal(next.replacement, true)
  assert.equal(group.seats.get(other.id), other)
  assert.match(registry.statusText('K7QF'), /starting \[seat_id: entry-1\]/)
  for (const caller of ['host', 'ui'] as const) assert.throws(() => registry.replace(group.id, next.id, caller), /already starting/)
  assert.equal(group.seats.get(next.id), next)
  registry.markJoined(next, next.generation)
  assert.equal(group.notice, null)
  assert.throws(() => registry.replace(group.id, next.id, 'host'), /failed or left/)
  registry.seatExited(next, next.generation, 'Left')
  const retry = registry.replace(group.id, next.id, 'host').next
  registry.markJoined(retry, retry.generation)
  assert.equal(registry.replace(group.id, retry.id, 'ui').previous, retry, 'manual retry still works on a joined seat')
  registry.end(group.id, 'stopped')
  assert.throws(() => registry.replace(group.id, other.id, 'host'), /over/)
})

test('a retried chat seat clears the empty roster message when it joins', () => {
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({
    meetingId: 'K7QF', hostTabId: 'tab-1', profileId: 'p1', projectPath: 'D:\\api',
    reviewers: resolvedReviewers(['copilot']), allowAll: false, chat: true,
  })
  group.stage = 'active'
  const initial = group.seats.get('copilot')!
  registry.failSeat(initial, initial.generation, 'Did not join.')
  group.notice = 'No background session joined the chat.'
  const { next } = registry.replace(group.id, 'copilot')
  assert.equal(registry.markJoined(next, next.generation), true)
  assert.equal(group.notice, null)
})

test('nothing can be started again before the person has answered, and a closed tab ends its seat', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  assert.throws(() => registry.replace(group.id, 'claude'), /Answer the question about hidden reviewers first/)
  assert.equal(group.seats.get('claude')!.replacement, false, 'the seat was not replaced')
  group.stage = 'active'
  const claude = group.seats.get('claude')!
  claude.guestSeatId = 'guest:aaaaaaaaaaaaaaaa'
  claude.tabId = 'tab-9'
  registry.seatJoined('guest:aaaaaaaaaaaaaaaa')
  assert.equal(registry.tabClosed('tab-404'), null)
  const closed = registry.tabClosed('tab-9')!
  assert.equal(closed.wasLive, true)
  assert.equal(claude.tabId, null)
  assert.equal(claude.lifecycle, 'left')
  assert.equal(claude.error, 'Its tab was closed.')
  assert.equal(registry.view(group).seats[0]!.tabId, null, 'no Peek for a tab that is gone')
  // A seat that had already failed only loses its tab.
  const codex = group.seats.get('codex')!
  codex.tabId = 'tab-10'
  registry.failSeat(codex, codex.generation, 'It did not join in time.')
  assert.equal(registry.tabClosed('tab-10')!.wasLive, false)
  assert.equal(codex.error, 'It did not join in time.')
  assert.equal(registry.replace(group.id, 'codex').next.replacement, true)
})

test('dismissing a seat takes it out of the run; ending a run stops what is left and is idempotent', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry, 'K7QF', 'p1', ['claude', 'codex', 'antigravity'])
  group.stage = 'starting'
  const removed = registry.dismiss(group.id, 'codex')
  assert.equal(removed.lifecycle, 'stopped')
  assert.deepEqual([...group.seats.keys()], ['claude', 'antigravity'])
  assert.throws(() => registry.dismiss(group.id, 'codex'), /not in this run/)
  group.seats.get('claude')!.guestSeatId = 'guest:aaaaaaaaaaaaaaaa'
  registry.seatJoined('guest:aaaaaaaaaaaaaaaa')
  assert.equal(registry.activeSeatCount(), 2)
  const seats = registry.end(group.id, 'closed')
  assert.deepEqual(seats.map((seat) => seat.lifecycle), ['stopped', 'stopped'])
  assert.equal(group.outcome, 'closed')
  assert.equal(registry.activeSeatCount(), 0)
  assert.deepEqual(registry.end(group.id, 'stopped', 'again'), [], 'ending twice hands nothing out again')
  assert.equal(group.outcome, 'closed')
  assert.throws(() => registry.replace(group.id, 'claude'), /over/)
  registry.forgetEnded(group.id)
  assert.equal(registry.group(group.id), null)
})

test('dismissing the last remaining seat ends the meeting reviewer group immediately and frees its slots', () => {
  const registry = new MeetingReviewerRegistry()
  const single = run(registry, 'K7QF', 'p1', ['claude'])
  assert.equal(single.stage, 'consent')
  const removed = registry.dismiss(single.id, 'claude')
  assert.equal(removed.lifecycle, 'stopped')
  assert.equal(single.stage, 'ended')
  assert.equal(single.outcome, 'stopped')
  assert.match(single.notice ?? '', /All hidden reviewers were dismissed/)
  assert.equal(registry.activeSeatCount(), 0, '0-seat ended group holds no slots')
  assert.equal(registry.forMeeting('K7QF'), null, 'meeting has no active hidden-reviewer group')
  assert.equal(registry.view(single).stage, 'ended')
})

test('the sweep leaves the folder of a live seat alone and takes it once the run is over', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  group.seats.get('claude')!.launchId = '11111111-1111-4111-8111-111111111111'
  assert.equal(registry.holdsLaunch('11111111-1111-4111-8111-111111111111'), true)
  assert.equal(registry.holdsLaunch('22222222-2222-4222-8222-222222222222'), false)
  registry.end(group.id, 'stopped')
  assert.equal(registry.holdsLaunch('11111111-1111-4111-8111-111111111111'), false)
})

test('the bar and meeting_status show the seats of a meeting run', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  assert.equal(registry.statusText('ZZZZ'), '')
  assert.match(registry.statusText('K7QF'), /waiting for the person to allow them/)
  group.stage = 'starting'
  group.commit = 'a'.repeat(40)
  const claude = group.seats.get('claude')!
  claude.guestSeatId = 'guest:aaaaaaaaaaaaaaaa'
  claude.tabId = 'tab-9'
  registry.seatJoined('guest:aaaaaaaaaaaaaaaa')
  registry.failSeat(group.seats.get('codex')!, group.seats.get('codex')!.generation, 'It did not join the meeting within 4 minute(s).')
  const view = registry.view(group)
  assert.equal(view.meetingId, 'K7QF')
  assert.equal(view.prLabel, 'Meeting K7QF')
  assert.equal(view.head, 'a'.repeat(40))
  assert.equal(view.stage, 'starting')
  assert.deepEqual(view.seats.map((seat) => [seat.cli, seat.verdict, seat.needsAttention, seat.tabId]), [['claude', 'reviewing', false, 'tab-9'], ['codex', 'failed', true, null]])
  const status = registry.statusText('K7QF')
  assert.match(status, /round 1 opens when each has joined or failed/)
  assert.match(status, /- Claude Code: in the meeting/)
  assert.match(status, /- Codex CLI: failed \(It did not join the meeting within 4 minute\(s\)\.\)/)
  // A run the person has not answered yet shows as starting in the bar.
  assert.equal(registry.view(run(registry, 'M2MM', 'p2')).stage, 'starting')
})

test('what a hidden reviewer is told holds its credential, the rules, and what its folder is', () => {
  const token = 'f'.repeat(64)
  const pinned = meetingReviewerBrief({ name: 'Claude Code', meetingId: 'K7QF', token, checkout: 'C:\\r\\checkout', commit: 'a'.repeat(40), serverName: 'copilot-meeting' })
  assert.match(pinned, new RegExp(`invitation: "${token}"`))
  assert.match(pinned, /`meeting_join` tool of the `copilot-meeting` MCP server/)
  assert.match(pinned, /until it says the meeting is closed/)
  assert.match(pinned, /detached checkout of the host's project at commit a{40}/)
  assert.match(pinned, /uncommitted changes are not in it/)
  assert.match(pinned, /Review only: do not edit, create or delete files/)
  const planOnly = meetingReviewerBrief({ name: 'Codex CLI', meetingId: 'K7QF', token, checkout: 'C:\\r\\checkout', commit: null, serverName: 'copilot-meeting' })
  assert.match(planOnly, /There is no checkout of a project for this meeting/)
  assert.doesNotMatch(planOnly, /detached checkout/)
  // The command line names the file only: the credential is not on it.
  const line = meetingReviewerPromptLine('K7QF', 'C:\\r\\helper\\meeting-reviewer.md')
  assert.doesNotMatch(line, /f{64}/)
  assert.match(line, /meeting-reviewer\.md/)
})

test('a posts-only review labels the material without assigning a project path', () => {
  const registry = new MeetingReviewerRegistry()
  const options = { reviewers: resolvedReviewers(['copilot']), allowAll: false, projectPath: '' }
  const group = registry.create({ ...options, meetingId: 'K7QF', hostTabId: 'tab', profileId: 'p1' })
  assert.equal(group.projectPath, '')
  assert.equal(registry.view(group).repository, 'Meeting posts and patches')
  const detail = meetingReviewerConsentDetail({ ...options, allowAllFlags: {}, commit: null, hasChanges: false })
  assert.match(detail, /empty folder without a project checkout/)
  assert.doesNotMatch(detail, /check out in ,/)
})

test('the consent names the reviewers, what they are given, where it goes, and what full access means', () => {
  const flags = { claude: '--dangerously-skip-permissions', codex: '--dangerously-bypass-approvals-and-sandbox' }
  const on = meetingReviewerConsentDetail({ reviewers: resolvedReviewers(['claude', 'codex']), allowAll: true, allowAllFlags: flags, commit: 'abcdef0123456789'.padEnd(40, '0'), projectPath: 'D:\\api', hasChanges: true })
  assert.match(on, /Reviewers: Claude Code, Codex CLI\./)
  assert.match(on, /detached checkout of D:\\api at commit abcdef012345/)
  assert.match(on, /the attached changes/)
  assert.match(on, /including changes the host attaches later in this meeting/)
  assert.match(on, /Claude Code, Codex CLI send what they read to their own providers/)
  assert.match(on, /Claude Code \(--dangerously-skip-permissions\), Codex CLI \(--dangerously-bypass-approvals-and-sandbox\) run without permission prompts/)
  assert.match(on, /nothing prevents them from reading or changing files anywhere your account can/)
  assert.match(on, /not a sandbox/)
  const off = meetingReviewerConsentDetail({ reviewers: resolvedReviewers(['copilot']), allowAll: false, allowAllFlags: {}, commit: null, projectPath: 'D:\\notes', hasChanges: false })
  assert.match(off, /no Git commit to check out in D:\\notes/)
  assert.match(off, /start in an empty folder/)
  assert.doesNotMatch(off, /their own providers/)
  assert.match(off, /Copilot CLI sends what it reads to the model provider this workspace's Copilot sessions use, including a custom provider/, 'a host that is not Copilot has not sent it there yet')
  assert.doesNotMatch(on, /Copilot sessions use/)
  assert.doesNotMatch(off, /the attached changes/)
  assert.match(off, /is off: each reviewer uses its workspace permission settings/)
})

test('a seat the desktop joins by its tab is marked joined only while this launch is still starting', () => {
  const registry = new MeetingReviewerRegistry()
  const group = run(registry)
  group.stage = 'active'
  const seat = group.seats.get('claude')!
  assert.equal(registry.markJoined(seat, 'another-launch'), false, 'a join of an earlier launch does not touch this one')
  assert.equal(seat.lifecycle, 'starting')
  assert.equal(registry.markJoined(seat, seat.generation), true)
  assert.equal(seat.lifecycle, 'joined')
  assert.equal(seat.error, null)
  assert.equal(registry.markJoined(seat, seat.generation), false, 'only a starting seat joins')
  const codex = group.seats.get('codex')!
  registry.failSeat(codex, codex.generation, 'It did not join in time.')
  assert.equal(registry.markJoined(codex, codex.generation), false, 'a late join does not revive a seat that failed')
  assert.equal(codex.lifecycle, 'failed')
  assert.equal(codex.error, 'It did not join in time.')
})

test('a message that was typed and never recorded stalls a seat like one that cannot be typed', () => {
  assert.equal(meetingSeatStallReason({ waiting: false, lost: false, blockReason: null }), null)
  assert.equal(meetingSeatStallReason({ waiting: false, lost: false, blockReason: 'It is still working on another turn.' }), null, 'a seat at work on a message it took is not stalled')
  assert.equal(meetingSeatStallReason({ waiting: true, lost: false, blockReason: 'Its prompt box may hold text.' }), 'Its prompt box may hold text.')
  assert.equal(meetingSeatStallReason({ waiting: true, lost: false, blockReason: null }), 'It did not take the message.')
  assert.match(meetingSeatStallReason({ waiting: false, lost: true, blockReason: null })!, /typed into it, and its session never recorded it/)
  assert.equal(meetingSeatStallReason({ waiting: true, lost: true, blockReason: 'It is waiting for an approval.' }), 'It is waiting for an approval.')
})

test('a run stamps when it ended, and only ended runs of a forgotten meeting are dropped', () => {
  let now = 100
  const registry = new MeetingReviewerRegistry(() => now)
  const ended = run(registry, 'AAAA')
  assert.equal(registry.view(ended).endedAt, null)
  registry.end(ended.id, 'closed')
  assert.equal(ended.endedAt, 100)
  now = 200
  registry.end(ended.id, 'stopped')
  assert.equal(ended.endedAt, 100, 'ending again keeps the first moment')
  assert.equal(registry.view(ended).endedAt, 100)

  const dismissed = run(registry, 'BBBB')
  for (const seatId of [...dismissed.seats.keys()]) registry.dismiss(dismissed.id, seatId)
  assert.equal(dismissed.stage, 'ended')
  assert.equal(dismissed.endedAt, 200, 'dismissing the last seat ends the run and stamps it')

  const live = run(registry, 'CCCC')
  // None of the three meetings is held by the hub any more: only the ended runs go; the live one keeps its tabs.
  const forgotten = registry.forgetEndedWithoutMeeting(() => false)
  assert.deepEqual(forgotten.sort(), [ended.id, dismissed.id].sort())
  assert.equal(registry.group(live.id), live)
  // A run whose meeting the hub still holds is kept.
  registry.end(live.id, 'closed')
  assert.deepEqual(registry.forgetEndedWithoutMeeting((meetingId) => meetingId === 'CCCC'), [])
  assert.equal(registry.group(live.id), live)
})
