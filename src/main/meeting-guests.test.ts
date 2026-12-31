import assert from 'node:assert/strict'
import { repository } from './test/meeting-repository.js'
import { folderChanges } from './meeting-folder-changes.js'
import { MeetingReviewerRegistry } from './meeting-reviewers.js'
import { createHash } from 'node:crypto'
import { driveLinuxReviewer, LinuxReview, askLocalSharing, checkLocalAttachment, localReviewNeedsTools, matchesLocalRevision, selectionKey } from './wsl-local-review.js'
import { execFile } from 'node:child_process'
import { realpath, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CO_WORK_GRACE_MS, MEETING_TURN_RETRY_MS, MeetingHub, type MeetingDelivery, type MeetingTimers } from './meeting.js'
import {
  GUEST_ENDPOINT_FILE, GUEST_HELPER, GUEST_HELPER_SH, GUEST_PAGE_CHARS, GUEST_UNUSED_SEAT_MS, GuestMailbox, MANAGED_SEAT_RESTARTED, guestHelperCommand,
  guestDeliveryText, guestHostInvitation, guestInvitation, guestMessage, guestReplyPath, handleGuestRequest, materialPage, NATIVE_HOST_COMMANDS, type GuestChannel, type GuestDeps, type GuestSeat,
} from './meeting-guests.js'
import { NATIVE_HOST_ENDED, NativeLocalHosts, type NativeHostOwner } from './native-local-host.js'
import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { MeetingControlServer } from './meeting-session.js'
import { postMessage, roundPaths, voteMessage } from './meeting-messages.js'
import { LinuxSessionRelay } from './wsl-linux-meeting.js'
import { promisify } from 'node:util'
import { WslMeeting } from './wsl-meeting.js'
import { WslInvitation } from './wsl-meeting-invitation.js'
import { wslCliInvitationPrompt } from './wsl-protocol.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import { linuxReviewPrompt } from './wsl-review-command.js'

const MEETINGS = join('C:', 'meetings')
const GUESTS = join('C:', 'guests')
const HOST_SESSION = '11111111-1111-4111-8111-111111111111'

function clock(): MeetingTimers & { advance(ms: number): void } {
  let now = 1_000
  let timers: Array<{ at: number; callback: () => void; live: boolean }> = []
  return {
    now: () => now,
    set: (callback, ms) => {
      const timer = { at: now + ms, callback, live: true }
      timers.push(timer)
      return () => { timer.live = false }
    },
    advance(ms) {
      now += ms
      const due = timers.filter((timer) => timer.live && timer.at <= now)
      timers = timers.filter((timer) => !due.includes(timer))
      for (const timer of due) { timer.live = false; timer.callback() }
    },
  }
}

const delivery = (round: number, text = `message ${round}`, kind: MeetingDelivery['kind'] = 'post'): MeetingDelivery => ({ meetingId: 'K7QF', round, kind, text })

test('Linux follow-up posts include peer replies without discussion, even for a replacement seat', async () => {
  for (const replacement of [false, true]) {
    const mailbox = new GuestMailbox(clock())
    const { seat } = mailbox.invite('K7QF', 'Linux', null, { managed: true, granted: true, wsl: true })
    if (!replacement) mailbox.enqueue(seat.id, delivery(1))
    mailbox.enqueue(seat.id, { ...delivery(2), deferral: true })
    mailbox.enqueue(seat.id, { ...delivery(3), deferral: true })
    mailbox.enqueue(seat.id, { ...delivery(4, 'Close', 'vote'), deferral: true })
    const controller = new AbortController()
    const deps: GuestDeps = {
      ...meeting().deps,
      material: async (_id, name, round) => name === 'replies' ? 'Peer objection ' + round : name === 'post' ? 'Check'
        : name === 'transcript' ? 'Topic: limits\nOriginal plan'
        : name === 'changes' ? ({ 1: '+first patch', 3: '+updated' } as Record<number, string>)[round] ?? null : null,
      turnCompleted: (_seat, item) => { if (item.kind === 'vote') controller.abort() },
    }
    const original = 'a'.repeat(40)
    let live = replacement ? 'b'.repeat(40) : original
    const review = { code: { identity: 'repo', head: original }, validate: async () => live === original ? undefined : live }
    await driveLinuxReviewer(mailbox, deps, seat, review, controller.signal, () => true, async turn => {
      assert.equal(turn.hostHead, turn.round === 1 ? undefined : turn.round === 4 ? 'c'.repeat(40) : 'b'.repeat(40))
      if (turn.round === 1) live = 'b'.repeat(40)
      if (turn.round === 3) live = 'c'.repeat(40)
      assert.equal(turn.replies, turn.round === 1 ? '' : 'Peer objection ' + (turn.round - 1))
      assert.equal(!!turn.deferral, turn.round > 1)
      assert.equal(turn.transcript, 'Topic: limits\nOriginal plan')
      assert.equal(turn.changesRound, turn.round < 3 ? 1 : 3)
      assert.equal(turn.changes, turn.round < 3 ? '+first patch' : '+updated')
      assert.deepEqual(turn.earlierPatches, turn.round < 3 ? [] : [{ round: 1, patch: '+first patch' }])
      return 'My own response'
    })
  }
})

test('Linux reviewers get the time for each delivery outside the review material', async () => {
  const mailbox = new GuestMailbox(clock())
  const { seat } = mailbox.invite('K7QF', 'Linux', null, { managed: true, granted: true, wsl: true })
  mailbox.enqueue(seat.id, { ...delivery(1), roundTimeoutMinutes: 20 })
  mailbox.enqueue(seat.id, { ...delivery(1, 'Discuss', 'discussion'), roundTimeoutMinutes: 30 })
  mailbox.enqueue(seat.id, { ...delivery(2, 'Close', 'vote'), roundTimeoutMinutes: 5 })
  const controller = new AbortController()
  const minutes: (number | undefined)[] = []
  const deps: GuestDeps = { ...meeting().deps, material: async () => 'post',
    turnCompleted: (_seat, item) => { if (item.kind === 'vote') controller.abort() } }
  await driveLinuxReviewer(mailbox, deps, seat, { code: null, validate: async () => {} }, controller.signal, () => true, async (turn, budget) => {
    minutes.push(budget)
    assert.ok(!('roundTimeoutMinutes' in turn))
    return 'OK'
  })
  assert.deepEqual(minutes, [20, 30, 5])
})

test('Linux chat uses recent questions and answers, discusses peer replies, and never reads patch material', async () => {
  const mailbox = new GuestMailbox(clock())
  const { seat } = mailbox.invite('K7QF', 'Linux', null, { managed: true, wsl: true, granted: false })
  mailbox.enqueue(seat.id, delivery(2))
  mailbox.enqueue(seat.id, delivery(2, 'Discuss', 'discussion'))
  const controller = new AbortController()
  const head = 'b'.repeat(40)
  const deps: GuestDeps = {
    ...meeting().deps,
    material: async (_id, name) => name === 'post' ? 'Current question' : name === 'replies' ? 'Peers' : assert.fail(name),
    turnCompleted: (_seat, item) => { if (item.kind === 'discussion') controller.abort() },
  }
  const kinds: string[] = []
  await driveLinuxReviewer(mailbox, deps, seat, {
    code: { identity: 'repo', head: 'a'.repeat(40) },
    validate: async () => head,
    chatHistory: () => ({ id: 'K7QF', ownerTabId: 'tab-1', round: 2, stage: 'answering',
      messages: [
        { id: 1, kind: 'question', author: 'You', text: 'old question ' + 'a'.repeat(55_000) },
        { id: 2, kind: 'answer', author: 'Linux', text: 'Earlier answer' },
        { id: 3, kind: 'question', author: 'You', text: 'Current question' },
      ], earlierMessages: false, closeReason: null }),
  }, controller.signal, () => true, async turn => {
    kinds.push(turn.kind)
    assert.equal(turn.mode, 'chat')
    assert.equal(turn.hostHead, head)
    assert.equal(turn.post, 'Current question')
    assert.match(turn.transcript!, /^Earlier messages omitted\.[\s\S]*Earlier answer[\s\S]*Current question/)
    assert.doesNotMatch(turn.transcript!, /old question/)
    assert.equal(turn.changes, '')
    assert.equal(turn.earlierPatches, undefined)
    assert.equal(turn.replies, turn.kind === 'post' ? '' : 'Peers')
    assert.equal(turn.ownReview, turn.kind === 'post' ? undefined : 'Initial answer')
    return 'Initial answer'
  })
  assert.deepEqual(kinds, ['post', 'discussion'])
})

test('Linux discussion prompts identify the individual review in shared replies', async () => {
  const mailbox = new GuestMailbox(clock())
  const answers = ['B violates the minimum', 'B is valid']
  const shared = answers.join('\n')
  const prompts = await Promise.all(answers.map(async (answer, index) => {
    const { seat } = mailbox.invite('K7QF', 'Linux ' + index, null, { managed: true, granted: true, wsl: true })
    mailbox.enqueue(seat.id, delivery(1))
    mailbox.enqueue(seat.id, delivery(1, 'Discuss', 'discussion'))
    const controller = new AbortController()
    let prompt = ''
    await driveLinuxReviewer(mailbox, {
      ...meeting().deps,
      material: async (_id, name) => name === 'replies' ? shared : name === 'changes' ? null : 'Check retention',
      turnCompleted: (_seat, item) => { if (item.kind === 'discussion') controller.abort() },
    }, seat, { code: null, validate: async () => {} }, controller.signal, () => true, async turn => {
      if (turn.kind === 'post') return answer
      prompt = linuxReviewPrompt(turn, 'END-test')
      return 'Discussed'
    })
    return JSON.parse(prompt.split('\n').at(-2)!)
  }))
  assert.deepEqual(prompts.map(turn => turn.ownReview), answers)
  assert.deepEqual(prompts.map(turn => turn.replies), [shared, shared])
})

test('a seat gets one message at a time, and the same one again until it answers', () => {
  const mailbox = new GuestMailbox(clock())
  const { seat } = mailbox.invite('K7QF', 'Claude Code', 'security reviewer')
  assert.match(seat.id, /^guest:[0-9a-f]{16}$/)
  assert.equal(mailbox.take(seat.id), null)
  mailbox.enqueue(seat.id, delivery(1))
  mailbox.enqueue(seat.id, delivery(2))
  assert.equal(mailbox.take(seat.id)?.round, 1)
  assert.equal(mailbox.take(seat.id)?.round, 1, 'a guest whose call timed out is handed the same message')
  mailbox.cancel('K7QF', seat.id)
  assert.equal(mailbox.take(seat.id)?.round, 1, 'cancel drops what was not handed out, never the message being answered')
  assert.equal(mailbox.answer(seat.id)?.round, 1)
  assert.equal(mailbox.take(seat.id), null, 'round 2 was cancelled')
  assert.equal(mailbox.answer(seat.id), null)
})

test('tokens are kept only as hashes; a seat is found by its own token and no other', () => {
  const mailbox = new GuestMailbox(clock())
  const a = mailbox.invite('K7QF', 'Claude Code', null)
  const b = mailbox.invite('K7QF', 'Codex', null)
  assert.match(a.token, /^[0-9a-f]{64}$/)
  assert.equal(mailbox.seatOf(a.token)?.id, a.seat.id)
  assert.equal(mailbox.seatOf(b.token)?.id, b.seat.id)
  assert.equal(mailbox.seatOf('f'.repeat(64)), null)
  assert.equal(mailbox.seatOf(`${a.token} `), null)
  const saved = mailbox.serialize()
  assert.ok(!saved.includes(a.token) && !saved.includes(b.token), 'no token on disk')
  const restored = new GuestMailbox(clock())
  restored.restore(JSON.parse(saved))
  assert.equal(restored.seatOf(a.token)?.name, 'Claude Code', 'a restored seat still knows its token')
})

test('waiting ends when a message arrives, the seat closes, the time is up, or the desktop quits', async () => {
  const timers = clock()
  const mailbox = new GuestMailbox(timers)
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  const arrived = mailbox.wait(seat.id, 100_000)
  mailbox.enqueue(seat.id, delivery(1))
  assert.equal(await arrived, true)
  assert.equal(mailbox.take(seat.id)?.round, 1)
  mailbox.answer(seat.id)

  const timedOut = mailbox.wait(seat.id, 100_000)
  timers.advance(100_000)
  assert.equal(await timedOut, false)

  const quitting = mailbox.wait(seat.id, 100_000)
  mailbox.release()
  assert.equal(await quitting, false)

  const closing = mailbox.wait(seat.id, 100_000)
  mailbox.close(seat.id, 'The person removed you from the meeting.')
  assert.equal(await closing, true)
  assert.equal(mailbox.seat(seat.id)?.closed, 'The person removed you from the meeting.')
  mailbox.enqueue(seat.id, delivery(2))
  assert.equal(mailbox.take(seat.id), null, 'a closed seat gets nothing more')
})

test('an unused invitation expires, and a closed seat is forgotten an hour later', () => {
  const timers = clock()
  const mailbox = new GuestMailbox(timers)
  const unused = mailbox.invite('K7QF', 'Claude Code', null)
  const used = mailbox.invite('K7QF', 'Codex', null)
  mailbox.joined(used.seat)
  timers.advance(GUEST_UNUSED_SEAT_MS + 1)
  assert.deepEqual(mailbox.sweep(), [])
  assert.match(mailbox.seat(unused.seat.id)?.closed ?? '', /expired/)
  assert.equal(mailbox.seat(used.seat.id)?.closed, null, 'a guest that joined does not expire')
  assert.deepEqual(mailbox.views().map((view) => view.name), ['Codex'])
  timers.advance(60 * 60_000 + 1)
  assert.deepEqual(mailbox.sweep().map((seat) => seat.id), [unused.seat.id])
  assert.equal(mailbox.seatOf(unused.token), null)
})

test('names and roles are one line, without quotes or brackets', () => {
  const mailbox = new GuestMailbox(clock())
  const { seat } = mailbox.invite('K7QF', '  Claude "Code"\n[desktop]  ', 'security <reviewer>')
  assert.equal(seat.name, 'Claude Code desktop')
  assert.equal(seat.role, 'security reviewer')
  assert.equal(mailbox.invite('K7QF', '   ', null).seat.name, 'Outside agent')
})

test('a guest message names show commands instead of meeting files, only in the desktop\'s header', () => {
  const folder = join(MEETINGS, 'K7QF')
  const round2 = roundPaths(folder, 2)
  const text = [
    '[meeting K7QF · round 2 · from the desktop]',
    `The host's uncommitted changes for this round: ${round2.changes}`,
    `What the reviewers said in round 1: ${roundPaths(folder, 1).replies}`,
    `You joined while the meeting was under way; earlier rounds are in ${round2.transcript}.`,
    `The host's post for round 2 is below (also in ${round2.post}).`,
    '-----',
    `A post that mentions ${round2.post} itself.`,
  ].join('\n')
  const seatId = 'guest:0123456789abcdef'
  const replyPath = guestReplyPath(GUESTS, seatId, delivery(2))
  assert.equal(replyPath, join(GUESTS, '0123456789abcdef', 'reply-2-post.md'))
  const message = guestMessage(text, folder, 2, { via: 'helper', path: replyPath })
  assert.match(message, /changes for this round: the output of: show -Name changes -Round 2$/m)
  assert.match(message, /round 1: the output of: show -Name replies -Round 1$/m)
  assert.match(message, /earlier rounds are in the output of: show -Name transcript\.$/m)
  assert.ok(message.includes(`A post that mentions ${round2.post} itself.`), 'model-written material is never rewritten')
  assert.ok(!message.split('\n-----\n')[0]!.includes(folder), 'no meeting path left in the header')
  assert.ok(message.endsWith(`To answer, write your whole reply to ${replyPath} and run the reply command from your invitation with -File "${replyPath}".`))
})

test('a guest gets the same evidence rule as a desktop reviewer, for reviews and votes', () => {
  const folder = join(MEETINGS, 'K7QF')
  const host = { title: 'host', folder: null }
  const post = postMessage({ id: 'K7QF', round: 1, topic: 'plan', host, post: 'plan', folder, hasChanges: false, previousReplies: false, joinedLate: false })
  const vote = voteMessage({ id: 'K7QF', round: 2, host, summary: '- lock around logout', folder, joinedLate: false })
  assert.match(guestMessage(post, folder, 1, { via: 'mcp' }), /For each finding, say what supports it/)
  assert.match(guestMessage(vote, folder, 2, { via: 'mcp' }), /After OBJECT, name each open item and what supports it/)
})

