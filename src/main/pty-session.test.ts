import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { CodexSessionDiscovery } from './agent-cli.js'
import { PtySession } from './pty-session.js'
import { SessionPermissionMonitor } from './session-permission-monitor.js'
import { MeetingTurnReader } from './meeting-turns.js'
import { mockSessionLogStat } from './fixtures/session-log-stat.js'
import { SessionBindingReader } from './session-binding.js'
import { SessionStoreDiscovery } from './session-store-discovery.js'
import type { PtyLike, SpawnPtyFn } from './pty-backend.js'
import { spawnChildProcessPty } from './child-process-pty-backend.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

class FakePty extends EventEmitter implements PtyLike {
  // No process: on Windows stop() ends the real process tree of any other id, and an invented one can be the user's.
  pid = 0
  written: string[] = []
  killed: string[] = []
  resized: Array<[number, number]> = []
  disposed = 0

  onData(listener: (data: string) => void): void {
    this.on('data', listener)
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void {
    this.on('exit', listener)
  }

  write(data: string): void {
    this.written.push(data)
  }

  resize(cols: number, rows: number): void {
    this.resized.push([cols, rows])
  }

  kill(signal?: string): void {
    this.killed.push(signal ?? 'default')
    // Simulate the OS terminating the process shortly after a kill signal.
    setImmediate(() => this.emit('exit', { exitCode: 0, signal: undefined }))
  }

  dispose(): void {
    this.disposed += 1
  }
}

function fakeSpawnPty(pty: FakePty): SpawnPtyFn {
  return () => pty
}

test('a discarded restart preparation acquires no observer and process cleanup outlives tab listeners', async () => {
  const pty = new FakePty()
  let holds = 0
  const prepare = () => new PtySession({
    file: 'test', cwd: tmpdir(), args: [], spawnPty: fakeSpawnPty(pty),
    onProcessStarted: () => { holds++; return () => { holds-- } },
  })
  prepare()
  const session = prepare()
  assert.equal(holds, 0)
  await session.start()
  assert.equal(holds, 1)
  session.removeAllListeners()
  pty.emit('exit', { exitCode: 0 })
  await session.stop()
  assert.equal(holds, 0)
})

test('interactive reviewer trust requires the live exact folder and one-time choice before any other input', async t => {
  const cwd = join(tmpdir(), 'private review', 'checkout')
  const frame = (path: string, selected = true) => [
    '│ Confirm folder trust │', '│ ───── │', '│ ╭─────╮ │', '│ │ ' + path + ' │ │', '│ ╰─────╯ │',
    '│ Do you trust the files in this folder? │', (selected ? '│ ❯ ' : '│ ') + '1. Yes │',
    (selected ? '│ ' : '│ ❯ ') + '2. Yes, and remember this folder for future sessions │',
    '│ 3. No (Esc) │', '│ ↑/↓ to navigate · enter to select · esc to cancel │', '╰─────╯',
  ].join('\r\n')
  const open = async () => {
    const pty = new FakePty()
    const session = new PtySession({ cwd, cols: 200, rows: 42, file: 'copilot', args: [], spawnPty: fakeSpawnPty(pty), watchMeetingTrust: true })
    await session.start()
    t.after(() => session.stop())
    const paint = async (text: string) => {
      pty.emit('data', '\x1b[2J\x1b[H' + text)
      for (let i = 0; !session.meetingFolderTrust && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5))
    }
    return { pty, session, paint }
  }
  const { pty, session, paint } = await open()
  const [title, ...rest] = frame(cwd).split('\r\n')
  await paint(title!)
  assert.equal(session.meetingFolderTrust, 'peek')
  const decision = session.settledMeetingFolderTrust()
  pty.emit('data', '\r\n' + rest.join('\r\n'))
  assert.equal(await decision, 'once')
  await paint(frame(cwd + '-other'))
  assert.equal(session.meetingFolderTrust, 'peek')
  assert.equal(session.acceptMeetingFolderOnce(), false)
  await paint(frame(cwd, false))
  assert.equal(session.acceptMeetingFolderOnce(), false)
  await paint(frame(cwd))
  assert.equal(session.meetingFolderTrust, 'once')
  session.resize(513, 30)
  assert.equal(session.acceptMeetingFolderOnce(), false)
  session.resize(200, 42)
  pty.emit('data', '\x1b[H' + frame(cwd))
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(session.meetingFolderTrust, null)
  await paint(frame(cwd))
  assert.equal(session.meetingFolderTrust, 'once')
  pty.emit('data', '\x1b[2J') // A repaint in flight invalidates a pending decision.
  assert.equal(session.acceptMeetingFolderOnce(), false)
  await paint(frame(cwd))
  assert.equal(session.acceptMeetingFolderOnce(), true)
  assert.equal(session.acceptMeetingFolderOnce(), false)
  assert.deepEqual(pty.written, ['\r'])
  for (const event of ['input', 'exit']) {
    const next = await open()
    await next.paint(frame(cwd))
    assert.equal(next.session.meetingFolderTrust, 'once')
    if (event === 'input') next.session.write('\x1b[B')
    else next.pty.emit('exit', { exitCode: 0 })
    assert.equal(next.session.acceptMeetingFolderOnce(), false)
    assert.ok(!next.pty.written.includes('\r'))
  }
})

test('one PTY rebinds A to B to A from verified caller IDs without borrowing history, Desktop turns or an old monitor', async () => {
  const { appendFile, mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-in-process-switch-'))
  const root = join(home, 'session-state')
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(root, id, 'events.jsonl')
  const pty = new FakePty(); pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: home, env: { COPILOT_HOME: home }, spawnPty: fakeSpawnPty(pty),
    sessionId: a, monitorSessionPermissions: true,
    sessionBindingReader: new SessionBindingReader(root, 10, async () => new Set([10, 11]), () => true) })
  const reader = new MeetingTurnReader()
  session.on('session-record', (record, live) => reader.consume(record, live))
  session.on('session-record-reset', reason => reader.reset(reason))
  session.on('activity', activity => { if (activity === 'idle') reader.finish() })
  const ids: string[] = []
  session.on('session-id', id => ids.push(id))
  try {
    for (const id of [a, b]) {
      await mkdir(join(root, id), { recursive: true })
      await writeFile(path(id), line('session.start', { sessionId: id, startTime: '2026-10-29T00:00:00Z' })
        + line('user.message', { content: 'historical meeting request', interactionId: 'history' }))
    }
    await writeFile(join(root, a, 'inuse.11.lock'), '')
    await session.start()
    await appendFile(path(a), line('user.message', { content: 'start a meeting', interactionId: 'a1' }))
    await session.refreshSessionRecords(a)
    assert.equal(reader.answeringPerson, true)
    reader.expectDesktopPrompt()

    // Like CLI 1.0.105, retain A's lock while resuming B. The helper's ID selects B among the owned sessions.
    await writeFile(join(root, b, 'inuse.11.lock'), '')
    await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
      + line('user.message', { content: 'start a meeting in B', interactionId: 'b1' })
      + line('assistant.turn_start', { turnId: 'b' }))
    await session.refreshSessionRecords(b)
    assert.equal(session.lastSessionId, b)
    assert.equal(reader.answeringPerson, true, 'the new request is live even when it preceded monitor attachment')
    assert.equal(reader.diagnostic.currentInteractionId, 'b1')
    assert.equal(reader.diagnostic.expectingDesktop, false, 'A cannot classify B\'s request')
    session.commitSessionBinding()
    assert.equal(session.sessionBindingReady, false, 'automatic typing is paused with ambiguous retained sessions')
    await appendFile(path(a), line('assistant.message', { content: 'old answer', interactionId: 'a1' }))
    pty.emit('data', 'Session ID: forged-session\n')
    await session.refreshSessionRecords(b)
    assert.equal(reader.diagnostic.currentInteractionId, 'b1', 'the previous log and terminal text cannot rebind the reader')

    await appendFile(path(b), line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nReview', interactionId: 'desktop' }))
    await session.refreshSessionRecords(b)
    assert.equal(reader.answeringPerson, false)
    assert.match(reader.startRejection!, /Desktop-generated/)
    await appendFile(path(b), line('user.message', { content: 'try to start again', interactionId: 'b2' }))
    await session.refreshSessionRecords(b)
    assert.equal(reader.answeringPerson, true)
    await session.refreshSessionRecords(a)
    assert.equal(reader.answeringPerson, false, 'returning to A cannot replay its old request')
    await appendFile(path(a), line('user.message', { content: 'try again in A', interactionId: 'a2' }))
    await session.refreshSessionRecords(a)
    assert.equal(reader.answeringPerson, true)
    session.commitSessionBinding()
    assert.deepEqual(ids, [b, a])
    await session.refreshSessionRecords('../foreign')
    assert.equal(reader.answeringPerson, false, 'an unverifiable hint clears authorization instead of using the previous session')
    assert.equal(session.monitorDiagnostic, null)
  } finally { await session.stop(); await rm(home, { recursive: true, force: true }) }
})

