import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseCopilotQuotaResult } from './cli-quota-parse.js'
import { UsageLedger } from './usage-ledger.js'
import { UsageService } from './usage-service.js'
import { WslReadTimeout, type WslClient } from './wsl-client.js'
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

test('a WSL side chat counts as one in the usage ledger, at its start and when its conversation changes', () => {
  const seen: unknown[] = []
  const telemetry = new WslTelemetry(() => ({ associate: (...args: unknown[]) => { seen.push(args) } }) as never, () => {})
  const { client } = channel(ubuntu, () => null)
  Object.assign(client, { started: false })
  telemetry.attach('tab-1', client, 'copilot', id, true)
  telemetry.associate(ubuntu.guid, 'next', true)
  telemetry.attach('tab-2', client, 'copilot', id)
  assert.deepEqual(seen, [['wsl:' + ubuntu.guid + ':' + id, true], ['wsl:' + ubuntu.guid + ':next', true], ['wsl:' + ubuntu.guid + ':' + id, false]])
})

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

for (const missingLast of [true, false]) {
  test('a missing ' + (missingLast ? 'newer' : 'older') + ' root leaves usage and limits available through the other tab', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-09-01T00:00:00Z') })
    const { path, add, ledgerPath, cleanup } = fixture()
    const ledger = new UsageLedger(ledgerPath)
    const service = new WslTelemetry(() => ({
      associate: () => {}, wslCursor: async guid => ledger.wslCursor(guid),
      importWsl: async (...args) => ledger.importWsl(...args),
    }), () => {})
    const reads: string[] = []
    let missing = false, failures = 0, used = 97
    const tab = (root: string) => channel({ ...ubuntu, root }, request => {
      if (missing && root === '/gone') { failures++; throw new Error('Linux workspace folder is missing') }
      if (request.op === 'usage') {
        reads.push('usage ' + (request.cursor?.id ?? 0))
        return readUsagePage(path, request.cursor)
      }
      reads.push('check' in request ? 'stamp' : 'full')
      return result(used)
    })
    const roots = missingLast ? ['/ok', '/gone'] : ['/gone', '/ok']
    const stops = roots.map(root => service.attach(root, tab(root).client, 'copilot', id))
    t.after(async () => { stops.forEach(stop => stop()); await service.drain(); ledger.close(); cleanup() })
    service.setEnabled(true)
    await service.drain()
    await tick()
    const limits = () => service.entries()[0]?.snapshot.windows[0]?.usedPercent
    const total = () => ledger.report('2026-09', 'all', 'UTC').totals.input
    assert.equal(limits(), 97)
    missing = true
    reads.length = 0
    add()
    t.mock.timers.tick(30_000)
    await service.drain()
    await tick()
    assert.deepEqual(reads.sort(), ['stamp', 'usage 0'])
    assert.deepEqual([total(), limits()], [10, 97])

    reads.length = 0
    add()
    used = 98
    await Promise.all([service.collectAll(), service.refresh('copilot', true, ubuntu.guid)])
    assert.deepEqual(reads.sort(), ['full', 'stamp', 'usage 1'])
    assert.deepEqual([total(), limits(), failures], [20, 98, missingLast ? 4 : 0])
    assert.match(service.warnings([ubuntu])[0]!, /Direct Copilot/)

    // Both tabs leave before the final scan starts. The last one to close may have lost its root.
    add()
    stops.forEach(stop => stop())
    await service.drain()
    assert.equal(total(), 30)
  })
}

test('a rejected page resumes on another CLI in the same distribution within the original scan budget', async t => {
  const calls: string[] = []
  let cursor: UsageCursor | null = null
  const service = new WslTelemetry(() => ({
    associate: () => {}, wslCursor: async () => cursor,
    importWsl: async (_, previous, page) => { assert.equal(previous, cursor); cursor = page.next },
  }), () => {})
  const tab = (root: string) => channel({ ...ubuntu, root }, request => {
    const id = request.cursor?.id ?? 0
    calls.push(root + id)
    if (root === '/gone' && id) throw new Error('Missing root')
    return { rows: [], more: true, reset: !id, next: { id: id + 1, generation: 'a'.repeat(64), last: 'b'.repeat(64), skipped: 0 } }
  })
  const gone = tab('/gone')
  const stops = [service.attach('one', tab('/ok').client, 'codex', null),
    service.attach('two', gone.client, 'copilot', id), service.attach('three', gone.client, 'copilot', id)]
  t.after(async () => { stops.forEach(stop => stop()); await service.drain() })
  await service.drain()
  assert.deepEqual(calls, ['/gone0', '/gone1', '/ok1', '/ok2', '/ok3', '/ok4', '/ok5', '/ok6', '/ok7'])
  assert.match(service.warnings([ubuntu])[0]!, /Import incomplete/)
})