test('the invitation tells the agent how to poll, read and reply, with its token and the helper', () => {
  const helper = guestHelperCommand('C:\\data\\meeting-guest\\meeting-guest.ps1', true)
  assert.equal(helper, 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\data\\meeting-guest\\meeting-guest.ps1"')
  assert.equal(guestHelperCommand('/data/meeting-guest/meeting-guest.sh', false), 'sh "/data/meeting-guest/meeting-guest.sh"')
  const text = guestInvitation({ meetingId: 'K7QF', role: 'security "reviewer"', token: 'a'.repeat(64), helper })
  assert.match(text, /review meeting K7QF in Copilot CLI Desktop as security reviewer\./)
  assert.ok(text.includes(`1. Run: ${helper} next -Token ${'a'.repeat(64)}`))
  assert.ok(text.includes(`${helper} reply -File "<that file>" -Token ${'a'.repeat(64)}`))
  assert.match(text, /Review only: do not edit files/)
  assert.match(text, /Do not end your turn until the meeting is closed/)
})

test('a short invitation, for an agent that has the meeting tools, names only them and keeps the rules', () => {
  const token = 'b'.repeat(64)
  const helper = guestHelperCommand('C:\\data\\meeting-guest\\meeting-guest.ps1', true)
  const full = guestInvitation({ meetingId: 'K7QF', role: 'security reviewer', token, helper, tools: true })
  const short = guestInvitation({ meetingId: 'K7QF', role: 'security reviewer', token, helper, tools: true, toolsOnly: true })
  assert.match(short, /^Review meeting K7QF in Copilot CLI Desktop as security reviewer with the copilot-meeting tools: call meeting_join with invitation "b{64}"/)
  assert.match(short, /meeting_next.*meeting_show.*meeting_reply/)
  assert.match(short, /Review only: do not edit files/)
  assert.match(short, /Do not end your turn until the meeting is closed/)
  assert.ok(!short.includes('meeting-guest.ps1') && !short.includes('-Token'), 'no helper in it')
  assert.ok(short.length * 3 < full.length, `a third of the full one or less (${short.length} of ${full.length})`)
  assert.equal(guestInvitation({ meetingId: 'K7QF', role: null, token, helper, tools: false, toolsOnly: true }), guestInvitation({ meetingId: 'K7QF', role: null, token, helper }),
    'without the tools served, the full invitation: the helper is all the agent has')

  const host = guestHostInvitation({ token, helper, tools: true, toolsOnly: true, folder: 'D:\\api' })
  assert.match(host, /^Host a review meeting in Copilot CLI Desktop with the copilot-meeting tools: call meeting_start with invitation "b{64}"/)
  assert.match(host, /changes: true attaches your uncommitted changes in D:\\api/)
  assert.match(host, /meeting_round.*meeting_propose_close.*meeting_end/s)
  assert.ok(!host.includes('meeting-guest.ps1') && host.length * 2 < guestHostInvitation({ token, helper, tools: true, folder: 'D:\\api' }).length)
  assert.ok(!guestHostInvitation({ token, helper, tools: true, toolsOnly: true, folder: null }).includes('changes: true'), 'no folder, no changes')
})

test('co-work invitations distinguish the work scope for tool and helper attendees', () => {
  for (const toolsOnly of [true, false]) {
    const invitation = guestInvitation({
      meetingId: 'K7QF', role: 'fixtures', token: 'b'.repeat(64), helper: 'meeting-guest', tools: true, toolsOnly, coWork: true,
    })
    assert.match(invitation, /co-work meeting K7QF/)
    assert.match(invitation, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
    assert.match(invitation, /your person must authorize edits/i)
    assert.match(invitation, /stop polling and retain any handoff/)
    assert.doesNotMatch(invitation, /review only/i)
    if (!toolsOnly) assert.match(invitation, /meeting-guest reply -File/)
  }
  const reviewInvitation = guestInvitation({
    meetingId: 'K7QF', role: 'fixtures', token: 'b'.repeat(64), helper: 'meeting-guest', tools: true, toolsOnly: true, coWork: false,
  })
  assert.doesNotMatch(reviewInvitation, /Make changes only in your own workspace/)
})

/** The patch a host seat's folder gives, in these tests. */
const FOLDER_PATCH = 'diff --git a/login.cfg b/login.cfg\n--- a/login.cfg\n+++ b/login.cfg\n-retry = 1\n+retry = 3\n'

/** The host's part of `GuestDeps`, wired to a hub as main wires it. */
function hostDeps(hub: () => MeetingHub): Pick<GuestDeps, 'start' | 'post' | 'end' | 'status' | 'waitingOn' | 'changes' | 'checkFolder'> {
  return {
    start: (seat, topic, post, changes, coWork = false) => {
      try { return { meetingId: hub().start({ tabId: seat.id, title: `${seat.name} (guest)`, folder: seat.folder }, { topic, post, changes, coWork }).id } }
      catch (error) { return { error: (error as Error).message } }
    },
    post: (seat, kind, text, changes, verifiedVote) => {
      try { return { ok: true, message: hub().post(seat.id, kind, text, changes, verifiedVote) } } catch (error) { return { ok: false, message: (error as Error).message } }
    },
    end: (seat) => { hub().end(seat.id); return { ok: true, message: 'The meeting is closed.' } },
    status: (seat) => `status of ${seat.meetingId}`,
    waitingOn: () => null,
    changes: async () => FOLDER_PATCH,
    checkFolder: async () => null,
  }
}

/** For tests whose guests never host. */
const NO_HOST: Pick<GuestDeps, 'start' | 'post' | 'end' | 'status' | 'waitingOn' | 'changes' | 'checkFolder'> = {
  start: () => ({ error: 'not here' }), post: () => ({ ok: false, message: 'not here' }), end: () => ({ ok: false, message: 'not here' }),
  status: () => '', waitingOn: () => null, changes: async () => '', checkFolder: async () => null,
}

/** A hub with a host, and a mailbox whose guests take part through `handleGuestRequest`, wired as main wires them. */
function meeting(maxRounds = 6): {
  deps: GuestDeps
  hub: MeetingHub; mailbox: GuestMailbox; timers: ReturnType<typeof clock>; files: Map<string, string>; toHost: MeetingDelivery[]
  call(seat: GuestSeat, command: Parameters<typeof handleGuestRequest>[3], fields?: Record<string, unknown>, via?: GuestChannel): Promise<string>
} {
  const timers = clock()
  const files = new Map<string, string>()
  const toHost: MeetingDelivery[] = []
  let mailbox!: GuestMailbox
  const hub = new MeetingHub(() => MEETINGS, {
    deliver: (tabId, item) => {
      if (tabId === 'tab-host') { if (item.kind !== 'add-dir') toHost.push(item); return }
      if (item.kind === 'add-dir') return
      mailbox.enqueue(tabId, item)
    },
    cancel: (meetingId, tabId) => mailbox.cancel(meetingId, tabId),
    write: (_meetingId, path, text) => files.set(path, text),
    changed: () => mailbox?.closeEnded((id) => hub.isOpen(id)),
    notify: () => {},
    sessionIdOf: (tabId) => tabId === 'tab-host' ? HOST_SESSION : tabId,
    undelivered: (tabId, _meetingId, item) => tabId !== 'tab-host' && item !== undefined && mailbox.given(tabId)?.id !== item.id,
    canNudgePending: (tabId) => tabId !== 'tab-host',
  }, () => ({ maxRounds, roundTimeoutMinutes: 10 }), timers, () => 'K7QF')
  mailbox = new GuestMailbox(timers, () => {}, (seat, item) => guestDeliveryText(seat, item, hub.folderOf(item.meetingId), GUESTS), (seatId, item) => !hub.awaits(seatId, item))
  const deps: GuestDeps = {
    ready: () => true,
    isOpen: (id) => hub.isOpen(id),
    coWorkHandoffRound: (id, seatId) => hub.coWorkHandoffRound(id, seatId),
    join: (seat) => { try { hub.join({ tabId: seat.id, title: `${seat.name} (guest)`, folder: null }, seat.meetingId, { role: seat.role }); return null } catch (error) { return (error as Error).message } },
    leave: (seat) => hub.leave(seat.id),
    turnCompleted: (seat, item, reply) => hub.turnCompleted(seat.id, item, reply),
    material: async (id, name, round) => {
      const paths = roundPaths(hub.folderOf(id)!, round)
      return files.get(name === 'transcript' ? paths.transcript : paths[name]) ?? null
    },
    ...hostDeps(() => hub),
  }
  return {
    hub, mailbox, timers, files, toHost, deps,
    call: async (seat, command, fields = {}, via = 'helper') => {
      // A next with nothing to hand out waits on the fake clock: move it on by the wait, and only then.
      let settled = false
      const answer = handleGuestRequest(mailbox, deps, seat, command, fields, undefined, via).finally(() => { settled = true })
      for (let tick = 0; tick < 20 && !settled; tick++) await Promise.resolve()
      if (!settled) timers.advance(Number(fields.wait ?? 100) * 1000)
      const result = await answer
      return result.ok ? result.message : `ERROR ${result.message}`
    },
  }
}

for (const state of ['failed', 'left', 'starting'] as const) test(`the host sees a missing reviewer (${state}) on both an empty poll and a partial digest`, async () => {
  const { mailbox, deps, hub, call } = meeting()
  const { seat: host } = mailbox.invite('K7QF', 'Host', null, { kind: 'host', wsl: true })
  hub.start({ tabId: host.id, title: host.name, folder: null }, { topic: 'Review', post: 'Review', changes: null })
  mailbox.started(host, 'K7QF')
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: 'K7QF', hostTabId: 'wsl', projectPath: '/', profileId: 'linux', allowAll: false,
    reviewers: [{ cli: 'codex', id: 'one', label: 'Missing', name: 'Missing', config: {} },
      { cli: 'codex', id: 'two', label: 'Remaining', name: 'Remaining', config: {} }] })
  const missing = group.seats.get('one')!
  const remaining = group.seats.get('two')!
  group.stage = 'active'
  assert.ok(registry.markJoined(remaining, remaining.generation))
  if (state === 'left') assert.ok(registry.markJoined(missing, missing.generation))
  assert.ok(registry.seatExited(missing, missing.generation, 'Linux reviewer timed out'))
  if (state === 'starting') registry.replace(group.id, missing.id, 'host')
  deps.reviewRound = () => ({ view: hub.views()[0]!, group })
  const { seat } = mailbox.invite('K7QF', 'Remaining', null)
  await call(seat, 'next')
  const warning = `Unavailable reviewers: Missing (${state})`
  const poll = await call(host, 'next', { wait: 1 })
  assert.ok(poll.startsWith('Nothing yet.') && poll.includes(warning + '. Check status'))
  const reply = 'Details\n-----\n```js\nconst x = 1'
  await call(seat, 'reply', { text: reply })
  const digest = await call(host, 'next', {}, 'mcp')
  const boundary = digest.indexOf('\n-----\n')
  assert.ok(boundary > 0)
  const header = digest.slice(0, boundary)
  assert.match(header, /1 of 1 reviewers replied/)
  assert.ok(header.includes(warning + '. Check meeting_status'))
  assert.ok(digest.slice(boundary).includes(reply))
  assert.doesNotMatch(digest.slice(boundary), /Unavailable reviewers:/)
})

test('verified WSL host and managed MCP reviewer need the full staged and unstaged snapshot each round', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const root = await realpath(repo.folder)
  const file = join(root, 'login.cfg')
  await writeFile(file, 'retry = -1\n')
  repo.git('add', 'login.cfg')
  await writeFile(file, 'retry = 1\n')
  await writeFile(join(repo.folder, 'new.txt'), 'line\n'.repeat(9000))
  await writeFile(join(repo.folder, 'private.txt'), 'unselected\n')
  const index = repo.git('ls-files', '--stage')
  const untracked = ['new.txt']
  const { snapshot, manifest } = repo.snapshot(untracked)
  const localReview = { snapshot, untracked }
  const { mailbox, deps, hub, call } = meeting()
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: 'K7QF', hostTabId: null, projectPath: repo.folder, profileId: 'test',
    allowAll: false, reviewers: [{ cli: 'codex', id: 'one', label: 'Codex', name: 'Codex', config: {} }] })
  group.commit = manifest.head
  deps.reviewRound = () => ({ view: hub.views()[0]!, group })
  const approved: string[] = []
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'WSL', tag: 'tab' }), {
    external: true,
    approve: async request => { approved.push(request.command); return true },
    reviewConsent: opening => ({ share: !!opening.localReview, current: () => true }),
    changes: (_, local) => folderChanges(root, { ...repo, exactRoot: true }, local),
    validateLocal: async (_, patch) => checkLocalAttachment(patch, manifest.head, selectionKey(localReview)),
    reviewers: async () => 'Reviewers starting.',
  })
  t.after(() => endpoint.close())
  const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
  const start = { command: 'start', prompt: { intent: 'confirm', offset: 0 }, topic: 'Review', text: 'Check',
    changes: false, coWork: false, reviewers: true, requireCode: true, localReview }
  for (const bad of [{ changes: true }, { reviewers: false }, { requireCode: false }, { coWork: true },
    { localReview: { ...localReview, unexpected: true } }, { prompt: { intent: 'deliver-pr', offset: 1 } }]) {
    assert.equal((await send({ ...start, ...bad })).ok, false)
  }
  assert.deepEqual(approved, [])
  assert.match((await send(start)).message, new RegExp(snapshot))
  assert.deepEqual(approved, ['start'])
  const host = mailbox.seatsOf('K7QF')[0]!
  const reviewer = mailbox.invite('K7QF', 'Codex', null, { managed: true, granted: true }).seat
  group.stage = 'starting'
  group.seats.get('one')!.guestSeatId = reviewer.id
  await call(reviewer, 'next', {}, 'mcp')
  assert.ok(registry.seatJoined(reviewer.id))
  group.stage = 'active'
  const show = { command: 'show', name: 'changes', offset: 0 }
  for (const round of [1, 2]) {
    const current = repo.snapshot(untracked)
    if (round === 2) {
      const post = { command: 'round', text: 'Review again', changes: false }
      assert.equal((await send(post)).ok, false)
      assert.equal((await send({ ...post, localReview })).ok, false)
      const result = await send({ ...post, localReview: { snapshot: current.snapshot, untracked } })
      assert.match(result.message, new RegExp(current.snapshot))
      await call(reviewer, 'next', {}, 'mcp')
    }
    const verify = { ...show, round, verifySnapshot: current.snapshot }
    assert.equal((await send(verify)).ok, false)
    let patch = ''
    for (let offset = 0; offset < 100000; offset += GUEST_PAGE_CHARS) {
      const page = { ...show, round, offset }
      const reply = await call(reviewer, 'show', page, 'mcp')
      // A plain helper reading in place of the live relay must leave a gap.
      const fromHost = round === 1 && offset === GUEST_PAGE_CHARS
        ? await call(host, 'show', page) : (await send(page)).message
      // The continuation instructions are channel-specific. The delivered bytes must match.
      assert.equal(fromHost.slice(0, fromHost.lastIndexOf('\n[')), reply.slice(0, reply.lastIndexOf('\n[')))
      patch += reply.slice(0, reply.lastIndexOf('\n['))
      if (reply.endsWith('[end]')) break
    }
    assert.match(patch, /\+retry = -1/)
    assert.doesNotMatch(patch, /unselected/)
    assert.match(patch, /new\.txt/)
    await call(reviewer, 'reply', { text: 'Staged bug' }, 'mcp')
    await send({ command: 'next' })
    assert.match(await call(host, 'show', verify), /^ERROR/)
    const result = await send(verify)
    assert.ok(result.ok, result.message)
    const receipt = JSON.parse(result.message)
    assert.equal(receipt.complete, round === 2)
    assert.equal(receipt.hostRead, round === 2)
    assert.equal(receipt.reviewers[0].delivered, true)
    if (round === 1) await writeFile(file, 'retry = 3\n')
    else {
      const verdict = repo.cli('verdict', untracked, { receipt, findings: ['staged bug'], gaps: [] })
      assert.ok(JSON.parse(verdict.stdout).blockers.includes('staged review pending'))
    }
  }
  assert.deepEqual(approved, ['start'])
  assert.equal(repo.git('ls-files', '--stage'), index)
})

