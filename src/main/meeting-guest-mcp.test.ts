import { writeFile } from 'node:fs/promises'
import { repository } from './test/meeting-repository.js'
import { folderChanges } from './meeting-folder-changes.js'
import { MeetingReviewerRegistry } from './meeting-reviewers.js'
import assert from 'node:assert/strict'
import { createServer, request, ServerResponse } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { MeetingHub, realMeetingTimers } from './meeting.js'
import { meetingWaitingOn } from './meeting-contact.js'
import { GuestMailbox, GUEST_PAGE_CHARS, GUEST_STAY_IN_TURN, guestDeliveryText, handleGuestRequest, SHARED_READ_MS, type GuestDeps } from './meeting-guests.js'
import { agentName, GUEST_MCP_INSTRUCTIONS, GUEST_MCP_TOOLS, guestMcpInstructions, GuestMcpServer, GuestMcpSessions, handleMcpMessage, type McpAnswer } from './meeting-guest-mcp.js'
import { loopbackPeerPid } from './loopback-peer.js'
import { roundPaths } from './meeting-messages.js'

const MEETINGS = join('C:', 'meetings')
/** The person's yes or no, as the grants answer it. */
const granted = (yes: boolean): 'allowed' | 'denied' => yes ? 'allowed' : 'denied'
const realTimers = realMeetingTimers
const STAY = GUEST_STAY_IN_TURN
const FIRST_MESSAGE = `Call meeting_next for your first message. Answer each message with meeting_reply, then call meeting_next again; ${STAY}.`
const REJOINED_HOST = `Rejoined meeting K7QF as host. Call meeting_next for the reviewers' replies. Answer each round first, then call meeting_next again; ${STAY}.`
const REPLY_SENT = `Reply sent. Call meeting_next for the next message; ${STAY}.`
const JOIN_FIRST = 'Call meeting_join first, with the meeting id or invitation the person gave you, or meeting_start to host a meeting. After a restart, pass the seat key you were given as the invitation.'

/** A hub with a host, guests wired to it as main wires them, and an MCP client talking to `handleMcpMessage`. */
function meeting(ids: string[] = []): {
  hub: MeetingHub; mailbox: GuestMailbox; deps: GuestDeps; sessions: GuestMcpSessions; files: Map<string, string>; toHost: string[]
  rpc(sessionId: string | undefined, method: string, params?: unknown, id?: number | null): Promise<McpAnswer>
  tool(sessionId: string, name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>
} {
  const files = new Map<string, string>()
  const toHost: string[] = []
  const mailbox: GuestMailbox = new GuestMailbox(realTimers, () => {}, (seat, item) => guestDeliveryText(seat, item, hub.folderOf(item.meetingId), join('C:', 'guests')))
  const hub: MeetingHub = new MeetingHub(() => MEETINGS, {
    deliver: (tabId, item) => {
      if (tabId === 'tab-host') { if (item.kind !== 'add-dir') toHost.push(item.text); return }
      if (item.kind === 'add-dir') return
      mailbox.enqueue(tabId, item)
    },
    cancel: (meetingId, tabId) => mailbox.cancel(meetingId, tabId),
    write: (_meetingId, path, text) => files.set(path, text),
    changed: () => mailbox.closeEnded((id) => hub.isOpen(id)),
    notify: () => {},
    sessionIdOf: (tabId) => tabId,
  }, () => ({ maxRounds: 6, roundTimeoutMinutes: 10 }), realTimers, () => ids.shift() ?? 'K7QF')
  const deps: GuestDeps = {
    ready: () => true,
    isOpen: (id) => hub.isOpen(id),
    isCoWork: (id) => hub.isCoWork(id),
    coWorkHandoffRound: (id, seatId) => hub.coWorkHandoffRound(id, seatId),
    join: (seat) => { try { hub.join({ tabId: seat.id, title: `${seat.name} (guest)`, folder: null }, seat.meetingId, { role: seat.role }); return null } catch (error) { return (error as Error).message } },
    leave: (seat) => hub.leave(seat.id),
    turnCompleted: (seat, item, reply) => hub.turnCompleted(seat.id, item, reply),
    material: async (id, name, round) => {
      const paths = roundPaths(hub.folderOf(id)!, round)
      return files.get(name === 'transcript' ? paths.transcript : paths[name]) ?? null
    },
    start: (seat, topic, post, changes, coWork) => {
      try { return { meetingId: hub.start({ tabId: seat.id, title: `${seat.name} (guest)`, folder: seat.folder }, { topic, post, changes, coWork: coWork === true }).id } }
      catch (error) { return { error: (error as Error).message } }
    },
    post: (seat, kind, text, changes) => {
      try { return { ok: true, message: hub.post(seat.id, kind, text, changes) } } catch (error) { return { ok: false, message: (error as Error).message } }
    },
    end: (seat) => { hub.end(seat.id); return { ok: true, message: 'The meeting is closed.' } },
    status: (seat) => `status of ${seat.meetingId}`,
    waitingOn: (seat) => {
      const view = hub.views().find((candidate) => candidate.id === seat.meetingId)
      return view ? meetingWaitingOn(view, seat.id) : null
    },
    changes: async () => 'diff --git a/login.cfg b/login.cfg\n+retry = 3\n',
    checkFolder: async (folder) => folder.startsWith('D:\\') ? null : `${folder} is not a folder.`,
    // The person says yes, unless a test says otherwise.
    approveChanges: async () => 'allowed' as const,
    approveMaterial: async () => 'allowed' as const,
  }
  const sessions = new GuestMcpSessions()
  let nextId = 1
  const rpc = (sessionId: string | undefined, method: string, params: unknown = {}, id: number | null = nextId++): Promise<McpAnswer> =>
    handleMcpMessage(sessions, mailbox, deps, sessionId, { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params })
  const tool = async (sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
    const answer = await rpc(sessionId, 'tools/call', { name, arguments: args })
    const result = (answer.body as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
    return { text: result.content[0]!.text, isError: result.isError === true }
  }
  return { hub, mailbox, deps, sessions, files, toHost, rpc, tool }
}

test('MCP co-work hosts and attendees exchange work requests on the same meeting', async (t) => {
  const { hub, mailbox, rpc, tool } = meeting(['K7QF', 'M2NB'])
  t.after(() => hub.dispose())
  const host = (await rpc(undefined, 'initialize')).sessionId!
  const api = (await rpc(undefined, 'initialize')).sessionId!
  const tests = (await rpc(undefined, 'initialize')).sessionId!
  const request = { topic: 'API fixtures', post: 'API and tests each own their own workspace.', coWork: true }
  assert.equal((await tool(host, 'meeting_start', { ...request, reviewers: true })).isError, true)
  const previousHostInvitation = mailbox.invite('', 'Outside host', null, { kind: 'host' })
  assert.equal((await tool(host, 'meeting_start', { ...request, invitation: previousHostInvitation.token })).isError, true)
  assert.deepEqual(hub.views(), [])
  assert.match((await tool(host, 'meeting_start', request)).text, /^Co-work meeting K7QF is open/)
  assert.match((await tool(host, 'meeting_start', { ...request, coWork: false })).text, /different meeting mode/)

  const { token } = mailbox.invite('K7QF', 'Tests', 'test fixtures')
  const apiJoin = await tool(api, 'meeting_join', { meeting: 'K7QF', name: 'API' })
  assert.match(apiJoin.text, /Joined co-work meeting K7QF/)
  assert.match(apiJoin.text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  const testsJoin = await tool(tests, 'meeting_join', { invitation: token })
  assert.match(testsJoin.text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.match(testsJoin.text, /scope your person authorized/)
  assert.doesNotMatch((await tool(api, 'meeting_next')).text, /Review only/i)
  assert.match((await tool(tests, 'meeting_next')).text, /API and tests each own their own workspace/)
  await tool(api, 'meeting_reply', { text: 'Tests: please update the payload in the API fixture.' })
  await tool(tests, 'meeting_reply', { text: 'Ready to update the fixture.' })
  assert.match((await tool(tests, 'meeting_next')).text, /please update the payload/)
  assert.match((await tool(api, 'meeting_next')).text, /valid requests addressed to you/)
  await tool(tests, 'meeting_reply', { text: 'Updated and verified the fixture.' })
  await tool(api, 'meeting_reply', { text: 'API checks complete.' })
  const hostReply = await tool(host, 'meeting_next')
  assert.match(hostReply.text, /Updated and verified the fixture/)
  assert.match(hostReply.text, /meeting_round/)
  assert.doesNotMatch(hostReply.text, /end your turn/)
  assert.equal((await tool(host, 'meeting_end')).isError, false)
  assert.equal((await tool(api, 'meeting_next')).text, 'The meeting is closed.', 'no agreement, no handoff notice')
  assert.match((await tool(host, 'meeting_start', { ...request, coWork: false })).text, /^Meeting M2NB is open/)
})

test('a co-work attendee can recover the agreed handoff before switching to a separate plan review', async (t) => {
  const { hub, rpc, tool } = meeting(['K7QF', 'M2NB'])
  t.after(() => hub.dispose())
  const host = (await rpc(undefined, 'initialize')).sessionId!
  const attendee = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex-mcp-client' } })).sessionId!
  const late = (await rpc(undefined, 'initialize')).sessionId!
  const assignment = 'Codex, fix the fixture in your workspace via deliver-pr. Require plan and PR review through merge.'
  const handoff = 'Codex owns the fixture. Deliver through merge with deliver-pr. Awaiting scope confirmation.'
  await tool(host, 'meeting_start', { topic: 'Fixtures', post: assignment, coWork: true })
  await tool(attendee, 'meeting_join', { meeting: 'K7QF' })
  assert.match((await tool(attendee, 'meeting_next')).text, /fix the fixture/)
  await tool(attendee, 'meeting_reply', { text: 'Ready for a handoff. No edits.' })
  await tool(host, 'meeting_next')
  await tool(host, 'meeting_propose_close', { items: handoff })
  const vote = (await tool(attendee, 'meeting_next')).text
  assert.ok(vote.includes(handoff))
  assert.equal((await tool(late, 'meeting_join', { meeting: 'K7QF' })).isError, false)
  await tool(attendee, 'meeting_reply', { text: 'AGREE' })
  const closed = hub.views()[0]!
  assert.equal(closed.outcome, 'agreed')
  assert.equal(hub.agreedPost('K7QF', closed.hostTabId), null)
  assert.equal((await tool(late, 'meeting_next')).text, 'The meeting is closed.', 'joining during a vote does not make a voter')
  assert.equal((await tool(attendee, 'meeting_status')).text, 'The meeting is closed.')
  const close = (await tool(attendee, 'meeting_next')).text
  assert.match(close, /^The meeting is closed\./)
  assert.match(close, /meeting_show\(name: "post", round: 2\)/)
  assert.match(close, /meeting_show\(name: "transcript"\)/)
  assert.match(vote, /meeting_show\(name: "transcript"\)/)
  assert.match(close, /before starting or joining another meeting/i)
  assert.match(close, /preflight.*agreed plan review.*before.*branch.*edit/i)
  assert.doesNotMatch(close, /meeting_reply|To answer|C:[\\/]|\bAGREE\b/)
  assert.equal((await tool(attendee, 'meeting_next')).text, close, 'retrying a lost answer is safe')
  assert.ok((await tool(attendee, 'meeting_show', { name: 'post', round: 2 })).text.includes(handoff))
  assert.ok((await tool(attendee, 'meeting_show', { name: 'transcript' })).text.includes(assignment))

  const plan = 'Plan for the authorized fix'
  assert.match((await tool(attendee, 'meeting_start', { topic: 'Review', post: plan })).text, /^Meeting M2NB is open/)
  const transcript = (await tool(attendee, 'meeting_show', { name: 'transcript' })).text
  assert.ok(transcript.includes(plan))
  assert.ok(!transcript.includes(assignment), 'the new seat reads only the new meeting')
  const planHost = hub.views().find(view => view.id === 'M2NB')!.hostTabId
  const reviewer = (await rpc(undefined, 'initialize')).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: 'M2NB' })
  await tool(reviewer, 'meeting_next')
  await tool(reviewer, 'meeting_reply', { text: 'Ready to vote.' })
  await tool(attendee, 'meeting_next')
  await tool(attendee, 'meeting_propose_close', { items: plan })
  await tool(reviewer, 'meeting_next')
  assert.equal(hub.agreedPost('M2NB', planHost), null)
  await tool(reviewer, 'meeting_reply', { text: 'AGREE' })
  assert.equal(hub.agreedPost('M2NB', planHost), plan)
  assert.equal((await tool(reviewer, 'meeting_next')).text, 'The meeting is closed.', 'ordinary reviewers have no handoff')
})

test('MCP co-work instructions, host rejoin, desktopTag timing, Antigravity guards, and onDesktopTag change firing', async (t) => {
  for (const client of [null, 'codex-cli', 'claude-code']) {
    assert.match(guestMcpInstructions(client), /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  }
  assert.match(GUEST_MCP_INSTRUCTIONS, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)

  const { hub, mailbox, deps, sessions } = meeting(['K7QF'])
  t.after(() => hub.dispose())
  const joinedTags: Array<string | null> = []
  const tagEvents: Array<{ seatId: string; tag: string | null }> = []
  const baseJoin = deps.join
  deps.join = (seat) => { joinedTags.push(seat.desktopTag); return baseJoin(seat) }
  deps.onDesktopTag = (seat) => { tagEvents.push({ seatId: seat.id, tag: seat.desktopTag }) }

  const call = (sessionId: string | undefined, method: string, params: unknown = {}, desktopTag: string | null = null,
    antigravityTabTag?: () => Promise<string | null>, signal?: AbortSignal) =>
    handleMcpMessage(sessions, mailbox, deps, sessionId, { jsonrpc: '2.0', id: 1, method, params }, signal, desktopTag, antigravityTabTag)
  const textOf = (answer: McpAnswer) => {
    const result = (answer.body as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
    return { text: result.content[0]!.text, isError: result.isError === true }
  }

  const hostTag = 'a'.repeat(32)
  const claudeTag = 'b'.repeat(32)
  const agyTag = 'c'.repeat(32)
  const invitedTag = 'd'.repeat(32)
  const recoveredTag = 'e'.repeat(32)

  // Start co-work host and verify host rejoin includes own-workspace rule.
  const hostSession = (await call(undefined, 'initialize', { clientInfo: { name: 'claude-code' } }, hostTag)).sessionId!
  const started = textOf(await call(hostSession, 'tools/call', { name: 'meeting_start', arguments: { topic: 'Shared', post: 'Work in own workspace.', coWork: true } }, hostTag))
  assert.match(started.text, /^Co-work meeting K7QF is open/)
  const hostKey = /invitation: "([a-f0-9]{64})"/.exec(started.text)![1]!
  const hostRecovered = (await call(undefined, 'initialize', { clientInfo: { name: 'claude-code' } }, hostTag)).sessionId!
  const rejoinedHost = textOf(await call(hostRecovered, 'tools/call', { name: 'meeting_join', arguments: { invitation: hostKey } }, hostTag))
  assert.match(rejoinedHost.text, /Rejoined co-work meeting K7QF as host\. Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace\./)

  // Tagged Desktop attendee (Claude Code) has desktopTag set BEFORE deps.join without redundant onDesktopTag.
  const tagEventsBeforeClaude = tagEvents.length
  const claudeSession = (await call(undefined, 'initialize', { clientInfo: { name: 'claude-code' } }, claudeTag)).sessionId!
  const claudeJoin = textOf(await call(claudeSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'Claude' } }, claudeTag))
  assert.equal(claudeJoin.isError, false)
  assert.equal(joinedTags.at(-1), claudeTag)
  assert.equal(tagEvents.length, tagEventsBeforeClaude, 'joinById sets desktopTag before join without firing redundant onDesktopTag')
  // Repeated tool calls with the same tag do not fire onDesktopTag.
  await call(claudeSession, 'tools/call', { name: 'meeting_status', arguments: {} }, claudeTag)
  assert.equal(tagEvents.length, tagEventsBeforeClaude)

  // Antigravity Desktop attendee resolves antigravityTabTag BEFORE deps.join and only calls it once.
  let agyLookups = 0
  const agySession = (await call(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const agyJoin = textOf(await call(agySession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'Agy' } }, null, async () => { agyLookups++; return agyTag }))
  assert.equal(agyJoin.isError, false)
  assert.equal(agyLookups, 1)
  assert.equal(joinedTags.at(-1), agyTag)
  const agyKey = /invitation: "([a-f0-9]{64})"/.exec(agyJoin.text)![1]!

  // Seat recovery in another tab fires onDesktopTag once with the new tag.
  const agyRecovered = (await call(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const eventsBeforeRecovery = tagEvents.length
  const recoveredJoin = textOf(await call(agyRecovered, 'tools/call', { name: 'meeting_join', arguments: { invitation: agyKey } }, null, async () => recoveredTag))
  assert.equal(recoveredJoin.isError, false)
  assert.equal(tagEvents.length, eventsBeforeRecovery + 1)
  assert.equal(tagEvents.at(-1)?.tag, recoveredTag)

  // Invitation-based join sets desktopTag before the lazy deps.join on meeting_next.
  const { token: inviteToken } = mailbox.invite('K7QF', 'Invited', null)
  const invitedSession = (await call(undefined, 'initialize', { clientInfo: { name: 'codex-cli' } }, invitedTag)).sessionId!
  const invitedJoin = textOf(await call(invitedSession, 'tools/call', { name: 'meeting_join', arguments: { invitation: inviteToken } }, invitedTag))
  assert.equal(invitedJoin.isError, false)
  assert.equal(joinedTags.length, 2, 'invitation join is lazy until meeting_next')
  await call(invitedSession, 'tools/call', { name: 'meeting_next', arguments: { wait_seconds: 1 } }, invitedTag)
  assert.equal(joinedTags.length, 3)
  assert.equal(joinedTags.at(-1), invitedTag)

  // External agent without a Desktop tag joins with desktopTag === null.
  const externalSession = (await call(undefined, 'initialize', { clientInfo: { name: 'external-agent' } })).sessionId!
  const externalJoin = textOf(await call(externalSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'External' } }))
  assert.equal(externalJoin.isError, false)
  assert.equal(joinedTags.at(-1), null)

  // Antigravity async joinById aborts cleanly when signal aborts while lookup is pending.
  const abortController = new AbortController()
  let releaseAbortLookup!: () => void
  const abortedSession = (await call(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const abortedCall = call(abortedSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'Aborted' } }, null,
    () => new Promise<string | null>((resolveTag) => { releaseAbortLookup = () => resolveTag(agyTag) }), abortController.signal)
  abortController.abort()
  releaseAbortLookup()
  const abortedResult = textOf(await abortedCall)
  assert.equal(abortedResult.isError, true)
  assert.match(abortedResult.text, /cancelled/)
  assert.equal(joinedTags.length, 4, 'aborted joinById does not call deps.join')

  // Antigravity async joinById refuses cleanly when superseded by another join while lookup is pending.
  let releaseRacedLookup!: () => void
  const racedSession = (await call(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const firstJoin = call(racedSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'First' } }, null,
    () => new Promise<string | null>((resolveTag) => { releaseRacedLookup = () => resolveTag(agyTag) }))
  const secondJoin = textOf(await call(racedSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'Second' } }, null, async () => recoveredTag))
  assert.equal(secondJoin.isError, false)
  releaseRacedLookup()
  const firstResult = textOf(await firstJoin)
  assert.equal(firstResult.isError, true)
  assert.match(firstResult.text, /started or joined another meeting while this call waited/)
  assert.equal(joinedTags.length, 5, 'only the non-superseded join created a seat')

  // Antigravity async joinById also refuses cleanly if a meeting_start begins while lookup is pending.
  let releaseStartLookup!: () => void
  const startingSession = (await call(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const pendingJoin = call(startingSession, 'tools/call', { name: 'meeting_join', arguments: { meeting: 'K7QF', name: 'WaitStart' } }, null,
    () => new Promise<string | null>((resolveTag) => { releaseStartLookup = () => resolveTag(agyTag) }))
  sessions.get(startingSession)!.starting = true
  releaseStartLookup()
  const startBlocked = textOf(await pendingJoin)
  assert.equal(startBlocked.isError, true)
  assert.match(startBlocked.text, /earlier meeting_start is still under way/)
  assert.equal(joinedTags.length, 5, 'pending meeting_start prevents creating a seat')
})

test('initialize opens a session and agrees a protocol version; everything else needs that session', async () => {
  const { rpc } = meeting()
  const init = await rpc(undefined, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } })
  assert.equal(init.status, 200)
  assert.match(init.sessionId ?? '', /^[0-9a-f-]{36}$/)
  const result = (init.body as { result: Record<string, unknown> }).result
  assert.equal(result.protocolVersion, '2025-03-26')
  assert.deepEqual(result.serverInfo, { name: 'copilot-meeting', version: '1' })
  assert.match(String(result.instructions), /When the person asks you to join meeting K7QF, call meeting_join with meeting: "K7QF"/)
  const newer = await rpc(undefined, 'initialize', { protocolVersion: '2099-01-01' })
  assert.equal((newer.body as { result: { protocolVersion: string } }).result.protocolVersion, '2025-06-18', 'an unknown version gets the newest one')

  assert.equal((await rpc(undefined, 'tools/list')).status, 404, 'no session')
  assert.equal((await rpc('not-a-session', 'tools/list')).status, 404, 'an unknown session starts over')
  assert.equal((await rpc(init.sessionId, 'notifications/initialized', {}, null)).status, 202)
  const tools = ((await rpc(init.sessionId, 'tools/list')).body as { result: { tools: Array<{ name: string }> } }).result.tools
  assert.deepEqual(tools.map((entry) => entry.name), [
    'meeting_join', 'meeting_next', 'meeting_reply', 'meeting_show', 'meeting_leave',
    'meeting_start', 'meeting_round', 'meeting_propose_close', 'meeting_end', 'meeting_status', 'meeting_retry_reviewer',
    'pr_reviewers_start', 'pr_reviewers_wait', 'pr_reviewers_round', 'pr_reviewers_finish',
    'session_start', 'session_list', 'session_status', 'session_result',
  ])
  assert.deepEqual(((await rpc(init.sessionId, 'ping')).body as { result: unknown }).result, {})
  assert.equal(((await rpc(init.sessionId, 'resources/list')).body as { error: { code: number } }).error.code, -32601)
})

