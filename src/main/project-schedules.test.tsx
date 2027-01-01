import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { renderToStaticMarkup } from 'react-dom/server'
import { createWorkspaceProfile } from './desktop-config.js'
import { ProjectSchedules, nextDaily, scheduledArgs, scheduleSessionIds, type ProjectScheduleInput, type ScheduleHost } from './project-schedules.js'
import { AUTO_CLI_SCOPE, SESSION_CLIS, sessionCliLabel } from './session-cli.js'
import { schedulePermissions, scheduledProfile } from './project-schedule-policy.js'
import { ScheduleDialog, loadScheduleClis } from '../renderer/components/ProjectSchedules.js'

const input: ProjectScheduleInput = { projectId: 'project', cli: 'codex', timing: { kind: 'once', at: 1000 }, text: 'inspect CI' }
const host: ScheduleHost = { paused: () => false, busy: () => false, launch: async () => 'session', changed: () => {} }
const interval = 15 * 60000
const repeat: ProjectScheduleInput = { ...input, timing: { kind: 'every', minutes: 15 } }
const daily: ProjectScheduleInput = { ...input, timing: { kind: 'daily', time: '09:00' } }

test('initial prompts cannot become options, Desktop worktrees or CLI subcommands', () => {
  for (const cli of SESSION_CLIS) {
    for (const text of ['update', '-p x', '--dangerously-skip-permissions', 'resume --last', '--worktree=test', 'a "quote"\npath\\folder %PATH%']) {
      const args = scheduledArgs(cli, 'occurrence', text, 'agent.exe')
      const prompt = '[Copilot CLI Desktop · scheduled · occurrence]\n' + text
      assert.deepEqual(args, cli === 'copilot' ? ['--interactive=' + prompt] : cli === 'antigravity' ? ['--prompt-interactive=' + prompt] : ['--', prompt])
      assert.throws(() => scheduledArgs(cli, 'id', text, 'agent.cmd'))
    }
  }
})

test('scheduled sessions clamp elevated permissions and preserve restrictive settings', () => {
  const profile = createWorkspaceProfile('.', 'full-access')
  profile.launch.mode = 'autopilot'
  profile.launch.worktree = true
  profile.otherCli = { codex: { approval: 'never', sandbox: 'danger-full-access' }, claude: { approval: 'allow-all' }, antigravity: { approval: 'auto' } }
  const copilot = scheduledProfile(profile, 'copilot')
  assert.equal(copilot.permissionPreset, 'default')
  assert.equal(copilot.launch.mode, 'interactive')
  assert.equal(copilot.launch.worktree, false)
  assert.deepEqual(scheduledProfile(profile, 'codex').otherCli?.codex, { approval: 'on-request', sandbox: 'workspace-write' })
  for (const cli of ['claude', 'antigravity'] as const) {
    assert.deepEqual(scheduledProfile(profile, cli).otherCli?.[cli], {})
    profile.otherCli[cli] = { approval: 'plan' }
    assert.equal(scheduledProfile(profile, cli).otherCli?.[cli]?.approval, 'plan')
  }
  for (const approval of ['manual', 'dontAsk']) {
    profile.otherCli.claude = { approval }
    assert.equal(scheduledProfile(profile, 'claude').otherCli?.claude?.approval, approval, 'its own default can allow more')
  }
  profile.otherCli.claude = { approval: 'auto' }
  assert.deepEqual(scheduledProfile(profile, 'claude').otherCli?.claude, {})
  profile.permissionPreset = 'read-only'
  profile.otherCli.codex = { sandbox: 'read-only' }
  assert.equal(scheduledProfile(profile, 'copilot').permissionPreset, 'read-only')
  assert.equal(scheduledProfile(profile, 'codex').otherCli?.codex?.sandbox, 'read-only')
})