/** A Windows Copilot tab hosting through Desktop's relay, with a Codex reviewer on the tools and a hidden Copilot reviewer. */
async function nativeReview(t: { after(fn: () => unknown): void }) {
  const repo = await repository()
  t.after(repo.cleanup)
  const root = await realpath(repo.folder)
  const file = join(root, 'login.cfg')
  await writeFile(file, 'retry = -1\n')
  repo.git('add', 'login.cfg')
  await writeFile(file, 'retry = 1\n')
  await writeFile(join(repo.folder, 'new.txt'), 'line\n'.repeat(9000))
  const untracked = ['new.txt']
  const { snapshot, manifest } = repo.snapshot(untracked)
  const localReview: LocalReview = { snapshot, untracked }
  const { mailbox, deps, hub, call, timers } = meeting()
  deps.changes = (_seat, _signal, local) => folderChanges(root, { ...repo, exactRoot: true }, local)
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: 'K7QF', hostTabId: 'tab-a', projectPath: root, profileId: 'test', allowAll: false, reviewers: [
    { cli: 'codex', id: 'one', label: 'Codex', name: 'Codex', config: {} },
    { cli: 'copilot', id: 'two', label: 'Copilot', name: 'Copilot', launch: {} as never, permissionPreset: 'read-only' as never },
  ] })
  group.commit = manifest.head
  deps.reviewRound = () => ({ view: hub.views()[0]!, group })
  // What main keeps for a hidden Copilot reviewer: one session object per launch.
  const copilot = { session: {} as object }
  deps.nativeReader = seat => seat.tabId === 'tab-copilot' ? copilot.session : null
  const owner: NativeHostOwner = { session: {}, sessionId: 'conversation-1' }
  const state = { live: true, answer: true as boolean | 'busy', asked: [] as LocalReview[], seats: [] as GuestSeat[], reviewers: 0, hold: null as Promise<void> | null }
  const hosts = new NativeLocalHosts(mailbox, deps, {
    current: (tabId, caller) => state.live && tabId === 'tab-a' && caller.session === owner.session && caller.sessionId === owner.sessionId,
    askSharing: async (_tabId, seat, local, wanted, current) => {
      assert.equal(seat.folder, root)
      if (!wanted() || !current()) return 'busy'
      state.seats.push(seat)
      if (state.hold) await state.hold
      if (state.answer === 'busy') return 'busy'
      state.asked.push(local)
      // As askLocalSharing does: a "yes" counts only while the question is still current.
      return state.answer === true && !current() ? false : state.answer
    },
    startReviewers: async () => { state.reviewers++; return 'Reviewers starting.' },
    changed: () => {},
  })
  const start = (review: unknown = localReview, text = 'Check') => hosts.start('tab-a', owner, { title: 'Fix login', tag: 'tag-a', folder: root }, { topic: 'Review', text, localReview: review })
  const run = (command: Parameters<NativeLocalHosts['command']>[2], fields: Parameters<NativeLocalHosts['command']>[3] = {}) => hosts.command('tab-a', owner, command, fields)
  /** The Copilot reviewer's helper reads, as main serves and counts them. */
  const copilotReads = async (round: number, pages = Number.MAX_SAFE_INTEGER, from = 0): Promise<number> => {
    const text = (await deps.material('K7QF', 'changes', round))!
    let offset = from
    for (let read = 0; read < pages && offset < text.length; read++) {
      const page = materialPage(text, offset, next => `show -Offset ${next}`)!
      mailbox.localReview.page(copilot.session, round, text, offset, page.end)
      offset = page.end
    }
    return offset
  }
  const copilotReplies = (round: number): void => {
    mailbox.localReview.reply(copilot.session, round)
    hub.turnCompleted('tab-copilot', { meetingId: 'K7QF', round, kind: 'post', text: '' }, 'Copilot review')
  }
  /** Both reviewers take their seats once the meeting is open. */
  const seatReviewers = async (): Promise<GuestSeat> => {
    const reviewer = mailbox.invite('K7QF', 'Codex', null, { managed: true, granted: true }).seat
    group.stage = 'starting'
    group.seats.get('one')!.guestSeatId = reviewer.id
    await call(reviewer, 'next', {}, 'mcp')
    assert.ok(registry.seatJoined(reviewer.id))
    hub.join({ tabId: 'tab-copilot', title: 'Copilot', folder: null }, 'K7QF', {})
    Object.assign(group.seats.get('two')!, { tabId: 'tab-copilot', lifecycle: 'joined' })
    group.stage = 'active'
    return reviewer
  }
  const readAll = async (read: (offset: number) => Promise<string>): Promise<string> => {
    let patch = ''
    for (let offset = 0; ; offset += GUEST_PAGE_CHARS) {
      const page = await read(offset)
      patch += page.slice(0, page.lastIndexOf('\n['))
      if (page.endsWith('[end]')) return patch
    }
  }
  return { repo, root, file, untracked, snapshot, localReview, mailbox, deps, hub, call, timers, group, copilot, owner, state, hosts, start, run, copilotReads, copilotReplies, seatReviewers, readAll }
}

test('a Windows Copilot tab hosts a verified local review through the relay, and a Copilot reviewer counts by its own session', async t => {
  const review = await nativeReview(t)
  const { root, file, untracked, snapshot, localReview, mailbox, deps, hub, call, copilot, state, hosts, start, run } = review

  // Only Desktop's own relay is a verified helper channel. An outside agent's helper is not, whatever its seat says.
  const outside = mailbox.invite('', 'Outside agent', null, { kind: 'host', folder: root, granted: true }).seat
  assert.match(await call(outside, 'start', { topic: 'Review', text: 'Check', localReview }), /^ERROR Pass local_review/)
  const forged = mailbox.invite('', 'Forged', null, { kind: 'host', folder: root, granted: true, native: true }).seat
  assert.equal(forged.native, true)
  assert.match(await call(forged, 'start', { topic: 'Review', text: 'Check', localReview }), /^ERROR Pass local_review/, 'a native seat counts only with its live relay')
  assert.equal(mailbox.invite('K7QF', 'Reviewer', null, { native: true }).seat.native, undefined, 'only a host seat is a relay seat')

  for (const bad of [{ ...localReview, extra: true }, { snapshot, untracked: ['../outside.txt'] }, { snapshot: 'short', untracked }, null]) {
    assert.equal((await start(bad)).ok, false)
  }
  assert.deepEqual(state.asked, [], 'an invalid descriptor asks nobody')

  // A question already on the person's screen leaves the start waiting for the identical command, on the same seat.
  state.answer = 'busy'
  const waitOut = async () => { const pending = start(); await new Promise(resolve => setTimeout(resolve, 20)); review.timers.advance(21_000); return pending }
  assert.match((await waitOut()).message, /^Nothing was started yet/)
  assert.ok(hosts.hosting('tab-a'), 'still starting')
  assert.match((await waitOut()).message, /^Nothing was started yet/)
  assert.equal(new Set(state.seats).size, 1, 'one pending seat across identical retries')
  // The person is asked for this review. A "no" ends that start and frees the tab; the same command asks again.
  state.answer = false
  assert.match((await start()).message, /Sharing declined/)
  assert.equal(hub.views().length, 0)
  assert.equal(hosts.hosting('tab-a'), false, 'a declined start leaves the tab free for other meetings')
  assert.equal(hosts.release('tab-a'), true)
  assert.notEqual(state.seats.at(-1)!.closed, null, 'the declined seat is closed')
  state.answer = true
  const opened = await start()
  assert.ok(opened.ok, opened.message)
  assert.match(opened.message, new RegExp(`Meeting K7QF is open\\. Local snapshot ${snapshot}\\..*Only configured reviewers count.*Reviewers starting\\.`))
  assert.deepEqual(state.asked, [localReview, localReview])
  assert.equal(state.reviewers, 1)
  assert.equal(new Set(state.seats).size, 2, 'a new start after the "no" took a new seat')
  const host = hosts.seatOf('tab-a')!
  assert.equal(host.native, true)
  assert.equal(host.folder, root)
  assert.equal(host.desktopTag, 'tag-a')
  assert.doesNotMatch(mailbox.serialize(), new RegExp(host.id), 'a relay seat is never saved: nothing could take it up after a restart')
  assert.ok(hosts.hosting('tab-a'))
  assert.equal(hosts.release('tab-a'), false, 'the tab cannot turn to another meeting while it hosts')
  assert.match((await start()).message, /Finish meeting K7QF first/)
  // The seat is driven only through the relay: the same seat over the plain helper gets no verified read.
  assert.match(await call(host, 'show', { name: 'changes', round: 1, offset: 0, verifySnapshot: snapshot }), /^ERROR Only the host can verify/)

  const reviewer = await review.seatReviewers()
  const verify = (round: number, id: string) => run('show', { show: { name: 'changes', round, offset: 0, verifySnapshot: id } })
  const receipt = async (round: number, id: string) => { const result = await verify(round, id); assert.ok(result.ok, result.message); return JSON.parse(result.message) }

  // Round 1: everyone reads every page before answering.
  const hostPatch = await review.readAll(async offset => (await run('show', { show: { name: 'changes', round: 1, offset } })).message)
  const toolsPatch = await review.readAll(offset => call(reviewer, 'show', { name: 'changes', round: 1, offset }, 'mcp'))
  assert.equal(hostPatch, toolsPatch)
  assert.match(hostPatch, /\+retry = -1/)
  assert.ok(hostPatch.length > GUEST_PAGE_CHARS * 2, 'the snapshot spans several pages')
  await review.copilotReads(1)
  assert.equal((await verify(1, snapshot)).ok, false, 'no receipt before the replies')
  await call(reviewer, 'reply', { text: 'Staged bug' }, 'mcp')
  review.copilotReplies(1)
  const digest = await run('next')
  assert.match(digest.message, /Round 1 of meeting K7QF is over: 2 of 2 reviewers replied/)
  assert.ok(digest.message.includes(NATIVE_HOST_COMMANDS), digest.message)
  assert.match(digest.message, /round -File <your answer\.md> -LocalReview <descriptor\.json>/)
  assert.doesNotMatch(digest.message, /invitation|-Changes|end your turn/)
  const first = await receipt(1, snapshot)
  assert.deepEqual(first.reviewers, [{ id: 'one', label: 'Codex', delivered: true }, { id: 'two', label: 'Copilot', delivered: true }])
  assert.equal(first.hostRead, true)
  assert.equal(first.complete, true)
  // A relaunched Copilot seat has another session: the pages its earlier launch read do not count for it.
  const launched = copilot.session
  copilot.session = {}
  assert.equal((await receipt(1, snapshot)).reviewers[1].delivered, false)
  assert.equal((await receipt(1, snapshot)).complete, false)
  copilot.session = launched
  assert.equal((await receipt(1, snapshot)).complete, true)

  // Round 2: a fresh snapshot with the approved selection, and no new question.
  await writeFile(file, 'retry = 3\n')
  const second = review.repo.snapshot(untracked)
  assert.match((await run('round', { text: 'Fixed' })).message, /fresh descriptor/)
  assert.match((await run('round', { text: 'Fixed', localReview: { snapshot: second.snapshot, untracked: [] } })).message, /selected new files changed/)
  assert.match((await run('propose-close', { text: 'Agreed', localReview })).message, /Only start and round take -LocalReview/)
  const posted = await run('round', { text: 'Fixed', localReview: { snapshot: second.snapshot, untracked } })
  assert.ok(posted.ok, posted.message)
  assert.match(posted.message, new RegExp(second.snapshot))
  assert.equal(state.asked.length, 2, 'the approval covers updated snapshots with the same selection')
  await call(reviewer, 'next', {}, 'mcp')
  await review.readAll(async offset => (await run('show', { show: { name: 'changes', round: 2, offset } })).message)
  await review.readAll(offset => call(reviewer, 'show', { name: 'changes', round: 2, offset }, 'mcp'))
  // The Copilot reviewer answers after one page and reads the rest afterwards: its reply did not see them.
  const stopped = await review.copilotReads(2, 1)
  await call(reviewer, 'reply', { text: 'Fixed' }, 'mcp')
  review.copilotReplies(2)
  await review.copilotReads(2, Number.MAX_SAFE_INTEGER, stopped)
  await run('next')
  const partial = await receipt(2, second.snapshot)
  assert.equal(partial.reviewers[0].delivered, true)
  assert.equal(partial.reviewers[1].delivered, false)
  assert.equal(partial.hostRead, true)
  assert.equal(partial.complete, false)
  assert.equal((await verify(2, snapshot)).ok, false, 'the earlier snapshot is stale')

  // The conversation ends (tab closed, restarted or switched): so does the review it hosted.
  state.live = false
  const gone = await run('status')
  assert.deepEqual(gone, { ok: false, message: NATIVE_HOST_ENDED })
  assert.equal(hub.isOpen('K7QF'), false)
  assert.equal(hosts.seatOf('tab-a'), null)
  assert.notEqual(host.closed, null)
  assert.ok(hosts.release('tab-a'))
  void deps
})

test('two identical relay starts during the sharing question open one meeting, and neither closes it', async t => {
  const { hub, state, hosts, start } = await nativeReview(t)
  let release!: () => void
  state.hold = new Promise(resolve => { release = resolve })
  const first = start()
  const second = start()
  await new Promise(resolve => setTimeout(resolve, 20))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.ok(a.ok, a.message)
  assert.ok(b.ok, b.message)
  assert.equal(state.reviewers, 1, 'reviewers start once')
  assert.equal(new Set(state.seats).size, 1)
  const seat = hosts.seatOf('tab-a')!
  assert.equal(seat.closed, null)
  assert.equal(hub.views().length, 1)
  assert.ok(hub.isOpen(seat.meetingId), 'the meeting the first call opened stays open')
  assert.ok(hosts.hosting('tab-a'))
})

test('overlapping relay starts keep one sharing question across the first deadline and retry', async t => {
  const { timers, hub, state, hosts, start } = await nativeReview(t)
  let allow!: () => void
  state.hold = new Promise(resolve => { allow = resolve })
  const first = start()
  timers.advance(1_000)
  const second = start()
  timers.advance(19_000) // Only the first call reaches its deadline.
  const [owner, waiter] = await Promise.all([first, second])
  assert.match(owner.message, /^Nothing was started yet/)
  assert.match(waiter.message, /run start again now/)
  assert.equal(hub.views().length, 0)

  allow()
  await new Promise(resolve => setImmediate(resolve))
  const retry = await start()
  assert.ok(retry.ok, retry.message)
  assert.equal(state.asked.length, 1, 'the late approval covers the identical retry')
  assert.equal(hosts.seatOf('tab-a'), state.seats[0])
  assert.equal(hub.views().length, 1)
  assert.equal(state.reviewers, 1)
})

test('a "no" given after the helper stopped waiting still frees the tab, and a late "yes" is kept for the retry', async t => {
  const review = await nativeReview(t)
  const { hub, state, hosts, start } = review
  const hold = (): (() => void) => { let release!: () => void; state.hold = new Promise(resolve => { release = resolve }); return release }
  const timedOut = async () => {
    const pending = start()
    await new Promise(resolve => setTimeout(resolve, 20))
    review.timers.advance(21_000)
    return pending
  }

  // The question is still on the screen when the helper's window ends. The person then says no; no call waits.
  let release = hold()
  assert.match((await timedOut()).message, /^Nothing was started yet/)
  assert.ok(hosts.hosting('tab-a'))
  const declined = state.seats.at(-1)!
  state.answer = false
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(hosts.hosting('tab-a'), false, 'the tab is free for ordinary meetings')
  assert.equal(hosts.release('tab-a'), true)
  assert.notEqual(declined.closed, null)
  assert.equal(hub.views().length, 0)

  // A late "yes" is kept: the identical retry opens the meeting without asking again.
  state.answer = true
  release = hold()
  assert.match((await timedOut()).message, /^Nothing was started yet/)
  release()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(hosts.hosting('tab-a'), 'still starting, for the retry')
  state.hold = null
  const asked = state.asked.length
  const opened = await start()
  assert.ok(opened.ok, opened.message)
  assert.equal(state.asked.length, asked, 'the answer already given counts')
  assert.equal(hub.views().length, 1)
})

test('a live relay retry can ask to share after the first caller disconnects while the dialog is busy', async t => {
  const { root, localReview, owner, state, hosts, start, timers, hub } = await nativeReview(t)
  const cut = new AbortController()
  state.answer = 'busy'
  const first = hosts.start('tab-a', owner, { title: 'Fix login', tag: 'tag-a', folder: root },
    { topic: 'Review', text: 'Check', localReview }, cut.signal)
  await new Promise(resolve => setImmediate(resolve))
  cut.abort()
  assert.match((await first).message, /^The call was cancelled/)
  assert.equal(state.asked.length, 0)

  state.answer = true
  const retry = start()
  timers.advance(2_000)
  const opened = await retry
  assert.ok(opened.ok, opened.message)
  assert.deepEqual(state.asked, [localReview])
  assert.equal(hosts.seatOf('tab-a'), state.seats[0])
  assert.equal(hub.views().length, 1)
  assert.equal(state.reviewers, 1)
})

test('a relay start the helper disconnected from, or that waits for its retry, never keeps the tab', async t => {
  const review = await nativeReview(t)
  const { root, localReview, state, hosts, run, hub } = review
  const hold = (): (() => void) => { let release!: () => void; state.hold = new Promise(resolve => { release = resolve }); return release }
  const tab = { title: 'Fix login', tag: 'tag-a', folder: root }
  // The helper's request is cut off while the question is open; the person then says no.
  let release = hold()
  const cut = new AbortController()
  const pending = hosts.start('tab-a', review.owner, tab, { topic: 'Review', text: 'Check', localReview }, cut.signal)
  await new Promise(resolve => setTimeout(resolve, 20))
  cut.abort()
  state.answer = false
  release()
  assert.equal((await pending).ok, false)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(hosts.hosting('tab-a'), false, 'a "no" frees the tab after a disconnect too')
  assert.notEqual(state.seats.at(-1)!.closed, null)

  // Cut off again, but an identical retry waits on the same question and the person says yes: the retry opens it.
  state.answer = true
  release = hold()
  const cutAgain = new AbortController()
  const first = hosts.start('tab-a', review.owner, tab, { topic: 'Review', text: 'Check', localReview }, cutAgain.signal)
  await new Promise(resolve => setTimeout(resolve, 20))
  cutAgain.abort()
  assert.equal((await first).ok, false, 'the disconnected call itself starts nothing')
  const changed = await hosts.start('tab-a', review.owner, tab, { topic: 'Review', text: 'Check', localReview, reviewerOverrides: [{ cli: 'claude' }] })
  assert.equal(changed.ok, false)
  const retry = hosts.start('tab-a', review.owner, tab, { topic: 'Review', text: 'Check', localReview })
  await new Promise(resolve => setTimeout(resolve, 20))
  const asked = state.seats.length
  release()
  const opened = await retry
  assert.ok(opened.ok, opened.message)
  assert.equal(state.seats.length, asked, 'one question for both calls')
  assert.equal(hub.views().length, 1)
  assert.ok((await run('end')).ok)
  assert.equal(hosts.hosting('tab-a'), false)

  // A start left waiting for its identical retry is cancelled by end, as Desktop's refusals tell the model.
  state.answer = 'busy'
  state.hold = null
  const waiting = hosts.start('tab-a', review.owner, tab, { topic: 'Review', text: 'Check', localReview })
  await new Promise(resolve => setTimeout(resolve, 20))
  review.timers.advance(21_000)
  assert.match((await waiting).message, /^Nothing was started yet/)
  assert.ok(hosts.hosting('tab-a'))
  const other: NativeHostOwner = { session: {}, sessionId: 'conversation-2' }
  assert.equal((await hosts.command('tab-a', other, 'end', {})).ok, false, 'only its own conversation cancels it')
  assert.ok(hosts.hosting('tab-a'))
  const cancelled = await run('end')
  assert.ok(cancelled.ok, cancelled.message)
  assert.match(cancelled.message, /cancelled\. Nothing was shared\./)
  assert.equal(hosts.hosting('tab-a'), false)
  assert.notEqual(state.seats.at(-1)!.closed, null)
})

