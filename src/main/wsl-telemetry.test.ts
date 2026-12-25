import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseCopilotQuotaResult } from './cli-quota-parse.js'
import { UsageLedger } from './usage-ledger.js'
import { UsageService } from './usage-service.js'
import type { WslClient } from './wsl-client.js'
import { linuxQuota } from './wsl-linux-quota.js'
import { WslTelemetry } from './wsl-telemetry.js'
import { readUsagePage, validUsagePage, type UsageCursor } from './wsl-usage.js'

const ubuntu = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/one' }
const rocky = { name: 'Rocky', guid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', root: '/two' }
const id = '12345678-1234-1234-1234-123456789012'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'wsl-usage-'))
  const path = join(dir, 'session-store.db')
  const source = new DatabaseSync(path)
  const cleanup = () => { source.close(); rmSync(dir, { recursive: true, force: true }) }
  source.exec(`PRAGMA journal_mode=WAL; CREATE TABLE assistant_usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
    cache_read_tokens INTEGER, cache_write_tokens INTEGER, created_at TEXT, agent_id TEXT)`)
  const add = (input = 15) => source.prepare("INSERT INTO assistant_usage_events VALUES (NULL,?,'model',?,2,3,2,'2026-09-01 01:00:00','private')").run(id, input)
  return { path, dir, source, add, cleanup, ledgerPath: join(dir, 'usage.sqlite') }
}

test('two registrations and host isolate reused session IDs, repeated pages and restored request occurrences', async t => {
  const { path, dir, add, ledgerPath, source, cleanup } = fixture()
  add(); add(); add(-1)
  const page = readUsagePage(path, null)
  assert.equal(validUsagePage(page, null), true)
  assert.equal(page.next.skipped, 1)
  assert.equal(JSON.stringify(page).includes('private'), false)
  assert.equal(validUsagePage({ ...page, rows: [...page.rows, { ...page.rows[0]!, input: -1 }] }, null), false)
  let ledger = new UsageLedger(ledgerPath)
  t.after(() => { ledger.close(); cleanup() })
  await ledger.collect(dir)
  ledger.importWsl(ubuntu, null, page)
  ledger.importWsl(rocky, null, page)
  assert.throws(() => ledger.importWsl(ubuntu, null, page), /Stale/)
  ledger.associate('wsl:' + rocky.guid + ':' + id)
  const report = ledger.report('2026-08', 'all', 'America/Chicago')
  assert.equal(report.totals.input, 60)
  assert.equal(report.sessions.length, 3)
  assert.equal(ledger.report('2026-08', 'app').sessions[0]?.name.includes('Rocky'), true)
  assert.equal(ledger.report('2026-08', 'app').totals.input, 20)
  assert.equal(ledger.report('2026-08', 'all', 'UTC').totals.input, 0)
  const backup = join(dir, 'copy.sqlite')
  ledger.exportTo(backup)
  ledger.close()
  ledger = new UsageLedger(ledgerPath)
  assert.deepEqual(ledger.wslCursor(ubuntu.guid), page.next)
  source.exec('DELETE FROM assistant_usage_events')
  add(); add()
  const replay = readUsagePage(path, page.next)
  assert.equal(replay.reset, true)
  ledger.importWsl(ubuntu, page.next, replay)
  ledger.restoreFrom(backup)
  assert.equal(ledger.report('2026-09').totals.input, 60)
  const restored = new UsageLedger(join(dir, 'new', 'usage.sqlite'))
  try {
    restored.restoreFrom(backup)
    restored.importWsl(ubuntu, null, readUsagePage(path, null))
    assert.equal(restored.report('2026-09', 'all', 'UTC').totals.input, 60)
  } finally { restored.close() }
})

function channel(target: typeof ubuntu, read: (request: { op: string; cursor: UsageCursor | null }) => unknown) {
  const sessions = new Set<() => void>()
  const client = {
    target, started: true, call: read,
    retainSession(close: () => void) { sessions.add(close); return () => sessions.delete(close) },
  }
  return { client: client as unknown as WslClient, sessions, disconnect() {
    client.started = false
    for (const close of sessions) close()
  } }
}