test('missed and paused one-offs require an explicit run; only one launch despite concurrent ticks', async () => {
  let calls = 0
  const store = new ProjectSchedules(':memory:', { ...host, launch: async () => { calls++; return 'session' } })
  store.create(input, '', '', 0)
  const id = store.list()[0]!.id
  store.action(id, 'pause')
  store.action(id, 'resume', 1001)
  assert.equal(store.list()[0]?.status, 'held')
  store.action(id, 'run', 1100)
  await store.tick(200000)
  assert.equal(store.list()[0]?.status, 'held')
  assert.equal(calls, 0)
  store.action(id, 'run', 210000)
  await Promise.all([store.tick(210000), store.tick(210000)])
  await store.tick(212000)
  assert.equal(calls, 1)
  assert.equal(store.list()[0]?.status, 'finished')
  assert.equal(store.list()[0]?.history[0]?.sessionId, 'session')
  store.close()
})

test('repeat skips late, busy and paused slots, keeps cadence on rollback and bounds history', async () => {
  let calls = 0, paused = false, busy = false
  const store = new ProjectSchedules(':memory:', { ...host, paused: () => paused, busy: () => busy, launch: async () => { calls++; return null } })
  store.create(repeat, '', '', 0)
  const id = store.list()[0]!.id
  await store.tick(interval * 5 + 300000)
  paused = true
  await store.tick(interval * 6)
  paused = false
  busy = true
  await store.tick(interval * 7)
  busy = false
  store.action(id, 'pause')
  store.action(id, 'resume', interval * 8)
  assert.equal(calls, 0)
  assert.equal(store.list()[0]?.next, interval * 9)
  for (let i = 9; i <= 30; i++) await store.tick(interval * i)
  await store.tick(interval * 25)
  assert.equal(calls, 22)
  assert.equal(store.list()[0]?.history.length, 20)
  store.close()
})

test('a deleted pending launch loses authorization and cannot resurrect the schedule', async () => {
  let current!: () => boolean
  const store = new ProjectSchedules(':memory:', { ...host, launch: async (_, __, check) => { current = check; return null } })
  store.create(input, '', '', 0)
  const pending = store.tick(1000)
  assert.ok(current())
  store.action(store.list()[0]!.id, 'delete')
  assert.ok(!current())
  await pending
  assert.deepEqual(store.list(), [])
  store.close()
})

test('reopened SQLite holds an interrupted claim and never automatically replays the launch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'history.sqlite')
  const store = new ProjectSchedules(file, host)
  store.create(input, '', '', 0)
  const pending = store.tick(1000)
  store.close()
  await pending
  const recovered = new ProjectSchedules(file, host)
  await recovered.tick(1100)
  assert.equal(recovered.list()[0]?.status, 'held')
  assert.match(recovered.list()[0]!.history[0]!.result, /uncertain/)
  recovered.close()
})

function restoreZoneAfter(t: TestContext) {
  const tz = process.env.TZ
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz })
}

test('daily launch follows local time after moving west and consumes the date only once', async t => {
  restoreZoneAfter(t)
  let calls = 0, changes = 0
  const store = new ProjectSchedules(':memory:', { ...host, launch: async () => { calls++; return null }, changed: () => { changes++ } })
  t.after(() => store.close())
  process.env.TZ = 'America/New_York'
  store.create(daily, '', '', Date.parse('2026-12-22T07:00-05:00'))
  process.env.TZ = 'America/Chicago'
  const nine = Date.parse('2026-12-22T09:00-06:00')
  await store.tick(Date.parse('2026-12-22T08:00-06:00'))
  await store.tick(nine - 1)
  assert.equal(calls, 0)
  assert.equal(changes, 2)
  assert.deepEqual(store.list()[0]!.history, [])
  assert.equal(store.list()[0]!.next, nine)
  await store.tick(nine)
  await store.tick(nine + 1000)
  assert.equal(calls, 1)
  assert.equal(store.list()[0]!.history.length, 1)
  assert.equal(store.list()[0]!.next, Date.parse('2026-12-23T09:00-06:00'))
})