test('a relay host keeps its closed seat for the agreed result, and another conversation never inherits it', async t => {
  const review = await nativeReview(t)
  const { snapshot, localReview, mailbox, hub, call, timers, owner, state, hosts, start, run } = review

  // Another question is on the person's screen. The helper call answers at its deadline, and the start waits for a retry.
  state.answer = 'busy'
  const asking = start()
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve))
  timers.advance(25_000)
  const waiting = await asking
  assert.equal(waiting.ok, false)
  assert.match(waiting.message, /Nothing was started yet.*Run start again/)
  assert.ok(hosts.hosting('tab-a'), 'a start that waits still belongs to the tab')
  assert.match((await run('next')).message, /has not started yet/)
  const pending = state.seats[0]!
  assert.equal(pending.closed, null)
  // A different start replaces it, and the seat that waited is closed.
  state.answer = true
  assert.ok((await start(localReview, 'Check again')).ok)
  assert.equal(pending.closed, 'Superseded by a different start.')
  assert.equal(mailbox.seat(pending.id)?.native, true)
  const host = hosts.seatOf('tab-a')!
  assert.notEqual(host.id, pending.id)

  const reviewer = await review.seatReviewers()
  await review.readAll(async offset => (await run('show', { show: { name: 'changes', round: 1, offset } })).message)
  await review.readAll(offset => call(reviewer, 'show', { name: 'changes', round: 1, offset }, 'mcp'))
  await review.copilotReads(1)
  await call(reviewer, 'reply', { text: 'Fine' }, 'mcp')
  review.copilotReplies(1)
  await run('next')
  assert.equal(JSON.parse((await run('show', { show: { name: 'changes', round: 1, offset: 0, verifySnapshot: snapshot } })).message).complete, true)

  // The vote completes while the host is not polling. Its next poll still gets the agreed result, once.
  const proposed = await run('propose-close', { text: 'Ship it' })
  assert.ok(proposed.ok, proposed.message)
  await call(reviewer, 'next', {}, 'mcp')
  await call(reviewer, 'reply', { text: 'AGREE' }, 'mcp')
  hub.turnCompleted('tab-copilot', { meetingId: 'K7QF', round: hub.views()[0]?.round ?? 2, kind: 'vote', text: '' }, 'AGREE')
  assert.equal(hub.isOpen('K7QF'), false)
  assert.notEqual(host.closed, null)
  assert.equal(hosts.hosting('tab-a'), false)
  const farewell = await run('next')
  assert.ok(farewell.ok)
  assert.match(farewell.message, /agreed/i)
  assert.match((await run('next')).message, /closed/i)
  assert.match((await run('show', { show: { name: 'transcript', round: 1, offset: 0 } })).message, /Ship it/)
  assert.equal((await run('show', { show: { name: 'changes', round: 1, offset: 0, verifySnapshot: snapshot } })).ok, false, 'no receipt for a closed review')

  // Another conversation in the same tab gets nothing of this seat, and its own start begins afresh.
  const other: NativeHostOwner = { session: owner.session, sessionId: 'conversation-2' }
  assert.deepEqual(await hosts.command('tab-a', other, 'next', {}), { ok: false, message: NATIVE_HOST_ENDED })
  assert.equal(hosts.seatOf('tab-a'), null)
  assert.ok(hosts.release('tab-a'))
})

test('WSL shell pages preserve a non-BMP character at the delivery boundary', { skip: process.platform !== 'linux' }, async t => {
  const { mailbox, deps, hub } = meeting()
  const root = await mkdtemp(join(tmpdir(), 'wsl-pages-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const body = 'a'.repeat(GUEST_PAGE_CHARS - '# Desktop local review v1 '.length - 66) + '😀test'
  const snapshot = createHash('sha256').update(body).digest('hex')
  const patch = '# Desktop local review v1 ' + snapshot + '\n' + body
  assert.equal(patch.indexOf('😀'), GUEST_PAGE_CHARS - 1)
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'WSL', tag: 'tab' }), {
    external: true, approve: async () => true, changes: async () => patch, validateLocal: async () => {},
    reviewers: async () => 'Started',
  })
  const relay = new LinuxSessionRelay(root, null, event => {
    const { id, request } = event as { id: number; request: unknown }
    void endpoint.request(request, new AbortController().signal).then(answer => relay.answer(id, answer))
  }, 'codex')
  const dir = await relay.open()
  t.after(async () => { endpoint.close(); hub.dispose(); await relay.close() })
  await writeFile(join(dir, 'pid'), String(process.pid))
  await writeFile(join(root, 'post'), 'Review')
  await writeFile(join(root, 'selection'), JSON.stringify({ snapshot, untracked: [] }))
  const run = async (...args: string[]) => (await promisify(execFile)('sh', [join(dir, 'meeting.sh'), ...args], { cwd: root })).stdout
  await run('start', '-Topic', 'Review', '-File', 'post', '-Reviewers', '-RequireCode', '-LocalReview', 'selection')
  const show = (offset: number) => run('show', '-Name', 'changes', '-Offset', String(offset))
  const first = await show(0)
  assert.match(first, /-Offset 19999\]\n$/)
  await assert.rejects(show(20000), /continuation offset/)
  const last = await show(19999)
  assert.equal(first.slice(0, first.lastIndexOf('\n[')) + last.slice(0, last.lastIndexOf('\n[')), patch)
})

test('a delayed WSL local review rechecks the origin on a cache hit and never shares on denial', async () => {
  const { mailbox, deps, timers, hub } = meeting()
  const pinned = { repository: 'https://example.com/owner/project', head: 'a'.repeat(40) }
  const live = { ...pinned }
  const body = JSON.stringify({ head: pinned.head, layers: [{}, {}, {}, { name: 'selected', paths: [] }] }) + '\n'
  const snapshot = createHash('sha256').update(body).digest('hex')
  const patch = '# Desktop local review v1 ' + snapshot + '\n' + body
  let reads = 0
  let allowed = false
  const prompts: string[] = []
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'WSL', tag: 'tab' }), {
    approve: async request => { prompts.push(request.command); return allowed },
    reviewConsent: () => ({ share: true, current: () => true }),
    reviewers: async () => assert.fail('No reviewers should launch'),
    changes: async () => { reads++; timers.advance(21_000); return patch },
    validateLocal: async (local, text) => {
      checkLocalAttachment(text, pinned.head, selectionKey(local))
      if (!matchesLocalRevision(live, pinned)) throw new Error('Origin changed')
    },
  })
  const start = () => endpoint.request({ command: 'start', prompt: { intent: 'review-and-fix-local', offset: 1 },
    text: 'Review', topic: 'Local', changes: false, coWork: false, reviewers: true, requireCode: true,
    localReview: { snapshot, untracked: [] } }, new AbortController().signal)
  assert.match((await start()).message, /did not allow/)
  assert.equal(reads, 0)
  allowed = true
  assert.match((await start()).message, /Run start again/)
  live.repository += '-other'
  assert.match((await start()).message, /Origin changed/)
  allowed = false
  live.repository = pinned.repository
  assert.match((await start()).message, /did not allow/)
  assert.deepEqual(prompts, ['start', 'start', 'start'])
  assert.equal(reads, 1)
  assert.deepEqual(hub.views(), [])
  assert.throws(() => checkLocalAttachment(patch, pinned.head, '["extra"]'))
  assert.throws(() => checkLocalAttachment(patch, 'b'.repeat(40), '[]'))
  endpoint.close()
})

function wslHost() {
  const fixture = meeting()
  const { mailbox, deps } = fixture
  const approvals: string[] = []
  let live = true
  let allowed = true
  const endpoint = new WslMeeting(mailbox, deps, () => live ? { title: 'WSL host', tag: 'linux-tab' } : null, {
    approve: async request => { approvals.push(request.command); return allowed },
    changes: async () => 'Linux changes',
  })
  const call = (request: unknown, signal = new AbortController().signal) => endpoint.request(request, signal)
  const start = { command: 'start', prompt: { intent: 'host-meeting', offset: 42 }, topic: 'Plan', text: 'Linux plan',
    changes: false, coWork: false, reviewers: false }
  return { ...fixture, send: call, endpoint, start, approvals, deny: () => { allowed = false }, replace: () => { live = false } }
}

test('failed manual WSL meeting starts release the prompt, and a pending retry expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  for (const reason of ['declined', 'read failed', 'retry']) {
    const { mailbox, deps, start, timers } = wslHost()
    let release!: (value: boolean) => void
    const answer = new Promise<boolean>(resolve => { release = resolve })
    const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
      approve: async request => request.command === 'share-changes' ? answer : true,
      changes: async () => { throw new Error('Patch unavailable') },
    })
    const result = endpoint.request({ ...start, changes: true }, new AbortController().signal)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(endpoint.meetingActive, true)
    if (reason === 'retry') timers.advance(20_001)
    else release(reason === 'read failed')
    assert.equal((await result).ok, false)
    if (reason === 'retry') {
      assert.equal(endpoint.meetingActive, true)
      t.mock.timers.tick(300_001)
      release(true)
    }
    assert.equal(endpoint.meetingActive, false, reason)
    endpoint.close()
  }
})

test('a Linux host receives the replies and agreed post, without a reusable invitation or a host filesystem path', async () => {
  const { send, call, start, mailbox, hub, approvals, endpoint } = wslHost()
  assert.match((await send({ ...start, changes: true })).message, /Meeting K7QF is open/)
  assert.equal(endpoint.meetingActive, true)
  const host = mailbox.seatsOf('K7QF')[0]!
  assert.equal(host.kind, 'host')
  assert.equal(host.folder, null)
  assert.equal(host.desktopTag, 'linux-tab')
  assert.ok(!mailbox.serialize().includes(host.id))
  assert.deepEqual(approvals, ['start', 'share-changes'])
  assert.equal((await send(start)).ok, false)
  assert.equal((await send({ command: 'reply', text: 'answer' })).ok, false)
  assert.equal((await send({ command: 'leave' })).ok, false)
  const reviewer = mailbox.invite('K7QF', 'Windows', null).seat
  assert.match(await call(reviewer, 'next'), /Linux plan/)
  assert.match(await call(reviewer, 'show', { name: 'changes', round: 1 }), /Linux changes/)
  await call(reviewer, 'reply', { text: 'test the close' })
  const digest = (await send({ command: 'next' })).message
  assert.match(digest, /test the close/)
  assert.match(digest, /sh "\$COPILOT_DESKTOP_MEETING_HELPER"/)
  assert.doesNotMatch(digest, /invitation|C:[\\/]|end your turn/i)
  assert.equal((await send({ command: 'round', text: 'second post', changes: false })).ok, true)
  assert.match(await call(reviewer, 'next'), /second post/)
  await call(reviewer, 'reply', { text: 'settled' })
  assert.match((await send({ command: 'next' })).message, /settled/)
  assert.equal((await send({ command: 'propose-close', text: 'proposal', changes: false })).ok, true)
  assert.match(await call(reviewer, 'next'), /proposal/)
  await call(reviewer, 'reply', { text: 'AGREE' })
  assert.equal(hub.agreedPost('K7QF', host.id), 'proposal')
  assert.match((await send({ command: 'next' })).message, /1 reviewer.*agreed/i)
  assert.match((await send({ command: 'show', name: 'post', round: 3, offset: 0 })).message, /proposal/)
  assert.equal((await send(start)).ok, false)
  endpoint.close()
})

test('WSL hosting requires live permission, one matching request, and a fresh host on restart', async () => {
  const { start, send, hub, approvals, endpoint } = wslHost()
  const coWork = { ...start, coWork: true, prompt: { intent: 'co-work', offset: 1 } }
  for (const invalid of [{ ...start, coWork: true }, { ...coWork, reviewers: true }, { ...start, prompt: {} },
    { ...start, requireCode: true }, { ...start, reviewers: true, requireCode: 'yes' },
    { ...start, prompt: { ...start.prompt, reviewDigest: 'a'.repeat(64) } },
    { ...start, prompt: { intent: 'review-meeting', offset: 1, reviewDigest: 'bad' } },
    { ...start, topic: 'two\nlines' }, { ...start, text: '' }, { ...start, text: 'x'.repeat(262145) },
    { ...start, reviewers: true }, { ...start, changes: 1 }]) assert.equal((await send(invalid)).ok, false)
  assert.deepEqual(approvals, [])
  assert.equal((await send(coWork)).ok, true)
  assert.equal(hub.isCoWork('K7QF'), true)
  endpoint.close()
  assert.equal(hub.isOpen('K7QF'), false)
  const other = wslHost()
  other.deny()
  assert.equal((await other.send(start)).ok, false)
  assert.deepEqual(other.hub.views(), [])
  const interrupted = wslHost()
  const opening = interrupted.send(start)
  interrupted.replace()
  assert.equal((await opening).ok, false)
  assert.deepEqual(interrupted.hub.views(), [])
})

test('WSL reviewer permission covers updates through closing, with separate permission for added patches', async () => {
  for (const external of [true, false]) for (const changes of [true, false]) {
    const { mailbox, deps, start } = wslHost()
    const prompts: string[] = []
    let valid = true
    const endpoint = new WslMeeting(mailbox, { ...deps,
      post: () => ({ ok: true, message: 'posted' }),
      retryReviewer: () => ({ ok: true, message: 'retry' }),
    }, () => ({ title: 'WSL', tag: 'tab' }), {
      external,
      approve: async request => { prompts.push(request.command); return true },
      reviewConsent: opening => ({ share: opening.changes, current: () => valid }),
      changes: async () => 'patch',
      reviewers: async () => 'Ready',
    })
    const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
    const opening = { ...start, changes, reviewers: true, prompt: { intent: external ? 'confirm' : 'review-meeting', offset: 1 } }
    assert.equal((await send(opening)).ok, true)
    const round = { command: 'round', text: 'Check', changes: true }
    const retry = { command: 'retry-reviewer', seatId: 'one' }
    const close = { command: 'propose-close', text: 'Done', changes: false }
    for (const action of [round, round, retry, close]) {
      const response = await send(action)
      assert.ok(response.ok, response.message)
    }
    valid = false
    for (const action of [round, retry, close]) assert.match((await send(action)).message, /permission changed/)
    assert.equal((await send({ command: 'end' })).ok, true)
    assert.deepEqual(prompts, changes ? ['start'] : ['start', 'share-changes'])
    assert.equal((await send({ ...opening, prompt: { ...opening.prompt, offset: 2 } })).ok, false)
    assert.equal(prompts.at(-1), 'start')
    endpoint.close()
  }
})

test('unattended WSL reviews can add a patch later but must validate cached reads until posting', async () => {
  const { mailbox, deps, start } = wslHost()
  let current = true
  const asked: string[] = []
  let posted = 0, validated = 0
  const endpoint = new WslMeeting(mailbox, { ...deps, post: () => {
    posted++
    return { ok: true, message: 'posted' }
  } }, () => ({ title: 'Linux', tag: 'tab' }), {
    external: true,
    approve: async request => { asked.push(request.command); return true },
    reviewConsent: () => ({ share: true, unattended: true, current: () => current }),
    reviewers: async () => 'Started',
    validateLocal: async () => assert.fail('ordinary review'),
    validateUnattended: async () => { if (++validated === 2) current = false },
    changes: async () => 'patch',
  })
  const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
  const opening = { ...start, reviewers: true, prompt: { intent: 'confirm', offset: 0 } }
  assert.equal((await send(opening)).ok, true)
  const round = { command: 'round', text: 'Later', changes: true }
  assert.equal((await send(round)).ok, true)
  assert.equal((await send(round)).ok, false)
  assert.equal(validated, 2)
  assert.equal(posted, 1)
  assert.deepEqual(asked, ['start'])
  assert.equal((await send({ command: 'end' })).ok, true)
  endpoint.close()
})