for (const change of ['appended', 'replaced', 'oversized'] as const) {
  test(`a PTY checks the log before reusing a checkpoint after switching sessions (${change})`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'pty-log-id-'))
    const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
    const path = (id: string) => join(home, 'session-state', id, 'events.jsonl')
    const log = mockSessionLogStat(t, path(a))
    const pty = new FakePty(); pty.pid = 0
    const session = new PtySession({ file: 'copilot', args: [], cwd: home, env: { COPILOT_HOME: home },
      spawnPty: fakeSpawnPty(pty), sessionId: a, monitorSessionPermissions: true,
      sessionBindingReader: { read: async (current, hint) => ({
        kind: 'bound', sessionId: hint ?? current ?? a, ownerPid: 11, deliveryReady: true,
      }) } })
    const reader = new MeetingTurnReader()
    session.on('session-record', (record, live) => reader.consume(record, live))
    session.on('session-record-reset', reason => reader.reset(reason))
    const history = JSON.stringify({ type: 'session.start', data: { sessionId: a } }) + '\n'
    const request = JSON.stringify({ type: 'user.message', data: { content: 'start a meeting', interactionId: 'away' } }) + '\n'
    try {
      for (const id of [a, b]) await mkdir(join(home, 'session-state', id), { recursive: true })
      await writeFile(path(a), history)
      await writeFile(path(b), '')
      await session.start()
      await session.refreshSessionRecords(b)
      assert.equal(session.lastSessionId, b)

      // Either file has a complete request at the old offset. Only an append to the original is live.
      await appendFile(path(a), request)
      const receipt = session.captureSessionRecordBoundary(a)
      assert.ok(receipt)
      if (change === 'replaced') log.ino++
      if (change === 'oversized') log.size = BigInt(Number.MAX_SAFE_INTEGER) + 1n
      await session.refreshSessionRecords(a)
      assert.equal(receipt(Buffer.byteLength(history + request)), change === 'appended')
      assert.equal(reader.answeringPerson, change === 'appended')
      if (change === 'oversized') assert.equal(session.monitorDiagnostic, null)
      else assert.equal(session.monitorDiagnostic?.replayHistory, Buffer.byteLength(change === 'appended' ? history : history + request))
    } finally { await session.stop(); await rm(home, { recursive: true, force: true }) }
  })
}

test('a binding lookup that finishes after process exit cannot attach a monitor or emit a new session ID', async () => {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const pty = new FakePty(); pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: '.', spawnPty: fakeSpawnPty(pty), monitorSessionPermissions: true,
    sessionBindingReader: { read: async () => { await waiting; return { kind: 'bound', sessionId: 'new-session', ownerPid: 11, deliveryReady: true } } } })
  const ids: string[] = []
  session.on('session-id', id => ids.push(id))
  await session.start()
  const refreshing = session.refreshSessionRecords('new-session')
  await session.stop()
  release()
  await refreshing
  assert.deepEqual(ids, [])
  assert.equal(session.monitorDiagnostic, null)
})

test('ordinary terminal output does not trigger binding scans and the idle sweep runs only every 30 seconds', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const pty = new FakePty(); pty.pid = 0
  let reads = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: '.', spawnPty: fakeSpawnPty(pty), monitorSessionPermissions: true,
    sessionBindingReader: { read: async () => { reads++; return { kind: 'unavailable' } } } })
  try {
    await session.start()
    for (let index = 0; index < 50; index++) pty.emit('data', `ordinary output ${index}\n`)
    context.mock.timers.tick(5_000)
    assert.equal(reads, 0)
    context.mock.timers.tick(25_000)
    assert.equal(reads, 1)
    await session.refreshSessionRecords('caller-session')
    assert.equal(reads, 2, 'helper commands still refresh immediately')
  } finally { await session.stop(); context.mock.timers.reset() }
})

test('automatic delivery rechecks retained sessions without a helper hint and invalidates a ready recipient on terminal activity', async () => {
  const { mkdir, mkdtemp, rm, writeFile, appendFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-delivery-binding-'))
  const root = join(home, 'session-state')
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
  const pty = new FakePty(); pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: home, env: { COPILOT_HOME: home }, spawnPty: fakeSpawnPty(pty),
    sessionId: a, monitorSessionPermissions: true,
    sessionBindingReader: new SessionBindingReader(root, 10, async () => new Set([10, 11]), () => true) })
  try {
    for (const id of [a, b]) {
      await mkdir(join(root, id), { recursive: true })
      await writeFile(join(root, id, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString() } }) + '\n')
    }
    await writeFile(join(root, a, 'inuse.11.lock'), '')
    await session.start()
    await session.refreshSessionRecords(a)
    const first = await session.prepareMeetingDelivery(a)
    assert.equal(first(), true, 'a unique recipient can receive input')
    pty.emit('data', 'ordinary prompt redraw')
    assert.equal(first(), false, 'output while another recipient awaits verification invalidates the check')
    const second = await session.prepareMeetingDelivery(a)
    assert.equal(second(), true)
    session.write('/resume B\r')
    assert.equal(second(), false, 'user input also invalidates the check')
    await writeFile(join(root, b, 'inuse.11.lock'), '')
    await appendFile(join(root, b, 'events.jsonl'), JSON.stringify({ type: 'session.resume', data: { resumeTime: new Date().toISOString() } }) + '\n')
    assert.equal((await session.prepareMeetingDelivery(a))(), false, 'no helper hint or output is needed to detect the retained session')
    assert.equal(session.sessionBindingReady, false)
    assert.equal(session.monitorDiagnostic?.sessionId, a, 'delivery verification does not switch monitoring or publish a candidate')
    assert.deepEqual(pty.written, ['/resume B\r'])
  } finally { await session.stop(); await rm(home, { recursive: true, force: true }) }
})

