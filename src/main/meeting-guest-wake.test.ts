import assert from 'node:assert/strict'
import { request } from 'node:http'
import { TempReviewerRegistry } from './pr-temp-reviewers.js'
import test from 'node:test'
import { GUEST_QUIET_MS, guestContactKey, guestQuiet, guestStalled } from './meeting-contact.js'
import { GuestMailbox, GUEST_WAKE_GRACE_MS, guestWakeKey, type GuestDeps } from './meeting-guests.js'
import { guestMcpInstructions, GuestMcpServer, GuestMcpSessions, GUEST_MCP_INSTRUCTIONS, handleMcpMessage } from './meeting-guest-mcp.js'
import { guestWakeCommand, guestWakeRequest, guestWakeText, guestWatchText, queueCodexWake, type CodexQueueDeps } from './meeting-guest-wake.js'
import { realMeetingTimers, type MeetingDelivery, type MeetingTimers } from './meeting.js'

const THREAD = '01a1b44d-0120-7672-998c-37e26f2afe93'

function clock(): { timers: MeetingTimers; advance(ms: number): void } {
  let now = 1_000_000
  return { timers: { now: () => now, set: () => () => {} }, advance: (ms) => { now += ms } }
}

const delivery = (round = 1, kind: MeetingDelivery['kind'] = 'post'): MeetingDelivery => ({ meetingId: 'K7QF', round, kind, text: `message ${round}` })

/** A seat in meeting K7QF that asked for something just now. */
function seated(thread: string | null = THREAD) {
  const time = clock()
  const mailbox = new GuestMailbox(time.timers)
  const { seat } = mailbox.invite('K7QF', 'Codex', null)
  mailbox.joined(seat)
  mailbox.seen(seat, 'mcp')
  if (thread) mailbox.setCodexThread(seat, thread)
  return { ...time, mailbox, seat, now: () => time.timers.now() }
}

test('a seat is woken only when it is owed a message, is not asking, and has been quiet for a while', () => {
  const { mailbox, seat, advance, now } = seated()
  advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(now()), [], 'quiet, but nothing is owed: it costs the agent nothing to sleep')
  mailbox.enqueue(seat.id, delivery())
  assert.deepEqual(mailbox.wakeDue(now()), [seat], 'owed and quiet')
  mailbox.seen(seat, 'mcp')
  assert.deepEqual(mailbox.wakeDue(now()), [], 'it just asked for something: a polling agent is left alone')
  advance(GUEST_WAKE_GRACE_MS)
  assert.deepEqual(mailbox.wakeDue(now()), [], 'exactly at the limit is not yet quiet')
  advance(1)
  assert.deepEqual(mailbox.wakeDue(now(), now()), [], 'the desktop just started: agents get time to reconnect')
  assert.deepEqual(mailbox.wakeDue(now()), [seat])
})

test('a seat with an open next is not woken, and one that cannot be woken is never due', () => {
  const open = seated()
  void open.mailbox.wait(open.seat.id, 50_000)
  open.advance(GUEST_QUIET_MS + 1)
  assert.equal(open.mailbox.waiting(open.seat.id), true)
  assert.deepEqual(open.mailbox.wakeDue(open.now()), [])

  const unreachable = seated(null)
  unreachable.mailbox.enqueue(unreachable.seat.id, delivery())
  unreachable.advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(unreachable.mailbox.wakeDue(unreachable.now()), [], 'neither a thread nor a background command')
})

test('one wake-up per quiet spell, and hearing from the seat starts a new spell', () => {
  const { mailbox, seat, advance, now } = seated()
  mailbox.enqueue(seat.id, delivery())
  advance(GUEST_WAKE_GRACE_MS + 1)
  mailbox.woke(seat.id)
  advance(60 * 60_000)
  assert.deepEqual(mailbox.wakeDue(now()), [], 'it did not answer the first one; the person is told instead of waking it forever')
  mailbox.seen(seat, 'mcp')
  advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(now()), [seat])
})

test('one holding a message gets longer: it may be working on it', () => {
  const { mailbox, seat, advance, now } = seated()
  mailbox.enqueue(seat.id, delivery())
  mailbox.take(seat.id)
  advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(now()), [])
  advance(GUEST_QUIET_MS)
  assert.deepEqual(mailbox.wakeDue(now()), [seat])
})