test('moving east uses the earlier local deadline for both the grace period and missed slots', async t => {
  restoreZoneAfter(t)
  for (const delay of [120000, 120001]) {
    let changes = 0
    const store = new ProjectSchedules(':memory:', { ...host, changed: () => { changes++ } })
    t.after(() => store.close())
    process.env.TZ = 'America/Chicago'
    store.create(daily, '', '', Date.parse('2026-12-22T07:00-06:00'))
    process.env.TZ = 'America/New_York'
    await store.tick(Date.parse('2026-12-22T09:00-05:00') + delay)
    assert.equal(store.list()[0]!.history[0]?.result, delay === 120000 ? 'Session opened' : 'Missed time')
    assert.equal(changes, delay === 120000 ? 3 : 2)
    process.env.TZ = 'America/Chicago'
    await store.tick(Date.parse('2026-12-22T09:00-06:00'))
    assert.equal(store.list()[0]!.history.length, 1)
    assert.equal(store.list()[0]!.next, Date.parse('2026-12-23T09:00-06:00'))
  }
})

test('an expired date does not consume an eligible daily run after crossing the date line', async t => {
  restoreZoneAfter(t)
  const nine = Date.parse('2026-12-23T09:00+14:00')
  for (const [delay, expected] of [
    [0, 'Session opened'], [60000, 'Session opened'], [120000, 'Session opened'], [120001, 'Missed time'],
    [0, 'Automatic work paused'], [0, 'Previous session still busy or idle state unknown'],
  ] as const) {
    process.env.TZ = 'Pacific/Honolulu'
    let launches = 0
    const store = new ProjectSchedules(':memory:', {
      ...host, paused: () => expected === 'Automatic work paused', busy: () => expected.startsWith('Previous'),
      launch: async () => { launches++; return null },
    })
    t.after(() => store.close())
    store.create(daily, '', '', Date.parse('2026-12-22T05:00-10:00'))
    process.env.TZ = 'Pacific/Kiritimati'
    await store.tick(nine + delay)
    await store.tick(nine + delay + 1000)
    const row = store.list()[0]!
    assert.equal(row.history[0]?.result, expected)
    assert.equal(launches, expected === 'Session opened' ? 1 : 0)
    assert.equal(row.next, Date.parse('2026-12-24T09:00+14:00'))
  }
})

test('a missed day cannot evict the previous session before the daily busy check', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'Pacific/Honolulu'
  let paused = false, launches = 0
  const store = new ProjectSchedules(':memory:', {
    ...host, paused: () => paused,
    busy: row => row.history.some(run => run.sessionId === 'restored'),
    launch: async () => { launches++; return 'restored' },
  })
  t.after(() => store.close())
  const first = Date.parse('2026-12-01T09:00-10:00')
  store.create(daily, '', '', first - 60000)
  await store.tick(first)
  paused = true
  for (let day = 1; day <= 19; day++) await store.tick(first + day * 86400000)
  assert.equal(store.list()[0]!.history.at(-1)?.sessionId, 'restored')

  paused = false
  process.env.TZ = 'Pacific/Kiritimati'
  await store.tick(Date.parse('2026-12-22T09:00+14:00'))
  const row = store.list()[0]!
  assert.equal(launches, 1)
  assert.equal(row.history.length, 20)
  assert.equal(row.history[0]?.result, 'Previous session still busy or idle state unknown')
  assert.equal(row.history[1]?.result, 'Missed time')
  assert.equal(row.next, Date.parse('2026-12-23T09:00+14:00'))
})