test('WSL reviewer answers expire, abort and cannot authorize a replacement request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  for (const reason of ['expired', 'aborted', 'different', 'queued']) {
    const { mailbox, deps, start } = wslHost()
    const abort = new AbortController()
    let finish!: (allowed: boolean) => void
    let valid!: () => boolean, waiting!: () => boolean
    const result = new Promise<boolean>(resolve => { finish = resolve })
    let asks = 0
    const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'WSL', tag: 'tab' }), {
      approve: async (_, current, wanted) => {
        if (++asks > 1) return false
        valid = current
        waiting = wanted!
        await result
        return reason === 'queued' && !waiting() ? 'busy' : true
      },
      reviewConsent: () => ({ share: false, current: () => true }),
      changes: async () => '', reviewers: async () => assert.fail('No launch'),
    })
    const opening = { ...start, reviewers: true, prompt: { intent: 'review-meeting', offset: 1 } }
    const first = endpoint.request(opening, abort.signal)
    await Promise.resolve()
    assert.equal(waiting(), true)
    if (reason === 'aborted') abort.abort()
    t.mock.timers.tick(20_000)
    assert.equal((await first).ok, false)
    assert.equal(waiting(), false)
    finish(true)
    await Promise.resolve()
    if (reason === 'expired') t.mock.timers.tick(300_000)
    const send = (request: unknown) => endpoint.request(request, new AbortController().signal)
    if (reason === 'different') assert.equal((await send({ ...opening, topic: 'Other' })).ok, false)
    if (reason === 'queued') assert.equal((await send(opening)).ok, false)
    assert.equal(valid(), false)
    assert.equal((await send(opening)).ok, false)
    assert.equal(asks, reason === 'different' ? 3 : 2)
    endpoint.close()
  }
})

test('a slow WSL checkout only authorizes one start across identical helper retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { mailbox, deps, start, hub } = wslHost()
  let finish!: (allowed: boolean) => void
  const pending = new Promise<boolean>(resolve => { finish = resolve })
  let approvals = 0, launches = 0
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async () => { approvals++; return pending },
    reviewConsent: () => ({ share: false, current: () => true }),
    changes: async () => '',
    reviewers: async () => { launches++; return 'Reviewers started.' },
  })
  const opening = { ...start, prompt: { intent: 'review-meeting', offset: 42 }, reviewers: true }
  const send = () => endpoint.request(opening, new AbortController().signal)
  const first = send()
  t.mock.timers.tick(20_000)
  assert.match((await first).message, /Repeat the same command to finish/)
  assert.deepEqual(hub.views(), [])
  finish(true)
  assert.equal((await send()).ok, true)
  assert.equal((await send()).ok, false)
  assert.deepEqual([approvals, launches], [1, 1])
  endpoint.close()
})

test('WSL review on a follow-up survives slow patch consent and expires on a new submission', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { mailbox, deps, start } = wslHost()
  const intent = new WslReviewIntent()
  const prompt = { intent: 'other', offset: 42 } as const
  let current: (() => boolean) | undefined
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async request => {
      if (request.command === 'start') current = intent.capture(request.prompt.intent)?.current
      if (request.command === 'share-changes') t.mock.timers.tick(6 * 60_000)
      return true
    },
    changes: async () => 'changed',
    reviewersCurrent: () => !!current?.(),
    reviewers: async () => 'Reviewers started.',
  })
  const opening = { ...start, prompt, changes: true, reviewers: true }
  assert.match((await endpoint.request(opening, new AbortController().signal)).message, /Reviewers started/)
  assert.ok(current?.())
  intent.invalidate()
  assert.equal(current?.(), false)
  endpoint.close()
})

test('a slow WSL patch answer belongs to the same seat after the helper times out, including on a later round', async () => {
  for (const command of ['start', 'round', 'local']) {
    const { mailbox, deps, start, timers } = wslHost()
    const body = 'private review'
    const snapshot = createHash('sha256').update(body).digest('hex')
    let questions = 0, reads = 0
    let answer!: () => void
    const pending = new Promise<void>(resolve => { answer = resolve })
    let wanted!: () => boolean, current!: () => boolean
    const endpoint = new WslMeeting(mailbox, { ...deps, post: () => ({ ok: true, message: 'Posted' }) },
      () => ({ title: 'Linux', tag: 'private' }), {
        approve: async (request, live) => {
          if (request.command !== 'share-changes') return true
          wanted = request.wanted
          current = live
          const show = async () => { questions++; await pending; return true }
          if (command === 'local') return askLocalSharing(wanted, live, show)
          return await show() && live()
        },
        validateLocal: async () => {},
        changes: async () => { reads++; return command === 'local' ? '# Desktop local review v1 ' + snapshot + '\n' + body : 'changed' },
        reviewers: async () => 'Reviewers started.',
      })
    const opening = { ...start, prompt: { intent: 'other', offset: 42 }, reviewers: true }
    const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
    if (command === 'round') assert.ok((await send(opening)).ok)
    const request = command === 'local'
      ? { ...opening, prompt: { intent: 'review-and-fix-local', offset: 42 }, requireCode: true, localReview: { snapshot, untracked: [] } }
      : command === 'start' ? { ...opening, changes: true } : { command, text: 'Later', changes: true }
    const first = send(request)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(wanted() && current())
    timers.advance(20_001)
    assert.match((await first).message, /again now with the same post/)
    assert.equal(wanted(), false)
    assert.equal(current(), true)
    answer()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(reads, 0, 'a late click alone does not read or post anything')
    assert.ok((await send(request)).ok)
    assert.deepEqual([questions, reads], [1, 1])
    endpoint.close()
  }
})

test('a WSL question about a meeting is withdrawn when that meeting closes while the tab stays open', async () => {
  const { mailbox, deps, start, hub } = wslHost()
  let current: (() => boolean) | undefined
  let answer!: (allowed: boolean) => void
  let hold = false
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    external: true,
    approve: (_request, live) => {
      current = live
      return hold ? new Promise<boolean>(resolve => { answer = resolve }) : Promise.resolve(true)
    },
    changes: async () => '',
  })
  const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
  assert.ok((await send({ ...start, prompt: { intent: 'confirm', offset: 0 } })).ok)
  hold = true
  const round = send({ command: 'round', text: 'Later', changes: false })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(current!(), true)
  const seat = mailbox.seatsOf('K7QF')[0]!
  hub.end(seat.id)
  assert.equal(current!(), false, 'the question can be taken off the screen')
  answer(true)
  assert.match((await round).message, /no longer open. Nothing was done/)
  assert.equal(hub.isOpen('K7QF'), false)
  // Nobody is asked about joining a meeting that is not there.
  mailbox.close(seat.id, 'closed')
  current = undefined
  assert.match((await send({ command: 'join', id: 'K7QF', role: null, offset: 0 })).message, /no open meeting/)
  assert.equal(current, undefined)
  endpoint.close()
})

test('verified sharing skips an expired queued question and rejects a revoked pending grant', async () => {
  let live = true
  assert.equal(await askLocalSharing(() => false, () => live, async () => assert.fail('expired')), 'busy')
  assert.equal(await askLocalSharing(() => true, () => live, async () => { live = false; return true }), false)
})

test('an aborted WSL helper invalidates the open patch decision', async () => {
  const { mailbox, deps, start } = wslHost()
  const abort = new AbortController()
  let valid: boolean | undefined
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async (request, current) => {
      if (request.command === 'share-changes') {
        abort.abort()
        valid = current()
      }
      return true
    },
    changes: async () => assert.fail('Aborted helper must not read the patch'),
  })
  assert.equal((await endpoint.request({ ...start, changes: true }, abort.signal)).ok, false)
  assert.equal(valid, false)
  endpoint.close()
})

test('WSL patch approval retries a busy question and reads the patch only after consent', async () => {
  const { mailbox, deps, start, timers } = wslHost()
  let questions = 0, reads = 0
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async request => request.command === 'share-changes' && ++questions === 1 ? 'busy' : true,
    changes: async () => { reads++; return 'changed' },
    reviewers: async () => 'Reviewers started.',
  })
  const opening = { ...start, prompt: { intent: 'other', offset: 42 }, changes: true, reviewers: true }
  const result = endpoint.request(opening, new AbortController().signal)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual([questions, reads], [1, 0])
  timers.advance(2_000)
  assert.match((await result).message, /Reviewers started/)
  assert.deepEqual([questions, reads], [2, 1])
  endpoint.close()
})

test('WSL reviewer approval is rechecked after patch consent and before opening a meeting', async () => {
  const { mailbox, deps, start, hub } = wslHost()
  let ask = false
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async request => {
      if (request.command === 'share-changes') ask = true
      return true
    },
    changes: async () => assert.fail('Patch read after Ask was enabled'),
    reviewersCurrent: () => !ask,
    reviewers: async () => assert.fail('Reviewer started after Ask was enabled'),
  })
  const opening = { ...start, prompt: { intent: 'review-meeting', offset: 42 }, changes: true, reviewers: true }
  const send = (value: unknown) => endpoint.request(value, new AbortController().signal)
  assert.match((await send({ ...opening, requireCode: 'yes' })).message, /Invalid WSL meeting command/)
  assert.match((await send(opening)).message, /settings changed/)
  assert.match((await send(opening)).message, /settings changed/)
  assert.deepEqual(hub.views(), [])
  endpoint.close()
})

test('WSL permits one linked start in the original review turn and preserves it across refused starts', async () => {
  const { mailbox, deps } = wslHost()
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    approve: async () => true, changes: async () => '',
    prReviewers: async request => ({ ok: request.action === 'start' && request.retryOf !== 'wrong', message: 'checked' }),
  })
  const prompt = { intent: 'review-and-fix-pr', offset: 10, asked: { repository: 'org/repo', number: 1 } }
  const pr = { command: 'pr-reviewers', action: 'start', pr: 'https://github.com/org/repo/pull/1', head: 'a'.repeat(40), base: 'b'.repeat(40), prompt }
  const retry = { ...pr, retryOf: '41', head: 'd'.repeat(40) }
  const send = async (value: unknown) => (await endpoint.request(value, new AbortController().signal)).ok
  assert.equal(await send(retry), false)
  assert.equal(await send(pr), true)
  assert.equal(await send(pr), false)
  assert.equal(await send({ ...retry, prompt: { ...prompt, offset: 11 } }), false)
  assert.equal(await send({ ...retry, retryOf: 'wrong' }), false)
  assert.equal(await send(retry), true)
  assert.equal(await send(retry), false)
  assert.equal(await send({ ...pr, prompt: { ...prompt, offset: 11 } }), true)
  endpoint.close()
})

test('WSL permissions belong to the actual CLI and expire on disconnect, cancellation and reuse', async () => {
  const { mailbox, deps, start } = wslHost()
  let allowed = true
  const approvals: string[] = []
  let disconnects = 0
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
    external: true,
    approve: async request => { approvals.push(request.command); return allowed },
    changes: async () => '',
    disconnect: () => { disconnects++ },
    prReviewers: async () => ({ ok: true, message: 'checked' }),
  })
  const send = (request: unknown, signal = new AbortController().signal) => endpoint.request(request, signal)
  const prompt = { intent: 'confirm', offset: 0 }
  const host = { ...start, prompt }
  assert.equal((await send(start)).ok, false)
  assert.equal((await send({ command: 'pr-reviewers', action: 'before-push', prompt })).ok, false)
  const pr = { command: 'pr-reviewers', action: 'start', pr: 'https://github.com/org/repo/pull/1', head: 'a'.repeat(40), base: 'b'.repeat(40) }
  assert.equal((await send({ ...pr, prompt: { intent: 'deliver-pr', offset: 10 } })).ok, false)
  assert.deepEqual(approvals, [])
  const abort = new AbortController()
  const pending = send(host, abort.signal)
  abort.abort()
  assert.equal((await pending).ok, false)
  allowed = false
  assert.equal((await send(host)).ok, false)
  assert.equal((await send({ ...pr, prompt })).ok, false)
  allowed = true
  assert.equal((await send({ ...pr, prompt })).ok, true)
  assert.equal((await send(host)).ok, true)
  allowed = false
  assert.equal((await send({ command: 'end' })).ok, false)
  assert.equal(approvals.at(-1), 'end')
  endpoint.close()
  endpoint.close()
  assert.equal(disconnects, 1)
  assert.equal((await send({ command: 'pr-reviewers', action: 'status' })).ok, false)
})

test('WSL start and round deadlines name the Linux workspace when a patch finishes too late', async () => {
  for (const command of ['start', 'round'] as const) {
    const { mailbox, deps, call } = meeting()
    const { seat } = mailbox.invite('', 'Linux', null, { kind: 'host', wsl: true, granted: true })
    if (command === 'round') assert.match(await call(seat, 'start', { topic: 'Plan', text: 'Opening' }), /is open/)
    const now = mailbox.now.bind(mailbox)
    // The asynchronous read settled in time, but the caller was suspended before posting it.
    deps.changes = async () => {
      mailbox.now = () => now() + 120_000
      return 'Linux patch'
    }
    const result = await call(seat, command, { topic: 'Plan', text: 'Changes', changes: true })
    assert.match(result, /Git to read the uncommitted changes of the WSL workspace/)
    assert.match(result, new RegExp('Run ' + command + ' again'))
    assert.equal(seat.folder, null)
  }
})

test('invalid guest commands and closed WSL hosts skip the external CLI confirmation', async () => {
  for (const role of ['guest', 'closed host']) {
    const { mailbox, deps, hub, start } = wslHost()
    const approvals: string[] = []
    const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'Linux', tag: 'private' }), {
      external: true,
      approve: async request => { approvals.push(request.command); return approvals.length === 1 },
      changes: async () => '',
    })
    const send = (request: unknown) => endpoint.request(request, new AbortController().signal)
    if (role === 'guest') {
      const { id } = hub.start({ tabId: 'tab-host', title: 'Host', folder: null }, { topic: 'Test', post: 'Plan', changes: null })
      assert.equal((await send({ command: 'join', id, role: null, offset: 0 })).ok, true)
    } else {
      assert.equal((await send({ ...start, prompt: { intent: 'confirm', offset: 0 } })).ok, true)
      const seat = mailbox.seatsOf('K7QF')[0]!
      mailbox.close(seat.id, 'Closed')
      seat.farewell = 'Agreed on the plan'
    }
    assert.equal((await send({ command: 'retry-reviewer', seatId: 'one' })).ok, false)
    const round = await send({ command: 'round', text: 'Post', changes: false })
    if (role === 'guest') assert.match(round.message, /for reviewing/)
    else assert.equal(round.message, 'Agreed on the plan')
    await send({ command: 'propose-close', text: 'Vote', changes: false })
    await send({ command: 'end' })
    assert.deepEqual(approvals, [role === 'guest' ? 'join' : 'start'])
    endpoint.close()
  }
})

function wslMeeting(coWork = true) {
  const fixture = meeting()
  const { deps, mailbox, hub } = fixture
  deps.isCoWork = id => hub.isCoWork(id)
  const { id } = hub.start({ tabId: 'tab-host', title: 'host', folder: null }, {
    topic: 'Check Linux support', post: 'Report the result.', changes: coWork ? null : 'private patch', coWork,
  })
  let live = true
  const endpoint = new WslMeeting(mailbox, deps, () => live ? { title: 'WSL · App', tag: 'linux-tab' } : null)
  const call = (request: unknown, signal = new AbortController().signal) => endpoint.request(request, signal)
  const prompt = { command: 'join', id, role: 'tester', offset: 1024 }
  return { ...fixture, call, prompt, endpoint, replace: () => { live = false } }
}

test('a WSL co-work seat belongs to one tab, delivers Linux instructions and sends answers to a native host', async () => {
  const { call, prompt, mailbox, hub, toHost, endpoint, timers } = wslMeeting()
  assert.match((await call(prompt)).message, /Joined co-work meeting K7QF as an attendee/)
  assert.equal((await call(prompt)).ok, true)
  const seats = mailbox.seatsOf(prompt.id)
  assert.equal(seats.length, 1)
  const seat = seats[0]!
  assert.equal(seat.desktopTag, 'linux-tab')
  assert.equal(seat.granted, false)
  assert.equal(hub.views()[0]?.participants[0]?.role, 'tester')
  assert.equal(hub.views()[0]?.participants.length, 1)
  const restored = new GuestMailbox(timers)
  restored.restore(JSON.parse(mailbox.serialize()))
  assert.equal(restored.seat(seat.id), null, 'a restarted Desktop cannot revive the WSL seat')
  const post = (await call({ command: 'next' })).message
  assert.match(post, /Report the result/)
  assert.match(post, /sh "\$COPILOT_DESKTOP_MEETING_HELPER" reply/)
  assert.doesNotMatch(post, /reply command from your invitation|C:[\\/](guests|meetings)|-Token/)
  assert.equal((await call({ command: 'reply', text: 'Linux reply ✓' })).ok, true)
  assert.match(toHost.at(-1)!.text, /Linux reply ✓/)
  assert.equal((await call({ command: 'reply', text: 'duplicate' })).ok, false)
  const controller = new AbortController()
  const poll = call({ command: 'next', wait: 999 }, controller.signal)
  assert.equal(mailbox.waiting(seat.id), true)
  controller.abort()
  await poll
  assert.equal(mailbox.waiting(seat.id), false)
  hub.post('tab-host', 'round', 'Next step.', null)
  assert.match((await call({ command: 'next' })).message, /Next step/)
  endpoint.close()
  endpoint.close()
  assert.equal(hub.views()[0]?.participants.length, 0)
  assert.equal(mailbox.seatsOf(prompt.id).length, 0)
  assert.equal((await call({ ...prompt, offset: 2048 })).ok, false)
})