test('the periodic binding sweep makes a retained-session tab ready again once the other conversation closes (#351)', async context => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-retained-recovery-'))
  const root = join(home, 'session-state')
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const pty = new FakePty(); pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: home, env: { COPILOT_HOME: home }, spawnPty: fakeSpawnPty(pty),
    sessionId: a, monitorSessionPermissions: true,
    sessionBindingReader: new SessionBindingReader(root, 10, async () => new Set([10, 11]), () => true) })
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)) }
  try {
    for (const id of [a, b]) {
      await mkdir(join(root, id), { recursive: true })
      await writeFile(join(root, id, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString() } }) + '\n')
      await writeFile(join(root, id, 'inuse.11.lock'), '')
    }
    await session.start()
    await session.refreshSessionRecords(a)
    assert.equal(session.sessionBindingReady, false, 'two retained conversations pause automatic delivery')
    assert.equal((await session.prepareMeetingDelivery(a))(), false)
    await rm(join(root, b, 'inuse.11.lock'))
    context.mock.timers.tick(29_000)
    await settle()
    assert.equal(session.sessionBindingReady, false, 'nothing re-reads the binding before the sweep')
    context.mock.timers.tick(1_000)
    // The sweep's reads are real file I/O (only timers are mocked, not Date): wait on the wall clock, not a turn count.
    const deadline = Date.now() + 10_000
    while (!session.sessionBindingReady && Date.now() < deadline) await settle()
    assert.equal(session.sessionBindingReady, true, 'the sweep sees the other conversation closed, without a helper call')
    assert.equal((await session.prepareMeetingDelivery(a))(), true, 'the fresh pre-delivery check agrees')
  } finally { await session.stop(); context.mock.timers.reset(); await rm(home, { recursive: true, force: true }) }
})

test('initial no-lock delivery requires a deterministic untouched launch and fresh unambiguous process/store evidence', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-initial-recipient-'))
  const root = join(home, 'session-state')
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
  const sessions: PtySession[] = []
  const queryCounts: number[] = []
  const create = async (pids = [10, 11, 12], args = [`--resume=${a}`], unavailableStore = false) => {
    const queryIndex = queryCounts.push(0) - 1
    const pty = new FakePty(); pty.pid = 0
    const session = new PtySession({ file: 'copilot', args, cwd: home, env: { COPILOT_HOME: home }, spawnPty: fakeSpawnPty(pty),
      sessionId: a, monitorSessionPermissions: true,
      sessionBindingReader: new SessionBindingReader(root, 10, async () => { queryCounts[queryIndex]!++; return new Set(pids) }, () => true,
        unavailableStore ? { list: async () => { throw new Error('unavailable') } } : {}) })
    sessions.push(session)
    await session.start()
    return session
  }
  try {
    for (const id of [a, b]) {
      await mkdir(join(root, id), { recursive: true })
      await writeFile(join(root, id, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: '2026-10-29T00:00:00Z' } }) + '\n')
    }
    const initial = await create()
    initial.write('\x1b[?1;2c\x1b]11;rgb:0000/0000/0000\x1b\\\x1b[1;1R')
    assert.equal((await initial.prepareMeetingDelivery(a))(), true, 'verified initial recipient can take its first command')
    assert.equal(queryCounts[0], 1, 'the delivery read and initial verification share one fresh process query')
    initial.write('/add-dir meeting-folder', 'add-dir')
    initial.write('\r', 'add-dir')
    initial.write('/rename restored-host', 'rename')
    initial.write('\r', 'rename')
    const firstPrompt = await initial.prepareMeetingDelivery(a)
    assert.equal(firstPrompt(), true, 'the directory command must not block the meeting prompt that creates the lock')
    assert.equal(queryCounts[0], 2, 'each later initial delivery obtains a new process snapshot')
    initial.write('/resume another-session\r')
    assert.equal(firstPrompt(), false)
    assert.equal((await initial.prepareMeetingDelivery(a))(), false, 'ordinary input revokes the initial launch anchor')
    const prompted = await create()
    prompted.write('[meeting TEST · round 1 · from the desktop]\nReview the plan')
    assert.equal((await prompted.prepareMeetingDelivery(a))(), false, 'the first meeting prompt also ends the startup exception')
    const failed = await create([])
    assert.equal((await failed.prepareMeetingDelivery(a))(), false, 'failed process query is not absence of owners')
    assert.equal((await failed.prepareMeetingDelivery(a))(), false)
    assert.equal(queryCounts.at(-1), 1, 'failed process discovery still backs off')
    assert.equal((await (await create([10, 11], [])).prepareMeetingDelivery(a))(), false, 'a remembered id alone cannot establish the launch recipient')
    assert.equal((await (await create([10, 11], [`--resume=${a}`], true)).prepareMeetingDelivery(a))(), false, 'failed store enumeration cannot establish uniqueness')
    await writeFile(join(root, b, 'inuse.11.lock'), '')
    assert.equal((await (await create()).prepareMeetingDelivery(a))(), false, 'an owned session other than the initial recipient is ambiguous')
    await rm(join(root, b, 'inuse.11.lock'))
    await writeFile(join(root, a, 'inuse.11.lock'), '')
    await writeFile(join(root, a, 'inuse.12.lock'), '')
    assert.equal((await (await create()).prepareMeetingDelivery(a))(), false, 'multiple owners of the initial session are not a startup fallback')
  } finally { await Promise.all(sessions.map(session => session.stop())); await rm(home, { recursive: true, force: true }) }
})

test('concurrent stops join the cancellation of an in-flight terminal launch', async () => {
  let release!: () => void
  const gone = new Promise<void>(resolve => { release = resolve })
  const session = new PtySession({ file: 'shell', args: [], cwd: '.', spawnPty: async (_, __, options) => {
    await gone
    options.signal!.throwIfAborted()
    return new FakePty()
  } })
  const start = assert.rejects(session.start(), /abort/i)
  const stop = session.stop()
  assert.equal(session.stop(), stop)
  let finished = false
  void stop.then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  release()
  await Promise.all([stop, start])
  assert.equal(session.status, 'completed')
})

test('closing a session aborts a pending worktree preparation before a PTY starts', async () => {
  let preparing!: () => void
  const begun = new Promise<void>(resolve => { preparing = resolve })
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work',
    spawnPty: async (_file, _args, options) => {
      preparing()
      await new Promise<never>((_resolve, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
      throw new Error('Unexpected spawn')
    } })
  const started = assert.rejects(session.start(), /cancelled/)
  await begun
  await session.stop()
  await started
  assert.equal(session.processId, null)
  assert.equal(session.status, 'completed')
})

for (const stage of ['discovery', 'hook', 'spawn', 'ready', 'running']) test('worktree startup cancellation during ' + stage, async () => {
  const pty = new FakePty()
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  const gate = async (point: string) => { if (stage === point) { entered(); await hold } }
  let spawned = false
  const session = new PtySession({
    file: 'copilot', args: ['--worktree=test'], cwd: '.',
    discoverSessionIdFromStore: { root: '.', since: 0, launchCwd: '.', worktreeName: 'test' },
    sessionIdDiscovery: { ready: () => gate('discovery'), find: async () => null, cancel() {} },
    spawnPty: async () => {
      spawned = true
      await gate('spawn')
      return Object.assign(pty, { ready: gate('ready') })
    },
  })
  const starting = session.start(() => gate('hook'))
  if (stage === 'running') {
    await starting
    session.cancelWorktreeStart()
    assert.equal(session.status, 'running')
    assert.deepEqual(pty.killed, [])
    pty.emit('exit', { exitCode: 0 })
    await session.stop()
    return
  }
  await waiting
  session.cancelWorktreeStart()
  release()
  await assert.rejects(starting, /startup cancelled/)
  assert.equal(session.processId, null)
  assert.equal(spawned, stage === 'spawn' || stage === 'ready')
  assert.equal(pty.killed.length, spawned ? 1 : 0)
  assert.equal(pty.disposed, spawned ? 1 : 0)
})