for (const runs of [1, 2, 20]) test(`daily busy check survives a missed day and SQLite reopen with ${runs} prior launches`, async t => {
  restoreZoneAfter(t)
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  const file = join(dir, 'history.sqlite')
  const first = Date.parse('2026-12-01T09:00-10:00')
  const nine = Date.parse('2026-12-22T09:00+14:00')
  const history = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), at: first + (19 - i) * 86400000,
    ...(i >= 20 - runs ? { result: 'Session opened', sessionId: 'session-' + (20 - i) } : { result: 'Automatic work paused' }),
  }))
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const legacy = { ...daily, id: 'schedule', status: 'active', next: nine, history }
  db.prepare('INSERT INTO schedules VALUES (?, ?)').run(legacy.id, JSON.stringify(legacy))
  db.close()

  process.env.TZ = 'Pacific/Honolulu'
  const initial = new ProjectSchedules(file, host)
  process.env.TZ = 'Pacific/Kiritimati'
  await initial.tick(nine - 1000)
  assert.equal(initial.list()[0]!.history[0]?.result, 'Missed time')
  assert.ok(initial.list()[0]!.history.every(run => run.sessionId !== 'session-1'))
  initial.close()

  let busy = true, launches = 0
  const reopened = new ProjectSchedules(file, {
    ...host, busy: row => busy && scheduleSessionIds(row).includes('session-1'),
    launch: async () => { launches++; return 'new-session' },
  })
  t.after(() => { reopened.close(); rmSync(dir, { recursive: true, force: true }) })
  await reopened.tick(nine)
  assert.equal(launches, 0)
  assert.equal(reopened.list()[0]!.history[0]?.result, 'Previous session still busy or idle state unknown')
  busy = false
  await reopened.tick(nine + 86400000)
  assert.equal(launches, 1)
  const previous = Array.from({ length: runs }, (_, i) => 'session-' + (runs - i))
  assert.deepEqual(reopened.list()[0]!.recentSessionIds, ['new-session', ...previous].slice(0, 20))
  assert.equal(reopened.list()[0]!.history.length, 20)
})

test('resuming a daily schedule compares the current local deadline before skipping', t => {
  restoreZoneAfter(t)
  process.env.TZ = 'America/New_York'
  const store = new ProjectSchedules(':memory:', host)
  t.after(() => store.close())
  store.create(daily, '', '', Date.parse('2026-12-22T07:00-05:00'))
  const { id } = store.list()[0]!
  store.action(id, 'pause')
  const now = Date.parse('2026-12-22T08:30-06:00')
  process.env.TZ = 'America/Chicago'
  store.action(id, 'resume', now)
  assert.equal(store.list()[0]!.next, Date.parse('2026-12-22T09:00-06:00'))
  store.action(id, 'pause')
  process.env.TZ = 'America/New_York'
  store.action(id, 'resume', now)
  assert.equal(store.list()[0]!.next, Date.parse('2026-12-23T09:00-05:00'))
})

function legacyDaily(t: TestContext, time: string, saved: string, status = 'active') {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  const file = join(dir, 'history.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const next = Date.parse(saved)
  const history = [{ id: 'previous', at: next - 86400000, result: 'Session opened' }]
  const row = { ...daily, id: 'legacy', status, timing: { kind: 'daily', time }, next, history }
  db.prepare('INSERT INTO schedules VALUES (?, ?)').run(row.id, JSON.stringify(row))
  db.close()
  let changes = 0
  const store = new ProjectSchedules(file, { ...host, changed: () => { changes++ } })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.equal(changes, 0)
  return { store, file }
}

test('legacy daily deadlines retain the intended date across midnight and large zone changes', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'America/Chicago'
  for (const saved of ['2026-01-06T00:30-05:00', '2026-01-06T00:30+09:00']) {
    const { store } = legacyDaily(t, '00:30', saved)
    await store.tick(Date.parse('2026-01-05T00:30-06:00'))
    assert.equal(store.list()[0]!.history.length, 1)
    assert.equal(store.list()[0]!.next, Date.parse('2026-01-06T00:30-06:00'))
  }
  process.env.TZ = 'America/New_York'
  const { store } = legacyDaily(t, '23:30', '2026-01-05T23:30-06:00')
  await store.tick(Date.parse('2026-01-05T23:30-05:00'))
  assert.equal(store.list()[0]!.history.length, 2)
  assert.equal(store.list()[0]!.history[0]?.result, 'Session opened')
})

test('legacy date-line ambiguity picks the closest date, but a saved date survives a move', t => {
  restoreZoneAfter(t)
  const saved = '2026-06-03T09:00+14:00'
  process.env.TZ = 'Pacific/Kiritimati'
  const { file } = legacyDaily(t, '09:00', saved, 'paused')
  process.env.TZ = 'Pacific/Honolulu'
  const { store } = legacyDaily(t, '09:00', saved)
  assert.equal(store.list()[0]!.next, Date.parse('2026-06-02T09:00-10:00'))
  const reopened = new ProjectSchedules(file, host)
  try {
    assert.equal(reopened.list()[0]!.next, Date.parse('2026-06-03T09:00-10:00'))
  } finally { reopened.close() }
  process.env.TZ = 'UTC'
  const tie = legacyDaily(t, '09:00', '2026-06-03T09:00+12:00')
  assert.equal(tie.store.list()[0]!.next, Date.parse('2026-06-02T09:00Z'))
})