test('an agent joins with its invitation, reviews with the tools, pages the patch, votes and hears the meeting closed', async () => {
  const { hub, mailbox, rpc, tool, toHost } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', 'security reviewer')
  const session = (await rpc(undefined, 'initialize', {})).sessionId!

  assert.deepEqual(await tool(session, 'meeting_next'), { text: JOIN_FIRST, isError: true })
  assert.deepEqual(await tool(session, 'meeting_join', { invitation: 'f'.repeat(64) }), { text: 'This invitation is not known to the desktop. Ask the person for a new one.', isError: true })
  assert.deepEqual(await tool(session, 'meeting_join', { invitation: ` ${token} ` }), { text: `Joined meeting K7QF as security reviewer. ${FIRST_MESSAGE}`, isError: false })
  assert.equal(mailbox.seat(seat.id)?.via, 'mcp')

  const post = await tool(session, 'meeting_next', { wait_seconds: 5 })
  assert.match(post.text, /^\[meeting K7QF · round 1 · from the desktop\]/)
  assert.ok(post.text.endsWith('To answer, call meeting_reply with your whole reply.'), 'no reply file for an agent with the tools')
  assert.match(post.text, /the result of meeting_show\(name: "post", round: 1\)/)
  assert.deepEqual(await tool(session, 'meeting_reply', { text: ' ' }), { text: 'The reply is empty. Call meeting_reply with your whole answer.', isError: true })
  assert.deepEqual(await tool(session, 'meeting_reply', { text: 'Review: keyed by user, not session.' }), { text: REPLY_SENT, isError: false })
  assert.match(toHost.at(-1)!, /Review: keyed by user, not session\./)
  assert.deepEqual(await tool(session, 'meeting_next', { wait_seconds: 1 }), { text: `Nothing yet. Waiting for the host, fix login race. Call meeting_next again; ${STAY}.`, isError: false })

  hub.post('tab-host', 'round', 'Plan v2', 'x'.repeat(GUEST_PAGE_CHARS + 3))
  const round2 = await tool(session, 'meeting_next', { wait_seconds: 5 })
  assert.match(round2.text, /the result of meeting_show\(name: "changes", round: 2\)/)
  const page = await tool(session, 'meeting_show', { name: 'changes', round: 2 })
  assert.ok(page.text.endsWith(`[3 more characters: meeting_show(name: "changes", round: 2, offset: ${GUEST_PAGE_CHARS})]`))
  assert.equal((await tool(session, 'meeting_show', { name: 'changes', round: 2, offset: GUEST_PAGE_CHARS })).text, 'xxx\n[end]')
  assert.deepEqual(await tool(session, 'meeting_show', { name: '../secrets' }), { text: 'The name takes one of: post, changes, replies, transcript.', isError: true })
  await tool(session, 'meeting_reply', { text: 'Fine now.' })

  hub.post('tab-host', 'propose-close', 'Agreed.', null)
  assert.match((await tool(session, 'meeting_next', { wait_seconds: 5 })).text, /· vote · from the desktop\]/)
  await tool(session, 'meeting_reply', { text: 'AGREE' })
  assert.equal(hub.views()[0]!.outcome, 'agreed')
  assert.deepEqual(await tool(session, 'meeting_next', { wait_seconds: 1 }), { text: 'The meeting is closed.', isError: false })
})

test('a new session after a restart joins again with the same invitation and gets what it had not answered', async () => {
  const { hub, mailbox, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const { token } = mailbox.invite('K7QF', 'Claude Code', null)
  const first = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(first, 'meeting_join', { invitation: token })
  const post = await tool(first, 'meeting_next', { wait_seconds: 5 })
  const second = (await rpc(undefined, 'initialize', {})).sessionId!
  assert.deepEqual(await tool(second, 'meeting_next'), { text: JOIN_FIRST, isError: true })
  await tool(second, 'meeting_join', { invitation: token })
  assert.equal((await tool(second, 'meeting_next', { wait_seconds: 5 })).text, post.text, 'the message handed out stays given')
})

test('sessions are bounded: the least recently used one goes first', () => {
  let now = 0
  const sessions = new GuestMcpSessions(() => now++)
  const first = sessions.open()
  const second = sessions.open()
  for (let index = 0; index < 62; index++) sessions.open()
  assert.ok(sessions.get(first), 'used just now')
  sessions.open()
  assert.equal(sessions.get(second), null, 'the oldest unused session was dropped')
  assert.ok(sessions.get(first))
})

test('every tool has a closed input schema', () => {
  for (const tool of GUEST_MCP_TOOLS) assert.equal(tool.inputSchema.additionalProperties, false, tool.name)
})

interface HttpAnswer { status: number; body: string; headers: Record<string, string | string[] | undefined> }

function http(port: number, method: string, headers: Record<string, string>, body?: string, path = '/mcp', signal?: AbortSignal): Promise<HttpAnswer> {
  return new Promise((resolveCall, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method, headers, signal, agent: false }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolveCall({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

test('HTTP session tools work without joining a meeting, and DELETE cancels pending permission but preserves a launched tab', async t => {
  const { mailbox, deps, hub } = meeting()
  t.after(() => hub.dispose())
  const approvals: AbortSignal[] = []
  let launches = 0
  deps.sessionLauncher = async (request, tag) => ({
    projectId: request.workspace,
    async approve(signal) {
      approvals.push(signal)
      if (approvals.length === 1) return new Promise(resolve => signal.addEventListener('abort', () => resolve(false)))
      return true
    },
    async launch(control) {
      assert.equal(tag, null)
      launches++
      control.handoff()
      return {
        status: () => ({ state: 'running' }), dispose() {},
        read: async () => ({ sessionId: 'native', view: { kind: 'ready', turns: [
          { state: 'complete', prompts: [request.prompt], updates: [], answer: 'A verified answer' },
        ] } }),
      }
    },
  })
  const server = new GuestMcpServer(mailbox, deps)
  const port = (await server.listen(0))!
  t.after(() => server.close())
  const json = { 'content-type': 'application/json' }
  const open = async () => {
    const answer = await http(port, 'POST', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    return { ...json, 'mcp-session-id': String(answer.headers['mcp-session-id']) }
  }
  const call = async (headers: Record<string, string>, name: string, args: unknown) => {
    const answer = await http(port, 'POST', headers, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }))
    assert.equal(answer.status, 200)
    const result = JSON.parse(answer.body).result
    return JSON.parse(result.content[0].text)
  }
  const task = { cli: 'codex', workspace: 'Demo', prompt: 'Explain the project' }
  const first = await open()
  assert.ok((await call(first, 'session_start', [task])).error)
  const pending = await call(first, 'session_start', task)
  assert.equal(pending.state, 'awaiting-approval')
  await until(() => approvals.length === 1, 'permission dialog')
  assert.equal((await http(port, 'DELETE', first)).status, 200)
  await until(() => approvals[0]!.aborted, 'cancel permission on DELETE')
  assert.equal(launches, 0)
  const second = await open()
  const { handle, session_key } = await call(second, 'session_start', { ...task, workspace: 'Another' })
  await until(() => launches === 1, 'one launch')
  assert.equal((await call(second, 'session_status', { handle })).state, 'complete')
  const list = await call(second, 'session_list', {})
  assert.equal(list.sessions[0].handle, handle)
  assert.equal(list.sessions[0].session_key, undefined)
  assert.equal((await http(port, 'DELETE', second)).status, 200)
  const third = await open()
  assert.ok((await call(third, 'session_result', { handle })).error)
  assert.equal((await call(third, 'session_result', { handle, session_key })).answer, 'A verified answer')
  assert.deepEqual(await call(third, 'session_list', {}), { sessions: [] })
  assert.deepEqual(hub.views(), [])
})

test('reviewer seats, undelivered receipts and eviction during preflight cannot launch a session', async t => {
  const { mailbox, deps, sessions, hub, tool } = meeting()
  t.after(() => { sessions.release(); hub.dispose() })
  const task = { workspace: 'Demo', cli: 'codex', prompt: 'Read the project' }
  const reviewer = sessions.open()
  const { seat } = mailbox.invite('K7QF', 'Review', null)
  sessions.get(reviewer)!.seatId = seat.id
  let probes = 0
  let approved = false
  let done!: () => void
  const ready = new Promise<void>(resolve => { done = resolve })
  deps.sessionLauncher = async () => {
    probes++
    await ready
    return { projectId: 'demo', approve: async () => { approved = true; return false }, launch: async () => assert.fail() }
  }
  assert.match((await tool(reviewer, 'session_start', task)).text, /Reviewers cannot/)
  const owner = sessions.open()
  const response = await handleMcpMessage(sessions, mailbox, deps, owner, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_start', arguments: task },
  }, undefined, null, undefined, true)
  response.finishWrite!(false)
  assert.equal(probes, 0)
  assert.equal((await tool(owner, 'session_start', task)).isError, false)
  assert.equal(probes, 1)
  for (let i = 0; i < 64; i++) sessions.open()
  assert.equal(sessions.get(owner), null)
  done()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(approved, false)
})

test('the HTTP endpoint answers JSON on POST, refuses what a web page could send, and frees a wait when its client leaves', async () => {
  const { mailbox, deps } = meeting()
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', null)
  const ready: GuestDeps = { ...deps, isOpen: () => true, join: () => null }
  const server = new GuestMcpServer(mailbox, ready)
  const port = (await server.listen(0))!
  const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  try {
    assert.equal(server.url(), `http://127.0.0.1:${port}/mcp`)
    assert.equal((await http(port, 'POST', { ...json, origin: 'http://evil.example' }, '{}')).status, 403)
    assert.equal((await http(port, 'POST', { ...json, host: `evil.example:${port}` }, '{}')).status, 403, 'DNS rebinding')
    assert.equal((await http(port, 'GET', {})).status, 405)
    assert.equal((await http(port, 'POST', json, '{}', '/other')).status, 404)
    assert.equal((await http(port, 'POST', { 'content-type': 'text/plain' }, '{}')).status, 415)
    assert.equal((await http(port, 'POST', json, 'not json')).status, 400)
    assert.equal((await http(port, 'POST', json, '[]')).status, 400, 'no batches')

    const init = await http(port, 'POST', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))
    assert.equal(init.status, 200)
    const session = String(init.headers['mcp-session-id'])
    assert.match(session, /^[0-9a-f-]{36}$/)
    const call = (id: number, name: string, args: Record<string, unknown>): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
    const joined = await http(port, 'POST', { ...json, 'mcp-session-id': session }, call(2, 'meeting_join', { invitation: token }))
    assert.match(JSON.parse(joined.body).result.content[0].text, /^Joined meeting K7QF/)

    const abandoned = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { ...json, 'mcp-session-id': session } })
    abandoned.on('error', () => {})
    abandoned.end(call(3, 'meeting_next', { wait_seconds: 540 }))
    await until(() => mailbox.waiting(seat.id), 'meeting_next is waiting')
    abandoned.destroy()
    await until(() => !mailbox.waiting(seat.id), 'the abandoned wait ended')

    assert.equal((await http(port, 'DELETE', { 'mcp-session-id': session })).status, 200)
    assert.equal((await http(port, 'POST', { ...json, 'mcp-session-id': session }, call(4, 'meeting_next', {}))).status, 404, 'an ended session is gone')
  } finally {
    await server.close()
  }
})

test('the tag in the address a desktop tab launched its agent with goes on the seat; a malformed tag or none is ignored', async () => {
  const { mailbox, deps } = meeting()
  const server = new GuestMcpServer(mailbox, { ...deps, isOpen: () => true, join: () => null })
  const port = (await server.listen(0))!
  const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const tag = '0123456789abcdef0123456789abcdef'
  const joinFrom = async (path: string, name: string): Promise<string | null> => {
    const init = await http(port, 'POST', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), path)
    const headers = { ...json, 'mcp-session-id': String(init.headers['mcp-session-id']) }
    await http(port, 'POST', headers, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'meeting_join', arguments: { meeting: 'K7QF', name } } }), path)
    return mailbox.seatsOf('K7QF').find((seat) => seat.name === name)!.desktopTag
  }
  try {
    assert.equal(await joinFrom(`/mcp?tab=${tag}`, 'Tagged'), tag)
    assert.equal(mailbox.views().find((view) => view.name === 'Tagged')!.desktopTag, tag, 'main reads it from the views')
    assert.equal(await joinFrom('/mcp?tab=not-a-tag', 'Malformed'), null)
    assert.equal(await joinFrom('/mcp', 'Untagged'), null)
  } finally {
    await server.close()
  }
})

test('the shared Antigravity endpoint associates host and reviewer seats with the tab that owns the socket', {
  skip: !['win32', 'darwin', 'linux'].includes(process.platform),
}, async () => {
  const { mailbox, deps } = meeting()
  const tag = '0123456789abcdef0123456789abcdef'
  let tabPids = [process.pid, process.ppid]
  let lookups = 0
  const server = new GuestMcpServer(mailbox, { ...deps, isOpen: () => true, join: () => null }, undefined, async (clientPort, serverPort) => {
    lookups++
    return await loopbackPeerPid(clientPort, serverPort, tabPids) === process.pid ? tag : null
  })
  const port = (await server.listen(0))!
  const json = { 'content-type': 'application/json' }
  const callFrom = async (client: string, tool: string, args: Record<string, unknown>): Promise<void> => {
    const init = await http(port, 'POST', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: client } } }))
    const headers = { ...json, 'mcp-session-id': String(init.headers['mcp-session-id']) }
    const response = await http(port, 'POST', headers, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }))
    assert.equal(response.status, 200)
    assert.equal(JSON.parse(response.body).result.isError, undefined)
  }
  try {
    await callFrom('antigravity-client', 'meeting_start', { name: 'Host', topic: 'Review plan', post: 'Plan' })
    await callFrom('antigravity-cli', 'meeting_join', { name: 'Reviewer', meeting: 'K7QF' })
    tabPids = [process.ppid]
    await callFrom('antigravity-client', 'meeting_join', { name: 'Outside Antigravity', meeting: 'K7QF' })
    await callFrom('claude-code', 'meeting_join', { name: 'Outside Claude', meeting: 'K7QF' })
    assert.equal(lookups, 3)
    const seats = new Map(mailbox.views().map((seat) => [seat.name, seat.desktopTag]))
    assert.equal(seats.get('Host'), tag)
    assert.equal(seats.get('Reviewer'), tag)
    assert.equal(seats.get('Outside Antigravity'), null)
    assert.equal(seats.get('Outside Claude'), null)
  } finally {
    await server.close()
  }
})

test('every request over HTTP refreshes the state, so a quiet agent that asks for its status clears from the bar at once', async () => {
  const { hub, mailbox, deps } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const { seat, token } = mailbox.invite('K7QF', 'Claude Code', null)
  let refreshed = 0
  const server = new GuestMcpServer(mailbox, deps, () => { refreshed++ })
  const port = (await server.listen(0))!
  const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const call = (id: number, name: string, args: Record<string, unknown>): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  try {
    const init = await http(port, 'POST', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))
    const headers = { ...json, 'mcp-session-id': String(init.headers['mcp-session-id']) }
    await http(port, 'POST', headers, call(2, 'meeting_join', { invitation: token }))
    seat.lastSeenAt = 1
    const before = refreshed
    const status = await http(port, 'POST', headers, call(3, 'meeting_status', {}))
    assert.equal(JSON.parse(status.body).result.content[0].text, 'status of K7QF')
    await until(() => refreshed > before, 'the state was refreshed')
    assert.ok(seat.lastSeenAt > 1, 'its contact moved on before that refresh')
  } finally {
    await server.close()
  }
})

test('a taken port leaves the tools off instead of failing', async () => {
  const blocker = createServer()
  await new Promise<void>((resolveListen) => blocker.listen(0, '127.0.0.1', () => resolveListen()))
  const taken = (blocker.address() as { port: number }).port
  const server = new GuestMcpServer(new GuestMailbox(realTimers), meeting().deps)
  try {
    assert.equal(await server.listen(taken), null)
    assert.equal(server.url(), null)
  } finally {
    await server.close()
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()))
  }
})