test('last short-lived PTY drains a request written after polling through the real usage worker and never reconnects', async t => {
  const { path, dir, add, ledgerPath, cleanup } = fixture()
  const worker = new UsageService(ledgerPath, join(dir, 'no-host'), () => {})
  const service = new WslTelemetry(() => worker, () => {})
  let reads = 0
  const { client, sessions, disconnect } = channel(ubuntu, ({ cursor }) => { reads++; return readUsagePage(path, cursor) })
  const release = service.attach('one', client, 'copilot', id)
  const other = service.attach('two', client, 'copilot', id)
  t.after(async () => { release(); other(); await service.drain(); await worker.stop(); cleanup() })
  release(); release()
  assert.equal(sessions.size, 1)
  await service.drain()
  add()
  other()
  await service.drain()
  assert.equal(sessions.size, 0)
  const report = await worker.report('2026-09', 'app', 'UTC')
  assert.equal(report.totals.input, 10)
  assert.ok(report.lastCollected)
  assert.ok(report.warnings.some(w => w.startsWith('Host request collection:')))
  disconnect()
  const before = reads
  await service.collectAll()
  service.attach('closed', client, 'copilot', id)()
  assert.equal(reads, before)
  assert.match(service.warnings([ubuntu])[0]!, /Disconnected/)
})

const result = (used: number) => ({
  context: 'a'.repeat(64),
  snapshot: parseCopilotQuotaResult({ quotaSnapshots: { chat: { usedRequests: used, entitlementRequests: 100 } } }, new Date().toISOString()),
})

test('same-home switch invalidates an in-flight probe and old root results cannot overwrite another account', async () => {
  let account = 'A'
  assert.equal(await linuxQuota('copilot', undefined, async () => account, async () => {
    account = 'B'
    return result(95).snapshot
  }), null)
  const service = new WslTelemetry(() => null, () => {})
  service.setEnabled(true)
  let resolve!: (value: ReturnType<typeof result>) => void
  const promise = new Promise<ReturnType<typeof result>>(done => { resolve = done })
  const first = channel(ubuntu, () => promise)
  let value: ReturnType<typeof result> | null = result(10)
  const next = channel({ ...ubuntu, root: '/next' }, () => value)
  const other = channel(rocky, () => result(80))
  const stop = service.attach('old', first.client, 'copilot', id)
  const stopNext = service.attach('new', next.client, 'copilot', id)
  const stopOther = service.attach('other', other.client, 'copilot', id)
  try {
    await tick()
    resolve(result(95))
    await tick()
    assert.deepEqual(service.entries().map(e => e.snapshot.windows[0]?.usedPercent), [10, 80])
    value = null
    await service.refresh('copilot', false, ubuntu.guid)
    assert.equal(service.entries()[0]?.snapshot.windows.length, 0)
    first.disconnect(); next.disconnect()
    assert.deepEqual(service.entries().map(e => e.name), ['Rocky'])
    service.setEnabled(false)
    assert.deepEqual(service.entries(), [])
  } finally { stop(); stopNext(); stopOther() }
})

test('a failed quota probe waits for the interval, a manual refresh or an account change', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-09-01T00:00:00Z') })
  let full = 0, context: string | null = 'a'.repeat(64)
  const { client } = channel(ubuntu, request => {
    if (request.op !== 'quota') return null
    if ('check' in request) return context && { context }
    full++
    return null
  })
  const service = new WslTelemetry(() => null, () => {})
  service.setEnabled(true)
  const stop = service.attach('one', client, 'codex', id)
  t.after(stop)
  const wait = async (ticks: number) => { for (let i = 0; i < ticks; i++) { t.mock.timers.tick(30_000); await tick() } }
  await tick()
  assert.equal(full, 1)
  await wait(9)
  assert.equal(full, 1)
  await wait(1)
  assert.equal(full, 2)
  await service.refresh('codex')
  assert.equal(full, 3)
  context = 'b'.repeat(64)
  await wait(1)
  assert.equal(full, 4)
  // Signed out: only file metadata is checked, however long it lasts.
  context = null
  await wait(20)
  assert.equal(full, 4)
  context = 'c'.repeat(64)
  await wait(1)
  assert.equal(full, 5)
})