test('a host with only a superseded digest or reminder is neither reported as holding nor woken', () => {
  const time = clock()
  let isStale = false
  const mailbox = new GuestMailbox(time.timers, () => {}, (_s, d) => d.text, () => isStale)
  const { seat } = mailbox.invite('', 'Codex', null, { kind: 'host' })
  mailbox.started(seat, 'K7QF')
  mailbox.seen(seat, 'mcp')
  mailbox.setCodexThread(seat, THREAD)
  mailbox.enqueue(seat.id, delivery(1, 'digest'))
  assert.equal(mailbox.take(seat.id)?.kind, 'digest')
  isStale = true
  mailbox.enqueue(seat.id, delivery(1, 'reminder'))
  time.advance(GUEST_QUIET_MS + 10_000)
  assert.equal(mailbox.views()[0]?.holding, false)
  assert.deepEqual(mailbox.wakeDue(time.timers.now()), [])
})

test('after its meeting closed, only a host with a last message to read is woken', () => {
  const reviewer = seated()
  reviewer.mailbox.enqueue(reviewer.seat.id, delivery())
  reviewer.mailbox.close(reviewer.seat.id, 'The meeting is closed.')
  reviewer.advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(reviewer.mailbox.wakeDue(reviewer.now()), [])

  const time = clock()
  const mailbox = new GuestMailbox(time.timers)
  const { seat } = mailbox.invite('', 'Codex', null, { kind: 'host' })
  mailbox.started(seat, 'K7QF')
  mailbox.seen(seat, 'mcp')
  mailbox.setCodexThread(seat, THREAD)
  mailbox.enqueue(seat.id, delivery(1, 'agreed'))
  mailbox.close(seat.id, 'The meeting is closed.')
  time.advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(time.timers.now()), [seat])
  assert.match(guestWakeText(seat, false), /is closed and has a last message/)
})

test('a seat that can be woken does not count as stopped, until a wake-up brought no answer', () => {
  const { mailbox, seat, advance, now } = seated()
  advance(GUEST_QUIET_MS + 1)
  const view = () => mailbox.views()[0]!
  assert.equal(view().waiting, true, 'it can be reached when it is needed')
  assert.equal(guestStalled(view(), now()), false, 'no false alarm for an agent that is owed nothing')
  mailbox.woke(seat.id)
  assert.equal(view().waiting, false)
  assert.equal(guestQuiet(view(), now()), false, 'the wake-up gets time to work')
  advance(GUEST_QUIET_MS + 1)
  assert.equal(guestStalled(view(), now()), true, 'it did not come back: now the person hears')
  mailbox.seen(seat, 'mcp')
  assert.equal(view().wokenAt, null)
})

test('a thread and a wake key survive a restart; a wake key is not the token and does not open the seat', () => {
  const { mailbox, seat } = seated()
  const key = guestWakeKey(seat)
  assert.equal(mailbox.seatOfWakeKey(key), seat)
  assert.equal(mailbox.seatOf(key), null)
  assert.equal(mailbox.seatOfWakeKey('0'.repeat(32)), null)
  const restored = new GuestMailbox(clock().timers)
  restored.restore(JSON.parse(mailbox.serialize()))
  const again = restored.seat(seat.id)!
  assert.equal(again.codexThread, THREAD)
  assert.equal(guestWakeKey(again), key)
  const old = JSON.parse(mailbox.serialize())
  delete old.seats[0].codexThread
  const older = new GuestMailbox(clock().timers)
  older.restore(old)
  assert.equal(older.seat(seat.id)!.codexThread, null, 'seats saved by an older version still load')
  old.seats[0].codexThread = '--thread & calc'
  const wrong = new GuestMailbox(clock().timers)
  wrong.restore(old)
  assert.equal(wrong.seat(seat.id)!.codexThread, null)
})

test('watchers end when the seat is woken or closed, and quietly when the desktop goes away', async () => {
  const { mailbox, seat } = seated(null)
  const woken = mailbox.watch(seat.id)
  assert.equal(mailbox.watching(seat.id), true)
  mailbox.woke(seat.id)
  assert.equal(await woken, 'wake')
  assert.equal(mailbox.watching(seat.id), false)
  const quitting = mailbox.watch(seat.id)
  mailbox.release()
  assert.equal(await quitting, null)
  const abort = new AbortController()
  const dropped = mailbox.watch(seat.id, abort.signal)
  abort.abort()
  assert.equal(await dropped, null)
  assert.equal(mailbox.watching(seat.id), false, 'the command was stopped: it can no longer wake the agent')
  const closing = mailbox.watch(seat.id)
  mailbox.close(seat.id, 'The meeting is closed.')
  assert.equal(await closing, 'closed')
  assert.equal(await mailbox.watch(seat.id), 'closed', 'already over')
  assert.match(guestWatchText(seat, 'closed', false), /nothing more to do/)
})

test('an agent cannot pile up watchers, each of which would cost it a turn', async () => {
  const { mailbox, seat } = seated(null)
  const first = mailbox.watch(seat.id)
  for (let index = 0; index < 3; index++) void mailbox.watch(seat.id)
  void mailbox.watch(seat.id)
  assert.equal(await first, 'replaced')
})