test('stop waits for permission drain after the PTY has already exited', async (context) => {
  let release!: () => void
  const drained = new Promise<void>((resolve) => { release = resolve })
  context.mock.method(SessionPermissionMonitor.prototype, 'start', async () => {})
  context.mock.method(SessionPermissionMonitor.prototype, 'finish', () => drained)
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work',
    spawnPty: fakeSpawnPty(pty), sessionId: 'drain-test', monitorSessionPermissions: true })
  await session.start()
  pty.emit('exit', { exitCode: 0 })
  let stopped = false
  const stopping = session.stop().then(() => { stopped = true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(stopped, false)
  release()
  await stopping
  assert.equal(stopped, true)
})

test('start() transitions to running and spawns with the given file/args/cwd', async () => {
  const pty = new FakePty()
  pty.pid = 4242 // Reported only: this test never stops the session.
  const spawned: unknown[] = []
  const session = new PtySession({
    file: 'copilot',
    args: ['--resume', 'abc'],
    cwd: 'C:\\work',
    spawnPty: (file, args, options) => { spawned.push([file, args, options.cwd]); return pty },
  })
  assert.equal(session.status, 'starting')
  await session.start()
  assert.equal(session.status, 'running')
  assert.equal(session.processId, 4242)
  assert.deepEqual(spawned, [['copilot', ['--resume', 'abc'], 'C:\\work']])
})

test('approval-heuristic output flips status to approval-needed, and write() clears it', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  const events: string[] = []
  session.on('status', (status: string) => events.push(status))
  session.on('desktop-event', (event: { type: string }) => events.push(`event:${event.type}`))

  pty.emit('data', 'Allow copilot to run `git push`?')
  assert.equal(session.status, 'approval-needed')
  assert.ok(events.includes('approval-needed'))
  assert.ok(events.includes('event:approval-needed'))

  session.write('y\n')
  assert.equal(session.status, 'running')
  assert.deepEqual(pty.written, ['y\n'])
})

test('redrawing approval prose after each input never raises a badge or notification', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: tmpdir(), spawnPty: fakeSpawnPty(pty) })
  const notifications: string[] = []
  session.on('desktop-event', event => notifications.push(event.type))
  await session.start()
  for (const input of ['start a meeting\r', 'try again\r']) {
    session.write(input)
    pty.emit('data', '\x1b[2K\rThis draft needs your appro')
    pty.emit('data', 'val before publication.\r\n\x1b[?25h')
    assert.equal(session.status, 'running')
  }
  assert.deepEqual(notifications, [])
  pty.emit('data', 'Do you want to all')
  pty.emit('data', 'ow this tool call?\r\n')
  pty.emit('data', '\x1b[?25h')
  assert.equal(session.status, 'approval-needed')
  assert.deepEqual(notifications, ['approval-needed'])
})

test('empty input and empty bracketed paste preserve the approval badge', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  pty.emit('data', 'Allow copilot to run `git push`?')
  session.write('')
  session.write('\u001b[200~\u001b[201~')
  assert.equal(session.status, 'approval-needed')
  assert.deepEqual(pty.written, [])
  session.write('\u001bv')
  session.write('\u0016')
  assert.equal(session.status, 'approval-needed', 'image shortcuts are not approval responses')
  assert.deepEqual(pty.written, ['\u001bv', '\u0016'])
  session.write('y\n')
  assert.equal(session.status, 'running')
  assert.deepEqual(pty.written, ['\u001bv', '\u0016', 'y\n'])
})

test('what the terminal sends by itself, and a pointer that only moves or scrolls, leaves the approval badge up', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  pty.emit('data', 'Allow copilot to run `git push`?')
  const passive = [
    '\u001b[I', '\u001b[O',                       // the window gained or lost focus
    '\u001b[<35;40;12M',                           // the pointer moved, no button held
    '\u001b[<32;40;12M\u001b[<35;41;12M',          // moved with a button held, then without
    '\u001b[<64;40;12M', '\u001b[<65;40;12M',      // the wheel turned
    '\u001b[12;40R', '\u001b[?1;2c',               // answers to the CLI's own questions
  ]
  for (const input of passive) {
    session.write(input)
    assert.equal(session.status, 'approval-needed', JSON.stringify(input))
  }
  assert.deepEqual(pty.written, passive, 'it is all still passed on to the CLI')
  // A click can choose an option, so a button going down is an answer.
  session.write('\u001b[<0;40;12M')
  assert.equal(session.status, 'running')

  pty.emit('data', 'Allow copilot to run `git push`?')
  assert.equal(session.status, 'approval-needed')
  session.write('\u001b[<35;40;12My')
  assert.equal(session.status, 'running', 'a key typed along with a pointer move is an answer')
})

test('a program that could not be started fails the start, and the session is never running without a process', async () => {
  const statuses: string[] = []
  const session = new PtySession({ file: process.execPath, args: ['-e', '0'], cwd: join(tmpdir(), `no-such-folder-${process.pid}-${Date.now()}`), spawnPty: spawnChildProcessPty })
  session.on('status', (status: string) => statuses.push(status))
  let exits = 0
  session.on('exit', () => { exits++ })
  await assert.rejects(session.start(), /copilot could not be started: .*ENOENT/)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(statuses.includes('running'), false)
  assert.equal(session.processId, null)
  assert.equal(exits, 0, 'nothing ran, so nothing exited')

  // The same backend with a folder that exists starts, with a process id.
  const ok = new PtySession({ file: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], cwd: tmpdir(), spawnPty: spawnChildProcessPty })
  await ok.start()
  assert.equal(ok.status, 'running')
  assert.ok((ok.processId ?? 0) > 0)
  await ok.stop()
})

test('a program that starts and ends at once is completed, not left running', async () => {
  const session = new PtySession({ file: process.execPath, args: ['-e', '0'], cwd: tmpdir(), spawnPty: spawnChildProcessPty })
  const exited = once(session, 'exit')
  await session.start()
  // However the start and the exit fall, the exit is reported and is the last word.
  await exited
  assert.equal(session.status, 'completed')
  assert.equal(session.processId, null)
})

test('a process that exits while it is being started is not reported as running afterwards', async () => {
  const pty = new FakePty()
  // It reports its exit as soon as the session listens for it, as a backend does for a process that is already gone.
  pty.onExit = (listener) => { listener({ exitCode: 1 }) }
  const statuses: string[] = []
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  session.on('status', (status: string) => statuses.push(status))
  const exited = once(session, 'exit')
  await session.start()
  await exited
  assert.deepEqual(statuses, ['crashed'])
  assert.equal(session.processId, null)
})

test('heuristics reassemble text split across pty chunks without trusting session IDs by default', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  pty.emit('data', 'Do you want to pro')
  assert.equal(session.status, 'running')
  pty.emit('data', 'ceed with this edit?\nSession ID: work-')
  assert.equal(session.status, 'approval-needed')
  pty.emit('data', 'session-9\n')
  assert.equal(session.lastSessionId, null)
})

test('legacy sessions can opt into bounded session-id banner discovery', async () => {
  const pty = new FakePty()
  const session = new PtySession({
    file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty), discoverSessionIdFromOutput: true,
  })
  await session.start()
  const discovered: string[] = []
  session.on('session-id', (id: string) => discovered.push(id))
  pty.emit('data', 'Resume this session with copilot --res')
  assert.equal(session.lastSessionId, null)
  pty.emit('data', 'ume=work-session-9\n')
  assert.equal(session.lastSessionId, 'work-session-9')
  assert.deepEqual(discovered, ['work-session-9'])
})