test('a refresh keeps the last reading only while the account is unchanged and the probe succeeds', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-09-01T00:00:00Z') })
  let context = 'a'.repeat(64), reply: unknown = { ...result(97), context }
  const { client } = channel(ubuntu, request => request.op !== 'quota' ? null : 'check' in request ? { context } : reply)
  const service = new WslTelemetry(() => null, () => {})
  service.setEnabled(true)
  const stops = [service.attach('one', client, 'copilot', id)]
  t.after(() => stops.forEach(stop => stop()))
  const used = () => service.entries()[0]?.snapshot.windows[0]?.usedPercent
  const hold = () => { let done!: (value: unknown) => void; reply = new Promise(resolve => { done = resolve }); return done }
  await tick()
  assert.equal(used(), 97)
  let answer = hold()
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(30_000); await tick() }
  assert.deepEqual([used(), service.entries()[0]?.refreshing], [97, true])
  answer({ ...result(98), context })
  await tick()
  assert.deepEqual([used(), service.entries()[0]?.refreshing], [98, false])
  answer = hold()
  stops.push(service.attach('two', client, 'copilot', id))
  await tick()
  assert.equal(used(), 98)
  answer(null)
  await tick()
  assert.equal(used(), undefined)
  reply = { ...result(50), context }
  await service.refresh('copilot')
  assert.equal(used(), 50)
  context = 'b'.repeat(64)
  hold()
  t.mock.timers.tick(30_000)
  await tick()
  assert.equal(used(), undefined)
})

test('closing any tab keeps the shared reading, drops its late reply, and a disconnect clears it', async t => {
  const context = 'a'.repeat(64)
  // Another tab closes first, then the one that owns the reading; and the owner closes first.
  for (const [first, owner] of [[0, 2], [2, 1]] as const) {
    let full = 0, reply: unknown = { ...result(97), context }
    const { client, disconnect } = channel(ubuntu, request => {
      if (request.op !== 'quota') return null
      if ('check' in request) return { context }
      full++
      return reply
    })
    const service = new WslTelemetry(() => null, () => {})
    service.setEnabled(true)
    const stops = ['one', 'two', 'three'].map(tab => service.attach(tab, client, 'copilot', id))
    t.after(() => stops.forEach(stop => stop()))
    const used = () => service.entries()[0]?.snapshot.windows[0]?.usedPercent
    await tick()
    assert.equal(used(), 97)
    const before = full
    stops[first]!()
    assert.equal(used(), 97)
    await tick()
    assert.deepEqual([used(), full, service.entries()[0]?.tabIds.length], [97, before, 2])

    // The owner closes while its probe is in flight: the survivor probes again and the old reply is ignored.
    let late!: (value: unknown) => void
    reply = new Promise(resolve => { late = resolve })
    void service.refresh('copilot')
    await tick()
    reply = { ...result(98), context }
    stops[owner]!()
    assert.equal(used(), 97)
    await tick()
    assert.equal(used(), 98)
    late({ ...result(5), context })
    await tick()
    assert.equal(used(), 98)
    disconnect()
    assert.deepEqual(service.entries(), [])
  }
})

test('a stalled distribution gets one bounded drain across simultaneous tab exits and late replies are ignored', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { path, cleanup, add } = fixture()
  t.after(cleanup)
  add()
  let calls = 0, writes = 0
  let unblock!: () => void
  const blocked = new Promise<void>(resolve => { unblock = resolve })
  const { client } = channel(ubuntu, async () => {
    calls++
    await blocked
    return readUsagePage(path, null)
  })
  const service = new WslTelemetry(() => ({
    associate: () => {}, wslCursor: async () => null, importWsl: async () => { writes++ },
  }), () => {})
  const stops = Array.from({ length: 11 }, (_, i) => service.attach(String(i), client, 'copilot', id))
  await tick()
  for (const stop of stops) stop()
  const drain = service.drain()
  t.mock.timers.tick(4100)
  await drain
  unblock()
  await tick()
  assert.equal(calls, 1)
  assert.equal(writes, 0)
})