test('starting a watcher begins a new spell, so a message still owed wakes the agent again', () => {
  const { mailbox, seat, advance, now } = seated(null)
  void mailbox.watch(seat.id)
  mailbox.enqueue(seat.id, delivery())
  advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(now()), [seat])
  mailbox.woke(seat.id)
  assert.deepEqual(mailbox.wakeDue(now()), [])
  void mailbox.watch(seat.id)
  assert.deepEqual(mailbox.wakeDue(now()), [seat])
})

test('a host holding replies is told to answer them, since another meeting_next would count as not answering', () => {
  const { mailbox } = seated()
  const { seat } = mailbox.invite('', 'Codex', null, { kind: 'host' })
  mailbox.started(seat, 'K7QF')
  assert.match(guestWakeText(seat, true), /Answer with meeting_round, meeting_propose_close or meeting_end/)
  assert.match(guestWakeText(seat, false), /has a message for you\. Call meeting_next/)
})

test('the wake-up request tells the agent to do what the command prints, not always to call meeting_next', () => {
  const text = guestWakeRequest('curl http://x/')
  assert.match(text, /When it exits, read what it printed and do that/)
  assert.doesNotMatch(text, /When it exits, call meeting_next/)
})

test('over HTTP: a host woken while holding the replies or a reminder is told to answer, and only then to call meeting_next', async () => {
  const mailbox = new GuestMailbox(clock().timers)
  const { seat } = mailbox.invite('', 'Claude Code', null, { kind: 'host' })
  mailbox.started(seat, 'K7QF')
  const server = new GuestMcpServer(mailbox, noDeps())
  const port = (await server.listen(0))!
  const woken = async (): Promise<string> => {
    const waiting = post(port, `/meeting-wake/${guestWakeKey(seat)}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
    mailbox.woke(seat.id)
    return (await waiting).text
  }
  try {
    mailbox.enqueue(seat.id, delivery(1, 'digest'))
    assert.match(await woken(), /has a message for you\. Call meeting_next/, 'not read yet: meeting_next is how it gets the replies')
    for (const kind of ['digest', 'reminder'] as const) {
      if (kind === 'reminder') { mailbox.answer(seat.id); mailbox.enqueue(seat.id, delivery(1, kind)) }
      assert.equal(mailbox.take(seat.id)?.kind, kind)
      const text = await woken()
      assert.match(text, /waiting for your answer to the replies\. Answer with meeting_round, meeting_propose_close or meeting_end, then call meeting_next/, kind)
      assert.doesNotMatch(text, /Call meeting_next and answer/, kind)
    }
  } finally { await server.close() }
})

test('a reviewer holding a message is still told to call meeting_next: the host wording is only for a host', () => {
  const { seat } = seated()
  assert.match(guestWatchText(seat, 'wake', true), /has a message for you\. Call meeting_next/)
})

/** The Codex tools a computer has: what `where codex` and the app's package answer, and who fails. */
function codexDeps(where: string, app: string, failing: readonly string[] = []): CodexQueueDeps & { calls: Array<{ file: string; args: readonly string[]; verbatim: boolean }> } {
  const calls: Array<{ file: string; args: readonly string[]; verbatim: boolean }> = []
  return {
    calls,
    env: { SystemRoot: 'C:\\Windows' },
    platform: 'win32',
    run: async (file, args, options) => {
      if (/where\.exe$/i.test(file)) return where
      if (/powershell\.exe$/i.test(file)) return app
      calls.push({ file, args, verbatim: options?.windowsVerbatimArguments === true })
      if (failing.some((name) => file.includes(name) || args.join(' ').includes(name))) throw new Error('no queue command')
      return 'Queued message\n'
    },
  }
}

const TEXT = '[Copilot CLI Desktop] Meeting K7QF has a message for you. Call meeting_next.'

test('the Codex on the PATH goes first, then the one in the Codex app, which is not on the PATH', async () => {
  const both = codexDeps('C:\\tools\\codex.exe\r\n', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\r\n')
  assert.equal(await queueCodexWake(THREAD, TEXT, both), true)
  assert.deepEqual(both.calls, [{ file: 'C:\\tools\\codex.exe', args: ['queue', '--thread', THREAD, '--message', TEXT], verbatim: false }])

  const appOnly = codexDeps('', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\r\n')
  assert.equal(await queueCodexWake(THREAD, TEXT, appOnly), true)
  assert.equal(appOnly.calls[0]!.file, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\resources\\codex.exe')

  const old = codexDeps('C:\\tools\\codex.exe\r\n', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\r\n', ['tools'])
  assert.equal(await queueCodexWake(THREAD, TEXT, old), true, 'one too old for `queue`: the next one takes it')
  assert.equal(old.calls.length, 2)

  const none = codexDeps('', '')
  assert.equal(await queueCodexWake(THREAD, TEXT, none), false)
  assert.equal(none.calls.length, 0)
})

test('an npm shim starts through cmd.exe, with only the checked thread id and text', async () => {
  const shim = codexDeps('C:\\npm\\codex\r\nC:\\npm\\codex.cmd\r\n', '')
  assert.equal(await queueCodexWake(THREAD, TEXT, shim), true)
  assert.equal(shim.calls.length, 1, 'the extensionless script where.exe also lists is not started')
  assert.match(shim.calls[0]!.file, /cmd\.exe$/i)
  assert.equal(shim.calls[0]!.verbatim, true)
  assert.deepEqual(shim.calls[0]!.args, ['/d', '/s', '/c', `""C:\\npm\\codex.cmd" queue --thread ${THREAD} --message "${TEXT}""`])

  const unsafe = codexDeps('C:\\npm\\codex.cmd\r\n', '')
  assert.equal(await queueCodexWake(THREAD, 'a & calc', unsafe), false, 'text a shell could read as a command does not reach one')
  assert.equal(unsafe.calls.length, 0)
  const unsafePath = codexDeps('C:\\%USERNAME%\\codex.cmd\r\n', '')
  assert.equal(await queueCodexWake(THREAD, TEXT, unsafePath), false)
  const badThread = codexDeps('C:\\tools\\codex.exe\r\n', '')
  assert.equal(await queueCodexWake(`${THREAD} & calc`, TEXT, badThread), false, 'a thread id comes from a request, so it is checked')
  assert.equal(badThread.calls.length, 0)
})

test('every wake text passes the check for an npm shim', async () => {
  const { mailbox, seat } = seated()
  const { seat: host } = mailbox.invite('', 'Codex', null, { kind: 'host' })
  mailbox.started(host, 'K7QF')
  const closed = seated().seat
  closed.closed = 'The meeting is closed.'
  for (const text of [guestWakeText(seat, false), guestWakeText(host, true), guestWakeText(closed, false)]) {
    const shim = codexDeps('C:\\npm\\codex.cmd\r\n', '')
    assert.equal(await queueCodexWake(THREAD, text, shim), true, text)
  }
})

test('the wake-up command waits without a limit and retries while the desktop is away', () => {
  const command = guestWakeCommand('http://127.0.0.1:47391/meeting-wake/abc', true)
  assert.match(command, /^curl\.exe /, 'plain curl is an alias for something else in PowerShell')
  assert.match(command, /--retry-all-errors/)
  assert.doesNotMatch(command, /--max-time|-m /)
  assert.match(guestWakeCommand('http://x/', false), /^curl /)
})

test('the instructions tell each agent how it can be reached, and others stay as they were', () => {
  assert.equal(guestMcpInstructions('some-other-client'), GUEST_MCP_INSTRUCTIONS)
  assert.equal(guestMcpInstructions(null), GUEST_MCP_INSTRUCTIONS)
  assert.match(GUEST_MCP_INSTRUCTIONS, /Nothing can wake you/)
  assert.doesNotMatch(guestMcpInstructions('codex-mcp-client'), /Nothing can wake you/)
  assert.match(guestMcpInstructions('claude-code'), /a wake-up command the tools ask you to keep running/)
})

const noDeps = (over: Partial<GuestDeps> = {}): GuestDeps => ({
  ready: () => true, isOpen: () => true, join: () => null, leave: () => {}, turnCompleted: () => {}, material: async () => null,
  start: () => ({ meetingId: 'K7QF' }), post: () => ({ ok: true, message: 'posted' }), end: () => ({ ok: true, message: 'closed' }),
  status: () => 'status', waitingOn: () => null, changes: async () => '', checkFolder: async () => null, ...over,
})

async function mcpClient(sessions: GuestMcpSessions, mailbox: GuestMailbox, name: string, deps = noDeps()) {
  const opened = await handleMcpMessage(sessions, mailbox, deps, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name } } })
  const sessionId = opened.sessionId!
  return (tool: string, args: Record<string, unknown> = {}, meta?: unknown) => handleMcpMessage(sessions, mailbox, deps, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) } })
    .then((answer) => ((answer.body as { result: { content: Array<{ text: string }> } }).result.content.map((block) => block.text)))
}

test('Codex names its thread on its calls, and the seat keeps the latest; a thread id that is not one is ignored', async () => {
  const mailbox = new GuestMailbox(clock().timers)
  const sessions = new GuestMcpSessions()
  const codex = await mcpClient(sessions, mailbox, 'codex-mcp-client')
  await codex('meeting_join', { meeting: 'K7QF' }, { threadId: THREAD })
  const seat = mailbox.seatsOf('K7QF')[0]!
  assert.equal(seat.codexThread, THREAD, 'from the very join')
  await codex('meeting_status', {}, { threadId: 'x" & calc' })
  assert.equal(seat.codexThread, THREAD)

  const other = await mcpClient(sessions, mailbox, 'some-other-client')
  await other('meeting_join', { meeting: 'K7QF', name: 'Other' }, { threadId: THREAD })
  assert.equal(mailbox.seatsOf('K7QF')[1]!.codexThread, null, 'only Codex says what a thread is')
})

test('Claude Code is asked to keep a wake-up running, in a block of its own, until it does or has been asked enough', async () => {
  const mailbox = new GuestMailbox(realMeetingTimers)
  const sessions = new GuestMcpSessions()
  sessions.wakeUrl = (key) => `http://127.0.0.1:1/meeting-wake/${key}`
  const claude = await mcpClient(sessions, mailbox, 'claude-code')
  const joined = await claude('meeting_join', { meeting: 'K7QF' })
  const seat = mailbox.seatsOf('K7QF')[0]!
  assert.equal(joined.length, 2)
  assert.match(joined[0]!, /^Joined meeting K7QF/)
  assert.match(joined[1]!, new RegExp(`run_in_background: true.*meeting-wake/${guestWakeKey(seat)}`))
  assert.ok(!joined[1]!.includes(mailbox.serialize().match(/"tokenHash":"([0-9a-f]+)"/)![1]!))
  assert.equal((await claude('meeting_status')).length, 1, 'not on calls that do not lead to waiting')

  void mailbox.watch(seat.id)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 1, 'it is running')
  mailbox.woke(seat.id)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2, 'it exited: asked to start it again')
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 1, 'refused, perhaps, with the person asked each time: it stops asking')

  const other = await mcpClient(sessions, mailbox, 'some-other-client')
  assert.equal((await other('meeting_join', { meeting: 'K7QF', name: 'Other' })).length, 1, 'another client could not act on it')
})

