import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { renderToStaticMarkup } from 'react-dom/server'
import { createWorkspaceProfile } from './desktop-config.js'
import { ProjectSchedules, nextDaily, scheduledArgs, type ProjectScheduleInput, type ScheduleHost } from './project-schedules.js'
import { SESSION_CLIS, sessionCliLabel } from './session-cli.js'
import { scheduledProfile } from './project-schedule-policy.js'
import { ScheduleDialog } from '../renderer/components/ProjectSchedules.js'

const input: ProjectScheduleInput = { projectId: 'project', cli: 'codex', timing: { kind: 'once', at: 1000 }, text: 'inspect CI' }
const host: ScheduleHost = { paused: () => false, busy: () => false, launch: async () => 'session', changed: () => {} }
const interval = 15 * 60000
const repeat: ProjectScheduleInput = { ...input, timing: { kind: 'every', minutes: 15 } }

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

test('creation dialog offers four CLIs and all timing modes with disclosure', () => {
  const markup = renderToStaticMarkup(<ScheduleDialog rows={[]} profiles={[createWorkspaceProfile('.')]} activeProfileId={null}
    paused={false} pausedProjects={[]} error={null} close={() => {}} />)
  for (const cli of SESSION_CLIS) assert.ok(markup.includes(sessionCliLabel(cli)))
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