test('a taken preferred port falls back to a free one so the tools stay on', async () => {
  const blocker = createServer()
  await new Promise<void>((resolveListen) => blocker.listen(0, '127.0.0.1', () => resolveListen()))
  const taken = (blocker.address() as { port: number }).port
  const server = new GuestMcpServer(new GuestMailbox(realTimers), meeting().deps)
  try {
    const listening = await server.listenPreferring(taken)
    assert.ok(listening, 'it listens somewhere')
    assert.equal(listening.fallback, true)
    assert.equal(server.usesFallbackPort(), true, 'the meeting bar is told the address is a fallback')
    assert.notEqual(listening.port, taken)
    assert.equal(server.url(), `http://127.0.0.1:${listening.port}/mcp`)
    const answer = await http(listening.port, 'POST', { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }))
    assert.equal(answer.status, 200, 'the fallback port answers MCP')
  } finally {
    await server.close()
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()))
  }
})

test('a free preferred port is used as is', async () => {
  const probe = createServer()
  await new Promise<void>((resolveListen) => probe.listen(0, '127.0.0.1', () => resolveListen()))
  const free = (probe.address() as { port: number }).port
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()))
  const server = new GuestMcpServer(new GuestMailbox(realTimers), meeting().deps)
  try {
    assert.deepEqual(await server.listenPreferring(free), { port: free, fallback: false })
    assert.equal(server.usesFallbackPort(), false)
  } finally {
    await server.close()
  }
})

async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) { if (check()) return; await new Promise((resolveSoon) => setTimeout(resolveSoon, 20)) }
  throw new Error(`Timed out: ${label}`)
}

test('an outside host uses the tools: start with its invitation, answer the rounds, and hear the agreement', async () => {
  const { hub, mailbox, rpc, tool } = meeting()
  const host = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: 'D:\\api' })
  const reviewer = mailbox.invite('K7QF', 'Codex', null)
  const session = (await rpc(undefined, 'initialize', {})).sessionId!
  assert.deepEqual(await tool(session, 'meeting_join', { invitation: host.token }), { text: 'This is a host invitation: call meeting_start with it.', isError: true })
  assert.deepEqual(await tool(session, 'meeting_start', { invitation: reviewer.token, topic: 't', post: 'p' }), { text: 'This invitation is for reviewing: call meeting_join with it.', isError: true })
  const started = await tool(session, 'meeting_start', { invitation: host.token, topic: 'login race', post: 'Plan v1', changes: true })
  assert.match(started.text, /^Meeting K7QF is open\. .* Call meeting_next to wait for their replies/)
  assert.equal(hub.views()[0]!.hostTabId, host.seat.id)

  // The host's MCP session starts over (the desktop restarted): meeting_start with the same invitation binds the new
  // session to its open meeting, and says so, instead of an error the agent might stop at.
  const again = (await rpc(undefined, 'initialize', {})).sessionId!
  assert.deepEqual(await tool(again, 'meeting_start', { invitation: host.token, topic: 'again', post: 'again' }),
    { text: REJOINED_HOST, isError: false })
  assert.equal((await tool(again, 'meeting_status')).text, 'status of K7QF')
  assert.equal(hub.views().length, 1, 'no second meeting')

  const other = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(other, 'meeting_join', { invitation: reviewer.token })
  assert.match((await tool(other, 'meeting_next', { wait_seconds: 5 })).text, /the result of meeting_show\(name: "changes", round: 1\)/)
  await tool(other, 'meeting_reply', { text: 'Fine.' })

  const digest = await tool(session, 'meeting_next', { wait_seconds: 5 })
  assert.match(digest.text, /round 1 · replies · from the desktop\]/)
  assert.match(digest.text, /meeting_round\(post: "<your answer>", changes: true if you changed code\)/)
  assert.match(digest.text, /meeting_propose_close\(items: "<the agreed items>"\)/)
  assert.match(digest.text, /Then call meeting_next: the next replies arrive there\./)
  assert.ok(!digest.text.includes('To answer, call meeting_reply'), 'a host gets no reviewer footer')
  assert.deepEqual(await tool(session, 'meeting_reply', { text: 'x' }), { text: 'As the host, answer with meeting_round, meeting_propose_close or meeting_end.', isError: true })
  assert.equal((await tool(session, 'meeting_propose_close', { items: 'Lock on logout.' })).text, `Sent round 2 to 1 reviewer. Call meeting_next to wait for their replies; ${STAY}.`)
  await tool(other, 'meeting_next', { wait_seconds: 5 })
  await tool(other, 'meeting_reply', { text: 'AGREE' })
  assert.match((await tool(session, 'meeting_next', { wait_seconds: 5 })).text, /^\[meeting K7QF · closed · from the desktop\]/)
  assert.equal((await tool(session, 'meeting_next', { wait_seconds: 1 })).text, 'The meeting is closed.')
  assert.equal((await tool(session, 'meeting_status')).text, 'The meeting is closed.')
  assert.equal((await tool(again, 'meeting_start', { invitation: host.token, topic: 'x', post: 'y' })).text, 'The meeting is closed.', 'no rejoining a closed meeting')
})

/** The desktop restarted: its MCP sessions are gone, its seats are kept. A client for the new sessions. */
function restarted(mailbox: GuestMailbox, deps: GuestDeps, now?: () => number): {
  open(client: string): Promise<string>
  tool(sessionId: string, name: string, args?: Record<string, unknown>): Promise<string>
} {
  const sessions = new GuestMcpSessions(now)
  return {
    open: async (client) => (await handleMcpMessage(sessions, mailbox, deps, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: client } } })).sessionId!,
    tool: async (sessionId, name, args = {}) => {
      const answer = await handleMcpMessage(sessions, mailbox, deps, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
      return (answer.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
    },
  }
}

/** The seat key a join or start without an invitation answers. */
function keyOf(text: string): string {
  const key = /call meeting_join with invitation: "([0-9a-f]{64})" to get your seat back\.$/.exec(text)?.[1]
  assert.ok(key, `no seat key in: ${text}`)
  return key
}

test('an agent joins by meeting id alone, named after its client, and a second one of the same kind gets a seat of its own', async () => {
  const { hub, mailbox, rpc, tool, toHost } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const claude = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code', version: '2' } })).sessionId!
  assert.deepEqual(await tool(claude, 'meeting_join', {}), { text: 'Pass the meeting id the person gave you, such as meeting: "K7QF", or the invitation they pasted.', isError: true })
  assert.deepEqual(await tool(claude, 'meeting_join', { meeting: 'ZZZZ' }), { text: 'There is no open meeting ZZZZ.', isError: true })
  const joined = await tool(claude, 'meeting_join', { meeting: ' k7qf ', role: 'security reviewer' })
  assert.match(joined.text, /^Joined meeting K7QF as security reviewer\. Call meeting_next for your first message\. .* Keep this seat key: /)
  assert.equal(mailbox.seatOf(keyOf(joined.text))?.name, 'Claude Code', 'the key is the seat\'s own token')
  assert.deepEqual(hub.views()[0]!.participants.map((party) => party.title), ['Claude Code (guest)'], 'joined at once: the meeting bar shows it')
  assert.deepEqual(await tool(claude, 'meeting_join', { meeting: 'K7QF' }), joined, 'joining again changes nothing, and the key comes again')

  const second = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  assert.match((await tool(second, 'meeting_join', { meeting: 'K7QF' })).text, /^Joined meeting K7QF\./)
  const codex = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex-mcp-client' } })).sessionId!
  await tool(codex, 'meeting_join', { meeting: 'K7QF' })
  const named = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  await tool(named, 'meeting_join', { meeting: 'K7QF', name: 'Opus reviewer' })
  assert.deepEqual(hub.views()[0]!.participants.map((party) => party.title), ['Claude Code (guest)', 'Claude Code 2 (guest)', 'Codex (guest)', 'Opus reviewer (guest)'])

  const post = await tool(claude, 'meeting_next', { wait_seconds: 5 })
  assert.match(post.text, /^\[meeting K7QF · round 1 · from the desktop\]/)
  assert.ok(post.text.endsWith('To answer, call meeting_reply with your whole reply.'))
  assert.deepEqual(await tool(claude, 'meeting_reply', { text: 'Keyed by user.' }), { text: REPLY_SENT, isError: false })
  for (const other of [second, codex, named]) { await tool(other, 'meeting_next', { wait_seconds: 5 }); await tool(other, 'meeting_reply', { text: 'Fine.' }) }
  assert.match(toHost.at(-1)!, /Keyed by user\./)

  // A meeting holds 8 reviewers: the ninth hears why, and no seat is left behind.
  for (let index = 0; index < 4; index++) await tool((await rpc(undefined, 'initialize', {})).sessionId!, 'meeting_join', { meeting: 'K7QF' })
  const ninth = (await rpc(undefined, 'initialize', {})).sessionId!
  assert.deepEqual(await tool(ninth, 'meeting_join', { meeting: 'K7QF' }), { text: 'Meeting K7QF already has 8 participants.', isError: true })
  assert.equal(mailbox.seatsOf('K7QF').length, 8)
  assert.deepEqual(await tool(ninth, 'meeting_next'), { text: JOIN_FIRST, isError: true })
})

test('after a restart only the seat key gets a seat back: the same name gets a new seat, and the message handed out stays given', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const first = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  const key = keyOf((await tool(first, 'meeting_join', { meeting: 'K7QF' })).text)
  const post = await tool(first, 'meeting_next', { wait_seconds: 5 })

  const desktop = restarted(mailbox, deps)
  const again = await desktop.open('claude-code')
  assert.equal(await desktop.tool(again, 'meeting_next'), JOIN_FIRST)
  assert.equal(await desktop.tool(again, 'meeting_join', { invitation: key }), `Joined meeting K7QF. ${FIRST_MESSAGE}`)
  assert.equal(mailbox.seatsOf('K7QF').length, 1, 'the same seat, not a second one')
  assert.equal(await desktop.tool(again, 'meeting_next', { wait_seconds: 5 }), post.text, 'the message handed out stays given')

  // Another agent of the same client, by id alone: a seat of its own, never the first one's.
  const other = await desktop.open('claude-code')
  assert.match(await desktop.tool(other, 'meeting_join', { meeting: 'K7QF' }), /^Joined meeting K7QF\. Call meeting_next for your first message\. .* Keep this seat key: /)
  assert.deepEqual(mailbox.seatsOf('K7QF').map((entry) => entry.name), ['Claude Code', 'Claude Code 2'])
})

test('an outside agent starts a meeting with its own folder, another of the same client reviews, and neither takes the other seat after a restart', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  const host = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  assert.deepEqual(await tool(host, 'meeting_start', { topic: 't', post: 'p', folder: 'Z:\\nowhere' }), { text: 'Z:\\nowhere is not a folder.', isError: true })
  assert.deepEqual(await tool(host, 'meeting_start', { topic: 't', post: ' ' }), { text: 'The post is empty. Send your whole plan, answer or agreed items.', isError: true })
  assert.equal(hub.views().length, 0)
  assert.equal(mailbox.views().length, 0, 'a start that failed leaves no open seat')
  const started = await tool(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: 'D:\\api', changes: true })
  assert.match(started.text, /^Meeting K7QF is open\. Tell the person its id now, in a message that does not end your turn: they add reviewers by telling another agent "join meeting K7QF", or from the desktop\. Call meeting_next .* Keep this seat key: /)
  const hostKey = keyOf(started.text)
  const seat = mailbox.seat(hub.views()[0]!.hostTabId)!
  assert.equal(seat.name, 'Claude Code')
  assert.equal(seat.folder, 'D:\\api')
  assert.equal(mailbox.seatOf(hostKey), seat)
  assert.deepEqual(await tool(host, 'meeting_start', { topic: 'again', post: 'again' }), { text: 'You are already in meeting K7QF. Close it with meeting_end first.', isError: true })
  assert.deepEqual(await tool(host, 'meeting_join', { meeting: 'K7QF' }), { text: REJOINED_HOST, isError: false })

  const reviewer = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  const reviewerKey = keyOf((await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })).text)
  assert.match((await tool(reviewer, 'meeting_next', { wait_seconds: 5 })).text, /the result of meeting_show\(name: "changes", round: 1\)/)
  await tool(reviewer, 'meeting_reply', { text: 'Fine.' })
  assert.match((await tool(host, 'meeting_next', { wait_seconds: 5 })).text, /round 1 · replies · from the desktop\]/)

  // The desktop restarts, and the reviewer happens to call first, by id alone: it does not get the host's seat.
  const desktop = restarted(mailbox, deps)
  const reviewerAgain = await desktop.open('claude-code')
  assert.match(await desktop.tool(reviewerAgain, 'meeting_join', { meeting: 'K7QF' }), /^Joined meeting K7QF\. /)
  assert.equal(await desktop.tool(reviewerAgain, 'meeting_end'), 'This invitation is for reviewing. Hosting a meeting needs a host invitation from the person.')
  const hostAgain = await desktop.open('claude-code')
  assert.equal(await desktop.tool(hostAgain, 'meeting_join', { invitation: hostKey }), REJOINED_HOST)
  assert.equal(await desktop.tool(hostAgain, 'meeting_status'), 'status of K7QF')
  assert.equal(await desktop.tool(await desktop.open('claude-code'), 'meeting_join', { invitation: reviewerKey }), `Joined meeting K7QF. ${FIRST_MESSAGE}`)
  assert.equal(hub.views().length, 1, 'no second meeting')
  assert.equal(hub.views()[0]!.hostTabId, seat.id, 'the host is still the host')
})

test('wrong meeting ids are throttled across sessions: a few typos pass, guessing does not', async () => {
  const { hub, mailbox, deps } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  let now = 0
  const desktop = restarted(mailbox, deps, () => now)
  for (const id of ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE']) assert.equal(await desktop.tool(await desktop.open('x'), 'meeting_join', { meeting: id }), `There is no open meeting ${id}.`)
  const tooMany = 'Too many wrong meeting ids in the last minute. Check the id with the person, then try again in a minute.'
  assert.equal(await desktop.tool(await desktop.open('x'), 'meeting_join', { meeting: 'FFFF' }), tooMany, 'a new session does not reset the count')
  assert.equal(await desktop.tool(await desktop.open('x'), 'meeting_join', { meeting: 'K7QF' }), tooMany, 'not even the right id, while guessing')
  now = 60_000
  assert.match(await desktop.tool(await desktop.open('x'), 'meeting_join', { meeting: 'K7QF' }), /^Joined meeting K7QF\./, 'a minute later it passes')
})

test('a start waiting on its folder check holds the session: an overlapping start or join is refused, and the session stays tied to its meeting', async () => {
  const { hub, mailbox, deps } = meeting()
  let release = (): void => {}
  const held = new Promise<null>((resolveCheck) => { release = () => resolveCheck(null) })
  const desktop = restarted(mailbox, { ...deps, checkFolder: () => held })
  const session = await desktop.open('claude-code')
  const first = desktop.tool(session, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: 'D:\\api' })
  const underWay = `Your meeting is still starting: it is waiting for the desktop to check the project folder D:\\api. Call meeting_next to wait for it; it answers with the meeting id and your seat key once the meeting is open, and ${STAY}.`
  assert.equal(await desktop.tool(session, 'meeting_start', { topic: 'other', post: 'Plan B' }), underWay)
  assert.equal(await desktop.tool(session, 'meeting_join', { meeting: 'K7QF' }), underWay)
  assert.equal(hub.views().length, 0, 'nothing started meanwhile')
  release()
  assert.match(await first, /^Meeting K7QF is open\./)
  assert.equal(hub.views().length, 1, 'one meeting')
  assert.equal(await desktop.tool(session, 'meeting_status'), 'status of K7QF', 'the session holds the meeting it started')
  assert.equal(await desktop.tool(session, 'meeting_start', { topic: 'other', post: 'Plan B' }), 'You are already in meeting K7QF. Close it with meeting_end first.')
})

test('a seat is named by what the agent passed, else by its client', () => {
  assert.equal(agentName('  Opus "reviewer" ', null), 'Opus reviewer')
  assert.equal(agentName(undefined, 'claude-code'), 'Claude Code')
  assert.equal(agentName(undefined, 'codex-mcp-client'), 'Codex')
  assert.equal(agentName(undefined, 'gemini-cli-mcp-client'), 'Gemini CLI')
  assert.equal(agentName('', null), 'Outside agent')
})

test('every answer on the way says to stay in the turn, since a meeting joined by id has no invitation to say it', async () => {
  const { rpc, tool } = meeting()
  const init = await rpc(undefined, 'initialize', {})
  assert.ok(String((init.body as { result: { instructions: string } }).result.instructions).includes(STAY))
  assert.match(GUEST_MCP_TOOLS.find((entry) => entry.name === 'meeting_next')!.description, /Keep calling it until the meeting is closed, answering each message first/)
  assert.match(GUEST_MCP_INSTRUCTIONS, /Never queue or batch polls/)
  assert.match(GUEST_MCP_TOOLS.find((entry) => entry.name === 'meeting_next')!.description, /Never queue or batch polls/)
  const host = init.sessionId!
  const started = await tool(host, 'meeting_start', { topic: 'login race', post: 'Plan v1' })
  assert.match(started.text, /Tell the person its id now, in a message that does not end your turn/)
  assert.ok(started.text.includes(STAY))
  assert.deepEqual(await tool(host, 'meeting_next', { wait_seconds: 1 }), { text: `Nothing yet. Nobody has joined yet. Call meeting_next again; ${STAY}.`, isError: false })

  const reviewer = (await rpc(undefined, 'initialize', {})).sessionId!
  assert.ok((await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })).text.includes(STAY))
  assert.deepEqual(await tool(host, 'meeting_next', { wait_seconds: 1 }), { text: `Nothing yet. Waiting for Outside agent 2 (guest). Call meeting_next again; ${STAY}.`, isError: false })
})

test('a round sent too early tells an outside host to wait with meeting_next, not to end its turn', async () => {
  const { rpc, tool } = meeting()
  const host = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(host, 'meeting_start', { topic: 'login race', post: 'Plan v1' })
  const reviewer = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })
  const answer = `The reviewers have not all answered yet. Call meeting_next to wait for their replies; ${STAY}.`
  assert.deepEqual(await tool(host, 'meeting_round', { post: 'Plan v2' }), { text: answer, isError: true })
  assert.deepEqual(await tool(host, 'meeting_propose_close', { items: 'Agreed.' }), { text: answer, isError: true })
})

test('reviewer retry uses the authenticated host seat and leaves the closing message for meeting_next', async () => {
  const { rpc, tool, deps, mailbox } = meeting()
  const host = (await rpc(undefined, 'initialize')).sessionId!
  const reviewer = (await rpc(undefined, 'initialize')).sessionId!
  const retry = (session: string, seat_id: unknown) => tool(session, 'meeting_retry_reviewer', { seat_id })
  const { seat, token } = mailbox.invite('', 'Host', null, { kind: 'host' })
  const attempts: string[] = []
  deps.retryReviewer = (party, id) => {
    assert.equal(party, seat)
    attempts.push(id)
    return { ok: true, message: 'Retry accepted' }
  }
  assert.equal((await retry(host, 'first')).isError, true)
  await tool(host, 'meeting_start', { invitation: token, topic: 'Test', post: 'Review this.' })
  await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })
  assert.match((await retry(reviewer, 'first')).text, /invitation is for reviewing/)
  for (const id of [null, 1, '', 'bad id', 'a'.repeat(81)]) assert.equal((await retry(host, id)).isError, true)
  assert.deepEqual(await retry(host, 'seat_2'), { text: 'Retry accepted', isError: false })
  await tool(host, 'meeting_end')
  seat.farewell = 'The final vote result'
  assert.equal((await retry(host, 'first')).isError, true)
  assert.equal((await tool(host, 'meeting_next')).text, 'The final vote result')
  assert.deepEqual(attempts, ['seat_2'])
})