test('an older writer advancing only the deadline and history cannot replay a daily run', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'America/New_York'
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'history.sqlite')
  const original = new ProjectSchedules(file, host)
  original.create(daily, '', '', Date.parse('2026-12-22T07:00-05:00'))
  const row = original.list()[0]!
  original.close()
  const db = new DatabaseSync(file)
  const history = [{ id: 'previous', at: row.next, result: 'Session opened' }]
  const next = Date.parse('2026-12-23T09:00-05:00')
  db.prepare('UPDATE schedules SET data = ? WHERE id = ?').run(JSON.stringify({ ...row, next, history }), row.id)
  db.close()
  const reopened = new ProjectSchedules(file, host)
  try {
    await reopened.tick(Date.parse('2026-12-22T09:01-05:00'))
    assert.equal(reopened.list()[0]!.next, next)
    process.env.TZ = 'America/Chicago'
    await reopened.tick(Date.parse('2026-12-22T09:00-06:00'))
    assert.deepEqual(reopened.list()[0]!.history, history)
    assert.equal(reopened.list()[0]!.next, Date.parse('2026-12-23T09:00-06:00'))
  } finally { reopened.close() }
})

test('unusable daily rows cannot launch or resume and do not block a recoverable sibling', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'UTC'
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  const file = join(dir, 'history.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO schedules VALUES (?, ?)')
  const next = Date.parse('2026-06-02T09:00Z')
  const row = { ...daily, next, status: 'active', history: [] }
  for (const item of [
    { ...row, id: 'missing', status: 'paused', timing: undefined },
    { ...row, id: 'null', status: 'paused', timing: null },
    { ...row, id: 'bad', next: 'invalid' },
    { ...row, id: 'paused', status: 'paused', next: null },
    { ...row, id: 'clock', timing: { kind: 'daily', time: '25:00' } },
    { ...row, id: 'valid', dailySlot: { date: 'bad metadata', at: next } },
  ]) insert.run(item.id, JSON.stringify(item))
  db.close()
  const launched: string[] = []
  const store = new ProjectSchedules(file, { ...host, launch: async row => { launched.push(row.id); return null } })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const id of ['missing', 'null']) {
    assert.ok(!store.list().some(item => item.id === id))
    assert.throws(() => store.action(id, 'resume', next), /no longer exists/)
  }
  assert.throws(() => store.action('paused', 'resume', next), /Invalid daily schedule/)
  await store.tick(next)
  await store.tick(next)
  assert.deepEqual(launched, ['valid'])
})

test('daily backfill never writes to another SQLite key or replaces a healthy schedule', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  const file = join(dir, 'history.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO schedules VALUES (?, ?)')
  const paused = { ...daily, status: 'paused', next: 1000, history: [] }
  insert.run('damaged', JSON.stringify({ ...paused, id: 'healthy' }))
  insert.run('missing', JSON.stringify(paused))
  insert.run('healthy', JSON.stringify({ ...input, id: 'healthy', status: 'active', next: 1000, history: [] }))
  db.close()
  new ProjectSchedules(file, host).close()
  const store = new ProjectSchedules(file, host)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.deepEqual(store.list().map(row => row.id), ['healthy'])
  await store.tick(1000)
  assert.equal(store.list()[0]!.status, 'finished')
  assert.equal(store.list()[0]!.history[0]?.result, 'Session opened')
})