test('approval-needed stays up across ordinary output until an explicit transition', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  pty.emit('data', 'Allow copilot to run `git push`?')
  assert.equal(session.status, 'approval-needed')

  // A cursor-blink escape code or a split prompt fragment — anything that
  // does not itself match the approval heuristic — must not silently clear
  // the badge while Copilot is still actually waiting on the user.
  pty.emit('data', '\u001b[?25h')
  assert.equal(session.status, 'approval-needed')
  pty.emit('data', 'some unrelated streamed output\n')
  assert.equal(session.status, 'approval-needed')

  session.write('y\n')
  assert.equal(session.status, 'running')
})

test('output history is bounded by bytes, not just line count', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  // A single very long line gets truncated rather than retained whole.
  pty.emit('data', `${'a'.repeat(20_000)}\n`)
  const firstLine = session.recentOutput[0]
  assert.ok(firstLine !== undefined)
  assert.ok(firstLine.length < 20_000)
  assert.match(firstLine, /truncated/)

  // Newline-free output that never terminates still gets chunked into the
  // bounded line buffer (capped at MAX_OUTPUT_LINES) instead of growing a
  // single pendingLine string without limit.
  for (let i = 0; i < 600; i += 1) pty.emit('data', 'b'.repeat(8_000))
  assert.equal(session.recentOutput.length, 500)
})

test('live log tails include the unfinished prompt without changing completed output', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  assert.deepEqual(session.recentLogLines(1), [])
  pty.emit('data', Array.from({ length: 300 }, (_, i) => `line ${i + 1}\n`).join('') + 'waiting')
  assert.deepEqual(session.recentLogLines(1), ['waiting'])
  const lines = session.recentLogLines(250)
  assert.equal(lines.length, 250)
  assert.equal(lines[0], 'line 52')
  assert.deepEqual(lines.slice(-2), ['line 300', 'waiting'])
  assert.equal(session.recentOutput.at(-1), 'line 300')
  pty.emit('data', ' for input\r\n')
  assert.deepEqual(session.recentLogLines(2), ['line 300', 'waiting for input'])
  pty.emit('data', 'line\n'.repeat(600) + 'x'.repeat(20_000))
  const replay = session.recentOutputText
  assert.equal(session.recentLogLines(10_000).length, 500)
  assert.match(session.recentLogLines(1)[0]!, /truncated/)
  assert.equal(session.recentOutputText, replay)
  assert.ok(replay.endsWith('x'.repeat(20_000)))
  assert.equal(session.recentOutput.at(-1), 'line')
  assert.deepEqual(session.recentLogLines(0), [])
})

test('recentOutputText reconstructs retained lines plus any unterminated fragment', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  pty.emit('data', 'line one\nline two\npartial')
  assert.equal(session.recentOutputText, 'line one\nline two\npartial')
})

test('unexpected exit with a nonzero code marks the session crashed and emits a desktop-event', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  let crashMessage: string | null = null
  session.on('desktop-event', (event: { type: string; message?: string }) => {
    if (event.type === 'session-crashed') crashMessage = event.message ?? null
  })
  const exited = once(session, 'exit')
  pty.emit('exit', { exitCode: 1, signal: undefined })
  await exited
  assert.equal(session.status, 'crashed')
  assert.match(crashMessage ?? '', /unexpectedly/)
})

test('a clean exit with code 0 marks the session completed', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  const exited = once(session, 'exit')
  pty.emit('exit', { exitCode: 0, signal: undefined })
  await exited
  assert.equal(session.status, 'completed')
  assert.equal(pty.disposed, 1)
})

test('stop() kills the process and does not report a crash for the expected exit', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()

  const statuses: string[] = []
  session.on('status', (status: string) => statuses.push(status))
  await session.stop()
  assert.deepEqual(pty.killed, ['SIGTERM'])
  assert.ok(statuses.includes('stopping'))
  assert.ok(!statuses.includes('crashed'))
})

test('stop() kills the terminal itself when Windows has no process tree to end', { skip: process.platform !== 'win32', timeout: 10_000 }, async (t) => {
  // The later forced kill looks the same, so its timer never runs: without the fallback this test reaches its time limit.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pty = new FakePty()
  pty.pid = 1 // Refused before any system call, so no process of this computer is ever looked up.
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  await session.stop()
  assert.deepEqual(pty.killed, ['default'])
})

test('a trusted constructor session id is never replaced by banner discovery', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty), sessionId: 'trusted-session-1', discoverSessionIdFromOutput: true })
  await session.start()
  pty.emit('data', 'Session ID: work-session-9\n')
  assert.equal(session.lastSessionId, 'trusted-session-1')
})

test('repeated sizes from hiding and revealing a tab do not trigger a native redraw', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  session.resize(80, 24)
  session.resize(120, 40)
  session.resize(120, 40)
  session.resize(120, 40)
  session.resize(121, 40)
  assert.deepEqual(pty.resized, [[120, 40], [121, 40]])
})

test('dimensions defaults to 80x24 and reflects the most recent resize()', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  assert.deepEqual(session.dimensions, { cols: 80, rows: 24 })
  await session.start()
  // A caller that replaces this session (e.g. to restart it under a fresh
  // PtySession instance) reads this to spawn at the terminal's real current
  // size — if resize() didn't persist it, a restart would silently revert
  // to the 80x24 construction default while the renderer's xterm instance
  // (unaware anything changed, since restart keeps the same tab) keeps
  // rendering at its actual, larger size.
  session.resize(120, 40)
  assert.deepEqual(session.dimensions, { cols: 120, rows: 40 })
})

test('a resize() that arrives while spawnPty() is still resolving is still applied to the new pty', async () => {
  const pty = new FakePty()
  let resolveSpawn: ((pty: PtyLike) => void) | undefined
  const spawnPty: SpawnPtyFn = () => new Promise<PtyLike>((resolve) => {
    resolveSpawn = resolve
  })
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', cols: 80, rows: 24, spawnPty })

  const startPromise = session.start()
  // The resize lands after spawnPty() was called but before it resolves —
  // this.pty is still null, so resize() can only update this.options, not
  // forward to a live pty (there isn't one yet).
  session.resize(167, 57)
  assert.deepEqual(pty.resized, [])

  resolveSpawn?.(pty)
  await startPromise

  // start() must reconcile the pty to the latest stored size once it
  // actually exists, rather than leaving it stuck at the 80x24 it was
  // spawned with.
  assert.deepEqual(pty.resized, [[167, 57]])
  assert.deepEqual(session.dimensions, { cols: 167, rows: 57 })
})

test('an oversized spawn reconciles a pending resize without trusting a partial composer', async t => {
  const pty = new FakePty()
  pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: '.', cols: 513, rows: 30,
    monitorSessionPermissions: true, spawnPty: fakeSpawnPty(pty) })
  t.after(() => session.stop())
  const start = session.start()
  session.resize(80, 24)
  await start
  assert.deepEqual(pty.resized, [[80, 24]])
  const prompt = '\x1b[H────────\r\n❯\r\n────────\r\nInteractive · Manual Approval · / commands\x1b[2;3H'
  pty.emit('data', prompt)
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(session.screenDiagnostic, 'composer=awaiting-redraw')
  assert.equal(session.composer, null)
  pty.emit('data', '\x1b[2J' + prompt)
  for (let i = 0; !session.composer && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(session.composer, { state: 'empty' })
  assert.equal(session.screenActivity, null)
  assert.deepEqual(pty.written, [])
})