test('a reviewer can ask where the meeting stands, but still cannot act as the host', async () => {
  const { hub, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const reviewer = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })
  assert.deepEqual(await tool(reviewer, 'meeting_status'), { text: 'status of K7QF', isError: false })
  assert.match((await tool(reviewer, 'meeting_end')).text, /This invitation is for reviewing/)
  assert.equal(hub.views()[0]!.stage, 'reviewing')
})

test('a wait over the tools is capped under what clients allow; a bad value is still refused', async () => {
  const { hub, mailbox, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const session = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(session, 'meeting_join', { meeting: 'K7QF' })
  assert.equal(GUEST_MCP_TOOLS.find((entry) => entry.name === 'meeting_next')!.inputSchema.properties.wait_seconds.maximum, 50)
  const asked: number[] = []
  mailbox.wait = async (_seatId, ms) => { asked.push(ms); return false }
  for (const wait_seconds of [540, 120, 50, 5]) await tool(session, 'meeting_next', { wait_seconds })
  await tool(session, 'meeting_next')
  assert.deepEqual(asked, [50_000, 50_000, 50_000, 5_000, 50_000])
  for (const wait_seconds of [0, 'soon']) assert.deepEqual(await tool(session, 'meeting_next', { wait_seconds }), { text: 'The wait takes 1 to 50 seconds.', isError: true })
  assert.equal(asked.length, 5, 'refused before waiting')
})

test('a retry after the answer with the replies was lost gets a reminder that says where they are, and the host can still answer', async () => {
  const { hub, rpc, tool } = meeting()
  const host = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(host, 'meeting_start', { topic: 'login race', post: 'Plan v1' })
  const reviewer = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })
  await tool(reviewer, 'meeting_next', { wait_seconds: 1 })
  await tool(reviewer, 'meeting_reply', { text: 'Keyed by user.' })
  assert.match((await tool(host, 'meeting_next', { wait_seconds: 1 })).text, /round 1 · replies · from the desktop\]/)

  // The client never saw that answer and asks again: to the desktop that is a host passing over the replies.
  const reminder = await tool(host, 'meeting_next', { wait_seconds: 1 })
  assert.match(reminder.text, /^\[meeting K7QF · reminder · from the desktop\]/)
  assert.ok(reminder.text.includes('The reviewers\' replies are in the result of meeting_show(name: "replies", round: 1).'), reminder.text)
  assert.match((await tool(host, 'meeting_show', { name: 'replies', round: 1 })).text, /Keyed by user\./)
  assert.equal(hub.views()[0]!.stage, 'host', 'one retry does not pause the meeting')
  assert.match((await tool(host, 'meeting_round', { post: 'Plan v2' })).text, /^Sent round 2 to 1 reviewer\./)
})

test('a closed meeting stays readable by those who took part to the end, not by a seat taken out earlier', async () => {
  const { hub, mailbox, rpc, tool } = meeting()
  const host = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(host, 'meeting_start', { topic: 'login race', post: 'Plan v1' })
  const reviewer = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: 'K7QF' })
  const removed = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(removed, 'meeting_join', { meeting: 'K7QF', name: 'Removed' })
  const removedSeat = mailbox.seatsOf('K7QF').find((seat) => seat.name === 'Removed')!
  hub.leave(removedSeat.id)
  mailbox.close(removedSeat.id, 'The person removed you from the meeting.')
  await tool(reviewer, 'meeting_next', { wait_seconds: 1 })
  await tool(reviewer, 'meeting_reply', { text: 'Fine.' })
  await tool(host, 'meeting_next', { wait_seconds: 1 })
  await tool(host, 'meeting_propose_close', { items: 'Lock on logout.' })
  await tool(reviewer, 'meeting_next', { wait_seconds: 1 })
  await tool(reviewer, 'meeting_reply', { text: 'AGREE' })
  assert.equal(hub.views()[0]!.outcome, 'agreed')

  const closing = await tool(host, 'meeting_next', { wait_seconds: 1 })
  assert.match(closing.text, /the agreed items are in the result of meeting_show\(name: "post", round: 2\)/)
  assert.match((await tool(host, 'meeting_show', { name: 'post', round: 2 })).text, /Lock on logout\./)
  assert.match((await tool(reviewer, 'meeting_show', { name: 'transcript' })).text, /AGREE/)
  assert.equal((await tool(removed, 'meeting_show', { name: 'transcript' })).text, 'The person removed you from the meeting.')
  assert.equal((await tool(host, 'meeting_next', { wait_seconds: 1 })).text, 'The meeting is closed.')
})

test('a folder an agent named is attached only when the person allows it; one the person picked needs no question', async () => {
  const { hub, mailbox, deps, files, rpc, tool } = meeting()
  const asked: string[] = []
  let allow = false
  deps.approveChanges = async (seat) => { asked.push(`attach ${seat.folder}`); return granted(allow) }
  const host = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!

  // Any program on this computer can make this call. Without the person's yes nothing is read and no meeting opens.
  const refused = await tool(host, 'meeting_start', { topic: 't', post: 'Plan', folder: 'D:\\api', changes: true })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /^The person has not allowed attaching the uncommitted changes of D:\\api\./)
  assert.deepEqual(asked, ['attach D:\\api'])
  assert.equal(hub.views().length, 0)
  assert.equal(mailbox.views().length, 0, 'the refused start leaves no seat')
  assert.equal([...files.keys()].some((path) => path.endsWith('changes.patch')), false)

  // The same folder without its changes is only a name: no question.
  allow = true
  const plain = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex' } })).sessionId!
  assert.equal((await tool(plain, 'meeting_start', { topic: 't', post: 'Plan', folder: 'D:\\api' })).isError, false)
  assert.equal(asked.length, 1)
  await tool(plain, 'meeting_end')

  // With the person's yes it starts, and the answer holds for the rest of that meeting.
  const started = await tool(host, 'meeting_start', { topic: 't', post: 'Plan', folder: 'D:\\api', changes: true })
  assert.equal(started.isError, false, started.text)
  assert.equal(asked.length, 2)
  const reviewer = (await rpc(undefined, 'initialize', { clientInfo: { name: 'gemini' } })).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: hub.views().at(-1)!.id })
  await tool(reviewer, 'meeting_next', { wait_seconds: 5 })
  await tool(reviewer, 'meeting_reply', { text: 'Fine.' })
  await tool(host, 'meeting_next', { wait_seconds: 5 })
  assert.equal((await tool(host, 'meeting_round', { post: 'v2', changes: true })).isError, false)
  assert.equal(asked.length, 2, 'not asked again in the same meeting')
  await tool(host, 'meeting_end')

  // A host invitation is the person's own choice of folder: its changes are attached with no question.
  allow = false
  const { token } = mailbox.invite('', 'Outside agent', null, { kind: 'host', folder: 'D:\\api' })
  const invited = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  assert.equal((await tool(invited, 'meeting_start', { invitation: token, topic: 't', post: 'Plan', changes: true })).isError, false)
  assert.equal(asked.length, 2)
})

test('a seat taken with only the meeting id reads the post, and the shared changes only when the person allows it', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  const asked: string[] = []
  let allow = false
  deps.approveMaterial = async (seat) => { asked.push(`read ${seat.name}`); return granted(allow) }
  const host = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  await tool(host, 'meeting_start', { topic: 't', post: 'Plan v1', folder: 'D:\\api', changes: true })
  const id = hub.views()[0]!.id

  const byId = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex' } })).sessionId!
  await tool(byId, 'meeting_join', { meeting: id })
  await tool(byId, 'meeting_next', { wait_seconds: 5 })
  assert.match((await tool(byId, 'meeting_show', { name: 'post', round: 1 })).text, /Plan v1/)
  assert.deepEqual(asked, [], 'the post is what the meeting is for')
  const refused = await tool(byId, 'meeting_show', { name: 'changes', round: 1 })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /^The person has not allowed you to read the changes this meeting shares\./)
  assert.doesNotMatch(refused.text, /retry = 3/)
  assert.deepEqual(asked, ['read Codex'])
  // It can still review and reply.
  assert.equal((await tool(byId, 'meeting_reply', { text: 'Reviewed the post only.' })).isError, false)

  allow = true
  assert.match((await tool(byId, 'meeting_show', { name: 'changes', round: 1 })).text, /retry = 3/)
  assert.match((await tool(byId, 'meeting_show', { name: 'changes', round: 1 })).text, /retry = 3/)
  assert.equal(asked.length, 2, 'asked once more, then not again for that seat')

  // A reviewer the person invited to this meeting reads the changes with no question.
  allow = false
  const { token } = mailbox.invite(id, 'Invited reviewer', null)
  const invited = (await rpc(undefined, 'initialize', { clientInfo: { name: 'gemini' } })).sessionId!
  await tool(invited, 'meeting_join', { invitation: token })
  assert.match((await tool(invited, 'meeting_show', { name: 'changes', round: 1 })).text, /retry = 3/)
  assert.equal(asked.length, 2)
})

test('a seat saved before grants were recorded is asked about, not taken as allowed', () => {
  const mailbox = new GuestMailbox(realTimers, () => {}, () => '')
  const { seat } = mailbox.invite('K7QF', 'Reviewer', null)
  const saved = JSON.parse(mailbox.serialize()) as { version: number; seats: Array<Record<string, unknown>> }
  assert.equal(saved.seats[0]!.granted, true)
  delete saved.seats[0]!.granted
  const restored = new GuestMailbox(realTimers, () => {}, () => '')
  restored.restore(saved)
  assert.equal(restored.seat(seat.id)?.granted, false)
  const again = new GuestMailbox(realTimers, () => {}, () => '')
  again.restore(JSON.parse(mailbox.serialize()))
  assert.equal(again.seat(seat.id)?.granted, true)
})

test('a folder an agent named is kept as the system names it, so a link pointed elsewhere later changes nothing', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  // D:\\link is a link the caller controls. It points at D:\\public when the meeting starts.
  let target = 'D:\\public'
  deps.canonicalFolder = async (folder) => folder === 'D:\\link' ? target : folder
  const shown: Array<string | null> = []
  deps.approveChanges = async (seat) => { shown.push(seat.folder); return 'allowed' as const }
  const read: Array<string | null> = []
  deps.changes = async (seat) => { read.push(seat.folder); return 'diff --git a/a b/a\n+x\n' }
  const host = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  assert.equal((await tool(host, 'meeting_start', { topic: 't', post: 'Plan', folder: 'D:\\link', changes: true })).isError, false)
  assert.deepEqual(shown, ['D:\\public'], 'the person is asked about the folder it really is')
  assert.equal(mailbox.seat(hub.views()[0]!.hostTabId)?.folder, 'D:\\public')
  // The caller points its link at another folder and attaches changes again.
  target = 'D:\\secret'
  const reviewer = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex' } })).sessionId!
  await tool(reviewer, 'meeting_join', { meeting: hub.views()[0]!.id })
  await tool(reviewer, 'meeting_next', { wait_seconds: 5 })
  await tool(reviewer, 'meeting_reply', { text: 'Fine.' })
  await tool(host, 'meeting_next', { wait_seconds: 5 })
  assert.equal((await tool(host, 'meeting_round', { post: 'v2', changes: true })).isError, false)
  assert.deepEqual(read, ['D:\\public', 'D:\\public'], 'the folder that was allowed is the one that is read')
  // A link to somewhere that is not a usable folder is refused at the start.
  deps.canonicalFolder = async () => 'Z:\\elsewhere'
  const other = (await rpc(undefined, 'initialize', { clientInfo: { name: 'gemini' } })).sessionId!
  assert.deepEqual(await tool(other, 'meeting_start', { topic: 't', post: 'p', folder: 'D:\\link2' }), { text: 'Z:\\elsewhere is not a folder.', isError: true })
})

test('asking for changes a round does not have asks nobody and grants nothing', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  let asked = 0
  deps.approveMaterial = async () => { asked++; return 'allowed' as const }
  const host = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  await tool(host, 'meeting_start', { topic: 't', post: 'Plan only' })
  const byId = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex' } })).sessionId!
  await tool(byId, 'meeting_join', { meeting: hub.views()[0]!.id })
  await tool(byId, 'meeting_next', { wait_seconds: 5 })
  assert.deepEqual(await tool(byId, 'meeting_show', { name: 'changes', round: 1 }), { text: 'Round 1 has no changes.', isError: true })
  assert.equal(asked, 0)
  assert.equal(mailbox.views().some((seat) => seat.name === 'Codex'), true)
  assert.equal([...hub.views()[0]!.participants].length, 1)
  const seat = mailbox.seat(hub.views()[0]!.participants[0]!.tabId)
  assert.equal(seat?.granted, false)
})

test('a seat key before the seats are restored is told to wait, not that it is unknown, and works once they are', async () => {
  const { hub, mailbox, deps, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const first = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  const key = keyOf((await tool(first, 'meeting_join', { meeting: 'K7QF' })).text)

  let ready = false
  const desktop = restarted(mailbox, { ...deps, ready: () => ready })
  const again = await desktop.open('claude-code')
  assert.equal(await desktop.tool(again, 'meeting_join', { invitation: key }), 'The desktop is starting. Call meeting_join again in a minute.')
  assert.equal(await desktop.tool(again, 'meeting_start', { invitation: key }), 'The desktop is starting. Call meeting_start again in a minute.')
  ready = true
  assert.equal(await desktop.tool(again, 'meeting_join', { invitation: key }), `Joined meeting K7QF. ${FIRST_MESSAGE}`)
  assert.equal(mailbox.seatsOf('K7QF').length, 1, 'no second seat')
})

test('a join by id retried in the same session, its first answer lost, gets the same seat and its key again', async () => {
  const { hub, mailbox, rpc, tool } = meeting()
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: 'D:\api' }, { topic: 'login', post: 'Plan v1', changes: null })
  const session = (await rpc(undefined, 'initialize', { clientInfo: { name: 'claude-code' } })).sessionId!
  const key = keyOf((await tool(session, 'meeting_join', { meeting: 'K7QF' })).text)
  const retry = await tool(session, 'meeting_join', { meeting: 'K7QF' })
  assert.equal(retry.isError, false)
  assert.equal(keyOf(retry.text), key, 'the same key, for the same seat')
  assert.equal(mailbox.seatsOf('K7QF').length, 1)

  // A session bound by its invitation already has that key: nothing more is said.
  const { token } = mailbox.invite('K7QF', 'Codex', null)
  const invited = (await rpc(undefined, 'initialize', {})).sessionId!
  await tool(invited, 'meeting_join', { invitation: token })
  assert.equal((await tool(invited, 'meeting_join', { meeting: 'K7QF' })).text, `Joined meeting K7QF. ${FIRST_MESSAGE}`)
})

test('pr_reviewers_* MCP tools drive forge-agnostic PR review rounds and preserve hostKey ownership across reconnections', async () => {
  const { deps, rpc, tool } = meeting()
  const hostKey = '7'.repeat(64)
  const recorded: string[] = []
  deps.prReviewersStart = async (opts) => {
    recorded.push(`start:${opts.folder ?? ''}:${opts.pr ?? ''}:${opts.prUrl ?? ''}:${opts.head ?? ''}:${opts.base ?? ''}`)
    return { ok: true, message: JSON.stringify({ done: false, round: 1, hostKey }), hostKey }
  }
  deps.prReviewersWait = async (key, _tag, waitSeconds) => {
    if (key !== hostKey) return { ok: false, message: 'Invalid host_key.' }
    recorded.push(`wait:${waitSeconds}`)
    return { ok: true, message: JSON.stringify({ done: false, allApproved: false, round: 1 }) }
  }
  deps.prReviewersRound = async (key, _tag, opts) => {
    if (key !== hostKey) return { ok: false, message: 'Invalid host_key.' }
    recorded.push(`round:${opts.head}:${opts.summary}`)
    return { ok: true, message: JSON.stringify({ done: false, round: 2 }) }
  }
  deps.prReviewersFinish = async (key, _tag, outcome, options) => {
    if (key !== hostKey) return { ok: false, message: 'Invalid host_key.' }
    if (outcome === 'round-limit') {
      assert.equal(options.recordId, 'note-41')
      assert.equal(options.blockingHead, 'c'.repeat(40))
      assert.equal(options.confirmedRemoteRecord, true)
    }
    recorded.push(`finish:${outcome}`)
    return { ok: true, message: JSON.stringify({ done: true, outcome }) }
  }

  const hostSession = (await rpc(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const started = await tool(hostSession, 'pr_reviewers_start', {
    folder: 'D:\\daq-service',
    pr: 12,
    pr_url: 'http://omaha:3001/daq/daq-service/pulls/12',
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    context: 'PR #12 summary',
  })
  assert.equal(started.isError, false)
  assert.equal((JSON.parse(started.text) as { hostKey: string }).hostKey, hostKey)

  const waited = await tool(hostSession, 'pr_reviewers_wait', { wait_seconds: 99 })
  assert.equal(waited.isError, false)

  // Another unrelated MCP session without hostKey cannot hijack or finish the group:
  const strangerSession = (await rpc(undefined, 'initialize', { clientInfo: { name: 'codex' } })).sessionId!
  const hijacked = await tool(strangerSession, 'pr_reviewers_finish', { outcome: 'stopped' })
  assert.equal(hijacked.isError, true)
  assert.match(hijacked.text, /Invalid host_key/)

  // A reconnected host MCP session recovers ownership by passing host_key:
  const reconnected = (await rpc(undefined, 'initialize', { clientInfo: { name: 'antigravity-cli' } })).sessionId!
  const rounded = await tool(reconnected, 'pr_reviewers_round', {
    host_key: hostKey,
    head: 'c'.repeat(40),
    summary: '🤖 Fixed buffer wrap.',
  })
  assert.equal(rounded.isError, false)
  const finished = await tool(reconnected, 'pr_reviewers_finish', { outcome: 'approved' })
  assert.equal(finished.isError, false)
  const missingRecord = await tool(reconnected, 'pr_reviewers_finish', { outcome: 'round-limit' })
  assert.equal(missingRecord.isError, true)
  const handoff = { outcome: 'round-limit', record_id: 'note-41', confirmed_remote_record: true, blocking_head: 'c'.repeat(40) }
  assert.ok((await tool(reconnected, 'pr_reviewers_finish', { ...handoff, blocking_head: 'HEAD' })).isError)
  assert.ok((await tool(reconnected, 'pr_reviewers_finish', { ...handoff, outcome: 'approved' })).isError)
  const handedOff = await tool(reconnected, 'pr_reviewers_finish', handoff)
  assert.equal(handedOff.isError, false)
  deps.prReviewersStart = async opts => ({ ok: opts.retryOf === 'note-41', message: 'retry' })
  assert.ok((await tool(reconnected, 'pr_reviewers_start', { retry_of: '../other' })).isError)
  assert.equal((await tool(reconnected, 'pr_reviewers_start', { retry_of: 'note-41' })).isError, false)

  assert.deepEqual(recorded, [
    `start:D:\\daq-service:12:http://omaha:3001/daq/daq-service/pulls/12:${'a'.repeat(40)}:${'b'.repeat(40)}`,
    'wait:50',
    `round:${'c'.repeat(40)}:🤖 Fixed buffer wrap.`,
    'finish:approved',
    'finish:round-limit',
  ])
})

/** A promise a test settles when it wants: the person's answer, Git, the hidden reviewers' preparation. */
function held<T>(): { promise: Promise<T>; settle(value: T): void; fail(error: Error): void } {
  let settle!: (value: T) => void
  let fail!: (error: Error) => void
  const promise = new Promise<T>((resolveHeld, rejectHeld) => { settle = resolveHeld; fail = rejectHeld })
  return { promise, settle, fail }
}

/** Tool calls on sessions whose `meeting_start` answers after `limitMs`, each call with its own signal when a test gives one. */
function starts(mailbox: GuestMailbox, deps: GuestDeps, limitMs = 40, wake = false): {
  sessions: GuestMcpSessions
  open(client?: string): Promise<string>
  call(session: string, name: string, args?: Record<string, unknown>, signal?: AbortSignal, tabTag?: () => Promise<string | null>): Promise<{ text: string; isError: boolean }>
} {
  const sessions = new GuestMcpSessions(undefined, limitMs)
  if (wake) sessions.wakeUrl = (key) => `http://127.0.0.1:9/meeting-wake/${key}`
  let id = 1
  return {
    sessions,
    open: async (client = 'claude-code') => (await handleMcpMessage(sessions, mailbox, deps, undefined, { jsonrpc: '2.0', id: id++, method: 'initialize', params: { clientInfo: { name: client } } })).sessionId!,
    call: async (session, name, args = {}, signal, tabTag) => {
      const answer = await handleMcpMessage(sessions, mailbox, deps, session, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }, signal, null, tabTag)
      const result = (answer.body as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
      return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true }
    },
  }
}

const soon = (ms = 5): Promise<void> => new Promise((resolveSoon) => setTimeout(resolveSoon, ms))
const ATTACH = 'D:\\api'
const STILL_ATTACH = `Your meeting is still starting: it is waiting for the person's answer to the desktop's question about attaching the uncommitted changes of ${ATTACH}. Call meeting_next to wait for it; it answers with the meeting id and your seat key once the meeting is open, and ${STAY}.`

test('a start held on the person past the limit says what it waits on, refuses to act meanwhile, and meeting_next hands its answer over once (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) })
  const host = await desk.open()
  assert.deepEqual(await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true }), { text: STILL_ATTACH, isError: false })
  assert.equal(hub.views().length, 0, 'nothing opened yet')
  assert.deepEqual(await desk.call(host, 'meeting_status'), { text: STILL_ATTACH, isError: false }, 'not "Start the meeting first"')
  assert.deepEqual(await desk.call(host, 'meeting_start', { topic: 'other', post: 'Plan B' }), { text: STILL_ATTACH, isError: false })
  assert.deepEqual(await desk.call(host, 'meeting_end'), { text: `meeting_end did not run: ${STILL_ATTACH}`, isError: true })
  assert.deepEqual(await desk.call(host, 'meeting_leave'), { text: `meeting_leave did not run: ${STILL_ATTACH}`, isError: true })
  assert.equal(mailbox.seatsOf('').length, 1, 'the seat stays')

  const waiting = desk.call(host, 'meeting_next', { wait_seconds: 5 })
  await soon()
  allow.settle(true)
  const opened = await waiting
  assert.equal(opened.isError, false)
  assert.match(opened.text, /^Meeting K7QF is open\. Tell the person its id now/)
  assert.ok(keyOf(opened.text), 'with the seat key')
  assert.equal(hub.views().length, 1)
  assert.equal((await desk.call(host, 'meeting_status')).text, 'status of K7QF', 'handed over once')
  assert.match((await desk.call(host, 'meeting_next', { wait_seconds: 1 })).text, /^Nothing yet\./)
})

