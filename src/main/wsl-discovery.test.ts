import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { WslClient, WslReadTimeout } from './wsl-client.js'
import { LinuxDiscoveries } from './wsl-linux-session.js'
import { MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_ENTRIES, validSnapshot, type WslRequest, type WslResponse } from './wsl-protocol.js'
import { wslSessionDiscovery, type WslDiscoverySource } from './wsl-session.js'

type Discovery = Extract<WslRequest, { op: 'discovery' }>
const target = { name: 'Rocky10', guid: '11111111-2222-3333-4444-555555555555', root: '/home/user/project' }
const BEFORE = '0aaaaaaa-1111-4222-8333-444444444444'
const FIRST = '1bbbbbbb-1111-4222-8333-444444444444'
const SECOND = '2ccccccc-1111-4222-8333-444444444444'
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function dayFolder(root: string): string {
  const day = new Date()
  return join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
}

/**
 * A WSL workspace whose connection can drop. Each connection runs its own LinuxDiscoveries, as a new worker would, and
 * every message is copied through JSON as the frame encoding does.
 */
async function workspace(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-wsl-discovery-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  const sessions = join(home, '.codex', 'sessions')
  const folder = dayFolder(sessions)
  await mkdir(folder, { recursive: true })
  await mkdir(cwd)
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(home, '.codex')
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous })

  const requests: Discovery[] = []
  let clients = 0
  let timeoutNext = false
  let afterCheck: ((found: unknown) => void) | undefined
  const make = () => {
    clients++
    const worker = new LinuxDiscoveries()
    return new (class extends WslClient {
      override async discovery<T extends Discovery>(request: T): Promise<WslResponse<T>> {
        if (this.closed) throw new Error('WSL disconnected. Reopen the tab to reconnect.')
        const sent = JSON.parse(JSON.stringify(request)) as Discovery
        requests.push(sent)
        if (request.action === 'check' && timeoutNext) {
          timeoutNext = false
          throw new WslReadTimeout('WSL did not answer in time. Try again.')
        }
        const result = JSON.parse(JSON.stringify(await worker.run(cwd, sent)))
        if (request.action === 'check') afterCheck?.(result)
        return result
      }
    })('0123456789abcdef', target)
  }
  let client = make()
  const tabs: string[] = []
  const source: WslDiscoverySource = {
    current: () => client.closed ? client = make() : client,
    existing: () => client.closed ? undefined : client,
    taken: () => tabs,
    claims: new Set(),
  }
  let order = 0
  return {
    source, tabs, requests,
    clients: () => clients,
    conversation: (id: string, inFolder = cwd) => writeFile(join(folder, `rollout-2026-01-01T00-00-${String(order++).padStart(2, '0')}-${id}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: inFolder } }) + '\n'),
    drop: () => client.close(),
    timeoutNext: () => { timeoutNext = true },
    afterCheck: (hook: (found: unknown) => void) => { afterCheck = hook },
    checks: () => requests.filter(request => request.action === 'check'),
  }
}

test('concurrent launches never claim the same conversation across dropped connections', async t => {
  const space = await workspace(t)
  const first = wslSessionDiscovery(space.source, 'codex')
  const second = wslSessionDiscovery(space.source, 'codex')
  await first.ready()
  await second.ready()
  space.drop()
  await space.conversation(FIRST)
  space.source.current()
  assert.equal(await first.check?.(), FIRST)
  space.drop()
  space.source.current()
  // A third worker knows nothing about FIRST except what the host sends with each check.
  assert.equal(await second.check?.(), null)
  await space.conversation(SECOND)
  assert.equal(await second.check?.(), SECOND)
  assert.equal(space.clients(), 3)
})

test('a restored scan never takes a conversation that existed before the launch', async t => {
  const space = await workspace(t)
  await space.conversation(BEFORE)
  const scan = wslSessionDiscovery(space.source, 'codex')
  await scan.ready()
  space.drop()
  space.source.current()
  assert.equal(await scan.check?.(), null)
  assert.deepEqual(space.checks()[0]?.snapshot?.length, 1)
  await space.conversation(FIRST)
  assert.equal(await scan.check?.(), FIRST)
  // The second check went to the same worker: it already holds the restored scan.
  assert.equal(space.checks()[1]?.snapshot, undefined)
})

test('a conversation another tab took meanwhile is sent back, and the scan finds the next one', async t => {
  const space = await workspace(t)
  const scan = wslSessionDiscovery(space.source, 'codex')
  await scan.ready()
  await space.conversation(FIRST)
  await space.conversation(SECOND)
  // Another tab takes the first answer while it is on its way. Directory order differs between file systems.
  space.afterCheck(found => { if (!space.tabs.length && typeof found === 'string') space.tabs.push(found) })
  assert.equal(await scan.check?.(), null)
  const [taken] = space.tabs
  assert.equal(await scan.check?.(), taken === FIRST ? SECOND : FIRST)
  const [refusal, next] = space.checks()
  assert.equal(refusal?.reject, undefined)
  assert.equal(next?.reject, taken)
  assert.ok(next?.taken?.includes(taken!))
})

test('a rejection survives a timed-out check, and a later check still finds the conversation', async t => {
  const space = await workspace(t)
  const scan = wslSessionDiscovery(space.source, 'codex')
  await scan.ready()
  await space.conversation(FIRST)
  await space.conversation(SECOND)
  space.afterCheck(found => { if (!space.tabs.length && typeof found === 'string') space.tabs.push(found) })
  assert.equal(await scan.check?.(), null)
  const [taken] = space.tabs
  space.timeoutNext()
  await assert.rejects(scan.check!(), WslReadTimeout)
  assert.equal(await scan.check?.(), taken === FIRST ? SECOND : FIRST)
  assert.deepEqual(space.checks().slice(1).map(check => check.reject), [taken, taken])
  assert.equal(space.clients(), 1)
})

test('cancel and the final check after a drop start no worker; after a restart the final check finds the ID', async t => {
  for (const restart of [false, true]) {
    const space = await workspace(t)
    const scan = wslSessionDiscovery(space.source, 'codex')
    await scan.ready()
    space.drop()
    await space.conversation(FIRST)
    // A restart opens the replacement connection before it stops the old process.
    if (restart) space.source.current()
    scan.cancel()
    assert.equal(await scan.check?.(), restart ? FIRST : null)
    await flush()
    assert.equal(space.clients(), restart ? 2 : 1)
    assert.deepEqual(space.requests.map(request => request.action), restart ? ['start', 'check', 'cancel'] : ['start'])
  }
})

test('a scan too large to copy ends cleanly after a drop instead of taking a new snapshot', async t => {
  const space = await workspace(t)
  const scan = wslSessionDiscovery({
    ...space.source,
    current: () => {
      const client = space.source.current()
      const discovery = client.discovery.bind(client)
      client.discovery = (async (request: Discovery) => request.action === 'start'
        ? (await discovery(request), { snapshot: null }) : discovery(request)) as typeof client.discovery
      return client
    },
  }, 'codex')
  await scan.ready()
  space.drop()
  space.source.current()
  await assert.rejects(scan.check!(), /Linux session discovery disconnected/)
  assert.deepEqual(space.requests.map(request => request.action), ['start'])
})

test('snapshots stay within their entry, length and size limits', () => {
  assert.equal(validSnapshot([]), true)
  assert.equal(validSnapshot(Array.from({ length: MAX_SNAPSHOT_ENTRIES }, (_, i) => String(i))), true)
  assert.equal(validSnapshot(Array.from({ length: MAX_SNAPSHOT_ENTRIES + 1 }, (_, i) => String(i))), false)
  assert.equal(validSnapshot(['x'.repeat(4096)]), true)
  for (const invalid of [null, 'a', [''], ['x'.repeat(4097)], ['a\0b'], [1],
    Array.from({ length: 1100 }, () => 'x'.repeat(4000))]) assert.equal(validSnapshot(invalid), false)
  assert.ok(1100 * 4000 > MAX_SNAPSHOT_BYTES)
})

test('a dropped connection can recover on an independently opened worker; timeouts stay on the same one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let clients = 0
  const script: Array<'drop' | 'timeout' | 'none' | 'found'> = ['drop', 'drop', 'timeout', 'none', 'found']
  const delays: number[] = []
  let current: WslClient | undefined
  const make = () => {
    clients++
    return new (class extends WslClient {
      override async discovery<T extends Discovery>(request: T): Promise<WslResponse<T>> {
        if (request.action === 'start') return { snapshot: [] } as WslResponse<T>
        if (request.action === 'cancel') return null as WslResponse<T>
        const step = script.shift()
        if (step === 'drop') { this.close(); throw new Error('WSL disconnected. Reopen the tab to reconnect.') }
        if (step === 'timeout') throw new WslReadTimeout('WSL did not answer in time. Try again.')
        return (step === 'found' ? FIRST : null) as WslResponse<T>
      }
    })('0123456789abcdef', target)
  }
  const scan = wslSessionDiscovery({
    current: () => current && !current.closed ? current : current = make(),
    existing: () => current && !current.closed ? current : undefined,
    taken: () => [], claims: new Set(),
  }, 'codex')
  await scan.ready()
  const result = scan.find()
  for (const wait of [2_000, 2_000, 4_000, 2_000, 2_000]) {
    if (current?.closed) current = make() // A deliberate reconnect outside the scan.
    t.mock.timers.tick(wait - 1)
    await flush()
    assert.equal(script.length, 5 - delays.length)
    t.mock.timers.tick(1)
    await flush()
    delays.push(wait)
  }
  assert.equal(await result, FIRST)
  assert.equal(clients, 3)
})

test('discovery stops after worker loss without launching a replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let clients = 0
  let current: WslClient | undefined
  const make = () => {
    clients++
    return new (class extends WslClient {
      override async discovery<T extends Discovery>(request: T): Promise<WslResponse<T>> {
        if (request.action === 'start') return { snapshot: [] } as WslResponse<T>
        this.close()
        throw new Error('WSL disconnected. Reopen the tab to reconnect.')
      }
    })('0123456789abcdef', target)
  }
  const scan = wslSessionDiscovery({
    current: () => current && !current.closed ? current : current = make(),
    existing: () => current && !current.closed ? current : undefined,
    taken: () => [], claims: new Set(),
  }, 'codex')
  await scan.ready()
  const result = scan.find()
  let rejected: unknown
  result.catch(error => { rejected = error })
  for (let i = 0; i < 10 && !rejected; i++) {
    t.mock.timers.tick(60_000)
    await flush()
  }
  assert.match(String(rejected), /disconnected/)
  assert.equal(clients, 1)
})

test('a tab stopped while its scan is starting releases the scan once the start arrives', async t => {
  const actions: string[] = []
  let finishStart!: () => void
  const client = new (class extends WslClient {
    override async discovery<T extends Discovery>(request: T): Promise<WslResponse<T>> {
      actions.push(request.action)
      if (request.action === 'start') {
        await new Promise<void>(resolve => { finishStart = resolve })
        return { snapshot: [] } as WslResponse<T>
      }
      return null as WslResponse<T>
    }
  })('0123456789abcdef', target)
  t.after(() => client.close())
  const scan = wslSessionDiscovery({ current: () => client, existing: () => client, taken: () => [], claims: new Set() }, 'codex')
  const ready = scan.ready()
  await flush()
  scan.cancel()
  assert.equal(await scan.check?.(), null)
  await flush()
  assert.deepEqual(actions, ['start'])
  finishStart()
  await ready
  await flush()
  assert.deepEqual(actions, ['start', 'cancel'])
  // A later final check asks no worker that already dropped the scan.
  assert.equal(await scan.check?.(), null)
  await flush()
  assert.deepEqual(actions, ['start', 'cancel'])
})

test('a search that already ended still releases a scan its final check restores on a new connection', async t => {
  const space = await workspace(t)
  const scan = wslSessionDiscovery(space.source, 'codex')
  await scan.ready()
  space.drop()
  // find() gave up and cancelled while no connection was open.
  scan.cancel()
  await flush()
  // A restart opens a new connection, then stops the old process with one final check.
  const replacement = space.source.current()
  assert.equal(await scan.check?.(), null)
  await flush()
  assert.deepEqual(space.requests.map(request => request.action), ['start', 'check', 'cancel'])
  assert.equal(replacement.closed, false)
})