function post(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string; dropped: boolean }> {
  return new Promise((resolve) => {
    const call = request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode!, text, dropped: false }))
      response.on('error', () => resolve({ status: response.statusCode!, text, dropped: true }))
    })
    call.on('error', () => resolve({ status: 0, text: '', dropped: true }))
    call.end()
  })
}

test('Claude PR wake survives MCP eviction, preserves status JSON and releases waits at shutdown', { timeout: 10000 }, async () => {
  const registry = new TempReviewerRegistry()
  const { group, hostKey } = registry.createGroup({
    hostTabId: 'host', hostSessionId: 'session', profileId: 'p', projectPath: '.', repository: 'one/two',
    prNumber: 1, prUrl: null, prLabel: 'PR #1', head: 'a'.repeat(40), base: 'b'.repeat(40),
    origin: 'https://github.com/one/two', allowAll: false,
    reviewers: [{ id: 'codex', cli: 'codex', label: 'Codex', name: 'Codex', config: {} }],
  })
  const mailbox = new GuestMailbox(realMeetingTimers)
  const status = async () => ({ ok: true, message: registry.statusPayload(group), hostKey })
  const deps = noDeps({
    prReviewersStart: status, prReviewersWait: status, prReviewersRound: status,
    prWakeOffer: (id, round) => registry.offerWake(id, round),
    prWakeLookup: key => registry.lookupWake(key),
  })
  const server = new GuestMcpServer(mailbox, deps)
  const port = (await server.listen(0))!
  const pathOf = (blocks: string[]): string => blocks[1]!.match(/\/meeting-wake\/pr-[a-f0-9]{32}/)![0]
  const connected = async (): Promise<void> => {
    for (let i = 0; i < 100 && !server.sessions.prWaits.size; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(server.sessions.prWaits.size, 1)
  }
  try {
    const other = await mcpClient(server.sessions, mailbox, 'codex-mcp-client', deps)
    assert.equal((await other('pr_reviewers_start')).length, 1)
    const claude = await mcpClient(server.sessions, mailbox, 'claude-code', deps)
    const start = await claude('pr_reviewers_start')
    assert.equal(start[0], registry.statusPayload(group))
    assert.match(start[1]!, /run_in_background: true/)
    const path = pathOf(start)
    assert.ok(!start[1]!.includes(hostKey) && !start[1]!.includes(group.id))
    assert.equal(pathOf(await claude('pr_reviewers_wait')), path)
    assert.equal(pathOf(await claude('pr_reviewers_round', { head: group.head, summary: 'next' })), path)
    assert.equal((await claude('pr_reviewers_wait')).length, 1)
    assert.equal((await post(port, path, { origin: 'https://example.org' })).status, 403)
    assert.match((await post(port, '/meeting-wake/pr-' + '0'.repeat(32))).text, /pr_reviewers_wait/)
    const wait = post(port, path)
    await connected()
    for (let i = 0; i < 70; i++) server.sessions.open()
    const resumed = await mcpClient(server.sessions, mailbox, 'claude-code', deps)
    assert.equal((await resumed('pr_reviewers_wait', { host_key: hostKey })).length, 1)
    group.stage = 'active'
    registry.recordSeatOutcome(group.requiredSeats.get('codex')!, 'failed')
    const answer = await wait
    assert.match(answer.text, /pr_reviewers_wait.*wait_seconds: 1/)
    assert.ok(!answer.text.includes(group.repository) && !answer.text.includes(hostKey))
    const nextPath = pathOf(await resumed('pr_reviewers_wait'))
    assert.notEqual(nextPath, path)
    const held = post(port, nextPath)
    await connected()
    await server.close()
    assert.equal((await held).dropped, true)
  } finally { await server.close() }
})

test('over HTTP: the wake-up command waits until the seat is woken, and says what to do', async () => {
  const mailbox = new GuestMailbox(clock().timers)
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  const server = new GuestMcpServer(mailbox, noDeps())
  const port = (await server.listen(0))!
  try {
    const path = `/meeting-wake/${guestWakeKey(seat)}`
    const waiting = post(port, path)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mailbox.watching(seat.id), true)
    mailbox.woke(seat.id)
    const answer = await waiting
    assert.equal(answer.status, 200)
    assert.match(answer.text, /Meeting K7QF has a message for you\. Call meeting_next/)

    assert.equal((await post(port, `/meeting-wake/${'0'.repeat(32)}`)).status, 404)
    assert.equal((await post(port, path, { origin: 'https://evil.example' })).status, 403, 'a web page cannot reach it')
    const notPost = await new Promise<number>((resolve) => { request({ host: '127.0.0.1', port, path, method: 'GET' }, (response) => { response.resume(); resolve(response.statusCode!) }).end() })
    assert.equal(notPost, 405)

    // A desktop going away drops the connection without an answer, so the command connects again and the agent sleeps on.
    const dropped = post(port, path)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await server.close()
    const result = await dropped
    assert.equal(result.dropped, true)
    assert.equal(result.text, '')
  } finally { await server.close() }
})