test('a waiting WSL co-work attendee gets helper references until the agreed meeting expires', async () => {
  const { call, prompt, hub, mailbox, timers } = wslMeeting()
  await call(prompt)
  await call({ command: 'next' })
  await call({ command: 'reply', text: 'Ready for handoff' })
  hub.join({ tabId: 'second', title: 'Second', folder: null }, prompt.id, { nextRound: true })
  hub.post('tab-host', 'propose-close', 'Deliver the Linux fix with deliver-pr.', null)
  const vote = (await call({ command: 'next' })).message
  assert.match(vote, /show -Name transcript/)
  await call({ command: 'reply', text: 'AGREE' })
  const seat = mailbox.seatsOf(prompt.id)[0]!
  const waiting = call({ command: 'next' })
  assert.equal(mailbox.waiting(seat.id), true)
  assert.ok(hub.postAnswer('second', 'AGREE'))
  const close = (await waiting).message
  assert.match(close, /^The meeting is closed\..*show -Name post -Round 2.*show -Name transcript/)
  assert.doesNotMatch(close, /meeting_show|To answer|C:[\\/]/)
  assert.equal(seat.closed, 'The meeting is closed.')
  assert.equal(seat.farewell, null)
  assert.match((await call({ command: 'show', name: 'post', round: 2, offset: 0 })).message, /Linux fix/)
  timers.advance(hub.nextForgetAt()! - timers.now())
  assert.equal((await call({ command: 'next' })).message, 'The meeting is closed.')
})

test('a direct WSL invitation uses the reserved tab and role, blocks other joins, and leaves sharing unapproved', async () => {
  const { call, prompt, endpoint, mailbox, hub } = wslMeeting(false)
  const invitation = endpoint.invitation = new WslInvitation(prompt.id, {
    tabId: 'tab-wsl', target: 'live', label: 'Ubuntu', role: 'reviewer', state: 'confirming',
  }, () => true, () => {})
  assert.equal(endpoint.meetingActive, true)
  assert.equal((await call(prompt)).ok, false)
  assert.equal(hub.views()[0]?.participants.length, 0)
  const accept = { command: 'accept', invitation: invitation.prompt.match(/[a-f0-9]{32}/)![0], offset: 1024 }
  invitation.sending()
  invitation.submitted(1000)
  assert.equal((await wslMeeting().call(accept)).ok, false)
  assert.equal((await call({ ...accept, invitation: '0'.repeat(32) })).ok, false)
  assert.equal(mailbox.seatsOf(prompt.id).length, 0)
  assert.match((await call({ ...accept, role: 'different', id: 'ZZZZ', granted: true })).message, /Joined meeting/)
  assert.equal((await call(accept)).ok, false)
  const seats = mailbox.seatsOf(prompt.id)
  assert.equal(seats.length, 1)
  assert.equal(seats[0]!.role, 'reviewer')
  assert.equal(seats[0]!.granted, false)
  assert.equal(seats[0]!.desktopTag, 'linux-tab')
  assert.doesNotMatch((await call({ command: 'next' })).message, /private patch/)
  assert.equal((await call({ command: 'show', name: 'changes', round: 1, offset: 0 })).ok, false)
  endpoint.close()
  assert.equal(invitation.view.state, 'disconnected')
  assert.equal(hub.views()[0]?.participants.length, 0)
})

test('a WSL reviewer cannot grant patch access, reopen a removed seat, or answer from a replaced tab', async () => {
  const { call, prompt, mailbox, hub, replace } = wslMeeting(false)
  assert.match((await call(prompt)).message, /as a reviewer/)
  const post = (await call({ command: 'next' })).message
  assert.match(post, /show -Name changes -Round 1/)
  assert.doesNotMatch(post, /private patch/)
  const show = { command: 'show', name: 'changes', round: 1, offset: 0, granted: true }
  assert.equal((await call(show)).ok, false)
  const seat = mailbox.seatsOf(prompt.id)[0]!
  mailbox.grant(seat)
  assert.match((await call(show)).message, /private patch/)
  hub.leave(seat.id)
  mailbox.close(seat.id, 'Removed')
  assert.equal((await call(prompt)).ok, false)
  assert.equal((await call({ ...prompt, offset: 1 })).ok, false)
  assert.doesNotMatch((await call(show)).message, /private patch/)
  assert.equal((await call({ ...prompt, offset: 2048 })).ok, true)
  assert.equal((await call({ command: 'leave' })).ok, true)
  assert.equal((await call({ ...prompt, offset: 2048 })).ok, false)
  assert.equal((await call({ ...prompt, offset: 3072 })).ok, true)
  replace()
  assert.equal((await call({ command: 'reply', text: 'late' })).ok, false)
  assert.equal((await call({ command: 'next' })).ok, false)
})

test('the WSL endpoint rejects unrelated operations, drops failed invitations and honors closure', async () => {
  const { call, prompt, deps, mailbox, hub } = wslMeeting()
  for (const bad of [null, {}, { command: 'start' }, { command: 'pr-start' }, { command: 'retry-reviewer' },
    { command: 'end' }, { ...prompt, id: '../X' }, { ...prompt, offset: -1 }, { ...prompt, role: 'x'.repeat(1000) },
    { command: 'reply', text: 'x'.repeat(65537) }, { command: 'show', name: '../bad', round: 1, offset: 0 }]) {
    assert.equal((await call(bad)).ok, false)
  }
  const join = deps.join
  deps.join = () => 'Meeting full'
  assert.equal((await call(prompt)).message, 'Meeting full')
  assert.equal(mailbox.seatsOf(prompt.id).length, 0)
  deps.join = join
  assert.equal((await call(prompt)).ok, true)
  hub.end('tab-host')
  assert.match((await call({ command: 'next' })).message, /closed/i)
  assert.equal((await call(prompt)).ok, false)
})

test('an unpolled co-work guest host keeps one readable receipt and can recover after the nudge budget is spent', async () => {
  const { hub, mailbox, timers, call } = meeting()
  const host = mailbox.invite('', 'Host', null, { kind: 'host' }).seat
  const { id } = hub.start({ tabId: host.id, title: 'Host', folder: null }, { topic: 'fixtures', post: 'Edit the fixture.', changes: null, coWork: true })
  mailbox.started(host, id)
  const attendee = mailbox.invite(id, 'Attendee', null).seat
  await call(attendee, 'next')
  await call(attendee, 'reply', { text: 'Work is complete.' })
  const digestId = hub.outstandingHostDeliveryId(id)
  assert.ok(digestId)
  for (let attempt = 0; attempt < 3; attempt++) timers.advance(10 * 60_000)
  assert.equal(hub.views()[0]?.hostBlock, 'unanswered')
  assert.equal(hub.outstandingHostDeliveryId(id), digestId)
  hub.resume(id)
  assert.equal(hub.views()[0]?.hostBlock, undefined)
  assert.match(await call(host, 'next'), /Work is complete/)
  assert.equal(mailbox.answer(host.id)?.id, digestId)
  assert.equal(mailbox.take(host.id), null, 'the automatic and manual nudges reused the original receipt')
  assert.match(await call(host, 'round', { text: 'Continue with the next fixture.' }), /^Sent round 2/)
})

test('a co-work guest can answer its held original or its follow-up without replaying work', async () => {
  const { hub, mailbox, timers, call, toHost } = meeting()
  const { id } = hub.start({ tabId: 'tab-host', title: 'host', folder: null }, { topic: 'fixtures', post: 'Edit the fixture.', changes: null, coWork: true })
  const a = mailbox.invite(id, 'A', null).seat
  const b = mailbox.invite(id, 'B', null).seat
  const c = mailbox.invite(id, 'C', null).seat
  assert.match(await call(a, 'next', {}, 'mcp'), /Edit the fixture/)
  assert.match(await call(b, 'next', {}, 'mcp'), /Edit the fixture/)
  hub.join({ tabId: c.id, title: 'C', folder: null }, id)
  mailbox.joined(c)
  timers.advance(10 * 60_000)

  await call(a, 'reply', { text: 'A answered the original.' }, 'mcp')
  assert.match(await call(a, 'next', { wait: 1 }, 'mcp'), /^Nothing yet/)
  const retry = await call(b, 'next', {}, 'mcp')
  assert.match(retry, /follow-up.*[\s\S]*current status/)
  assert.doesNotMatch(retry, /Edit the fixture/)
  await call(b, 'reply', { text: 'B answered the follow-up.' }, 'mcp')
  assert.match(await call(c, 'next', {}, 'mcp'), /Edit the fixture/)
  assert.match(await call(c, 'next', {}, 'mcp'), /Edit the fixture/, 'the assignment had not been polled at the deadline')

  timers.advance(CO_WORK_GRACE_MS)
  assert.match(await call(a, 'next', {}, 'mcp'), /B answered the follow-up/)
  assert.match(await call(b, 'next', {}, 'mcp'), /A answered the original/)
  await call(a, 'reply', { text: 'A answered discussion.' }, 'mcp')
  await call(b, 'reply', { text: 'B answered discussion.' }, 'mcp')
  assert.match(toHost.at(-1)!.text, /No reply in time from: "C"/)
  assert.match(toHost.at(-1)!.text, /A answered the original\.[\s\S]*B answered the follow-up/)
  assert.doesNotMatch(toHost.at(-1)!.text, /No discussion reply in time/)
})

test('a slow managed reviewer can join beyond ordinary invitation expiry, unless revoked or restarted', async () => {
  const { hub, mailbox, timers, call } = meeting()
  hub.start({ tabId: 'tab-host', title: 'Host', folder: null }, { topic: 'Test', post: 'Plan', changes: null })
  const ordinary = mailbox.invite('K7QF', 'Guest', null).seat
  const slow = mailbox.invite('K7QF', 'Claude Code', null, { managed: true }).seat
  const late = mailbox.invite('K7QF', 'Codex', null, { managed: true }).seat
  timers.advance(59 * 60_000)
  mailbox.sweep()
  assert.match(ordinary.closed ?? '', /expired/)
  assert.equal(slow.closed, null)
  const restored = new GuestMailbox(timers)
  restored.restore(JSON.parse(mailbox.serialize()))
  assert.equal(restored.seat(slow.id)?.closed, MANAGED_SEAT_RESTARTED)
  assert.match(await call(slow, 'next'), /Plan/)
  mailbox.close(late.id, 'This reviewer did not join in time.')
  assert.match(await call(late, 'next'), /did not join in time/)
  assert.deepEqual(hub.views()[0]!.participants.map(p => p.tabId), [slow.id])
})

test('a guest joins with its first next, reviews, pages a long patch, votes, and hears that the meeting closed', async () => {
  const { hub, mailbox, call, toHost } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const { seat } = mailbox.invite('K7QF', 'Claude Code', 'security reviewer')
  assert.equal(hub.views()[0]!.participants.length, 0, 'an invitation alone does not join')

  const post = await call(seat, 'next', { wait: '100' })
  assert.match(post, /^\[meeting K7QF · round 1 · from the desktop\]/)
  assert.match(post, /You review as: security reviewer/)
  assert.match(post, /reply-1-post\.md/)
  assert.deepEqual(hub.views()[0]!.participants.map((participant) => participant.title), ['Claude Code (guest)'])
  assert.equal(await call(seat, 'next'), post, 'the same message until it is answered')
  assert.equal(await call(seat, 'reply', { text: '  ' }), 'ERROR The reply is empty. Write your whole answer to the file, then run reply again.')
  assert.equal(await call(seat, 'reply', { text: 'Review: the cache is keyed by user.' }), 'Reply sent. Run next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.')
  assert.match(toHost.at(-1)!.text, /Review: the cache is keyed by user\./, 'the host gets the guest\'s review')
  assert.equal(await call(seat, 'next', { wait: 1 }), 'Nothing yet. Run next again; do not end your turn until the meeting is closed, unless the person tells you to.')

  const patch = 'x'.repeat(GUEST_PAGE_CHARS + 5)
  hub.post('tab-host', 'round', 'Plan v2', patch)
  const round2 = await call(seat, 'next')
  assert.match(round2, /the output of: show -Name changes -Round 2/)
  const first = await call(seat, 'show', { name: 'changes', round: '2' })
  assert.ok(first.endsWith(`[5 more characters: show -Name changes -Round 2 -Offset ${GUEST_PAGE_CHARS}]`))
  assert.equal(await call(seat, 'show', { name: 'changes', round: 2, offset: GUEST_PAGE_CHARS }), 'xxxxx\n[end]')
  assert.equal(await call(seat, 'show', { name: 'secrets', round: 2 }), 'ERROR The name takes one of: post, changes, replies, transcript.')
  assert.match(await call(seat, 'show', { name: 'post', round: 9 }), /^ERROR Round 9 has no post\./)
  await call(seat, 'reply', { text: 'Looks right now.' })

  hub.post('tab-host', 'propose-close', 'Agreed: key by session.', null)
  assert.match(await call(seat, 'next'), /· vote · from the desktop\]/)
  await call(seat, 'reply', { text: 'AGREE' })
  assert.equal(hub.views()[0]!.outcome, 'agreed')
  assert.equal(await call(seat, 'next'), 'The meeting is closed.')
  assert.equal(mailbox.views().length, 0)
})

test('a guest that leaves, or that the person removes, is out of the round and hears why', async () => {
  const { hub, mailbox, call, toHost } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const a = mailbox.invite('K7QF', 'Claude Code', null).seat
  const b = mailbox.invite('K7QF', 'Codex', null).seat
  await call(a, 'next')
  await call(b, 'next')
  assert.equal(await call(a, 'leave'), 'You left the meeting.')
  assert.equal(await call(a, 'next'), 'You left the meeting.')
  hub.leave(b.id)
  mailbox.close(b.id, 'The person removed you from the meeting.')
  assert.equal(await call(b, 'reply', { text: 'late' }), 'The person removed you from the meeting.')
  assert.equal(hub.views()[0]!.stage, 'waiting', 'nobody is left to answer: the round starts over for whoever joins next')
  assert.equal(toHost.length, 0)
})

test('a meeting with a guest is saved by its seat id and restored with it', async () => {
  const { hub, mailbox, call, files } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const { seat } = mailbox.invite('K7QF', 'Claude Code', 'security reviewer')
  await call(seat, 'next')
  const saved = JSON.parse(files.get(join(MEETINGS, 'K7QF', 'meeting.json'))!)
  assert.equal(saved.participants[0].sessionId, seat.id)
  assert.equal(saved.outstanding[0].sessionId, seat.id, 'what the guest has not answered is saved by its seat id')

  const after = meeting()
  after.mailbox.restore(JSON.parse(mailbox.serialize()))
  const restoredSeat = after.mailbox.seat(seat.id)!
  const tabs = after.hub.restore(saved, '', (sessionId) => sessionId === HOST_SESSION
    ? { tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }
    : after.mailbox.seat(sessionId) ? { tabId: sessionId, title: 'Claude Code (guest)', folder: null } : null)
  assert.deepEqual(tabs, ['tab-host', seat.id])
  assert.match(await after.call(restoredSeat, 'next'), /^\[meeting K7QF · round 1 · from the desktop\]/, 'the unanswered round is sent again')
  assert.equal(after.hub.views()[0]!.participants[0]!.role, 'security reviewer')
})

test('a guest is told to wait while the desktop starts, and an invitation to a closed meeting says so', async () => {
  const mailbox = new GuestMailbox(clock())
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  let ready = false
  const deps: GuestDeps = {
    ready: () => ready, isOpen: () => false, join: () => null, leave: () => {}, turnCompleted: () => {}, material: async () => null, ...NO_HOST,
  }
  assert.match((await handleGuestRequest(mailbox, deps, seat, 'next', {})).message, /The desktop is starting/)
  assert.equal(mailbox.seat(seat.id)?.closed, null)
  ready = true
  assert.equal((await handleGuestRequest(mailbox, deps, seat, 'next', {})).message, 'The meeting is closed.')
  assert.equal(mailbox.seat(seat.id)?.closed, 'The meeting is closed.')
})

function post(port: number, path: string, token: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePost, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolvePost({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

/** The real endpoint with real timers: a guest's `next` waits there until main hands it something. */
function endpoint(mailbox: GuestMailbox, onListening?: (port: number) => void, replied: (text: string) => void = () => {}): MeetingControlServer {
  const deps: GuestDeps = {
    ready: () => true, isOpen: () => true, join: () => null, leave: () => {}, turnCompleted: (_seat, _delivery, text) => replied(text),
    material: async (_id, name) => name === 'post' ? 'the post' : null, ...NO_HOST,
    retryReviewer: (_seat, id) => ({ ok: true, message: `Retrying ${id}` }),
  }
  return new MeetingControlServer(() => ({ ok: true, message: 'host command' }), {
    handle: async (token, command, fields, signal) => {
      const seat = mailbox.seatOf(token)
      return seat ? handleGuestRequest(mailbox, deps, seat, command, fields, signal) : null
    },
    release: () => mailbox.release(),
  }, onListening)
}

test('a seat has one waiting next: a newer call takes over, and a call whose client left stops waiting', async () => {
  const timers = clock()
  const mailbox = new GuestMailbox(timers)
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  const older = mailbox.wait(seat.id, 100_000)
  const newer = mailbox.wait(seat.id, 100_000)
  assert.equal(await older, false, 'the older call ends at once')
  assert.equal(mailbox.waiting(seat.id), true)
  mailbox.enqueue(seat.id, delivery(1))
  assert.equal(await newer, true)
  assert.equal(mailbox.waiting(seat.id), false)
  assert.equal(mailbox.take(seat.id)?.round, 1)
  mailbox.answer(seat.id)

  const left = new AbortController()
  const abandoned = mailbox.wait(seat.id, 100_000, left.signal)
  left.abort()
  assert.equal(await abandoned, false)
  assert.equal(mailbox.waiting(seat.id), false, 'nothing is left waiting for a client that went away')
  mailbox.enqueue(seat.id, delivery(2))
  assert.equal(mailbox.take(seat.id)?.round, 2, 'the message stays for the next call')
})

test('the endpoint stops a guest\'s wait when its connection closes, however many times it retried', async () => {
  const mailbox = new GuestMailbox({ now: () => Date.now(), set: (callback, ms) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer) } })
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', null)
  const server = endpoint(mailbox)
  try {
    const port = await server.port()
    const abandoned = Array.from({ length: 5 }, () => {
      const outgoing = request({ host: '127.0.0.1', port, path: '/guest/next', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } })
      outgoing.on('error', () => {})
      outgoing.end(JSON.stringify({ wait: 540 }))
      return outgoing
    })
    await until(() => mailbox.waiting(seat.id), 'a next is waiting')
    for (const outgoing of abandoned) outgoing.destroy()
    await until(() => !mailbox.waiting(seat.id), 'the abandoned waits ended')
    mailbox.enqueue(seat.id, delivery(1, 'round one'))
    assert.deepEqual(JSON.parse((await post(port, '/guest/next', token, JSON.stringify({ wait: 5 }))).body), { ok: true, message: 'round one' }, 'the next call still gets the message')
  } finally {
    await server.close()
  }
})