test('daily creation and advancement preserve a spring gap that rolls through midnight', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'America/Nuuk'
  const rolled = Date.parse('2026-03-29T00:30-01:00')
  for (const day of [27, 28]) {
    const store = new ProjectSchedules(':memory:', host)
    t.after(() => store.close())
    store.create({ ...daily, timing: { kind: 'daily', time: '23:30' } }, '', '', new Date(2026, 2, day, 12).getTime())
    if (day === 27) await store.tick(Date.parse('2026-03-27T23:30-02:00'))
    await store.tick(Date.parse('2026-03-28T20:00-02:00'))
    assert.equal(store.list()[0]!.next, rolled)
    await store.tick(rolled)
    assert.equal(store.list()[0]!.history[0]?.at, rolled)
    assert.equal(store.list()[0]!.history[0]?.result, 'Session opened')
    assert.equal(store.list()[0]!.next, Date.parse('2026-03-29T23:30-01:00'))
  }
})

test('a launch just before the midnight DST jump leaves the next schedule’s rolled run pending', async t => {
  restoreZoneAfter(t)
  process.env.TZ = 'America/Nuuk'
  const launches: string[] = []
  const store = new ProjectSchedules(':memory:', { ...host, launch: async row => { launches.push(row.text); return null } })
  t.after(() => store.close())
  for (const time of ['22:59', '23:30']) {
    store.create({ ...daily, text: time, timing: { kind: 'daily', time } }, '', '', Date.parse('2026-03-27T12:00-02:00'))
  }
  const rolled = Date.parse('2026-03-29T00:30-01:00')
  await store.tick(Date.parse('2026-03-28T22:59:59-02:00'))
  await store.tick(Date.parse('2026-03-29T00:00-01:00'))
  assert.deepEqual(launches, ['22:59'])
  assert.equal(store.list()[1]!.next, rolled)
  assert.equal(store.list()[1]!.history[0]?.result, 'Missed time')
  await store.tick(rolled)
  await store.tick(rolled + 1000)
  assert.deepEqual(launches, ['22:59', '23:30'])
  assert.equal(store.list()[1]!.next, Date.parse('2026-03-29T23:30-01:00'))
})

test('local daily time advances through the DST gap and only once in the repeated hour', () => {
  const tz = process.env.TZ
  try {
    process.env.TZ = 'America/Chicago'
    const march = nextDaily('02:30', Date.parse('2026-03-07T14:00-06:00'))
    assert.equal(march, Date.parse('2026-03-08T03:30-05:00'))
    assert.equal(nextDaily('02:30', march), Date.parse('2026-03-09T02:30-05:00'))
    const november = nextDaily('01:30', Date.parse('2026-10-31T12:00-05:00'))
    assert.equal(november, Date.parse('2026-11-01T01:30-05:00'))
    assert.equal(nextDaily('01:30', november), Date.parse('2026-11-02T01:30-06:00'))
  } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz }
})

test('input validation, masking, schedule limits and launch errors', async () => {
  const store = new ProjectSchedules(':memory:', { ...host, launch: async () => { throw new Error('private error') } })
  for (const timing of [{ kind: 'once', at: 0 }, { kind: 'every', minutes: 14 }, { kind: 'daily', time: '24:00' }] as const)
    assert.throws(() => store.create({ ...input, timing }, '', '', 0))
  for (let i = 0; i < 50; i++) store.create({ ...input, projectId: String(i % 5), text: 'token=private\0' }, '', '', 0)
  assert.throws(() => store.create(input, '', '', 0))
  assert.equal(store.list()[0]?.text, 'token=[REDACTED]')
  await store.tick(1000)
  assert.equal(store.list()[0]?.status, 'held')
  assert.doesNotMatch(JSON.stringify(store.list()), /private/)
  store.close()
})

test('project switch drops delayed CLI availability from the previous environment',async()=>{
  const ids:string[]=[], accepted:string[]=[]
  let late!:()=>void
  const list=async(id:string)=>{
    ids.push(id)
    if(id==='windows')await new Promise<void>(resolve=>{late=resolve})
    return []
  }
  const cancel=loadScheduleClis('windows',list,()=>accepted.push('windows'),error=>{throw error})
  cancel()
  loadScheduleClis('ubuntu',list,()=>accepted.push('ubuntu'),error=>{throw error})
  late()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(ids,['windows','ubuntu'])
  assert.deepEqual(accepted,['ubuntu'])
})