test('usage stops at an unavailable store, a timeout or a failed import without trying another client', async t => {
  const { path, cleanup } = fixture()
  let mode = 'unavailable', retries = 0, imports = 0
  const service = new WslTelemetry(() => ({
    associate: () => {}, wslCursor: async () => null,
    importWsl: async () => { imports++; throw new Error('Stale WSL usage page') },
  }), () => {})
  const other = channel(ubuntu, () => { retries++; return null })
  const preferred = channel({ ...ubuntu, root: '/preferred' }, () => {
    if (mode === 'timeout') throw new WslReadTimeout()
    return mode === 'unavailable' ? null : readUsagePage(path, null)
  })
  service.attach('one', other.client, 'copilot', id)
  service.attach('two', preferred.client, 'copilot', id)
  t.after(() => { other.disconnect(); preferred.disconnect(); cleanup() })
  await service.drain()
  mode = 'timeout'
  await service.collectAll()
  mode = 'stale'
  await service.collectAll()
  assert.deepEqual([retries, imports], [0, 1])
  assert.match(service.warnings([ubuntu])[0]!, /Saved usage retained/)
})

test('a changed account still gets a full probe if the first root disappears after its stamp check', async t => {
  const service = new WslTelemetry(() => null, () => {})
  const calls: string[] = []
  const original = result(97)
  let context = original.context
  const healthy = channel(ubuntu, request => {
    calls.push('check' in request ? 'stamp' : 'full')
    return { ...result(35), context }
  })
  const gone = channel({ ...ubuntu, root: '/gone' }, request => {
    if ('check' in request) return { context }
    if (context !== original.context) throw new Error('Missing root')
    return original
  })
  const stops = [service.attach('first', healthy.client, 'copilot', id), service.attach('last', gone.client, 'copilot', id)]
  t.after(() => stops.forEach(stop => stop()))
  service.setEnabled(true)
  await tick()
  const used = () => service.entries()[0]?.snapshot.windows[0]?.usedPercent
  assert.equal(used(), 97)
  context = 'b'.repeat(64)
  await service.refresh('copilot', false, ubuntu.guid)
  assert.deepEqual(calls, ['stamp', 'full'])
  assert.equal(used(), 35)
  gone.disconnect()
  assert.equal(used(), 35)
  await tick()
  assert.deepEqual(calls, ['stamp', 'full'])
})

test('closing the fallback tab during a probe hands off to a survivor and drops the late reply', async t => {
  const service = new WslTelemetry(() => null, () => {})
  let finish!: (value: ReturnType<typeof result>) => void
  const pending = new Promise<ReturnType<typeof result>>(resolve => { finish = resolve })
  const survivor = channel(ubuntu, () => result(45))
  const fallback = channel({ ...ubuntu, root: '/second' }, request => 'check' in request ? result(10) : pending)
  const gone = channel({ ...ubuntu, root: '/gone' }, () => { throw new Error('Missing root') })
  const stops = [survivor, fallback, gone].map(({ client }, i) => service.attach(String(i), client, 'copilot', id))
  t.after(() => stops.forEach(stop => stop()))
  service.setEnabled(true)
  await tick()
  assert.equal(service.entries()[0]?.refreshing, true)
  stops[1]!()
  await tick()
  const used = () => service.entries()[0]?.snapshot.windows[0]?.usedPercent
  assert.equal(used(), 45)
  finish(result(10))
  await tick()
  assert.equal(used(), 45)
})

test('limits never retry through a different CLI or registration, or on sign-out or timeout', async t => {
  const service = new WslTelemetry(() => null, () => {})
  let mode = 'missing'
  const reads: string[] = []
  const preferred = channel(ubuntu, () => {
    if (mode === 'signed out') return null
    if (mode === 'timeout') throw new WslReadTimeout()
    throw new Error('Missing root')
  })
  const other = channel(rocky, () => { reads.push('other registration'); return result(9) })
  const codex = channel({ ...ubuntu, root: '/codex' }, () => { reads.push('other CLI'); return null })
  const stops = [service.attach('other', other.client, 'copilot', id), service.attach('codex', codex.client, 'codex', null),
    service.attach('preferred', preferred.client, 'copilot', id)]
  t.after(() => stops.forEach(stop => stop()))
  service.setEnabled(true)
  await tick()
  reads.length = 0
  await service.refresh('copilot', true, ubuntu.guid)
  assert.equal(reads.length, 0)
  const healthy = channel({ ...ubuntu, root: '/ok' }, () => { reads.push('healthy'); return result(70) })
  stops.push(service.attach('healthy', healthy.client, 'copilot', id))
  await tick()
  for (mode of ['signed out', 'timeout']) {
    reads.length = 0
    stops.push(service.attach(mode, preferred.client, 'copilot', id))
    await tick()
    assert.deepEqual(reads, [])
    assert.equal(service.entries().find(e => e.tabIds.includes('preferred'))?.snapshot.windows.length, 0)
  }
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

test('a late rejection cannot start a fallback after the shutdown deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reject!: (error: Error) => void
  const blocked = new Promise<never>((_, fail) => { reject = fail })
  let calls = 0
  const healthy = channel(ubuntu, () => { calls++; return null })
  const stalled = channel({ ...ubuntu, root: '/stalled' }, () => blocked)
  const service = new WslTelemetry(() => ({
    associate: () => {}, wslCursor: async () => null, importWsl: async () => {},
  }), () => {})
  service.attach('one', healthy.client, 'copilot', id)
  service.attach('two', stalled.client, 'copilot', id)
  t.after(() => { healthy.disconnect(); stalled.disconnect() })
  await tick()
  const drain = service.drain()
  t.mock.timers.tick(4100)
  await drain
  reject(new Error('Missing root'))
  await tick()
  assert.equal(calls, 0)
  assert.match(service.warnings([ubuntu])[0]!, /timed out/)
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