test('an existing co-work watcher points a voter to the handoff without queuing a new wake-up', async () => {
  const { mailbox, seat, now, advance } = seated()
  const server = new GuestMcpServer(mailbox, noDeps({
    coWorkHandoffRound: (id, voter) => id === seat.meetingId && voter === seat.id ? 2 : null,
  }))
  const port = (await server.listen(0))!
  try {
    const waiting = post(port, `/meeting-wake/${guestWakeKey(seat)}`)
    for (let i = 0; i < 100 && !mailbox.watching(seat.id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(mailbox.watching(seat.id))
    mailbox.closeEnded(() => false)
    assert.match((await waiting).text, /Co-work meeting K7QF is closed.*meeting_next once.*handoff/)
    advance(GUEST_WAKE_GRACE_MS + 1)
    assert.deepEqual(mailbox.wakeDue(now()), [])
  } finally { await server.close() }
})

test('over HTTP: a command the agent stopped no longer counts as a way to wake it', async () => {
  const mailbox = new GuestMailbox(clock().timers)
  const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
  const server = new GuestMcpServer(mailbox, noDeps())
  const port = (await server.listen(0))!
  try {
    const call = request({ host: '127.0.0.1', port, path: `/meeting-wake/${guestWakeKey(seat)}`, method: 'POST' })
    call.on('error', () => {})
    call.end()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mailbox.watching(seat.id), true)
    call.destroy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mailbox.watching(seat.id), false)
  } finally { await server.close() }
})