test('a shared large resize lets each background tab recover independently', async t => {
  const tabs = await Promise.all((['codex', 'claude'] as const).map(async cli => {
    const pty = new FakePty()
    const session = new PtySession({ file: cli, args: [], cwd: '.', screenCli: cli, spawnPty: fakeSpawnPty(pty) })
    await session.start()
    t.after(() => session.stop())
    const redraw = async () => {
      const changed = once(session, 'screen-activity', { signal: AbortSignal.timeout(3000) })
      pty.emit('data', '\x1b[2J\x1b[H────────\r\n' + (cli === 'claude' ? '❯' : '›') + '\r\n────────\r\n? for shortcuts')
      await changed
      assert.equal(session.screenActivity, 'idle')
    }
    await redraw()
    return { session, pty, redraw }
  }))
  for (const { session } of tabs) session.resize(513, 30)
  for (const { session, pty } of tabs) {
    assert.equal(session.screenDiagnostic, 'activity=unsupported-size')
    assert.equal(session.screenActivity, null)
    session.resize(80, 24)
    assert.deepEqual(pty.resized, [[513, 30], [80, 24]])
  }
  await tabs[0]!.redraw()
  assert.equal(tabs[1]!.session.screenDiagnostic, 'activity=awaiting-redraw')
  await tabs[1]!.redraw()
  for (const { session, pty } of tabs) {
    assert.equal(session.activity, null)
    assert.equal(session.status, 'running')
    assert.deepEqual(pty.written, [])
  }
})

test('write() and resize() safely ignore a session that has already exited', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: 'C:\\work', spawnPty: fakeSpawnPty(pty) })
  await session.start()
  pty.emit('exit', { exitCode: 1, signal: undefined })
  assert.doesNotThrow(() => session.write('late input'))
  assert.doesNotThrow(() => session.resize(80, 24))
  assert.deepEqual(pty.written, [])
})

test('a session without an id adopts the new store directory, announces it, and starts monitoring it', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pty-store-discovery-'))
  let session: PtySession | undefined
  const waiting = new AbortController()
  const deadline = setTimeout(() => waiting.abort(), 10_000)
  t.after(async () => {
    clearTimeout(deadline)
    waiting.abort()
    try {
      await session?.stop()
    } finally {
      session?.removeAllListeners()
      await rm(home, { recursive: true, force: true })
    }
  })

  const root = join(home, 'session-state')
  await mkdir(root, { recursive: true })
  const launchCwd = join(root, 'project')
  const pty = new FakePty()
  session = new PtySession({
    file: 'copilot', args: ['--worktree', '--name=t'], cwd: launchCwd, spawnPty: fakeSpawnPty(pty), env: { COPILOT_HOME: home },
    discoverSessionIdFromStore: { root, since: Date.now(), launchCwd, worktreeName: 'desktop-t-aaaaaa', pollMs: 20, timeoutMs: 5_000 },
    monitorSessionPermissions: true,
  })
  const reader = new MeetingTurnReader()
  session.on('session-record-reset', reason => reader.reset(reason))
  session.on('session-record', (line, live) => reader.consume(line, live))
  session.on('activity', activity => { if (activity === 'idle') reader.finish() })

  // Discovery can deliver both events before writeFile returns. Handle both rejections
  // immediately, even if startup or writing the fixture fails before we await them.
  const { signal } = waiting
  const announced = once(session, 'session-id', { signal })
  const permission = once(session, 'permission-mode', { signal })
  const order: string[] = []
  const delivered = Promise.allSettled([
    announced.then(() => order.push('session-id')),
    permission.then(() => order.push('permission-mode')),
  ])
  await session.start()
  assert.equal(session.lastSessionId, null)
  const id = '55555555-5555-4555-8555-555555555555'
  await mkdir(join(root, id), { recursive: true })
  await writeFile(join(root, id, 'events.jsonl'),
    JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: join(root, 'project.worktrees', 'desktop-t-aaaaaa') } } }) + '\n'
    + JSON.stringify({ type: 'session.permissions_changed', data: { allowAllPermissionMode: 'auto', allowAllPermissions: false } }) + '\n'
    + JSON.stringify({ type: 'user.message', data: { content: 'propose a fix and start a meeting to discuss it', interactionId: 'first-request' } }) + '\n'
    + JSON.stringify({ type: 'assistant.turn_start', data: { turnId: 'first' } }) + '\n')
  await delivered
  assert.deepEqual(order, ['session-id', 'permission-mode'])
  assert.deepEqual(await announced, [id])
  assert.equal(session.lastSessionId, id)
  const mode = await permission
  assert.equal(mode[0], 'assisted', 'the monitor was attached to the discovered session')
  await session.refreshSessionRecords()
  assert.equal(reader.answeringPerson, true, 'the first request in this newly owned log is live, not historical')
  assert.equal(session.activity, 'working', 'initial live records are not cleared as historical activity')
  assert.deepEqual(session.monitorDiagnostic, { sessionId: id, logPath: join(root, id, 'events.jsonl'), replayHistory: false })
})