test('a start answer nobody received waits for a live call: an aborted start, meeting_next or status leaves it (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) }, 10_000)
  const host = await desk.open()
  const own = new AbortController()
  const first = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true }, own.signal)
  await soon()
  own.abort()
  await first
  const poll = new AbortController()
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 5 }, poll.signal)
  await soon()
  poll.abort()
  await polling
  allow.settle(true)
  await soon(20)
  const gone = new AbortController()
  gone.abort()
  await desk.call(host, 'meeting_status', {}, gone.signal)
  const status = await desk.call(host, 'meeting_status')
  assert.match(status.text, /^Meeting K7QF is open\./, 'the first live call gets it')
  assert.ok(keyOf(status.text))
  assert.equal((await desk.call(host, 'meeting_status')).text, 'status of K7QF')
})

test('a client gone while the tab is looked up leaves the start answer for the next call (#314)', async () => {
  const { mailbox, deps } = meeting()
  const desk = starts(mailbox, deps, 10_000)
  const host = await desk.open('antigravity')
  const gone = new AbortController()
  const tag = '0123456789abcdef0123456789abcdef'
  const lookup = held<string | null>()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH }, gone.signal, () => lookup.promise)
  await soon(20)
  gone.abort()
  lookup.settle(tag)
  await starting
  const status = await desk.call(host, 'meeting_status', {}, undefined, async () => tag)
  assert.match(status.text, /^Meeting K7QF is open\./, 'not used up by the call whose client went away')
  assert.equal(mailbox.seatsOf('K7QF').find((seat) => seat.kind === 'host')?.desktopTag, tag, 'the tab is still associated')
})

test('a fast start and a meeting_next waiting on it hand its answer over through exactly one of them (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) }, 10_000)
  const host = await desk.open()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 1 })
  await soon()
  allow.settle(true)
  const answers = [await starting, await polling]
  assert.equal(answers.filter((answer) => /^Meeting K7QF is open\./.test(answer.text)).length, 1, answers.map((answer) => answer.text).join(' | '))
})

test('a late start answer brings the wake-up for Claude Code even through meeting_status (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) }, 40, true)
  const host = await desk.open('claude-code')
  const pending = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  assert.match(pending.text, /meeting-wake\/start-[0-9a-f]{32}/)
  allow.settle(true)
  await soon(20)
  const status = await desk.call(host, 'meeting_status')
  assert.match(status.text, /^Meeting K7QF is open\./)
  assert.match(status.text, /Start this new wake-up for the meeting[^\n]*meeting-wake\/[0-9a-f]{32}/)
})

/** Talk to the real wake endpoint. Drop the original start call to get a still-starting answer without its long timeout. */
async function startWakeClient(server: GuestMcpServer) {
  const port = (await server.listen(0))!
  const session = server.sessions.open('claude-code')
  const headers = { 'content-type': 'application/json', 'mcp-session-id': session }
  let id = 0
  const call = async (name: string, args = {}, signal?: AbortSignal) => {
    const answer = await http(port, 'POST', headers, JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }), '/mcp', signal)
    const result = (JSON.parse(answer.body) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
    return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true }
  }
  return {
    call,
    deleteSession: () => http(port, 'DELETE', headers),
    async start(args: Record<string, unknown> = {}) {
      const gone = new AbortController()
      const abandoned = assert.rejects(call('meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, ...args }, gone.signal), { name: 'AbortError' })
      await until(() => server.sessions.startWaits.size > 0, 'start is pending')
      gone.abort()
      await abandoned
      await until(() => server.sessions.startWaits.size === 0, 'original start call is gone')
      const status = await call('meeting_status')
      const path = /\/meeting-wake\/start-[0-9a-f]{32}/.exec(status.text)?.[0]
      assert.ok(path, status.text)
      return { path, text: status.text }
    },
    wake: (path: string) => http(port, 'POST', {}, undefined, path),
    watching: (path: string) => !!server.sessions.startForWake(path.split('/').at(-1)!)?.pending.wake?.watch,
  }
}

/** Hold one HTTP write open after its tool call claimed the start result. */
function holdStartReply(t: TestContext, id: number, text: string): Promise<void> {
  const writing = held<void>()
  const end = ServerResponse.prototype.end
  t.mock.method(ServerResponse.prototype, 'end', function (this: ServerResponse, ...args: unknown[]): ServerResponse {
    if (typeof args[0] === 'string' && args[0].includes(text) && args[0].includes(`"id":${id},`)) {
      writing.settle()
      return this
    }
    return Reflect.apply(end, this, args)
  })
  return writing.promise
}

test('a late Claude wake works for a failed folder check where no seat was created (#358)', { timeout: 5_000 }, async () => {
  const { mailbox, deps } = meeting()
  const folder = held<string | null>()
  const server = new GuestMcpServer(mailbox, { ...deps, checkFolder: () => folder.promise })
  try {
    const client = await startWakeClient(server)
    const { path, text } = await client.start()
    assert.match(text, /check the project folder/)
    assert.equal(mailbox.seatsOf('').length, 0)
    folder.settle('The folder does not exist.')
    await new Promise<void>((resolve) => setImmediate(resolve))
    const wake = await client.wake(path)
    assert.equal(wake.status, 200)
    assert.match(wake.body, /meeting_start has finished\. Call meeting_status/)
    assert.deepEqual(await client.call('meeting_status'), { text: 'The folder does not exist.', isError: true })
    assert.doesNotMatch((await client.wake(path)).body, /Call meeting_status/)
  } finally {
    folder.settle(null)
    await server.close()
  }
})

for (const withInvitation of [false, true]) {
  test(`a Claude wake reaches a refused ${withInvitation ? 'invited' : 'ad-hoc'} start (#358)`, { timeout: 5_000 }, async () => {
    const { mailbox, deps } = meeting()
    const git = held<string>()
    const invitation = withInvitation ? mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH }) : null
    const server = new GuestMcpServer(mailbox, { ...deps, changes: () => git.promise })
    try {
      const client = await startWakeClient(server)
      const { path } = await client.start({ changes: true, ...(invitation ? { invitation: invitation.token } : {}) })
      const first = client.wake(path)
      await until(() => client.watching(path), 'the first wake is connected')
      const latest = client.wake(path)
      assert.match((await first).body, /newer wake-up .* took over/)
      git.fail(new Error('git status failed'))
      assert.match((await latest).body, /meeting_start has finished\. Call meeting_status/)
      assert.deepEqual(await client.call('meeting_status'), { text: 'git status failed', isError: true })
      assert.equal(mailbox.seatsOf('').length, withInvitation ? 1 : 0)
      if (invitation) assert.equal(invitation.seat.closed, null, 'the refused invitation remains usable')
    } finally {
      git.settle('diff')
      await server.close()
    }
  })
}

test('a waiting meeting_next gets the start result before a Claude wake can ask for it (#358)', { timeout: 5_000 }, async () => {
  const { mailbox, deps } = meeting()
  const folder = held<string | null>()
  const server = new GuestMcpServer(mailbox, { ...deps, checkFolder: () => folder.promise })
  try {
    const client = await startWakeClient(server)
    const { path } = await client.start()
    const wake = client.wake(path)
    await until(() => client.watching(path), 'wake is connected')
    const next = client.call('meeting_next', { wait_seconds: 5 })
    await until(() => server.sessions.startWaits.size > 0, 'meeting_next is waiting for the start')
    folder.settle(null)
    const answer = await next
    assert.match(answer.text, /^Meeting K7QF is open\./)
    assert.match(answer.text, /current meeting_start wake-up will keep running/)
    assert.doesNotMatch(answer.text, /meeting-wake\//, 'no second command is needed')
    const seat = mailbox.seatsOf('K7QF')[0]!
    await until(() => mailbox.watching(seat.id), 'the same connection is now watching the meeting')
    mailbox.woke(seat.id)
    assert.match((await wake).body, /Meeting K7QF has a message for you\. Call meeting_next/)

    const port = Number(new URL(server.url()!).port)
    const dropped = assert.rejects(client.wake(path), { code: 'ECONNRESET' })
    await until(() => mailbox.watching(seat.id), 'curl can reconnect using the same key')
    const saved = mailbox.serialize()
    assert.equal(saved.includes(path.split('/').at(-1)!), false, 'the raw wake key is not saved')
    await server.close()
    await dropped

    const restored = new GuestMailbox(realTimers)
    restored.restore(JSON.parse(saved))
    const restarted = new GuestMcpServer(restored, deps)
    try {
      assert.equal(await restarted.listen(port), port)
      const reconnected = http(port, 'POST', {}, undefined, path)
      await until(() => restored.watching(seat.id), 'the same curl URL watches the restored seat before an MCP session reconnects')
      restored.woke(seat.id)
      assert.match((await reconnected).body, /Meeting K7QF has a message for you/)
    } finally {
      await restarted.close()
    }
  } finally {
    folder.settle(null)
    await server.close()
  }
})

test('an early open start wakes Claude after a claimed HTTP reply is abandoned (#358)', { timeout: 5_000 }, async (t) => {
  const { mailbox, deps } = meeting()
  const reviewers = held<string>()
  const server = new GuestMcpServer(mailbox, { ...deps, startReviewers: () => reviewers.promise })
  const writing = holdStartReply(t, 3, 'Reviewers prepared for this test')
  const gone = new AbortController()
  try {
    const client = await startWakeClient(server)
    const { path, text } = await client.start({ reviewers: true })
    assert.match(text, /^Meeting K7QF is open\./)
    assert.doesNotMatch(text, /meeting-wake\/[0-9a-f]{32}/, 'only the start wake is offered during preparation')
    const wake = client.wake(path)
    await until(() => client.watching(path), 'wake is connected')
    const abandoned = assert.rejects(client.call('meeting_next', { wait_seconds: 5 }, gone.signal), { name: 'AbortError' })
    await until(() => server.sessions.startWaits.size > 0, 'meeting_next is waiting for the reviewers')
    reviewers.settle('Reviewers prepared for this test')
    await writing
    assert.match((await client.call('meeting_status')).text, /answer is in your other call/)
    assert.equal(client.watching(path), true, 'the wake stays connected while the reply is claimed')
    gone.abort()
    await abandoned
    assert.match((await wake).body, /meeting_start has finished\. Call meeting_status/)
    const status = await client.call('meeting_status')
    assert.match(status.text, /Reviewers prepared for this test/)
    assert.match(status.text, /Start this new wake-up for the meeting[^\n]*meeting-wake\/[0-9a-f]{32}/)
  } finally {
    gone.abort()
    reviewers.settle('')
    await server.close()
  }
})

test('a concurrent poll leaves an abandoned ad-hoc refusal available to the wake (#358)', { timeout: 5_000 }, async (t) => {
  const { mailbox, deps } = meeting()
  const git = held<string>()
  const server = new GuestMcpServer(mailbox, { ...deps, changes: () => git.promise })
  const writing = holdStartReply(t, 3, 'git status failed')
  const gone = new AbortController()
  try {
    const client = await startWakeClient(server)
    const { path } = await client.start({ changes: true })
    const wake = client.wake(path)
    await until(() => client.watching(path), 'wake is connected')
    const abandoned = assert.rejects(client.call('meeting_next', { wait_seconds: 5 }, gone.signal), { name: 'AbortError' })
    await until(() => server.sessions.startWaits.size === 1, 'first meeting_next is waiting')
    const other = client.call('meeting_next', { wait_seconds: 5 })
    await until(() => server.sessions.startWaits.size === 2, 'both calls are waiting')
    git.fail(new Error('git status failed'))
    await writing
    assert.match((await other).text, /answer is in your other call/)
    assert.equal(client.watching(path), true)
    gone.abort()
    await abandoned
    assert.match((await wake).body, /meeting_start has finished\. Call meeting_status/)
    assert.deepEqual(await client.call('meeting_status'), { text: 'git status failed', isError: true })
  } finally {
    gone.abort()
    git.settle('')
    await server.close()
  }
})

test('a Claude start wake reports closure before reviewer preparation returns (#358)', { timeout: 5_000 }, async () => {
  const { hub, mailbox, deps } = meeting()
  const reviewers = held<string>()
  const server = new GuestMcpServer(mailbox, { ...deps, startReviewers: () => reviewers.promise })
  try {
    const client = await startWakeClient(server)
    const { path } = await client.start({ reviewers: true })
    const wake = client.wake(path)
    await until(() => client.watching(path), 'wake is connected')
    hub.end(hub.views()[0]!.hostTabId)
    assert.match((await wake).body, /Meeting K7QF is (?:closed|over)/)
  } finally {
    reviewers.settle('')
    await server.close()
  }
})

test('deleting an MCP session releases its pending Claude wake (#358)', { timeout: 5_000 }, async () => {
  const { mailbox, deps } = meeting()
  const folder = held<string | null>()
  const server = new GuestMcpServer(mailbox, { ...deps, checkFolder: () => folder.promise })
  try {
    const client = await startWakeClient(server)
    const { path } = await client.start()
    const wake = client.wake(path)
    await until(() => client.watching(path), 'wake is connected')
    assert.equal((await client.deleteSession()).status, 200)
    assert.match((await wake).body, /wake-up is no longer active/)
    assert.equal((await client.wake(path)).status, 404)
  } finally {
    folder.settle('The folder does not exist.')
    await server.close()
  }
})

test('desktop shutdown drops a pending Claude wake so curl can retry (#358)', { timeout: 5_000 }, async () => {
  const { mailbox, deps } = meeting()
  const folder = held<string | null>()
  const server = new GuestMcpServer(mailbox, { ...deps, checkFolder: () => folder.promise })
  try {
    const client = await startWakeClient(server)
    const { path } = await client.start()
    const dropped = assert.rejects(client.wake(path), { code: 'ECONNRESET' })
    await until(() => client.watching(path), 'wake is connected')
    await server.close()
    await dropped
  } finally {
    folder.settle('The folder does not exist.')
    await server.close()
  }
})

test('meeting_start again after its meeting opened: the same post gets its id and seat key, another post is still refused (#314)', async () => {
  const { mailbox, deps } = meeting()
  const desk = starts(mailbox, deps, 10_000)
  const host = await desk.open()
  const first = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  const key = keyOf(first.text)
  const again = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  assert.equal(again.isError, false)
  assert.match(again.text, /^Meeting K7QF is open\./)
  assert.ok(again.text.includes(key))
  assert.ok(again.text.endsWith('Your earlier meeting_start opened it with this post; send a changed post with meeting_round.'))
  assert.doesNotMatch(again.text, /meeting_end/)
  assert.deepEqual(await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v2', folder: ATTACH }), { text: 'You are already in meeting K7QF. Close it with meeting_end first.', isError: true })
})

test('only reviewer starts accept explicit seats, and a replay cannot substitute another list', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  const seen: unknown[] = []
  const desk = starts(mailbox, { ...deps,
    prepareReview: async (_tag, _folder, _local, overrides) => {
      seen.push(overrides)
      return { tag: 'fixture', current: () => true }
    },
    startReviewers: (_seat, _tag, _changes, overrides) => { seen.push(overrides); return prepared.promise },
    prReviewersStart: async options => { seen.push(options.reviewerOverrides); return { ok: true, message: 'started' } },
  })
  const host = await desk.open()
  const choices = [{ cli: 'codex', model: 'astra', reasoningEffort: 'high' }, { cli: 'claude' }]
  const args = { topic: 'Check', post: 'Plan', folder: ATTACH, reviewers: true, reviewer_overrides: choices }
  for (const bad of [{ reviewers: choices }, { reviewers: false }, { coWork: true }, { reviewer_overrides: [] }]) {
    assert.equal((await desk.call(host, 'meeting_start', { ...args, ...bad })).isError, true)
  }
  for (const name of ['meeting_round', 'pr_reviewers_round', 'pr_reviewers_wait']) {
    assert.equal((await desk.call(host, name, { reviewer_overrides: choices })).isError, true)
  }
  assert.equal((await desk.call(host, 'pr_reviewers_start', { reviewer_overrides: [{ cli: 'codex', id: 'x' }] })).isError, true)
  assert.equal((await desk.call(host, 'pr_reviewers_start', { reviewer_overrides: choices })).isError, false)
  assert.equal((await desk.call(host, 'meeting_start', args)).isError, false)
  const replay = () => desk.call(host, 'meeting_start', { ...args, reviewer_overrides: [{ cli: 'copilot' }] })
  assert.equal((await replay()).isError, true)
  prepared.settle('Reviewers started')
  await soon(20)
  await desk.call(host, 'meeting_status')
  assert.equal((await replay()).isError, true)
  assert.deepEqual(seen, [choices, choices, choices])
})

test('hidden reviewers prepared past the limit: the meeting id comes at once, and their result later (#314)', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise })
  const host = await desk.open()
  const first = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })
  assert.equal(first.isError, false)
  assert.match(first.text, /^Meeting K7QF is open\. Tell the person its id now/)
  assert.ok(first.text.endsWith('The desktop is still preparing the hidden reviewers: meeting_next or meeting_status gives the result.'))
  prepared.settle('Hidden reviewer sessions for meeting K7QF: Codex CLI.')
  await soon(20)
  const result = await desk.call(host, 'meeting_status')
  assert.match(result.text, /^Meeting K7QF is open\./)
  assert.ok(result.text.endsWith('Hidden reviewer sessions for meeting K7QF: Codex CLI.'))
})