test('a due WSL schedule passes the exact occurrence once across concurrent ticks and restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'wsl-schedule-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'schedules.sqlite')
  const location={name:'Ubuntu',guid:'11111111-2222-3333-4444-555555555555',root:'/home/u/repo'}
  const workspace={...createWorkspaceProfile('.'),path:null,wsl:location,id:input.projectId}
  const markup=renderToStaticMarkup(<ScheduleDialog rows={[]} profiles={[workspace]} activeProfileId={workspace.id}
    paused={false} pausedProjects={[]} error={null} close={()=>{}} />)
  assert.match(markup,/Ubuntu.*home\/u\/repo/)
  const calls:string[][]=[]
  const linux:ScheduleHost={...host,launch:async(row,occurrence,current)=>{
    assert.equal(current(),true)
    assert.equal(row.snapshot,'a'.repeat(64))
    calls.push(scheduledArgs(row.cli as 'copilot',occurrence,row.text,'/usr/bin/copilot'))
    return 'linux-session'
  }}
  let store=new ProjectSchedules(file,linux)
  store.create({...input,cli:'copilot'},'a'.repeat(64),'default',0)
  await Promise.all([store.tick(1000),store.tick(1000)])
  store.close()
  store=new ProjectSchedules(file,linux)
  await store.tick(1200)
  assert.deepEqual(calls,[scheduledArgs('copilot',store.list()[0]!.history[0]!.id,input.text,'/usr/bin/copilot')])
  assert.equal(store.list()[0]?.history[0]?.sessionId,'linux-session')
  store.close()
})

test('creation dialog offers four CLIs and all timing modes with disclosure', () => {
  const markup = renderToStaticMarkup(<ScheduleDialog rows={[]} profiles={[createWorkspaceProfile('.')]} activeProfileId={null}
    paused={false} pausedProjects={[]} error={null} close={() => {}} />)
  for (const cli of SESSION_CLIS) assert.ok(markup.includes(sessionCliLabel(cli)))
  assert.match(markup, /<option value="auto"[^>]*>Auto/)
  assert.ok(!markup.includes(AUTO_CLI_SCOPE), 'only for Auto')
  for (const label of ['Once', 'Interval', 'Daily', 'process arguments', 'Create schedule']) assert.ok(markup.includes(label))
})

test('missing launch history fails recovery and releases the damaged file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'history.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  db.prepare('INSERT INTO schedules VALUES (?, ?)').run('broken', JSON.stringify({ status: 'launching', history: [] }))
  db.close()
  assert.throws(() => new ProjectSchedules(file, host), /Missing scheduled launch record/)
  rmSync(file)
})

test('an Auto schedule keeps the CLI each run took, also when that launch fails, and shows it', async () => {
  let fail = false
  const store = new ProjectSchedules(':memory:', { ...host, launch: async (_row, _occurrence, _current, chose) => {
    chose(fail ? 'Auto chose Claude Code (40% left)' : 'Auto chose Codex CLI (85% left)')
    if (fail) throw new Error('private error')
    return 'session'
  } })
  store.create({ ...repeat, cli: 'auto' }, '', '', 0)
  await store.tick(interval)
  fail = true
  await store.tick(interval * 2)
  const [row] = store.list()
  assert.equal(row!.cli, 'auto')
  assert.deepEqual(row!.history.map(run => run.choice), ['Auto chose Claude Code (40% left)', 'Auto chose Codex CLI (85% left)'])
  const markup = renderToStaticMarkup(<ScheduleDialog rows={store.list().map(one => ({ ...one, preview: one.text }))} profiles={[{ ...createWorkspaceProfile('.'), id: input.projectId }]}
    activeProfileId={null} paused={false} pausedProjects={[]} error={null} close={() => {}} />)
  assert.match(markup, /Auto chose Codex CLI \(85% left\)/)
  store.close()
})

test('the permissions of an Auto schedule cover every CLI it may take', () => {
  const profile = createWorkspaceProfile('.', 'full-access')
  profile.otherCli = { claude: { approval: 'plan' } }
  const text = schedulePermissions(profile, 'auto')
  for (const cli of SESSION_CLIS) assert.ok(text.includes(sessionCliLabel(cli)), text)
})