test('close summary refresh discovers a delayed Codex session before the next poll', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pty-delayed-codex-'))
  const id = '12345678-1234-4321-8765-123456789abc'
  let now = new Date(2026, 11, 15, 12)
  let resume!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  const claims: string[] = []
  const discovery = new CodexSessionDiscovery({
    root, cwd: root, now: () => now.getTime(), sleep: () => wait,
    claim: value => { claims.push(value); return true },
  })
  const pty = new FakePty()
  pty.pid = 0
  const session = new PtySession({ file: 'codex', args: [], cwd: root, spawnPty: fakeSpawnPty(pty), sessionIdDiscovery: discovery })
  t.after(async () => {
    if (session.acceptsInput) await session.stop()
    resume()
    await rm(root, { recursive: true, force: true })
  })
  const events: string[] = []
  session.on('session-id', value => events.push(value))
  await session.start()
  now = new Date(2026, 11, 20, 12)
  const folder = join(root, '2026', '12', '15')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, `rollout-2026-12-15T12-00-00-${id}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n')
  await session.refreshDiscoveredSessionId(new AbortController().signal)
  assert.equal(session.lastSessionId, id)
  assert.deepEqual(events, [id])
  resume()
  await new Promise(resolve => setImmediate(resolve))
  await session.stop()
  assert.deepEqual(events, [id])
  assert.deepEqual(claims, [id])
})

for (const outcome of ['exit', 'stop', 'skip', 'error', 'disabled']) test('final discovery during ' + outcome + ' preserves event order', async () => {
  const pty = new FakePty()
  pty.pid = 0
  let complete!: (id: string) => void
  const check = new Promise<string>(resolve => { complete = resolve })
  let checks = 0
  const session = new PtySession({
    file: 'codex', args: [], cwd: '.', spawnPty: fakeSpawnPty(pty),
    discoverOnExit: () => outcome !== 'disabled',
    sessionIdDiscovery: {
      ready: async () => {}, find: async () => null, cancel() {},
      check: async () => { checks++; if (outcome === 'error') throw new Error('missing'); return check },
    },
  })
  await session.start()
  const events: string[] = []
  session.on('session-id', id => events.push(id))
  session.on('exit', exit => events.push(exit.expected ? 'expected' : 'unexpected'))
  const exited = once(session, 'exit')
  const stopping = outcome === 'stop' ? session.stop() : null
  pty.emit('exit', { exitCode: 1 })
  const restarting = outcome === 'skip' ? session.stop({ skipDiscovery: true }) : null
  complete('found')
  await Promise.all([exited, stopping, restarting])
  assert.equal(checks, outcome === 'disabled' ? 0 : 1)
  assert.deepEqual(events, outcome === 'stop' ? ['found', 'expected'] : outcome === 'exit' ? ['found', 'unexpected'] : ['unexpected'])
  assert.equal(session.status, stopping || restarting ? 'completed' : 'crashed')
  assert.equal(session.monitorDiagnostic, null)
  assert.deepEqual(pty.killed, [])
})

for (const stopFirst of [false, true]) for (const hit of [false, true]) test(
  (stopFirst ? 'stop then exit' : 'exit') + ' joins a pending worktree listing and rescans only after a miss: ' + hit, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pty-exit-poll-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = '12345678-1234-4321-8765-123456789abc'
  const worktreeName = 'desktop-tests-abc123'
  let listed!: () => void, release!: () => void
  const listing = new Promise<void>(resolve => { listed = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  let scans = 0
  const pty = new FakePty()
  const session = new PtySession({ file: 'copilot', args: [], cwd: root, spawnPty: fakeSpawnPty(pty),
    discoverSessionIdFromStore: {
      root, worktreeName, launchCwd: root, since: Date.now(),
      listSessions: async () => {
        if (++scans === 1) return new Set()
        if (scans === 2) { listed(); await held; if (!hit) return new Set() }
        return new Set([id])
      },
    },
  })
  await session.start()
  await listing
  await mkdir(join(root, id))
  await writeFile(join(root, id, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: join(root, worktreeName) } },
  }) + '\n')
  const exited = once(session, 'exit')
  const events: string[] = []
  session.on('session-id', value => events.push(value))
  session.on('exit', () => events.push('exit'))
  const stopping = stopFirst ? session.stop() : null
  pty.emit('exit', { exitCode: 0 })
  release()
  await Promise.all([exited, stopping])
  assert.deepEqual(events, [id, 'exit'])
  assert.deepEqual(pty.killed, [])
  assert.equal(session.lastSessionId, id)
  assert.equal(session.monitorDiagnostic, null)
  assert.equal(scans, hit ? 2 : 3)
})

for (const event of ['stop', 'exit']) test('PTY ' + event + ' captures a Codex or Copilot worktree ID written between polls', async t => {
  for (const cli of ['codex', 'copilot'] as const) await t.test(cli, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pty-final-store-check-'))
    const id = '12345678-1234-4321-8765-123456789abc'
    const cwd = join(root, 'project')
    const worktreeName = 'desktop-tests-abc123'
    const now = new Date()
    let polling!: () => void
    let resume!: () => void
    const polled = new Promise<void>(resolve => { polling = resolve })
    const wait = new Promise<void>(resolve => { resume = resolve })
    const sleep = () => { polling(); return wait }
    const discovery = cli === 'codex'
      ? new CodexSessionDiscovery({ root, cwd, now: () => now.getTime(), claim: () => true, sleep })
      : new SessionStoreDiscovery({ root, since: now.getTime(), launchCwd: cwd, worktreeName, sleep })
    const pty = new FakePty()
    pty.pid = 0
    const session = new PtySession({ file: cli, args: [], cwd, spawnPty: fakeSpawnPty(pty),
      sessionIdDiscovery: discovery, discoverOnExit: () => true, forceKillTimeoutMs: 50 })
    try {
      await session.start()
      await polled
      if (cli === 'codex') {
        const folder = join(root, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'),
          String(now.getDate()).padStart(2, '0'))
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, `rollout-2026-01-01T00-00-00-${id}.jsonl`),
          JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n')
      } else {
        await mkdir(join(root, id))
        await writeFile(join(root, id, 'events.jsonl'), JSON.stringify({
          type: 'session.start', data: { sessionId: id, startTime: now.toISOString(), context: { cwd: join(root, worktreeName) } },
        }) + '\n')
      }
      assert.equal(session.lastSessionId, null)
      if (event === 'stop') await session.stop()
      else {
        const exited = once(session, 'exit')
        pty.emit('exit', { exitCode: 0 })
        await exited
      }
      assert.equal(session.lastSessionId, id)
    } finally {
      resume()
      await session.stop()
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('store discovery is cancelled by stop and never overrides an id learned another way', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-store-discovery-'))
  const root = join(home, 'session-state')
  await mkdir(root, { recursive: true })
  try {
    const pty = new FakePty()
    const session = new PtySession({
      file: 'copilot', args: [], cwd: root, spawnPty: fakeSpawnPty(pty), discoverSessionIdFromOutput: true,
      discoverSessionIdFromStore: { root, since: Date.now(), launchCwd: root, worktreeName: 'desktop-t-bbbbbb', pollMs: 20, timeoutMs: 5_000 },
    })
    await session.start()
    pty.emit('data', 'session id: 66666666-6666-4666-8666-666666666666\n')
    assert.equal(session.lastSessionId, '66666666-6666-4666-8666-666666666666')
    const late = '77777777-7777-4777-8777-777777777777'
    await mkdir(join(root, late), { recursive: true })
    await writeFile(join(root, late, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: join(root, 'elsewhere', 'desktop-t-bbbbbb') } } }) + '\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(session.lastSessionId, '66666666-6666-4666-8666-666666666666', 'the output-discovered id wins')
    await session.stop()
    const stopped = new PtySession({
      file: 'copilot', args: [], cwd: root, spawnPty: fakeSpawnPty(new FakePty()),
      discoverSessionIdFromStore: { root, since: Date.now(), launchCwd: root, worktreeName: 'desktop-t-cccccc', pollMs: 20, timeoutMs: 5_000 },
    })
    await stopped.start()
    await stopped.stop()
    await mkdir(join(root, '88888888-8888-4888-8888-888888888888'), { recursive: true })
    await writeFile(join(root, '88888888-8888-4888-8888-888888888888', 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: join(root, 'elsewhere', 'desktop-t-cccccc') } } }) + '\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(stopped.lastSessionId, null, 'a stopped session does not adopt a directory that appears later')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('the store snapshot is complete before the spawn, even when the listing is slow and the CLI writes its log at once', async () => {
  const { mkdir, mkdtemp, readdir, rm, writeFile } = await import('node:fs/promises')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'pty-store-order-'))
  const root = join(home, 'session-state')
  await mkdir(root, { recursive: true })
  try {
    const id = '13131313-1313-4131-8131-131313131313'
    const pty = new FakePty()
    // The spawn creates the session's log synchronously, as a fast CLI can; the listing takes longer than that.
    const spawnPty: SpawnPtyFn = () => {
      mkdirSync(join(root, id), { recursive: true })
      writeFileSync(join(root, id, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: join(home, 'p.worktrees', 'desktop-o-dddddd') } } }) + '\n')
      return pty
    }
    const slowList = async (directory: string): Promise<Set<string>> => { await new Promise((resolve) => setTimeout(resolve, 80)); return new Set((await readdir(directory)).filter((name) => /^[0-9a-f-]{36}$/.test(name))) }
    const session = new PtySession({
      file: 'copilot', args: [], cwd: join(home, 'p'), spawnPty, env: { COPILOT_HOME: home },
      discoverSessionIdFromStore: { root, since: Date.now(), launchCwd: join(home, 'p'), worktreeName: 'desktop-o-dddddd', pollMs: 20, timeoutMs: 3_000, listSessions: slowList },
    })
    const announced = once(session, 'session-id')
    await session.start()
    assert.deepEqual(await announced, [id])
    await session.stop()
    void writeFile
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('stop runs a final discovery check so a fast restart still captures a newly stored session id', async () => {
  const id = '99999999-9999-4999-8999-999999999999'
  const pty = new FakePty()
  let cancelled = false
  let checked = 0
  let releaseFind: (() => void) | null = null
  const session = new PtySession({
    file: 'agy', args: [], cwd: tmpdir(), spawnPty: fakeSpawnPty(pty),
    sessionIdDiscovery: {
      ready: async () => {},
      find: () => new Promise<string | null>((resolve) => { releaseFind = () => resolve(null) }),
      check: async () => { checked += 1; return id },
      cancel: () => { cancelled = true; releaseFind?.() },
    },
  })
  const announced: string[] = []
  session.on('session-id', (discovered: string) => announced.push(discovered))
  await session.start()
  assert.equal(session.lastSessionId, null)
  await session.stop()
  assert.equal(cancelled, true)
  assert.equal(checked, 1)
  assert.equal(session.lastSessionId, id)
  assert.deepEqual(announced, [id])
})

test('stopping an ambiguous fresh tab discards in-flight and final folder-based discovery', async () => {
  const pty = new FakePty()
  pty.pid = 0
  let resolveFind!: (id: string) => void
  let checked = false
  const session = new PtySession({
    file: 'codex', args: [], cwd: tmpdir(), spawnPty: fakeSpawnPty(pty),
    sessionIdDiscovery: {
      ready: async () => {},
      find: () => new Promise<string>(resolve => { resolveFind = resolve }),
      check: async () => { checked = true; return 'unrelated' },
      cancel: () => resolveFind('unrelated'),
    },
  })
  const announced: string[] = []
  session.on('session-id', (id: string) => announced.push(id))
  await session.start()
  await session.stop({ skipDiscovery: true })
  assert.equal(checked, false)
  assert.equal(session.lastSessionId, null)
  assert.deepEqual(announced, [])
})

test('fresh Copilot prompt affects display only and cannot return after submission or loss of evidence', async () => {
  const footer = '\x1b[?2004h← open sidebar · Interactive · Manual Approval · \x1b[1m/\x1b[m commands · ? help · tab next tab'
  for (const reason of ['submit', 'activity', 'session-record-reset', 'session-id', 'dialog', 'exit']) {
    const pty = new FakePty()
    pty.pid = 0
    const session = new PtySession({ file: 'copilot', args: ['--resume=example'], cwd: '.', monitorSessionPermissions: true, spawnPty: fakeSpawnPty(pty) })
    let changes = 0
    session.on('activity', () => changes++)
    await session.start()
    pty.emit('data', footer.slice(0, -4))
    assert.equal(session.displayReady, false)
    const suffix = reason === 'submit' ? '     ui-check-model' : reason === 'activity' ? '\r\nclaude-sonnet-4.5 (1x)' : ''
    pty.emit('data', footer.slice(-4) + suffix)
    session.write('typing')
    session.write('\x1b[I')
    assert.equal(session.displayReady, true)
    assert.equal(session.activity, null)
    assert.equal(session.status, 'running')
    assert.equal(changes, 0)
    if (reason === 'submit') session.write('\r')
    else if (reason === 'dialog') pty.emit('data', ' Esc to cancel')
    else if (reason === 'exit') pty.emit('exit', { exitCode: 0 })
    else session.emit(reason, null)
    pty.emit('data', footer)
    assert.equal(session.displayReady, false, reason)
    if (reason !== 'exit') pty.emit('exit', { exitCode: 0 })
  }
})

test('no startup idle inference for other CLIs, picker, trust screens or partial evidence', async () => {
  for (const mode of ['unmonitored', 'picker', 'trust', 'no-paste', 'early-submit']) {
    const pty = new FakePty()
    pty.pid = 0
    const session = new PtySession({ file: 'copilot', args: mode === 'picker' ? ['--resume'] : [], cwd: '.',
      monitorSessionPermissions: mode !== 'unmonitored', spawnPty: fakeSpawnPty(pty) })
    await session.start()
    if (mode === 'trust') pty.emit('data', 'Do you trust this folder?')
    if (mode === 'early-submit') session.write('go\r')
    if (mode !== 'no-paste') pty.emit('data', '\x1b[?2004h')
    pty.emit('data', '← open sidebar · / commands · ? help · tab next tab')
    assert.equal(session.displayReady, false, mode)
    pty.emit('exit', { exitCode: 0 })
  }
})

test('screen hints in a background PTY never produce native activity or approval events', async () => {
  const pty = new FakePty()
  const session = new PtySession({ file: 'claude', args: [], cwd: '.', screenCli: 'claude', detectApprovals: false,
    spawnPty: fakeSpawnPty(pty) })
  session.on('activity', () => assert.fail('native activity event'))
  const notifications: string[] = []
  session.on('desktop-event', event => notifications.push(event.type))
  await session.start()
  for (const [frame, expected] of [['────────\r\n❯ Try a task\r\n────────\r\n? for shortcuts', 'idle'],
    ['Do you want to proceed?\r\n❯ 1. Yes\r\n2. No\r\nEsc to cancel', 'approval-needed']]) {
    const changed = once(session, 'screen-activity', { signal: AbortSignal.timeout(3000) })
    pty.emit('data', '\x1b[2J\x1b[H' + frame)
    await changed
    assert.equal(session.screenActivity, expected)
    assert.equal(session.activity, null)
    assert.equal(session.status, 'running')
    assert.deepEqual(pty.written, [])
  }
  assert.deepEqual(notifications, [])
  const exited = once(session, 'exit')
  pty.emit('exit', { exitCode: 0 })
  await exited
  assert.deepEqual(notifications, ['session-completed'])
  assert.equal(session.screenActivity, null)
})

test('host Copilot exposes its prompt box without a screen activity of its own', async () => {
  const pty = new FakePty()
  pty.pid = 0
  const session = new PtySession({ file: 'copilot', args: [], cwd: '.', monitorSessionPermissions: true, spawnPty: fakeSpawnPty(pty) })
  let screenEvents = 0
  session.on('screen-activity', () => screenEvents++)
  const rule = '─'.repeat(48)
  // Too narrow for `open sidebar`, as beside the Git panel.
  const idle = `\x1b[2J\x1b[H${rule}\r\n❯\r\n${rule}\r\n Interactive             Claude Sonnet 5.5 · M…\x1b[2;3H`
  const composer = async (done: boolean) => {
    for (let i = 0; i < 100 && Boolean(session.composer) !== done; i++) await new Promise(resolve => setTimeout(resolve, 10))
    return session.composer
  }
  await session.start()
  pty.emit('data', idle)
  assert.deepEqual(await composer(true), { state: 'empty' })
  assert.equal(session.screenActivity, null)
  assert.equal(session.activity, null)
  session.write('explain this')
  session.write('\r')
  pty.emit('data', idle)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(session.composer, null, 'the box is not trusted between Enter and the turn')
  pty.emit('exit', { exitCode: 0 })
  assert.equal(await composer(false), null)
  assert.equal(screenEvents, 0)
})

test('a command Desktop types itself leaves the prompt box readable', async () => {
  const rule = '─'.repeat(60)
  const idle = `\x1b[2J\x1b[H${rule}\r\n❯\r\n${rule}\r\n Interactive · Manual Approval · / commands   Claude Sonnet 5.5\x1b[2;3H`
  const settle = () => new Promise(resolve => setTimeout(resolve, 150))
  for (const [command, source, before, state] of [
    ['/rename My Session', 'rename', '', 'empty'],
    ['/add-dir C:\\work', 'add-dir', '', 'empty'],
    // An earlier Enter still waits for its turn.
    ['/rename My Session', 'rename', 'explain this', undefined],
  ] as const) {
    const pty = new FakePty()
    pty.pid = 0
    const session = new PtySession({ file: 'copilot', args: [], cwd: '.', monitorSessionPermissions: true, spawnPty: fakeSpawnPty(pty) })
    await session.start()
    pty.emit('data', idle)
    await settle()
    if (before) { session.write(before); session.write('\r') }
    session.write(command, source)
    session.write('\r', source)
    pty.emit('data', idle)
    await settle()
    assert.equal(session.composer?.state, state, `${command} after ${JSON.stringify(before)}`)
    pty.emit('exit', { exitCode: 0 })
  }
})