test('a start with the person\'s invitation, held on Git: no seat key promised, and a refusal leaves the invitation usable (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const git = held<string>()
  let gitCalls = 0
  const desk = starts(mailbox, { ...deps, changes: () => { gitCalls++; return gitCalls === 1 ? git.promise : Promise.resolve('diff') } })
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const host = await desk.open()
  const pending = await desk.call(host, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  assert.deepEqual(pending, { text: `Your meeting is still starting: it is waiting for the desktop to read the uncommitted changes of ${ATTACH}. Call meeting_next to wait for it; it answers with the meeting id once the meeting is open, and ${STAY}.`, isError: false })
  git.fail(new Error('git status failed'))
  await soon(20)
  assert.deepEqual(await desk.call(host, 'meeting_status'), { text: 'git status failed', isError: true })
  assert.equal(hub.views().length, 0)
  const retried = await desk.call(host, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  assert.match(retried.text, /^Meeting K7QF is open\./, 'the invitation still starts it')
})

test('a declined attach question is answered once, and the seat it took is closed (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  allow.settle(false)
  const refused = await desk.call(host, 'meeting_next', { wait_seconds: 5 })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /^The person has not allowed attaching the uncommitted changes of D:\\api\./)
  assert.deepEqual(await desk.call(host, 'meeting_status'), { text: JOIN_FIRST, isError: true })
  assert.equal(mailbox.seatsOf('').length, 0)
  assert.equal(hub.views().length, 0)
})

test('a start answered late whose meeting then ended reports the meeting closed, not open (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  allow.settle(true)
  await soon(20)
  assert.equal((await desk.call(host, 'meeting_end')).text, 'The meeting is closed.')
  assert.doesNotMatch((await desk.call(host, 'meeting_status')).text, /is open/)
})

test('a start the person takes long over is not swept as an unused invitation, but a seat closed meanwhile opens nothing (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  const seat = mailbox.seatsOf('')[0]!
  seat.createdAt -= 16 * 60_000
  mailbox.sweep()
  assert.equal(seat.closed, null, 'still waiting on the person')
  allow.settle(true)
  assert.match((await desk.call(host, 'meeting_next', { wait_seconds: 5 })).text, /^Meeting K7QF is open\./)

  const other = held<boolean>()
  const second = starts(mailbox, { ...deps, approveChanges: () => other.promise.then(granted) })
  const guest = await second.open()
  await second.call(guest, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH, changes: true })
  const waiting = mailbox.seatsOf('')[0]!
  mailbox.close(waiting.id, 'The person removed this agent from the meeting.')
  other.settle(true)
  const closed = await second.call(guest, 'meeting_next', { wait_seconds: 5 })
  assert.equal(closed.isError, false, 'a closed seat is told it is closed, as any tool tells it')
  assert.equal(closed.text, 'The person removed this agent from the meeting.')
  assert.equal(hub.views().length, 1, 'no second meeting')
})

test('an Antigravity seat recovered by its key in another tab moves to that tab; a start answer given again does not look twice (#314)', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise })
  const first = '0123456789abcdef0123456789abcdef', second = 'fedcba9876543210fedcba9876543210'
  let lookups = 0
  const tabA = async (): Promise<string> => { lookups++; return first }
  const host = await desk.open('antigravity')
  const opened = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true }, undefined, tabA)
  const key = keyOf(opened.text.replace(/ The desktop is still preparing the hidden reviewers: meeting_next or meeting_status gives the result\.$/, ''))
  const seat = () => mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  assert.equal(seat().desktopTag, first)
  prepared.settle('Hidden reviewer sessions for meeting K7QF: Codex CLI.')
  await soon(20)
  assert.match((await desk.call(host, 'meeting_status', {}, undefined, tabA)).text, /Hidden reviewer sessions/)
  assert.equal(lookups, 1, 'the start answer given again does not look the tab up again')

  const moved = await desk.open('antigravity')
  assert.match((await desk.call(moved, 'meeting_join', { invitation: key }, undefined, async () => second)).text, /^Rejoined meeting K7QF as host/)
  assert.equal(seat().desktopTag, second, 'the recovered seat follows the tab it is in now')
})

test('cancelled calls spend none of the wake-up asks: the first live answer still brings it (#314)', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise }, 10_000, true)
  const host = await desk.open('claude-code')
  const own = new AbortController()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true }, own.signal)
  await soon(20)
  own.abort()
  await starting
  for (let poll = 0; poll < 3; poll++) {
    const gone = new AbortController()
    const polling = desk.call(host, 'meeting_next', { wait_seconds: 5 }, gone.signal)
    await soon()
    gone.abort()
    await polling
  }
  prepared.settle('Hidden reviewer sessions for meeting K7QF: Codex CLI.')
  await soon(20)
  const live = await desk.call(host, 'meeting_status')
  assert.match(live.text, /^Meeting K7QF is open\./)
  assert.match(live.text, /Keep a wake-up running, once: start this[^\n]*meeting-wake\//, 'the asks were not used up by calls nobody read')
})

test('a start whose meeting closes while its tab is looked up does not answer that it is open (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const desk = starts(mailbox, deps, 10_000)
  const host = await desk.open('antigravity')
  const lookup = held<string | null>()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH }, undefined, () => lookup.promise)
  await soon(20)
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  hub.end(seat.id)
  lookup.settle('0123456789abcdef0123456789abcdef')
  const answer = await starting
  assert.doesNotMatch(answer.text, /is open/)
  assert.doesNotMatch((await desk.call(host, 'meeting_status')).text, /is open/)
})

test('a meeting closed while its hidden reviewers are prepared reports closed, and the session can start another (#314)', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  let reviewerStarts = 0
  const desk = starts(mailbox, { ...deps, startReviewers: () => { reviewerStarts++; return reviewerStarts === 1 ? prepared.promise : Promise.resolve('') } })
  const host = await desk.open()
  assert.match((await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })).text, /^Meeting K7QF is open\./)
  assert.equal((await desk.call(host, 'meeting_end')).text, 'The meeting is closed.')
  const status = await desk.call(host, 'meeting_status')
  assert.doesNotMatch(status.text, /still starting|is open/)
  assert.doesNotMatch((await desk.call(host, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH })).text, /still starting/, 'not held by the closed meeting')
  prepared.settle('Hidden reviewer sessions for meeting K7QF: Codex CLI.')
})

test('a start with an invitation is that invitation\'s, even with the post of a meeting the session opened (#314)', async () => {
  const { mailbox, deps } = meeting()
  const desk = starts(mailbox, deps, 10_000)
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  assert.deepEqual(await desk.call(host, 'meeting_start', { invitation: 'f'.repeat(64), topic: 'login race', post: 'Plan v1' }), { text: 'This invitation is not known to the desktop. Ask the person for a new one.', isError: true })
})

test('a seat closed while the person is asked is granted nothing, and its changes are not read (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const allow = held<boolean>()
  let reads = 0
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted), changes: async () => { reads++; return 'diff' } })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  const seat = mailbox.seatsOf('')[0]!
  mailbox.close(seat.id, 'The person removed this agent from the meeting.')
  allow.settle(true)
  assert.deepEqual(await desk.call(host, 'meeting_next', { wait_seconds: 5 }), { text: 'The person removed this agent from the meeting.', isError: false })
  assert.equal(reads, 0)
  assert.equal(seat.granted, false)
  assert.equal(hub.views().length, 0)
})

test('a refused configured start leaves the same invitation usable for a manual host', async () => {
  const { hub, mailbox, deps } = meeting()
  const { seat, token } = mailbox.invite('', 'Host', null, { kind: 'host', folder: ATTACH })
  let live = true
  const desk = starts(mailbox, { ...deps,
    prepareReview: async () => ({ tag: 'fixture', current: () => live }),
    changes: async () => 'patch',
  })
  const args = { invitation: token, topic: 'Review', changes: true }
  const failed = await desk.call(await desk.open(), 'meeting_start', { ...args, reviewers: true, post: ' ' })
  assert.equal(failed.isError, true)
  assert.equal(seat.configuredHost, undefined)
  live = false
  const retry = await desk.call(await desk.open(), 'meeting_start', { ...args, post: 'Plan' })
  assert.match(retry.text, /is open/)
  assert.equal(seat.configuredHost, undefined)
  hub.end(seat.id)
})

test('configured review resolves the Antigravity peer before opening or reading a patch', async () => {
  const { hub, mailbox, deps } = meeting()
  const tag = '0123456789abcdef0123456789abcdef'
  const lookup = held<string | null>()
  let reads = 0
  let live = true
  const desk = starts(mailbox, { ...deps,
    prepareReview: async caller => caller === tag ? { tag, current: () => live } : 'Unbound',
    approveChanges: async () => assert.fail('unexpected permission dialog'),
    changes: async () => { reads++; return 'patch' },
    startReviewers: async () => 'Started',
  })
  const host = await desk.open('antigravity')
  const args = { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true, changes: true }
  assert.equal((await desk.call(host, 'meeting_start', args)).isError, true)
  const starting = desk.call(host, 'meeting_start', args, undefined, () => lookup.promise)
  await soon(20)
  assert.equal(mailbox.seatsOf('K7QF').length, 0)
  assert.equal(reads, 0)
  lookup.settle(tag)
  assert.match((await starting).text, /is open/)
  assert.equal(reads, 1)
  live = false
  assert.equal((await desk.call(host, 'meeting_round', { post: 'new', changes: true })).isError, true)
  assert.equal(reads, 1)
  hub.end(mailbox.seatsOf('K7QF').find(seat => seat.kind === 'host')!.id)
})

test('an unknown invitation does not take the unread answer of the session\'s earlier start (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  allow.settle(true)
  await soon(20)
  assert.deepEqual(await desk.call(host, 'meeting_start', { invitation: 'f'.repeat(64), topic: 'login race', post: 'Plan v1' }), { text: 'This invitation is not known to the desktop. Ask the person for a new one.', isError: true })
  assert.match((await desk.call(host, 'meeting_status')).text, /^Meeting K7QF is open\./, 'the earlier start\'s answer is still there to give')
})

test('a meeting_next whose start answer another call took keeps to its own wait (#314)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<boolean>()
  const desk = starts(mailbox, { ...deps, approveChanges: () => allow.promise.then(granted) }, 10_000)
  const host = await desk.open()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, changes: true })
  await soon()
  const began = Date.now()
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 1 })
  setTimeout(() => allow.settle(true), 650)
  const [started, polled] = [await starting, await polling]
  const took = Date.now() - began
  assert.match(started.text, /^Meeting K7QF is open\./, 'the start call took the answer')
  assert.match(polled.text, /^Nothing yet\./)
  assert.ok(took < 1_400, `meeting_next answered after ${took} ms, past its 1 s wait`)
})

test('another invitation during hidden-reviewer preparation is told to wait, without the earlier meeting\'s id or seat key (#314)', async () => {
  const { mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise })
  const host = await desk.open()
  const opened = await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })
  assert.match(opened.text, /^Meeting K7QF is open\./)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const other = await desk.call(host, 'meeting_start', { invitation: token, topic: 'cache', post: 'Plan C' })
  assert.equal(other.isError, true)
  assert.ok(other.text.startsWith('Your earlier meeting_start is still under way. Call meeting_next to wait for it, then call meeting_start with this invitation again'))
  assert.doesNotMatch(other.text, /K7QF|seat key/)
  prepared.settle('')
})

test('calls already waiting on hidden-reviewer preparation hear that the meeting closed (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise }, 10_000)
  const host = await desk.open()
  const starting = desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })
  await soon(20)
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 20 })
  await soon(20)
  const began = Date.now()
  hub.end(mailbox.seatsOf('K7QF').find((seat) => seat.kind === 'host')!.id)
  const [started, polled] = [await starting, await polling]
  assert.ok(Date.now() - began < 2_000, 'neither waits out its deadline')
  for (const answer of [started, polled]) assert.doesNotMatch(answer.text, /still starting|is open/, answer.text)
  assert.doesNotMatch((await desk.call(host, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH })).text, /still under way|still starting/, 'the session is free again')
  prepared.settle('')
})

test('a meeting_next waiting on reviewer preparation that ends just after its meeting closed says it closed, not "Nothing yet" (#314)', async () => {
  const { hub, mailbox, deps } = meeting()
  const prepared = held<string>()
  const desk = starts(mailbox, { ...deps, startReviewers: () => prepared.promise })
  const host = await desk.open()
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 1 })
  await soon(20)
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  hub.end(seat.id)
  prepared.settle('Hidden reviewer sessions for meeting K7QF: Codex CLI.')
  const polled = await polling
  assert.doesNotMatch(polled.text, /^Nothing yet|still starting|is open/, polled.text)
  assert.equal(polled.text, mailbox.seat(seat.id)!.closed)
})

test('a poll about a closed meeting does not carry the wake-up of the meeting the session opened since (#314)', async () => {
  const { hub, mailbox, deps } = meeting(['K7QF', 'M2NB'])
  const prepared = held<string>()
  let reviewerStarts = 0
  const desk = starts(mailbox, { ...deps, startReviewers: () => { reviewerStarts++; return reviewerStarts === 1 ? prepared.promise : Promise.resolve('') } }, 40, true)
  const host = await desk.open('claude-code')
  assert.match((await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH, reviewers: true })).text, /^Meeting K7QF is open\./)
  const polling = desk.call(host, 'meeting_next', { wait_seconds: 20 })
  await soon(20)
  const first = mailbox.seatsOf('K7QF').find((seat) => seat.kind === 'host')!
  hub.end(first.id)
  const second = await desk.call(host, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH })
  assert.match(second.text, /^Meeting M2NB is open\./)
  const polled = await polling
  assert.equal(polled.text, mailbox.seat(first.id)!.closed, 'only the closed meeting\'s text, with no wake-up for M2NB')
  prepared.settle('')
})

/** A host over the tools whose meeting is open (started without changes), with every post recorded instead of sent to the hub. */
async function openHost(options: { approve?: () => Promise<'allowed' | 'denied' | 'busy'>; changes?: (signal?: AbortSignal) => Promise<string>; answerMs?: number } = {}) {
  const { hub, mailbox, deps } = meeting()
  const posts: Array<{ kind: string; text: string; changes: string | null }> = []
  const asked: string[] = []
  const d: GuestDeps = {
    ...deps,
    answerMs: () => options.answerMs ?? 60,
    approveChanges: async (seat) => { asked.push(String(seat.folder)); return options.approve ? options.approve() : 'allowed' },
    changes: async (_seat, signal) => options.changes ? options.changes(signal) : 'diff --git a/x b/x\n',
    post: (_seat, kind, text, changes) => { posts.push({ kind, text, changes }); return { ok: true, message: 'Round 2 is out. Their replies arrive as your next message; end your turn now.' } },
  }
  const desk = starts(mailbox, d, 10_000)
  const host = await desk.open('codex')
  assert.match((await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })).text, /^Meeting K7QF is open\./)
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  return { hub, mailbox, deps: d, desk, host, seat, posts, asked }
}

const NOT_POSTED_ATTACH = `Nothing was posted yet: the desktop is waiting for the person's answer to the desktop's question about attaching the uncommitted changes of ${ATTACH}. Call meeting_round again now with the same post: it picks up where this one stopped. Do not call meeting_next first: that counts as not answering.`
const NOT_POSTED_GIT = `Nothing was posted yet: the desktop is waiting for Git to read the uncommitted changes of ${ATTACH}. Call meeting_round again now with the same post: it picks up where this one stopped. Do not call meeting_next first: that counts as not answering.`

test('a round with changes waits on the person only so long, posts nothing then, and a late "allow" lets the retry post once (#355)', async () => {
  const allow = held<'allowed' | 'denied'>()
  const h = await openHost({ approve: () => allow.promise })
  assert.deepEqual(await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true }), { text: NOT_POSTED_ATTACH, isError: true })
  assert.deepEqual(await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true }), { text: NOT_POSTED_ATTACH, isError: true }, 'the retry joins the open question, never "not allowed"')
  assert.equal(h.asked.length, 1, 'one window')
  assert.equal(h.posts.length, 0)
  allow.settle('allowed')
  await soon(20)
  assert.equal(h.seat.granted, true, 'the late answer grants the seat though nobody waited')
  const posted = await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  assert.equal(posted.isError, false, posted.text)
  assert.deepEqual(h.posts, [{ kind: 'round', text: 'Plan v2', changes: 'diff --git a/x b/x\n' }])
  assert.equal(h.asked.length, 1, 'no second window')
})

test('a busy screen is not a no: the question is put again while a call waits, and dropped unasked once nobody does (#355)', async () => {
  let answers = ['busy', 'allowed'] as Array<'busy' | 'allowed'>
  const h = await openHost({ approve: async () => answers.shift() ?? 'allowed', answerMs: 5_000 })
  const posted = await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  assert.equal(posted.isError, false, posted.text)
  assert.equal(h.asked.length, 2, 'asked again after the busy screen')
  assert.equal(h.posts.length, 1)

  const other = await openHost({ approve: async () => 'busy', answerMs: 50 })
  assert.equal((await other.desk.call(other.host, 'meeting_round', { post: 'Plan v2', changes: true })).text, NOT_POSTED_ATTACH)
  await soon(2_300)
  assert.equal(other.asked.length, 1, 'not put again for a round nobody waits on')
})

test('Git past the deadline posts nothing; the same post reuses the read, another post reads again, and a post drops the read (#355)', async () => {
  const reads: Array<ReturnType<typeof held<string>>> = []
  const h = await openHost({ changes: () => { const read = held<string>(); reads.push(read); return read.promise } })
  assert.deepEqual(await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true }), { text: NOT_POSTED_GIT, isError: true })
  reads[0]!.settle('diff one\n')
  await soon(10)
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })).isError, false)
  assert.deepEqual(h.posts.at(-1), { kind: 'round', text: 'Plan v2', changes: 'diff one\n' })
  assert.equal(reads.length, 1, 'the retry used the read its first call began')

  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v3', changes: true })).text, NOT_POSTED_GIT, 'a post sent drops its read')
  assert.equal(reads.length, 2)
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v3b', changes: true })).text, NOT_POSTED_GIT, 'another post reads again')
  assert.equal(reads.length, 3)
  reads[2]!.settle('diff three\n')
  await soon(10)
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v4' })).isError, false, 'a round without changes goes out')
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v3b', changes: true })).text, NOT_POSTED_GIT, 'and the read before it is not reused')
  assert.equal(reads.length, 4)
})