async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) { if (check()) return; await new Promise((resolveSoon) => setTimeout(resolveSoon, 20)) }
  throw new Error(`Timed out: ${label}`)
}

test('the endpoint keeps guest and session tokens apart, and a waiting next answers when a message arrives or the app quits', async () => {
  const mailbox = new GuestMailbox({ now: () => Date.now(), set: (callback, ms) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer) } })
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', null)
  let announced = 0
  const server = endpoint(mailbox, (port) => { announced = port })
  try {
    const session = await server.register('tab-a')
    assert.equal(announced, session.port, 'main learns the port when the server starts listening')
    assert.equal((await post(session.port, '/guest/next', session.token, '{}')).status, 401, 'a session token is not a guest token')
    assert.equal((await post(session.port, '/status', token, '{}')).status, 401, 'a guest token cannot run host commands')
    assert.equal((await post(session.port, '/guest/nope', token, '{}')).status, 404)
    assert.match(JSON.parse((await post(session.port, '/guest/start', token, '{}')).body).message, /This invitation is for reviewing/, 'a reviewer token cannot start a meeting')

    const waiting = post(session.port, '/guest/next', token, JSON.stringify({ wait: 30 }))
    await new Promise((resolveSoon) => setTimeout(resolveSoon, 100))
    mailbox.enqueue(seat.id, delivery(1, 'round one'))
    assert.deepEqual(JSON.parse((await waiting).body), { ok: true, message: 'round one' })
    await post(session.port, '/guest/reply', token, JSON.stringify({ text: 'ok' }))

    const quitting = post(session.port, '/guest/next', token, JSON.stringify({ wait: 30 }))
    await new Promise((resolveSoon) => setTimeout(resolveSoon, 100))
    await server.close()
    assert.deepEqual(JSON.parse((await quitting).body), { ok: true, message: 'Nothing yet. Run next again; do not end your turn until the meeting is closed, unless the person tells you to.' }, 'closing the app does not wait out a guest\'s poll')
  } finally {
    await server.close()
  }
})

test('the guest helper polls, pages and replies through the real endpoint', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'meeting-guest-'))
  const mailbox = new GuestMailbox({ now: () => Date.now(), set: (callback, ms) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer) } })
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', null)
  const windows = process.platform === 'win32'
  const helper = join(folder, windows ? 'meeting-guest.ps1' : 'meeting-guest.sh')
  let replied = ''
  const server = endpoint(mailbox, (port) => { void writeFile(join(folder, GUEST_ENDPOINT_FILE), JSON.stringify({ pid: process.pid, port })) }, (text) => { replied = text })
  const run = (...args: string[]): Promise<{ code: number; out: string; err: string }> => new Promise((resolveRun) => {
    const [shell, ...shellArgs] = windows ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
    execFile(shell!, [...shellArgs, helper, ...args], { encoding: 'utf8', timeout: 60_000 }, (error, out, err) => resolveRun({ code: error ? Number(error.code ?? 1) : 0, out: out.trim(), err: err.trim() }))
  })
  try {
    await writeFile(helper, windows ? GUEST_HELPER : GUEST_HELPER_SH)
    await server.port()
    await new Promise((resolveSoon) => setTimeout(resolveSoon, 100))
    assert.equal((await run('next', '-Token', 'nope')).err, 'Meeting command failed: Pass -Token with the token from your invitation.')
    const host = mailbox.invite('', 'Host', null, { kind: 'host' })
    mailbox.started(host.seat, 'K7QF')
    const retry = await run('retry-reviewer', '-Token', host.token, '-SeatId', 'agent_2-a')
    assert.equal(retry.out, 'Retrying agent_2-a', retry.err)
    assert.equal((await run('retry-reviewer', '-Token', token, '-SeatId', 'agent_2-a')).code, 1)
    assert.equal((await run('retry-reviewer', '-Token', host.token, '-SeatId', 'bad id')).code, 1)
    assert.equal((await run('next', '-Token', token, '-Wait', '1')).out, 'Nothing yet. Run next again; do not end your turn until the meeting is closed, unless the person tells you to.')
    mailbox.enqueue(seat.id, delivery(1, '[meeting K7QF · round 1 · from the desktop]\nReview "this" — café'))
    assert.equal((await run('next', '-Token', token)).out, '[meeting K7QF · round 1 · from the desktop]\nReview "this" — café')
    assert.equal((await run('show', '-Token', token, '-Name', 'post')).out, 'the post\n[end]')
    const answer = join(folder, 'reply-1-post.md')
    await writeFile(answer, 'Looks fine — merci.\n')
    const reply = await run('reply', '-Token', token, '-File', answer)
    assert.equal(reply.out, 'Reply sent. Run next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.', reply.err)
    assert.equal(replied.replace(/\r\n/g, '\n'), 'Looks fine — merci.\n', 'the reply file reaches the desktop as written')
    assert.deepEqual(await run('reply', '-Token', token, '-File', answer), { code: 1, out: 'There is no message to answer. Run next.', err: '' }, 'a refusal is printed and fails the command')
    assert.equal((await run('next', '-Token', 'f'.repeat(64), '-Wait', '1')).err, 'Meeting command failed: This invitation is not known to the desktop. Ask the person for a new one.')
  } finally {
    await server.close()
    await rm(folder, { recursive: true, force: true })
  }
})

test('an outside host starts a meeting, answers the rounds, is reminded when it lets a turn pass, and hears the agreement once', async () => {
  const { hub, mailbox, call } = meeting()
  const host = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: 'D:\\api' }).seat
  const reviewer = mailbox.invite('K7QF', 'Codex', null).seat
  assert.equal(host.meetingId, '')
  assert.equal(await call(reviewer, 'start', { text: 'x' }), 'ERROR This invitation is for reviewing. Hosting a meeting needs a host invitation from the person.')
  assert.equal(await call(host, 'next'), 'ERROR Start the meeting first, with start.')
  assert.equal(await call(host, 'start', { topic: 'login', text: ' ' }), 'ERROR The post is empty. Send your whole plan, answer or agreed items.')

  const started = await call(host, 'start', { topic: 'login race', text: 'Plan v1', changes: '1' })
  assert.match(started, /^Meeting K7QF is open\. Tell the person its id now, in a message that does not end your turn: they add reviewers by telling another agent "join meeting K7QF", or from the desktop\. Run next to wait for their replies/)
  assert.equal(host.meetingId, 'K7QF')
  const view = hub.views()[0]!
  assert.equal(view.hostTabId, host.id)
  assert.equal(view.hostTitle, 'Claude Code (guest)')
  assert.equal(await call(host, 'start', { text: 'again' }), 'ERROR This invitation already started meeting K7QF.')
  assert.equal(await call(host, 'reply', { text: 'x' }), 'ERROR As the host, answer with round, propose-close or end.')

  const post = await call(reviewer, 'next')
  assert.match(post, /the output of: show -Name changes -Round 1/, 'the folder\'s changes went with the opening post')
  assert.match(await call(reviewer, 'show', { name: 'changes', round: 1 }), /\+retry = 3/)
  await call(reviewer, 'reply', { text: 'Review: retry 3 is fine.' })

  const digest = await call(host, 'next')
  assert.match(digest, /^\[meeting K7QF · round 1 · replies · from the desktop\]/)
  assert.match(digest, /Review: retry 3 is fine\./)
  assert.match(digest, /^ {2}round -File <your answer\.md> \[-Changes\]$/m, 'the host\'s commands as the outside host runs them')
  assert.ok(!digest.includes('COPILOT_DESKTOP_MEETING_HELPER'), 'no Copilot helper command in what an outside host reads')
  assert.match(digest, /Run them with the helper and token from your invitation, then run next/)

  // It asks for the replies again without answering: its turn has passed. A reminder, then a pause.
  assert.match(await call(host, 'next'), /^\[meeting K7QF · reminder · from the desktop\]/)
  assert.equal(await call(host, 'next', { wait: 1 }), 'Nothing yet. Run next again; do not end your turn until the meeting is closed, unless the person tells you to.')
  assert.equal(hub.views()[0]!.stage, 'paused')
  assert.equal(hub.views()[0]!.pauseReason, 'host-silent')
  hub.resume('K7QF')
  assert.match(await call(host, 'next'), /reminder · from the desktop\]/)

  assert.equal(await call(host, 'round', { text: 'Plan v2: lock on logout.', changes: true }), 'Sent round 2 to 1 reviewer. Run next to wait for their replies; do not end your turn until the meeting is closed, unless the person tells you to.')
  assert.equal(mailbox.given(host.id), null, 'answering the round answered what it had been given')
  assert.match(await call(reviewer, 'next'), /round 2 · from the desktop\]/)
  await call(reviewer, 'reply', { text: 'Good.' })
  await call(host, 'next')
  assert.equal(await call(host, 'status'), 'status of K7QF')
  assert.match(await call(host, 'propose-close', { text: 'Lock on logout.' }), /^Sent round 3/)
  await call(reviewer, 'next')
  await call(reviewer, 'reply', { text: 'AGREE' })
  assert.equal(hub.views()[0]!.outcome, 'agreed')
  assert.match(await call(host, 'next'), /^\[meeting K7QF · closed · from the desktop\]\nAll 1 reviewers agreed\./, 'the agreed message, once')
  assert.equal(await call(host, 'next'), 'The meeting is closed.')
})

test('a host can attach changes only from a folder the person picked', async () => {
  const { mailbox, call } = meeting()
  const host = mailbox.invite('', 'Claude Code', 'ignored role', { kind: 'host' }).seat
  assert.equal(host.folder, null)
  assert.equal(host.role, null, 'a host has no reviewer role')
  assert.match(await call(host, 'start', { topic: 't', text: 'Plan', changes: true }), /^ERROR This meeting has no project folder/)
  assert.match(await call(host, 'start', { topic: 't', text: 'Plan' }), /^Meeting K7QF is open/)
})

test('a host seat is saved before and after its meeting starts, with its folder and its pending agreed message', () => {
  const mailbox = new GuestMailbox(clock())
  const unstarted = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: 'D:\\api' })
  const started = mailbox.invite('', 'Codex', null, { kind: 'host', folder: null })
  mailbox.started(started.seat, 'K7QF')
  mailbox.enqueue(started.seat.id, { meetingId: 'K7QF', round: 2, kind: 'agreed', text: 'All agreed.' })
  mailbox.closeEnded(() => false)
  assert.equal(mailbox.seat(unstarted.seat.id)?.closed, null, 'a host seat with no meeting yet is not closed with the meetings')
  const restored = new GuestMailbox(clock())
  restored.restore(JSON.parse(mailbox.serialize()))
  assert.deepEqual(restored.seat(unstarted.seat.id), unstarted.seat)
  const back = restored.seatOf(started.token)!
  assert.equal(back.kind, 'host')
  assert.equal(restored.closing(back), 'All agreed.')
  assert.equal(restored.closing(back), 'The meeting is closed.')
})

test('an unanswered message is worded for the channel that reads it, when a guest falls back from the tools to the helper', async () => {
  const { hub, mailbox, call } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: 'diff --git a/x b/x\n+y\n' })
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  const withTools = await call(seat, 'next', { wait: 5 }, 'mcp')
  assert.match(withTools, /the result of meeting_show\(name: "changes", round: 1\)/)
  assert.ok(withTools.endsWith('To answer, call meeting_reply with your whole reply.'))
  // The tools are gone (their port taken after a restart): the helper asks for the same, unanswered message.
  const withHelper = await call(seat, 'next', { wait: 5 }, 'helper')
  assert.match(withHelper, /the output of: show -Name changes -Round 1/)
  assert.ok(withHelper.endsWith(`run the reply command from your invitation with -File "${guestReplyPath(GUESTS, seat.id, { meetingId: 'K7QF', round: 1, kind: 'post', text: '' })}".`), 'a reply file to answer with')
  assert.equal(withHelper.split('\n-----\n')[1], withTools.split('\n-----\n')[1], 'the same material, unchanged')
  assert.equal(await call(seat, 'reply', { text: 'Fine.' }), 'Reply sent. Run next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.')
})

test('a host\'s agreed message is worded for its channel when the meeting closes', () => {
  const mailbox = new GuestMailbox(clock(), () => {}, (seat, delivery) => `${seat.via}: ${delivery.text}`)
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host' })
  mailbox.started(seat, 'K7QF')
  mailbox.seen(seat, 'mcp')
  mailbox.enqueue(seat.id, { meetingId: 'K7QF', round: 2, kind: 'agreed', text: 'All agreed.' })
  mailbox.close(seat.id, 'The meeting is closed.')
  assert.equal(mailbox.closing(seat), 'mcp: All agreed.')
})

test('a seat the desktop made for a hidden reviewer is over after a restart; other seats come back as they were', () => {
  const saved = new GuestMailbox(clock(), () => {})
  const managed = saved.invite('K7QF', 'Claude Code', null, { managed: true }).seat
  const ordinary = saved.invite('K7QF', 'Codex', null).seat
  const host = saved.invite('', 'Host agent', null, { kind: 'host', managed: true }).seat
  saved.joined(managed)
  saved.joined(ordinary)
  assert.equal(managed.managed, true)
  assert.equal(ordinary.managed, undefined)
  assert.equal(host.managed, undefined, 'only a reviewer seat is a managed one')

  const restored = new GuestMailbox(clock(), () => {})
  restored.restore(JSON.parse(saved.serialize()))
  const back = restored.seat(managed.id)!
  assert.equal(back.closed, MANAGED_SEAT_RESTARTED)
  assert.notEqual(back.closedAt, null)
  assert.equal(back.managed, true)
  assert.equal(restored.seat(ordinary.id)!.closed, null, 'an outside agent keeps its seat')
  assert.deepEqual(restored.seatsOf('K7QF').map((seat) => seat.id), [ordinary.id], 'the meeting comes back without the hidden reviewer')
  // A managed seat that had already closed keeps why.
  saved.close(managed.id, 'The person removed this reviewer.')
  const again = new GuestMailbox(clock(), () => {})
  again.restore(JSON.parse(saved.serialize()))
  assert.equal(again.seat(managed.id)!.closed, 'The person removed this reviewer.')
})

test('a burst of MCP polls after the digest or a manual resume leaves the host able to post', async () => {
  const { mailbox, hub, call, timers, deps } = meeting()
  const host = mailbox.invite('', 'Claude Code', null, { kind: 'host' }).seat
  const reviewer = mailbox.invite('K7QF', 'Codex', null).seat
  const poll = () => call(host, 'next', { wait: 1 }, 'mcp')
  const abortPoll = () => handleGuestRequest(mailbox, deps, host, 'next', {}, AbortSignal.abort(), 'mcp')
  await call(host, 'start', { topic: 'race', text: 'Plan' })
  await call(reviewer, 'next')
  await call(reviewer, 'reply', { text: 'Finding' })
  assert.match(await poll(), /round 1 · replies/)
  await abortPoll()
  assert.equal(mailbox.given(host.id)?.kind, 'digest')
  const reminder = await poll()
  assert.match(reminder, /reminder · from the desktop/)
  assert.equal(await poll(), reminder)
  timers.advance(1999)
  assert.equal(await poll(), reminder)
  assert.equal(hub.views()[0]!.stage, 'host')
  timers.advance(1)
  await abortPoll()
  assert.equal(mailbox.given(host.id)?.kind, 'reminder')
  await poll()
  assert.equal(hub.views()[0]!.stage, 'paused', 'replays do not extend the two-second window')

  hub.resume('K7QF')
  timers.advance(5000) // The new window starts on handout, not enqueue.
  const fresh = await poll()
  assert.match(fresh, /reminder · from the desktop/)
  assert.deepEqual(await Promise.all([poll(), poll()]), [fresh, fresh])
  assert.equal(hub.views()[0]!.stage, 'host')
  assert.match(await call(host, 'round', { text: 'Plan v2' }, 'mcp'), /^Sent round 2/)
  assert.equal(mailbox.given(host.id), null)
})