test('a new message is worth one more wake-up for a Codex thread, not for a seat whose background command is spent', () => {
  const codex = seated()
  codex.mailbox.enqueue(codex.seat.id, delivery(1))
  codex.advance(GUEST_WAKE_GRACE_MS + 1)
  codex.mailbox.woke(codex.seat.id)
  codex.advance(GUEST_QUIET_MS)
  assert.deepEqual(codex.mailbox.wakeDue(codex.now()), [], 'nothing new: the first wake-up stands')
  codex.mailbox.enqueue(codex.seat.id, delivery(2))
  assert.deepEqual(codex.mailbox.wakeDue(codex.now()), [codex.seat], 'the next round reaches it too')

  const claude = seated(null)
  void claude.mailbox.watch(claude.seat.id)
  claude.mailbox.enqueue(claude.seat.id, delivery(1))
  claude.advance(GUEST_WAKE_GRACE_MS + 1)
  claude.mailbox.woke(claude.seat.id)
  assert.equal(claude.mailbox.watcherSpent(claude.seat.id), true)
  claude.mailbox.enqueue(claude.seat.id, delivery(2))
  assert.deepEqual(claude.mailbox.wakeDue(claude.now()), [], 'nothing is left to wake it with')
  assert.notEqual(claude.mailbox.views()[0]!.wokenAt, null, 'and the person still hears that the wake-up brought nothing')
  void claude.mailbox.watch(claude.seat.id)
  assert.equal(claude.mailbox.watcherSpent(claude.seat.id), false)
})