test('of two live round calls only the newer posts; an invalid newer post supersedes nothing (#355)', async () => {
  const read = held<string>()
  const h = await openHost({ changes: () => read.promise, answerMs: 5_000 })
  const older = h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  assert.deepEqual(await h.desk.call(h.host, 'meeting_round', { post: ' ' }), { text: 'The post is empty. Send your whole plan, answer or agreed items.', isError: true })
  const newer = h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  read.settle('diff\n')
  assert.deepEqual(await older, { text: 'Superseded by your newer call; nothing was posted from this one.', isError: true })
  assert.equal((await newer).isError, false)
  assert.equal(h.posts.length, 1)
})

test('a round whose client went away, or whose seat closed during Git, posts nothing (#355)', async () => {
  const read = held<string>()
  const h = await openHost({ changes: () => read.promise, answerMs: 5_000 })
  const gone = new AbortController()
  const leaving = h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true }, gone.signal)
  await soon()
  gone.abort()
  await leaving
  read.settle('diff\n')
  await soon(10)
  assert.equal(h.posts.length, 0)

  const second = held<string>()
  const g = await openHost({ changes: () => second.promise, answerMs: 5_000 })
  const closing = g.desk.call(g.host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  g.mailbox.close(g.seat.id, 'The person removed this agent from the meeting.')
  second.settle('diff\n')
  assert.equal((await closing).text, 'The person removed this agent from the meeting.')
  assert.equal(g.posts.length, 0)
})

test('a reviewer\'s first look at the changes waits on the person only so long, shares the question, and a removal stops it (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const allow = held<'allowed' | 'denied'>()
  let asked = 0
  const desk = starts(mailbox, { ...deps, answerMs: () => 60, approveMaterial: () => { asked++; return allow.promise } })
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: ATTACH }, { topic: 'login', post: 'Plan v1', changes: 'diff --git a/login b/login\n' })
  const reviewer = await desk.open('codex')
  await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
  const later = `The changes are not shown yet: the person has not answered yet whether you may read the changes this meeting shares. Review the post meanwhile, then call meeting_show(name: "changes", round: 1) again now; ${STAY}.`
  assert.deepEqual(await desk.call(reviewer, 'meeting_show', { name: 'changes', round: 1 }), { text: later, isError: true })
  assert.deepEqual(await desk.call(reviewer, 'meeting_show', { name: 'changes', round: 1, offset: 5 }), { text: later.replace('round: 1)', 'round: 1, offset: 5)'), isError: true }, 'from the same page')
  assert.equal(asked, 1, 'one window for both')
  allow.settle('allowed')
  await soon(10)
  assert.match((await desk.call(reviewer, 'meeting_show', { name: 'changes', round: 1 })).text, /^diff --git a\/login b\/login/)

  const second = held<'allowed' | 'denied'>()
  const other = starts(mailbox, { ...deps, answerMs: () => 5_000, approveMaterial: () => second.promise })
  const late = await other.open('codex')
  await other.call(late, 'meeting_join', { meeting: 'K7QF' })
  const looking = other.call(late, 'meeting_show', { name: 'changes', round: 1 })
  await soon()
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'reviewer' && !candidate.granted)!
  mailbox.close(seat.id, 'The person removed this agent from the meeting.')
  assert.deepEqual(await looking, { text: 'The person removed this agent from the meeting.', isError: false })
  second.settle('allowed')
})

test('a second session\'s meeting_start with a running invitation waits unbound, then rejoins or is told how it went (#355)', async () => {
  const { mailbox, deps } = meeting()
  const git = held<string>()
  let reads = 0
  const desk = starts(mailbox, { ...deps, changes: () => { reads++; return reads === 1 ? git.promise : Promise.resolve('diff') } }, 40)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const first = await desk.open('claude-code')
  assert.match((await desk.call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })).text, /^Your meeting is still starting: it is waiting for the desktop to read the uncommitted changes of/)
  const second = await desk.open('claude-code')
  const waiting = await desk.call(second, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  assert.equal(waiting.isError, false)
  assert.ok(waiting.text.startsWith(`The meeting of this invitation is still starting in another call: it is waiting for the desktop to read the uncommitted changes of ${ATTACH}. Then call meeting_start with this invitation again now`), waiting.text)
  assert.match((await desk.call(second, 'meeting_status')).text, /^Call meeting_join first/, 'the waiting session did not take the seat')
  assert.match((await desk.call(first, 'meeting_status')).text, /waiting for the desktop to read the uncommitted changes/, 'the first start keeps its stage')
  git.settle('diff')
  await soon(20)
  assert.match((await desk.call(second, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })).text, /^Rejoined meeting K7QF as host\./)
})

test('a second session waiting on an invitation whose start failed is told to start again, and its retry opens the meeting (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const git = held<string>()
  let reads = 0
  const desk = starts(mailbox, { ...deps, changes: () => { reads++; return reads === 1 ? git.promise : Promise.resolve('diff') } }, 10_000)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const first = await desk.open('claude-code')
  const starting = desk.call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  await soon()
  const second = await desk.open('claude-code')
  const waiting = desk.call(second, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  await soon()
  git.fail(new Error('git status failed'))
  assert.deepEqual(await starting, { text: 'git status failed', isError: true })
  assert.deepEqual(await waiting, { text: 'The other start with this invitation did not open a meeting: call meeting_start with this invitation again now.', isError: true })
  assert.match((await desk.call(second, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })).text, /^Meeting K7QF is open\./)
  assert.equal(hub.views().length, 1)
})

test('over the helper a start with changes answers within its time, and a second call on the running start waits and follows it (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const git = held<string>()
  let reads = 0
  const d: GuestDeps = { ...deps, answerMs: () => 200, changes: () => { reads++; return git.promise } }
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const notStarted = `Nothing was started yet: the desktop is waiting for Git to read the uncommitted changes of ${ATTACH}. Run start again now with the same post: it picks up where this one stopped.`
  assert.deepEqual(await handleGuestRequest(mailbox, d, seat, 'start', { topic: 'login race', text: 'Plan v1', changes: '1' }), { ok: false, message: notStarted })
  assert.equal(hub.views().length, 0)
  const running = handleGuestRequest(mailbox, d, seat, 'start', { topic: 'login race', text: 'Plan v1', changes: '1' })
  await soon()
  const status = await handleGuestRequest(mailbox, d, seat, 'status', {})
  assert.ok(status.message.startsWith(`The meeting of this invitation is still starting in another call: it is waiting for the desktop to read the uncommitted changes of ${ATTACH}. Run next to wait for it`), status.message)
  const next = handleGuestRequest(mailbox, d, seat, 'next', { wait: '5' })
  git.settle('diff\n')
  assert.match((await running).message, /^Meeting K7QF is open\./)
  assert.match((await next).message, /^Meeting K7QF is open, started by your other call with this invitation\./)
  assert.equal(reads, 1, 'the retry used the read the first call began')
  assert.equal(hub.views().length, 1)
})

/** A mailbox clock a test moves by hand: `advance` moves it, and runs the timers that are due unless told not to. */
function handClock(): { timers: { now(): number; set(callback: () => void, ms: number): () => void }; advance(ms: number, fire?: boolean): void } {
  let now = 1_000_000
  const due: Array<{ at: number; callback: () => void; live: boolean }> = []
  return {
    timers: {
      now: () => now,
      set: (callback, ms) => { const entry = { at: now + ms, callback, live: true }; due.push(entry); return () => { entry.live = false } },
    },
    advance(ms, fire = true) {
      now += ms
      if (!fire) return
      for (const entry of due.filter((candidate) => candidate.live && candidate.at <= now)) { entry.live = false; entry.callback() }
    },
  }
}

test('a result that comes exactly at the deadline, before its timer ran, is too late for that call (#355)', async () => {
  const clock = handClock()
  const mailbox = new GuestMailbox(clock.timers)
  const { seat } = mailbox.invite('K7QF', 'Codex', null)
  const work = held<string>()
  const holding = mailbox.hold(seat.id, work.promise, clock.timers.now() + 100)
  clock.advance(100, false)
  work.settle('diff')
  assert.deepEqual(await holding, { done: false })
  const fresh = held<string>()
  const inTime = mailbox.hold(seat.id, fresh.promise, clock.timers.now() + 100)
  fresh.settle('diff')
  assert.deepEqual(await inTime, { done: true, value: 'diff' })
})

test('a kept read of the changes expires on its own, retried or not, and its Git stops (#355)', async () => {
  const clock = handClock()
  const mailbox = new GuestMailbox(clock.timers)
  const { seat } = mailbox.invite('K7QF', 'Codex', null)
  let stopped: AbortSignal | null = null
  void mailbox.sharedRead(seat.id, 'round:a', (signal) => { stopped = signal; return new Promise<string>(() => {}) })
  clock.advance(SHARED_READ_MS - 1)
  assert.equal(stopped!.aborted, false)
  clock.advance(2)
  assert.equal(stopped!.aborted, true, 'nobody retried, and it ended all the same')
})

test('a session that took another meeting while waiting on an invitation\'s start is not moved to it (#355)', async () => {
  const { mailbox, deps } = meeting(['M2NB', 'K7QF'])
  const git = held<string>()
  const desk = starts(mailbox, { ...deps, changes: () => git.promise }, 40)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  const first = await desk.open('claude-code')
  await desk.call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  const slow = starts(mailbox, deps, 10_000)
  const other = await slow.open('codex')
  const pending = slow.call(other, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  await soon()
  assert.match((await slow.call(other, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH })).text, /^Meeting M2NB is open\./)
  git.settle('diff')
  assert.deepEqual(await pending, { text: 'This session started or joined another meeting while this call waited, so it was not bound to the meeting of this invitation.', isError: true })
  assert.equal((await slow.call(other, 'meeting_status')).text, 'status of M2NB', 'it stays in its own meeting')
})

test('a reviewer may still be asked to read the changes of a meeting that closed normally (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  let asked = 0
  const desk = starts(mailbox, { ...deps, approveMaterial: async () => { asked++; return 'allowed' as const } })
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: ATTACH }, { topic: 'login', post: 'Plan v1', changes: 'diff --git a/login b/login\n' })
  const reviewer = await desk.open('codex')
  await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
  hub.end('tab-host')
  const shown = await desk.call(reviewer, 'meeting_show', { name: 'changes', round: 1 })
  assert.equal(asked, 1, 'the person is asked')
  assert.match(shown.text, /diff --git a\/login b\/login/)
})

test('the transcript read when the meeting closes is returned, not "not shown yet" (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const written = held<string | null>()
  const desk = starts(mailbox, { ...deps, material: (id, name, round) => name === 'transcript' ? written.promise : deps.material(id, name, round) })
  hub.start({ tabId: 'tab-host', title: 'fix login race', folder: ATTACH }, { topic: 'login', post: 'Plan v1', changes: null })
  const reviewer = await desk.open('codex')
  await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
  const reading = desk.call(reviewer, 'meeting_show', { name: 'transcript' })
  await soon()
  hub.end('tab-host')
  written.settle('# The transcript')
  assert.equal((await reading).text, '# The transcript\n[end]')
})

test('a round superseded by a newer post says so, even while it still waited on the person (#355)', async () => {
  const allow = held<'allowed' | 'denied'>()
  const h = await openHost({ approve: () => allow.promise, answerMs: 300 })
  const older = h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v3' })).isError, false)
  assert.deepEqual(await older, { text: 'Superseded by your newer call; nothing was posted from this one.', isError: true })
  assert.deepEqual(h.posts.map((post) => post.text), ['Plan v3'])
  allow.settle('denied')
})

test('a round whose time runs out between its read and its post posts nothing, and keeps the read for the retry (#355)', async () => {
  const clock = handClock()
  const mailbox = new GuestMailbox(clock.timers)
  const { deps } = meeting()
  const posts: string[] = []
  let reads = 0
  const git = held<string>()
  const d: GuestDeps = {
    ...deps, isOpen: () => true, answerMs: () => 100,
    changes: () => { reads++; return git.promise },
    post: (_seat, _kind, text) => { posts.push(text); return { ok: true, message: 'Round 2 is out.' } },
  }
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  mailbox.started(seat, 'K7QF')
  const posting = handleGuestRequest(mailbox, d, seat, 'round', { text: 'Plan v2', changes: '1' })
  clock.advance(99, false)
  git.settle('diff\n')
  await Promise.resolve()
  clock.advance(2, false)
  const answer = await posting
  assert.equal(answer.ok, false)
  assert.match(answer.message, /^Nothing was posted yet/)
  assert.deepEqual(posts, [])
  assert.equal((await handleGuestRequest(mailbox, d, seat, 'round', { text: 'Plan v2', changes: '1' })).ok, true)
  assert.deepEqual(posts, ['Plan v2'])
  assert.equal(reads, 1, 'the retry used the kept read')
})

test('a busy question is not put again for a call past its deadline, even before that call has cleaned up (#355)', async () => {
  const clock = handClock()
  const mailbox = new GuestMailbox(clock.timers)
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  let asked = 0
  const question = mailbox.question(seat, 'attach', async () => { asked++; return 'busy' }, clock.timers.now() + 4_000)
  await soon()
  clock.advance(4_100)
  assert.equal(await question.answer, 'dropped')
  assert.equal(asked, 1)
})

test('a superseded round reads no Git after the person allows it, so a retry reads afresh (#355)', async () => {
  const allow = held<'allowed' | 'denied'>()
  let reads = 0
  const h = await openHost({ approve: () => allow.promise, answerMs: 300, changes: async () => { reads++; return `diff ${reads}\n` } })
  const older = h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v3' })).isError, false)
  allow.settle('allowed')
  assert.match((await older).text, /^Superseded by your newer call/)
  assert.equal(reads, 0, 'no Git for a call that will not post')
  assert.equal((await h.desk.call(h.host, 'meeting_round', { post: 'Plan v2', changes: true })).isError, false)
  assert.deepEqual(h.posts.at(-1), { kind: 'round', text: 'Plan v2', changes: 'diff 1\n' })
})

test('a waiting invitation start binds nothing once the session joined anything meanwhile, even its own seat again (#355)', async () => {
  const { mailbox, deps } = meeting(['M2NB', 'K7QF'])
  const git = held<string>()
  const desk = starts(mailbox, { ...deps, changes: () => git.promise }, 40)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  await desk.call(await desk.open('claude-code'), 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  const slow = starts(mailbox, deps, 10_000)
  const other = await slow.open('codex')
  const own = keyOf((await slow.call(other, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH })).text)
  const pending = slow.call(other, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  await soon()
  assert.match((await slow.call(other, 'meeting_join', { invitation: own })).text, /^Rejoined meeting M2NB as host/)
  git.settle('diff')
  assert.deepEqual(await pending, { text: 'This session started or joined another meeting while this call waited, so it was not bound to the meeting of this invitation.', isError: true })
  assert.equal((await slow.call(other, 'meeting_status')).text, 'status of M2NB')
})

test('a look at the changes whose time ran out after reading them puts no question and returns no page (#355)', async () => {
  const clock = handClock()
  const mailbox = new GuestMailbox(clock.timers)
  const { deps } = meeting()
  let asked = 0
  const material = held<string | null>()
  const d: GuestDeps = { ...deps, isOpen: () => true, answerMs: () => 100, material: () => material.promise, approveMaterial: async () => { asked++; return 'allowed' as const } }
  const { seat } = mailbox.invite('K7QF', 'Codex', null, { granted: false })
  mailbox.joined(seat)
  const looking = handleGuestRequest(mailbox, d, seat, 'show', { name: 'changes', round: 1 }, undefined, 'mcp')
  clock.advance(99, false)
  material.settle('diff --git a/x b/x\n')
  await Promise.resolve()
  clock.advance(2, false)
  const answer = await looking
  assert.equal(answer.ok, false)
  assert.match(answer.message, /^The changes are not shown yet/)
  assert.equal(asked, 0, 'no window for a call that cannot use it')
})

test('a question stopped while its lookup ran opens no window afterwards (#355)', async () => {
  const mailbox = new GuestMailbox(realTimers)
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  mailbox.started(seat, 'K7QF')
  const lookup = held<void>()
  let windows = 0
  const question = mailbox.question(seat, 'attach', async (wanted) => { await lookup.promise; if (!wanted()) return 'busy'; windows++; return 'denied' }, null)
  mailbox.close(seat.id, 'The meeting is closed.')
  lookup.settle()
  assert.equal(await question.answer, 'dropped')
  assert.equal(windows, 0, 'no window, and so no "no" recorded for the next meeting')
})

test('a helper start reuses a read only for the same topic and post, however they are split (#355)', async () => {
  const { mailbox, deps } = meeting()
  const reads: Array<ReturnType<typeof held<string>>> = []
  const d: GuestDeps = { ...deps, answerMs: () => 60, changes: () => { const read = held<string>(); reads.push(read); return read.promise } }
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  assert.match((await handleGuestRequest(mailbox, d, seat, 'start', { topic: 'Release', text: 'Notes\nPlan', changes: '1' })).message, /^Nothing was started yet/)
  reads[0]!.settle('diff one\n')
  await soon(10)
  assert.match((await handleGuestRequest(mailbox, d, seat, 'start', { topic: 'Release\nNotes', text: 'Plan', changes: '1' })).message, /^Nothing was started yet/)
  assert.equal(reads.length, 2, 'another topic and post read again')
})

test('a round superseded while its folder lookup ran opens no window for it (#355)', async () => {
  const { mailbox, deps } = meeting()
  const lookup = held<void>()
  let windows = 0
  const posts: string[] = []
  const d: GuestDeps = {
    ...deps,
    answerMs: () => 5_000,
    approveChanges: async (_seat, wanted) => { await lookup.promise; if (wanted && !wanted()) return 'busy'; windows++; return 'denied' },
    post: (_seat, _kind, text) => { posts.push(text); return { ok: true, message: 'Round 2 is out. Their replies arrive as your next message; end your turn now.' } },
  }
  const desk = starts(mailbox, d, 10_000)
  const host = await desk.open('codex')
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  const older = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  assert.equal((await desk.call(host, 'meeting_round', { post: 'Plan v3' })).isError, false)
  lookup.settle()
  assert.match((await older).text, /^Superseded by your newer call/)
  assert.equal(windows, 0, 'no window, so no "no" that would mute the next request for the folder')
  assert.deepEqual(posts, ['Plan v3'])
})

test('a waiting start whose meeting closes during the tab lookup does not answer that it rejoined (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const git = held<string>()
  const desk = starts(mailbox, { ...deps, changes: () => git.promise }, 40)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  await desk.call(await desk.open('claude-code'), 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  const slow = starts(mailbox, deps, 10_000)
  const other = await slow.open('antigravity')
  const lookup = held<string | null>()
  const waiting = slow.call(other, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }, undefined, () => lookup.promise)
  await soon()
  git.settle('diff')
  await soon(20)
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  hub.end(seat.id)
  lookup.settle('0123456789abcdef0123456789abcdef')
  assert.doesNotMatch((await waiting).text, /Rejoined|is open/)
})