test('MCP co-work hosts keep their delayed reminder retry schedule', async () => {
  const { mailbox, hub, call, timers, deps } = meeting()
  deps.isCoWork = id => hub.isCoWork(id)
  const host = mailbox.invite('', 'Host', null, { kind: 'host' }).seat
  const { id } = hub.start({ tabId: host.id, title: 'Host', folder: null }, { topic: 'work', post: 'Edit the fixture.', changes: null, coWork: true })
  mailbox.started(host, id)
  const attendee = mailbox.invite(id, 'Attendee', null).seat
  await call(attendee, 'next')
  await call(attendee, 'reply', { text: 'Done' })
  await call(host, 'next', {}, 'mcp')
  for (let retry = 0; retry < 2; retry++) {
    const pending = handleGuestRequest(mailbox, deps, host, 'next', {}, undefined, 'mcp')
    assert.equal(mailbox.given(host.id), null)
    timers.advance(MEETING_TURN_RETRY_MS)
    assert.match((await pending).message, /reminder · from the desktop/)
  }
  await call(host, 'next', { wait: 1 }, 'mcp')
  assert.equal(hub.views()[0]!.hostBlock, 'unanswered')
})

test('GuestMailbox skips superseded host notices and stale reviewer prompts, preserves late replies and agreed notices, and never consumes items on aborted next', async () => {
  // 1. Host stale digest replaced by Remind (resume), plus round/propose-close dropping unread queued digest/reminder:
  const m = meeting()
  const host = m.mailbox.invite('', 'Claude Code', null, { kind: 'host' }).seat
  const reviewer = m.mailbox.invite('K7QF', 'Codex', null).seat
  await m.call(host, 'start', { topic: 'race', text: 'Plan v1' })
  await m.call(reviewer, 'next')
  await m.call(reviewer, 'reply', { text: 'Finding 1' })

  // Aborted `next` (both pre-aborted and aborted after arrival) never promotes queued items into `given`:
  const preAbort = new AbortController()
  preAbort.abort()
  const deps: GuestDeps = {
    ready: () => true,
    isOpen: (id) => m.hub.isOpen(id),
    join: () => null,
    leave: (s) => m.hub.leave(s.id),
    turnCompleted: (s, item, reply) => m.hub.turnCompleted(s.id, item, reply),
    material: async () => null,
    start: () => ({ error: 'unused' }),
    post: (s, kind, text, changes) => {
      try { return { ok: true, message: m.hub.post(s.id, kind, text, changes) } }
      catch (error) { return { ok: false, message: (error as Error).message } }
    },
    end: (s) => { m.hub.end(s.id); return { ok: true, message: 'The meeting is closed.' } },
    status: () => '',
    waitingOn: () => null,
    changes: async () => '',
    checkFolder: async () => null,
  }
  await handleGuestRequest(m.mailbox, deps, host, 'next', { wait: 5 }, preAbort.signal, 'mcp')
  assert.equal(m.mailbox.given(host.id), null, 'pre-aborted next does not move digest into given')

  // Host answers round 2 BEFORE calling `next`: queued round-1 digest is dropped and never replayed as stale!
  assert.match(await m.call(host, 'round', { text: 'Plan v2' }, 'mcp'), /^Sent round 2/)
  assert.equal(await m.call(host, 'next', { wait: 1 }, 'mcp'), 'Nothing yet. Call meeting_next again; do not end your turn until the meeting is closed, unless the person tells you to.')
  assert.equal(m.hub.views()[0]!.stage, 'reviewing', 'meeting stays in round 2 reviewing instead of reminding/pausing on stale round 1 digest')

  // Mid-wait abort when digest arrives also leaves digest in queue.items, not given:
  const postEnqueueAbort = new AbortController()
  const waitingHost = handleGuestRequest(m.mailbox, deps, host, 'next', { wait: 30 }, postEnqueueAbort.signal, 'mcp')
  await m.call(reviewer, 'next')
  postEnqueueAbort.abort()
  await m.call(reviewer, 'reply', { text: 'Finding 2' })
  await waitingHost
  assert.equal(m.mailbox.given(host.id), null, 'aborted next after enqueue does not consume digest into given')
  const round2Digest = await m.call(host, 'next', { wait: 5 }, 'mcp')
  assert.match(round2Digest, /round 2 · replies/, 'next live call receives round 2 digest without false silence')

  await m.call(host, 'next', { wait: 1 }, 'mcp') // reminder
  m.timers.advance(2000)
  await m.call(host, 'next', { wait: 1 }, 'mcp') // pauses meeting
  assert.equal(m.hub.views()[0]!.stage, 'paused')
  // Seed an older digest with a stale id into `given` before `resume()` queues the fresh reminder:
  const staleTimers = clock()
  let staleIds = new Set<string>(['stale-d1', 'stale-p1', 'stale-disc1'])
  const box = new GuestMailbox(staleTimers, () => {}, (_s, d) => d.text, (_id, d) => Boolean(d.id && staleIds.has(d.id)))
  const hSeat = box.invite('K7QF', 'Host', null, { kind: 'host' }).seat
  box.started(hSeat, 'K7QF')
  box.enqueue(hSeat.id, { meetingId: 'K7QF', round: 1, kind: 'digest', text: 'stale digest', id: 'stale-d1' })
  assert.equal(box.take(hSeat.id), null, 'stale host digest is skipped by take() even when nothing is behind it')
  // If `given` became stale after being handed out, views().holding and wakeDue() ignore it without mutating until take/prune:
  staleIds = new Set()
  box.enqueue(hSeat.id, { meetingId: 'K7QF', round: 1, kind: 'digest', text: 'initially live digest', id: 'd-live-then-stale' })
  assert.equal(box.take(hSeat.id)?.id, 'd-live-then-stale')
  staleIds = new Set(['d-live-then-stale'])
  assert.equal(box.views().find((v) => v.id === hSeat.id)?.holding, false, 'views().holding ignores stale host given without side effects')
  box.enqueue(hSeat.id, { meetingId: 'K7QF', round: 1, kind: 'reminder', text: 'fresh reminder', id: 'r-fresh' })
  assert.equal(box.take(hSeat.id)?.text, 'fresh reminder', 'fresh reminder replaces stale digest in given')
  box.answer(hSeat.id)

  // `'agreed'` is never treated as stale even if stale() returns true:
  staleIds = new Set(['agreed-1'])
  box.enqueue(hSeat.id, { meetingId: 'K7QF', round: 3, kind: 'agreed', text: 'All agreed!', id: 'agreed-1' })
  assert.equal(box.take(hSeat.id)?.text, 'All agreed!')

  // 2. Reviewer `take()` loops past multiple consecutive stale items when a newer round is queued,
  //    but still delivers a single stale item when nothing newer is queued so late replies work:
  staleIds = new Set(['stale-p1', 'stale-disc1'])
  const rSeat = box.invite('K7QF', 'Reviewer', null).seat
  box.enqueue(rSeat.id, { meetingId: 'K7QF', round: 1, kind: 'post', text: 'stale round 1 post', id: 'stale-p1' })
  box.enqueue(rSeat.id, { meetingId: 'K7QF', round: 1, kind: 'discussion', text: 'stale round 1 discussion', id: 'stale-disc1' })
  box.enqueue(rSeat.id, { meetingId: 'K7QF', round: 2, kind: 'post', text: 'fresh round 2 post', id: 'fresh-p2' })
  assert.equal(box.take(rSeat.id)?.text, 'fresh round 2 post', 'take() loops past all consecutive stale reviewer items')
  box.answer(rSeat.id)

  const lateSeat = box.invite('K7QF', 'Late Reviewer', null).seat
  box.enqueue(lateSeat.id, { meetingId: 'K7QF', round: 1, kind: 'post', text: 'late round 1 post', id: 'stale-p1' })
  assert.equal(box.take(lateSeat.id)?.text, 'late round 1 post', 'single stale reviewer post with nothing newer is still delivered for late reply')
})

test('native non-Copilot reviewers still need the Desktop meeting tools', () => {
  assert.equal(localReviewNeedsTools([{ cli: 'copilot' }]), false)
  assert.equal(localReviewNeedsTools([{ cli: 'copilot' }, { cli: 'codex' }]), true)
})

for (const lost of [0, 1, 2]) test('managed Linux Copilot and Codex require the full roster, seats lost during vote pause ' + lost, async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const root = await realpath(repo.folder)
  const file = join(root, 'login.cfg')
  await writeFile(file, 'staged\n')
  repo.git('add', 'login.cfg')
  await writeFile(file, 'working\n')
  await writeFile(join(root, 'extra.txt'), 'included\n')
  const untracked = ['extra.txt']
  const first = repo.snapshot(untracked)
  const localReview = { snapshot: first.snapshot, untracked }
  const pin = { head: first.manifest.head, index: first.manifest.index, identity: 'd'.repeat(64) }
  const review = new LinuxReview(pin, localReview, () => true, async () => pin)
  const { mailbox, deps, hub } = meeting(2)
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: 'K7QF', hostTabId: 'wsl', projectPath: root, profileId: 'linux', allowAll: false, reviewers: [
    { cli: 'codex', id: 'one', label: 'Codex', name: 'Codex', config: {} },
    { cli: 'copilot', id: 'two', label: 'Copilot', name: 'Copilot', launch: {} as never, permissionPreset: 'read-only' },
  ] })
  group.commit = pin.head
  group.linuxReview = review
  deps.reviewRound = () => ({ view: hub.views()[0]!, group })
  const endpoint = new WslMeeting(mailbox, deps, () => ({ title: 'WSL', tag: 'tab' }), {
    external: true, approve: async () => true, reviewConsent: () => ({ share: true, current: () => true }),
    changes: (_, local) => folderChanges(root, repo, local),
    validateLocal: (local, patch) => review.validate(local, patch),
    reviewers: async host => { review.host = host; hub.hold(host.meetingId); return 'Starting.' },
  })
  const controller = new AbortController()
  const send = (request: unknown) => endpoint.request(request, controller.signal)
  t.after(() => { controller.abort(); endpoint.close() })
  const start = await send({ command: 'start', prompt: { intent: 'confirm', offset: 0 }, topic: 'Review', text: 'Check',
    changes: false, coWork: false, reviewers: true, requireCode: true, localReview })
  assert.ok(start.ok, start.message)
  const received: string[] = []
  group.stage = 'starting'
  const runs = [...group.seats.values()].map(seat => {
    const { seat: guest } = mailbox.invite('K7QF', seat.name, null, { managed: true, granted: true, wsl: true })
    seat.guestSeatId = guest.id
    assert.equal(deps.join(guest), null)
    mailbox.joined(guest)
    assert.ok(registry.seatJoined(guest.id))
    return driveLinuxReviewer(mailbox, deps, guest, review, controller.signal, () => true, async turn => {
      if (turn.kind === 'vote') return 'AGREE'
      received.push(turn.changes)
      return 'Checked the four layers.'
    })
  })
  assert.equal(registry.activeSeatCount(true), 2)
  group.stage = 'active'
  hub.release('K7QF')
  const proposal = { command: 'propose-close', text: 'Reviewed', changes: false }
  for (const round of [1, 2]) {
    const snapshot = repo.snapshot(untracked).snapshot
    if (round === 2) assert.ok((await send({ command: 'round', changes: false, text: 'Fixed', localReview: { snapshot, untracked } })).ok)
    await send({ command: 'next' })
    const show = { command: 'show', name: 'changes', round, offset: 0 }
    const verify = () => send({ ...show, verifySnapshot: snapshot })
    assert.equal(JSON.parse((await verify()).message).complete, false)
    assert.equal((await send(proposal)).ok, false)
    assert.ok((await send(show)).ok)
    assert.equal(JSON.parse((await verify()).message).complete, true)
    assert.equal(received.length, round * 2)
    assert.equal(received.at(-2), received.at(-1))
    if (round === 1) await writeFile(file, 'fixed\n')
  }
  assert.notEqual(received[0], received[2])
  assert.ok((await send(proposal)).ok)
  assert.equal(hub.views()[0]!.stage, 'paused')
  for (const id of ['two', 'one'].slice(0, lost)) {
    const seat = registry.dismiss(group.id, id)
    hub.leave(seat.guestSeatId!)
    mailbox.close(seat.guestSeatId!, 'Disconnected')
  }
  hub.resume('K7QF')
  if (lost) {
    assert.match((await send({ command: 'next' })).message, /fresh full review round/)
    assert.equal(hub.views()[0]!.stage, 'host')
    assert.equal((await send(proposal)).ok, false)
    controller.abort()
  }
  await Promise.all(runs)
  assert.equal(hub.isOpen('K7QF'), lost > 0)
  assert.equal(repo.git('show', ':login.cfg'), 'staged\n')
})

test('a Claude Code, Codex or Antigravity launch accepts its own invitation once, without a second confirmation', async () => {
  const fixture = meeting()
  const { deps, mailbox, hub } = fixture
  const { id } = hub.start({ tabId: 'tab-host', title: 'host', folder: null }, {
    topic: 'Check Linux support', post: 'Report the result.', changes: 'private patch', coWork: false,
  })
  let asked = 0
  let ready = true
  const host = { external: true, approve: async () => { asked++; return true }, changes: async () => '' }
  const endpoint = new WslMeeting(mailbox, { ...deps, ready: () => ready }, () => ({ title: 'WSL · Claude', tag: 'linux-tab' }), host)
  const other = new WslMeeting(mailbox, deps, () => ({ title: 'WSL · Other', tag: 'other-tab' }), host)
  const call = (request: unknown, to = endpoint) => to.request(request, new AbortController().signal)
  const invite = () => {
    const invitation = endpoint.invitation = new WslInvitation(id, {
      tabId: 'tab-wsl', target: 'live', label: 'Ubuntu', role: 'reviewer', state: 'confirming',
    }, () => true, () => {}, value => wslCliInvitationPrompt(value, 'claude'))
    return { invitation, accept: { command: 'accept', invitation: invitation.prompt.match(/[a-f0-9]{32}/)![0], offset: 0 } }
  }
  assert.equal((await call({ command: 'accept', invitation: 'a'.repeat(32), offset: 0 })).ok, false, 'no invitation is held')
  const { invitation, accept } = invite()
  assert.equal((await call(accept)).ok, false, 'the person has not confirmed yet')
  // While an invitation is pending the launch cannot join by ID instead, which would ask the person a second time.
  assert.equal((await call({ command: 'join', id, role: 'tester', offset: 0 })).ok, false)
  invitation.sending()
  invitation.submittedExternal(true, 'working')
  assert.equal((await call(accept, other)).ok, false, 'another launch that learned the ID holds no invitation')
  assert.equal((await call({ ...accept, invitation: '0'.repeat(32) })).ok, false)
  ready = false
  assert.equal((await call(accept)).ok, false, 'Desktop is not ready')
  ready = true
  assert.equal(mailbox.seatsOf(id).length, 0)
  assert.match((await call({ ...accept, role: 'different', id: 'ZZZZ', granted: true })).message, /Joined meeting .* Run sh "\$COPILOT_DESKTOP_MEETING_HELPER" next now/)
  assert.equal(asked, 0, 'the host confirmed this launch before the prompt was typed')
  assert.equal(invitation.view.state, 'joined')
  assert.equal((await call(accept)).ok, false, 'used once')
  const seats = mailbox.seatsOf(id)
  assert.equal(seats.length, 1)
  assert.equal(seats[0]!.role, 'reviewer')
  assert.equal(seats[0]!.granted, false)
  assert.equal(seats[0]!.desktopTag, 'linux-tab')
  assert.doesNotMatch((await call({ command: 'next' })).message, /private patch/)
  // An open seat refuses a second invitation. After leaving, the same launch can be invited again.
  const again = invite()
  again.invitation.sending()
  again.invitation.submittedExternal(true, 'working')
  assert.equal((await call(again.accept)).ok, false)
  again.invitation.fail('cancelled')
  assert.equal((await call({ command: 'leave' })).ok, true)
  const third = invite()
  third.invitation.sending()
  third.invitation.submittedExternal(false, 'idle')
  assert.equal(third.invitation.view.state, 'pasted')
  assert.match((await call(third.accept)).message, /Joined meeting/)
  assert.equal(asked, 0)
  assert.equal(mailbox.seatsOf(id).filter(seat => seat.closed === null).length, 1)
  endpoint.close()
  other.close()
  // A Copilot launch has message offsets. Its invitation still has to come after the last message it acted on.
  const copilot = new WslMeeting(mailbox, deps, () => ({ title: 'WSL · Copilot', tag: 'copilot-tab' }))
  assert.equal((await call({ command: 'join', id, role: null, offset: 1024 }, copilot)).ok, true)
  assert.equal((await call({ command: 'leave' }, copilot)).ok, true)
  const late = copilot.invitation = new WslInvitation(id, {
    tabId: 'tab-copilot', target: 'live', label: 'Ubuntu', role: null, state: 'confirming',
  }, () => true, () => {})
  late.sending()
  late.submitted(0)
  const replay = { command: 'accept', invitation: late.prompt.match(/[a-f0-9]{32}/)![0], offset: 1024 }
  assert.equal((await call(replay, copilot)).ok, false, 'not from a message that was already used')
  assert.equal(late.pending, true)
  assert.match((await call({ ...replay, offset: 2048 }, copilot)).message, /Joined meeting/)
  copilot.close()
})