test('a seat that was handed a message, was woken and stayed quiet counts as stopped', () => {
  const { mailbox, seat, advance, now } = seated()
  mailbox.enqueue(seat.id, delivery())
  mailbox.take(seat.id)
  advance(GUEST_QUIET_MS + 1)
  const view = () => mailbox.views()[0]!
  assert.equal(view().holding, true)
  mailbox.woke(seat.id)
  assert.equal(guestStalled(view(), now()), false, 'the wake-up gets time to work')
  advance(GUEST_QUIET_MS + 1)
  assert.equal(guestStalled(view(), now()), true, 'holding a message is no excuse once a wake-up brought nothing')
})

for (const route of ['watch', 'thread']) {
  test(`a hidden reviewer can work through a ${route} wake until its prompt expires`, () => {
    for (const kind of ['post', 'discussion', 'vote'] as const) {
      const { timers, advance } = clock()
      let expired = false
      const mailbox = new GuestMailbox(timers, () => {}, (_seat, item) => item.text, () => expired)
      const { seat } = mailbox.invite('K7QF', 'reviewer', null, { managed: true })
      mailbox.joined(seat)
      mailbox.seen(seat, 'mcp')
      if (route === 'watch') void mailbox.watch(seat.id)
      else mailbox.setCodexThread(seat, THREAD)
      mailbox.enqueue(seat.id, delivery(1, kind))
      assert.equal(mailbox.take(seat.id)?.kind, kind)
      advance(GUEST_QUIET_MS + 1)
      assert.deepEqual(mailbox.wakeDue(timers.now()), [seat])
      mailbox.woke(seat.id)
      advance(GUEST_QUIET_MS + 1)
      const reading = mailbox.views()[0]!
      assert.equal(guestQuiet(reading, timers.now()), true, 'last contact stays visible')
      assert.equal(guestStalled(reading, timers.now()), false)

      expired = true
      const late = mailbox.views()[0]!
      assert.equal(late.holding, true, 'no successor queued, so a late reply is still possible')
      assert.notEqual(guestContactKey([reading]), guestContactKey([late]))
      assert.equal(guestStalled(late, timers.now()), true)
      mailbox.seen(seat, 'mcp')
      assert.equal(mailbox.answer(seat.id)?.kind, kind)
      assert.equal(guestStalled(mailbox.views()[0]!, timers.now()), false)
    }
  })
}

test('a hidden reviewer that never takes its prompt still raises a quiet alert after wake-up', () => {
  const { timers, advance } = clock()
  const mailbox = new GuestMailbox(timers)
  const { seat } = mailbox.invite('K7QF', 'reviewer', null, { managed: true })
  mailbox.joined(seat)
  mailbox.seen(seat, 'mcp')
  void mailbox.watch(seat.id)
  mailbox.enqueue(seat.id, delivery())
  advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(timers.now()), [seat])
  mailbox.woke(seat.id)
  advance(GUEST_QUIET_MS + 1)
  assert.equal(guestStalled(mailbox.views()[0]!, timers.now()), true)
})

test('a message its meeting stopped waiting for gives way to the next one when the seat asks, and is woken for like a new one', () => {
  const time = clock()
  const over = new Set<number>()
  const mailbox = new GuestMailbox(time.timers, () => {}, (_seat, item) => item.text, (_seatId, item) => over.has(item.round))
  const { seat } = mailbox.invite('K7QF', 'Codex', null, { managed: true })
  mailbox.joined(seat)
  mailbox.seen(seat, 'mcp')
  mailbox.setCodexThread(seat, THREAD)
  mailbox.enqueue(seat.id, delivery(1))
  assert.equal(mailbox.take(seat.id)?.round, 1)
  over.add(1)
  assert.equal(mailbox.take(seat.id)?.round, 1, 'nothing newer: a late answer to it is still wanted')
  mailbox.enqueue(seat.id, delivery(2))
  assert.equal(mailbox.views()[0]!.reviewPending, false, 'the next prompt has not been picked up yet')
  time.advance(GUEST_WAKE_GRACE_MS + 1)
  assert.deepEqual(mailbox.wakeDue(time.timers.now()), [seat], 'it is not working on round 1 any more: the short wait applies')
  assert.equal(mailbox.answer(seat.id)?.round, 1, 'a reply sent without asking again answers what it was handed')
  mailbox.enqueue(seat.id, delivery(3))
  assert.equal(mailbox.take(seat.id)?.round, 2)
  over.add(2)
  assert.equal(mailbox.take(seat.id)?.round, 3, 'round 2 is over: it reviews the round being collected')

  let digestSuperseded = false
  let reminderSuperseded = false
  const host = new GuestMailbox(
    time.timers,
    () => {},
    (_seat, item) => item.text,
    (_seatId, item) => (item.kind === 'digest' && digestSuperseded) || (item.kind === 'reminder' && reminderSuperseded),
  )
  const hosting = host.invite('', 'Codex', null, { kind: 'host' }).seat
  host.started(hosting, 'K7QF')
  host.enqueue(hosting.id, delivery(1, 'digest'))
  host.enqueue(hosting.id, delivery(1, 'reminder'))
  assert.equal(host.take(hosting.id)?.kind, 'digest')
  assert.equal(host.take(hosting.id)?.kind, 'digest', 'while still awaited, a host keeps its digest so asking again counts it as silent')
  digestSuperseded = true
  assert.equal(host.take(hosting.id)?.kind, 'reminder', 'once superseded (e.g. after pause + Remind), stale digest gives way to fresh reminder')
  reminderSuperseded = true
  assert.equal(host.take(hosting.id), null, 'once no longer awaited at all, stale host reminder is cleared')
})