test('an unbound answer of a waiting invitation start moves no Antigravity tab of the session\'s own meeting (#355)', async () => {
  const { mailbox, deps } = meeting(['M2NB', 'K7QF'])
  const git = held<string>()
  const desk = starts(mailbox, { ...deps, changes: () => git.promise }, 40)
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  await desk.call(await desk.open('claude-code'), 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  const own = await desk.open('antigravity')
  const tabB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', tabA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  await desk.call(own, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH }, undefined, async () => tabB)
  const ownSeat = mailbox.seatsOf('M2NB').find((seat) => seat.kind === 'host')!
  assert.equal(ownSeat.desktopTag, tabB)
  const waiting = await desk.call(own, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }, undefined, async () => tabA)
  assert.match(waiting.text, /still starting in another call/)
  assert.equal(ownSeat.desktopTag, tabB, 'the session\'s own meeting keeps its tab')
  git.settle('diff')
})

test('an unbound answer of a waiting invitation start does not move the tab of the session\'s own meeting back (#355)', async () => {
  const { mailbox, deps } = meeting(['M2NB', 'K7QF'])
  const git = held<string>()
  const d: GuestDeps = { ...deps, changes: () => git.promise }
  const sessions = new GuestMcpSessions(undefined, 40)
  let id = 1
  const open = async (tag: string): Promise<string> => (await handleMcpMessage(sessions, mailbox, d, undefined, { jsonrpc: '2.0', id: id++, method: 'initialize', params: { clientInfo: { name: 'codex-mcp-client' } } }, undefined, tag)).sessionId!
  const call = async (session: string, name: string, args: Record<string, unknown>): Promise<string> => {
    const answer = await handleMcpMessage(sessions, mailbox, d, session, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })
    return (answer.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
  }
  const tabA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tabB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', tabC = 'cccccccccccccccccccccccccccccccc'
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  await call(await open(tabC), 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true })
  const first = await open(tabA)
  const key = keyOf(await call(first, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH }))
  const own = mailbox.seatsOf('M2NB').find((seat) => seat.kind === 'host')!
  assert.equal(own.desktopTag, tabA)
  assert.match(await call(await open(tabB), 'meeting_join', { invitation: key }), /^Rejoined meeting M2NB as host/)
  assert.equal(own.desktopTag, tabB)
  assert.match(await call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }), /still starting in another call/)
  assert.equal(own.desktopTag, tabB, 'the meeting stays with the tab that recovered it')
  git.settle('diff')
})

test('a waiting invitation start that is cancelled or superseded leaves the tab and thread of the session\'s meeting alone (#355)', async () => {
  const { mailbox, deps } = meeting(['M2NB', 'K7QF'])
  const git = held<string>()
  const d: GuestDeps = { ...deps, changes: () => git.promise }
  const sessions = new GuestMcpSessions(undefined, 10_000)
  let id = 1
  const open = async (tag: string): Promise<string> => (await handleMcpMessage(sessions, mailbox, d, undefined, { jsonrpc: '2.0', id: id++, method: 'initialize', params: { clientInfo: { name: 'codex-mcp-client' } } }, undefined, tag)).sessionId!
  const call = async (session: string, name: string, args: Record<string, unknown>, thread: string, signal?: AbortSignal): Promise<string> => {
    const answer = await handleMcpMessage(sessions, mailbox, d, session, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args, _meta: { threadId: thread } } }, signal)
    return (answer.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
  }
  const tabA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tabB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', tabC = 'cccccccccccccccccccccccccccccccc'
  const threadA = '11111111-1111-4111-8111-111111111111', threadB = '22222222-2222-4222-8222-222222222222', threadC = '33333333-3333-4333-8333-333333333333'
  const { token } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH })
  void call(await open(tabC), 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }, threadC)
  await soon()
  const first = await open(tabA)
  const key = keyOf(await call(first, 'meeting_start', { topic: 'cache', post: 'Plan C', folder: ATTACH }, threadA))
  const own = mailbox.seatsOf('M2NB').find((seat) => seat.kind === 'host')!
  await call(await open(tabB), 'meeting_join', { invitation: key }, threadB)
  assert.deepEqual([own.desktopTag, own.codexThread], [tabB, threadB])

  const gone = new AbortController()
  const cancelled = call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }, threadA, gone.signal)
  await soon()
  gone.abort()
  await cancelled
  assert.deepEqual([own.desktopTag, own.codexThread], [tabB, threadB], 'a cancelled wait writes nothing')

  const superseded = call(first, 'meeting_start', { invitation: token, topic: 'login race', post: 'Plan v1', changes: true }, threadA)
  await soon()
  assert.match(await call(first, 'meeting_join', { meeting: 'Z9ZZ' }, threadA), /There is no open meeting Z9ZZ/)
  // That call of the session's own is about its seat and writes its tab and thread, as every call does. Tab B takes the
  // meeting back with its next call; what follows is only the waiting call's doing.
  mailbox.setDesktopTag(own, tabB)
  mailbox.setCodexThread(own, threadB)
  git.settle('diff')
  assert.match(await superseded, /was not bound to the meeting of this invitation/)
  assert.deepEqual([own.desktopTag, own.codexThread], [tabB, threadB], 'a superseded wait writes nothing either')
})

test('a close proposal the meeting refuses does not supersede a round still reading its changes (#355)', async () => {
  const { mailbox, deps } = meeting()
  const git = held<string>()
  const d: GuestDeps = { ...deps, answerMs: () => 10_000, approveChanges: async () => 'allowed', changes: () => git.promise }
  const desk = starts(mailbox, d, 10_000)
  const host = await desk.open('codex')
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  const round = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  const proposal = await desk.call(host, 'meeting_propose_close', { items: 'Ship it' })
  assert.match(proposal.text, /Nobody has joined yet/)
  git.settle('diff --git a/login b/login\n+retry = 3\n')
  assert.doesNotMatch((await round).text, /Superseded/)
})

test('a round waiting on its changes answers when its meeting closes normally, not at its deadline (#355)', async () => {
  const { hub, mailbox, deps } = meeting()
  const git = held<string>()
  const d: GuestDeps = { ...deps, answerMs: () => 10_000, approveChanges: async () => 'allowed', changes: () => git.promise }
  const desk = starts(mailbox, d, 10_000)
  const host = await desk.open('codex')
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  const round = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  const seat = mailbox.seatsOf('K7QF').find((candidate) => candidate.kind === 'host')!
  const began = Date.now()
  hub.end(seat.id)
  const answer = await round
  assert.ok(Date.now() - began < 2_000, 'the round did not wait out its deadline')
  assert.match(answer.text, /^The meeting is closed/)
  git.settle('diff')
})

test('a round waiting on its question when a vote closes the meeting still gets the agreed items to the host (#355)', async () => {
  const { mailbox, deps } = meeting()
  const allow = held<'allowed' | 'denied'>()
  const desk = starts(mailbox, { ...deps, answerMs: () => 10_000, approveChanges: () => allow.promise }, 10_000)
  const host = await desk.open('codex')
  await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
  const reviewer = await desk.open('claude-code')
  await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
  await desk.call(reviewer, 'meeting_next', { wait_seconds: 5 })
  await desk.call(reviewer, 'meeting_reply', { text: 'Fine.' })
  await desk.call(host, 'meeting_next', { wait_seconds: 5 })
  const round = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true })
  await soon()
  assert.equal((await desk.call(host, 'meeting_propose_close', { items: 'Lock on logout.' })).isError, false)
  await desk.call(reviewer, 'meeting_next', { wait_seconds: 5 })
  await desk.call(reviewer, 'meeting_reply', { text: 'AGREE' })
  const answers = [(await round).text, (await desk.call(host, 'meeting_next', { wait_seconds: 1 })).text]
  assert.ok(answers.some((text) => /^\[meeting K7QF · closed · from the desktop\]/.test(text)), answers.join('\n---\n'))
  allow.settle('denied')
})

test('a cancelled round that a vote closes under it leaves the agreed items for the host\'s live call (#355)', async () => {
  for (const waitsOn of ['question', 'git'] as const) {
    const { mailbox, deps } = meeting()
    const allow = held<'allowed' | 'denied'>()
    const git = held<string>()
    const d: GuestDeps = { ...deps, answerMs: () => 10_000, approveChanges: () => (waitsOn === 'question' ? allow.promise : Promise.resolve('allowed' as const)), changes: () => git.promise }
    const desk = starts(mailbox, d, 10_000)
    const host = await desk.open('codex')
    await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
    const reviewer = await desk.open('claude-code')
    await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
    await desk.call(reviewer, 'meeting_next', { wait_seconds: 5 })
    await desk.call(reviewer, 'meeting_reply', { text: 'Fine.' })
    await desk.call(host, 'meeting_next', { wait_seconds: 5 })
    const gone = new AbortController()
    const round = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true }, gone.signal)
    await soon()
    await desk.call(host, 'meeting_propose_close', { items: 'Lock on logout.' })
    await desk.call(reviewer, 'meeting_next', { wait_seconds: 5 })
    // The client gives up on the round in the same moment the last vote closes the meeting.
    const close = mailbox.close.bind(mailbox)
    mailbox.close = (seatId, message) => { gone.abort(); close(seatId, message) }
    await desk.call(reviewer, 'meeting_reply', { text: 'AGREE' })
    assert.match((await round).text, /cancelled/, waitsOn)
    assert.match((await desk.call(host, 'meeting_next', { wait_seconds: 1 })).text, /^\[meeting K7QF · closed · from the desktop\]/, waitsOn)
    allow.settle('denied')
    git.settle('diff')
  }
})

test('a call whose time runs out, or that is cancelled, as the person allows its changes starts no Git for them (#355)', async () => {
  // The helper start: consent comes in time, the call resumes at its deadline.
  {
    const clock = handClock()
    const mailbox = new GuestMailbox(clock.timers)
    const { deps } = meeting()
    let reads = 0
    const d: GuestDeps = { ...deps, answerMs: () => 60, approveChanges: async () => 'allowed', changes: async () => { reads++; return 'diff' } }
    const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host', folder: ATTACH, granted: false })
    const stage = mailbox.setStartStage.bind(mailbox)
    mailbox.setStartStage = (seatId, text) => { if (text === null && reads === 0) clock.advance(60, false); stage(seatId, text) }
    assert.match((await handleGuestRequest(mailbox, d, seat, 'start', { topic: 'Release', text: 'Plan', changes: '1' })).message, /^Nothing was started yet: the desktop is waiting for Git/)
    assert.equal(reads, 0, 'no read was started for a call already out of time')
  }
  // The MCP round: the client gives up just as the person allows it.
  {
    const { mailbox, deps } = meeting()
    let reads = 0
    const gone = new AbortController()
    const desk = starts(mailbox, { ...deps, answerMs: () => 10_000, approveChanges: async () => 'allowed', changes: async () => { reads++; return 'diff' } }, 10_000)
    const host = await desk.open('codex')
    await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
    const stage = mailbox.setStartStage.bind(mailbox)
    mailbox.setStartStage = (seatId, text) => { if (text === null) gone.abort(); stage(seatId, text) }
    assert.match((await desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true }, gone.signal)).text, /cancelled/)
    assert.equal(reads, 0, 'no read was started for a cancelled call')
  }
})

test('a cancelled call opens no consent window, for its changes or for the meeting\'s (#355)', async () => {
  // A host's round, cancelled while the desktop looks up its folder, before the window opens.
  {
    const { mailbox, deps } = meeting()
    const lookup = held<void>()
    let windows = 0
    const d: GuestDeps = { ...deps, answerMs: () => 10_000, approveChanges: async (_seat, wanted) => { await lookup.promise; if (wanted && !wanted()) return 'busy'; windows++; return 'denied' } }
    const desk = starts(mailbox, d, 10_000)
    const host = await desk.open('codex')
    await desk.call(host, 'meeting_start', { topic: 'login race', post: 'Plan v1', folder: ATTACH })
    const gone = new AbortController()
    const round = desk.call(host, 'meeting_round', { post: 'Plan v2', changes: true }, gone.signal)
    await soon()
    gone.abort()
    lookup.settle()
    assert.match((await round).text, /cancelled/)
    await soon()
    assert.equal(windows, 0, 'no window, so no "no" that would mute the next request for the folder')
  }
  // A reviewer's look at the changes, cancelled as the material comes in.
  {
    const { hub, mailbox, deps } = meeting()
    let windows = 0
    const gone = new AbortController()
    const d: GuestDeps = {
      ...deps,
      answerMs: () => 10_000,
      material: (id, name, round) => { const got = deps.material(id, name, round); void got.then(() => gone.abort()); return got },
      approveMaterial: async (_seat, wanted) => { if (wanted && !wanted()) return 'busy'; windows++; return 'denied' },
    }
    const desk = starts(mailbox, d)
    hub.start({ tabId: 'tab-host', title: 'fix login race', folder: ATTACH }, { topic: 'login', post: 'Plan v1', changes: 'diff --git a/login b/login\n+retry = 3\n' })
    const reviewer = await desk.open('codex')
    await desk.call(reviewer, 'meeting_join', { meeting: 'K7QF' })
    assert.match((await desk.call(reviewer, 'meeting_show', { name: 'changes', round: 1 }, gone.signal)).text, /cancelled/)
    await soon()
    assert.equal(windows, 0, 'no window for a call that has gone')
  }
})

test('private local review verifies all MCP pages, re-reviews a working fix and votes without a remote', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const { hub, mailbox, rpc, tool, deps, files } = meeting()
  t.after(() => hub.dispose())
  const client = async () => (await rpc(undefined, 'initialize')).sessionId!
  const host = await client()
  const selected = ['new.txt']
  const path = join(repo.folder, 'login.cfg')
  await writeFile(path, 'retry = -1\n')
  await writeFile(join(repo.folder, 'new.txt'), 'new line\n'.repeat(5000) + 'last line\n')
  await writeFile(join(repo.folder, 'other.txt'), 'unselected\n')
  const first = repo.snapshot(selected)
  const index = repo.git('ls-files', '--stage', '-z')
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: 'K7QF', hostTabId: null, projectPath: repo.folder, profileId: 'local',
    allowAll: false, reviewers: (['codex', 'claude'] as const).map(cli => ({ cli, id: cli, name: cli, label: cli, config: {} })) })
  group.commit = first.manifest.head
  group.stage = 'starting'
  deps.checkFolder = async () => null
  deps.changes = async (seat, signal, local) => {
    assert.equal(seat.granted, true)
    assert.deepEqual(local?.untracked, selected)
    return folderChanges(repo.folder, { ...repo, ...(signal ? { signal } : {}) }, local)
  }
  deps.startReviewers = async (seat, _tab, attached) => {
    assert.ok(attached)
    hub.hold(seat.meetingId)
    return 'Starting two reviewers.'
  }
  deps.reviewRound = () => ({ view: hub.views()[0]!, group })
  const attachment = (snapshot: string) => ({ snapshot, untracked: selected })
  const args = { topic: 'Local', post: 'Review', folder: repo.folder, reviewers: true, local_review: attachment(first.snapshot) }
  assert.equal((await tool(host, 'meeting_start', { ...args, changes: true })).isError, true)
  const started = await tool(host, 'meeting_start', args)
  assert.match(started.text, new RegExp(first.snapshot))
  const reviewers = []
  for (const seat of group.seats.values()) {
    const reviewer = await client()
    const invite = mailbox.invite('K7QF', seat.label, null, { managed: true })
    seat.guestSeatId = invite.seat.id
    assert.equal((await tool(reviewer, 'meeting_join', { invitation: invite.token })).isError, false)
    reviewers.push(reviewer)
  }
  const next = reviewers.map(id => tool(id, 'meeting_next', { wait_seconds: 1 }))
  await new Promise(resolve => setImmediate(resolve))
  for (const seat of group.seats.values()) assert.ok(registry.seatJoined(seat.guestSeatId!))
  group.stage = 'active'
  hub.release('K7QF')
  await Promise.all(next)
  const read = async (id: string, round: number, skip = false) => {
    let text = ''
    for (let offset = 0; ; offset += GUEST_PAGE_CHARS) {
      if (skip && offset === GUEST_PAGE_CHARS) continue
      const page = await tool(id, 'meeting_show', { name: 'changes', round, offset })
      assert.ok(!page.isError, page.text.slice(0, 100))
      text += page.text.slice(0, page.text.lastIndexOf('\n['))
      if (page.text.endsWith('[end]')) break
      assert.ok(offset < 100000)
    }
    assert.match(text, /\+last line/)
    assert.doesNotMatch(text, /unselected/)
    return text
  }
  const verify = (round: number, snapshot: string) => tool(host, 'meeting_show', { name: 'changes', round, verify_snapshot: snapshot })
  for (let round = 1; round <= 3; round++) {
    const current = repo.snapshot(selected)
    if (round > 1) {
      assert.ok((await tool(host, 'meeting_round', { post: 'Review', changes: true })).isError)
      const result = await tool(host, 'meeting_round', { post: 'Review', local_review: attachment(current.snapshot) })
      assert.match(result.text, new RegExp(current.snapshot))
      for (const id of reviewers) await tool(id, 'meeting_next', { wait_seconds: 1 })
    }
    const patch = await read(host, round)
    assert.match(patch, round === 3 ? /\+retry = 3/ : /\+retry = -1/)
    for (const id of reviewers) {
      const skipped = round === 1 && id === reviewers[0]
      const seen = await read(id, round, skipped)
      if (!skipped) assert.equal(seen, patch)
      await tool(id, 'meeting_reply', { text: round === 3 ? 'Fixed.' : 'Invalid retry count at login.cfg:1.' })
    }
    await tool(host, 'meeting_next', { wait_seconds: 1 })
    const result = await verify(round, current.snapshot)
    assert.ok(!result.isError, result.text)
    const receipt = JSON.parse(result.text)
    assert.equal(receipt.complete, round > 1, result.text)
    if (round === 1) continue
    const changes = roundPaths(hub.folderOf('K7QF')!, round).changes
    files.set(changes, round === 2 ? patch.replace('+last line', '') : files.get(roundPaths(hub.folderOf('K7QF')!, 1).changes)!)
    assert.ok((await verify(round, current.snapshot)).isError, 'omission or stale patch blocks verification')
    files.set(changes, patch)
    if (round === 2) {
      const seat = group.seats.get('codex')!
      seat.lifecycle = 'left'
      assert.equal(JSON.parse((await verify(round, current.snapshot)).text).complete, false)
      seat.lifecycle = 'joined'
      group.seats.delete(seat.id)
      assert.equal(JSON.parse((await verify(round, current.snapshot)).text).complete, false)
      group.seats.set(seat.id, seat)
      group.commit = 'f'.repeat(40)
      assert.equal(JSON.parse((await verify(round, current.snapshot)).text).complete, false)
      group.commit = current.manifest.head
      assert.equal(repo.snapshot(selected).snapshot, current.snapshot)
      await writeFile(path, 'retry = 3\n')
      assert.ok((await tool(host, 'meeting_round', { post: 'Review', local_review: attachment(current.snapshot) })).isError)
    }
  }
  assert.ok(!(await tool(host, 'meeting_propose_close', { items: 'Working fix verified. Staged review pending.' })).isError)
  for (const id of reviewers) {
    await tool(id, 'meeting_next', { wait_seconds: 1 })
    await tool(id, 'meeting_reply', { text: 'AGREE' })
  }
  assert.match((await tool(host, 'meeting_next', { wait_seconds: 1 })).text, /agreed/)
  assert.equal(repo.git('ls-files', '--stage', '-z'), index)
  assert.equal(repo.git('remote'), '')
})