test('the request to start the wake-up again says the old one ended', () => {
  assert.match(guestWakeRequest('curl http://x/'), /^Keep a wake-up running, once: start this with the Bash tool/)
  assert.match(guestWakeRequest('curl http://x/', true), /^Your wake-up command ended when it woke you, so start it again: keep one running\. Start this with the Bash tool/)
})

test('a wake-up started after the asks ran out, and used up before the next answer, gets the agent asked again', async () => {
  const mailbox = new GuestMailbox(realMeetingTimers)
  const sessions = new GuestMcpSessions()
  sessions.wakeUrl = (key) => `http://127.0.0.1:1/meeting-wake/${key}`
  const claude = await mcpClient(sessions, mailbox, 'claude-code')
  assert.equal((await claude('meeting_join', { meeting: 'K7QF' })).length, 2)
  const seat = mailbox.seatsOf('K7QF')[0]!
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 1, 'asked enough')

  // It starts the command at last, and a wake-up ends it before any answer sees it running.
  void mailbox.watch(seat.id)
  mailbox.woke(seat.id)
  const again = await claude('meeting_next', { wait_seconds: 1 })
  assert.equal(again.length, 2, 'it did what was asked, so it is asked to start it again')
  assert.match(again[1]!, /^Your wake-up command ended when it woke you, so start it again/)
})

test('over HTTP: a wake-up before the seats are restored is told to retry, with nothing printed, and waits once they are', async () => {
  const mailbox = new GuestMailbox(clock().timers)
  let ready = false
  const server = new GuestMcpServer(mailbox, noDeps({ ready: () => ready }))
  const port = (await server.listen(0))!
  try {
    const { seat } = mailbox.invite('K7QF', 'Claude Code', null)
    const path = `/meeting-wake/${guestWakeKey(seat)}`
    const early = await post(port, path)
    assert.equal(early.status, 503, 'curl retries a 503; a 404 would end the command as if the seat were gone')
    assert.equal(early.text, '', 'curl prints what each try answers, and the agent reads all of it')
    assert.equal((await post(port, `/meeting-wake/${'0'.repeat(32)}`)).status, 503, 'an unknown key cannot be told apart yet')
    assert.equal(mailbox.watching(seat.id), false)

    ready = true
    const waiting = post(port, path)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mailbox.watching(seat.id), true)
    mailbox.woke(seat.id)
    assert.equal((await waiting).status, 200)
    assert.equal((await post(port, `/meeting-wake/${'0'.repeat(32)}`)).status, 404, 'once restored, an unknown key is gone')
  } finally { await server.close() }
})

test('a session that runs out of asks in one meeting is asked again for the next meeting it joins', async () => {
  const mailbox = new GuestMailbox(realMeetingTimers)
  const sessions = new GuestMcpSessions()
  sessions.wakeUrl = (key) => `http://127.0.0.1:1/meeting-wake/${key}`
  const claude = await mcpClient(sessions, mailbox, 'claude-code')
  assert.equal((await claude('meeting_join', { meeting: 'K7QF' })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 2)
  assert.equal((await claude('meeting_next', { wait_seconds: 1 })).length, 1, 'asked enough in this meeting')
  await claude('meeting_leave')

  const joined = await claude('meeting_join', { meeting: 'M2QF' })
  const seat = mailbox.seatsOf('M2QF')[0]!
  assert.equal(joined.length, 2, 'the new seat has a command of its own to ask for')
  assert.match(joined[1]!, new RegExp(`meeting-wake/${guestWakeKey(seat)}`))
})
