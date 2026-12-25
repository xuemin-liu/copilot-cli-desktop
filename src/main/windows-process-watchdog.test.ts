import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { endProcessTree, endWindowsProcessTree, enrollDescendants, startWindowsProcessWatchdog, type ProcessTreeSystem } from './windows-process-watchdog.js'

test('invalid process IDs are rejected before opening a process', () => {
  for (const pid of [0, -1, 1.5, 2 ** 32]) assert.throws(() => startWindowsProcessWatchdog(pid), /Invalid watchdog process ID/)
})

test('a recycled parent PID does not adopt older orphaned processes', () => {
  const root = { pid: 1, created: 10n }
  const inventory = new Map([
    [1, [{ pid: 2, created: 5n }, { pid: 3, created: 11n }]],
    [2, [{ pid: 4, created: 6n }]],
    [3, [{ pid: 5, created: 12n }]],
  ])
  const visited = new Set<number>()
  enrollDescendants(root, () => true, () => inventory, child => {
    if (visited.has(child.pid)) return false
    visited.add(child.pid)
    return true
  })
  assert.deepEqual([...visited], [3, 5])
})

test('a childless root needs no full inventory and a whole existing chain needs only one catch-up scan', () => {
  const root = { pid: 1, created: 1n }
  enrollDescendants(root, () => false, () => assert.fail('unexpected full inventory'), () => assert.fail('unexpected child'))
  const tree = new Map<number, { pid: number; created: bigint }[]>()
  for (let pid = 2; pid <= 11; pid++) tree.set(pid - 1, [{ pid, created: BigInt(pid) }])
  let scans = 0
  const enrolled = new Set<number>()
  const enroll = (child: { pid: number }): boolean => {
    if (enrolled.has(child.pid)) return false
    enrolled.add(child.pid)
    return true
  }
  enrollDescendants(root, () => true, () => { scans++; return tree }, enroll)
  assert.equal(enrolled.size, 10)
  assert.equal(scans, 2)
  // A child born during the first scan must also be discovered and enrolled.
  enrolled.clear()
  scans = 0
  enrollDescendants(root, () => true, () => {
    if (++scans === 2) tree.set(11, [{ pid: 12, created: 12n }])
    return tree
  }, enroll)
  assert.ok(enrolled.has(12))
  assert.equal(scans, 3)
})

for (const release of [false, true]) {
  test(`pre-existing descendants ${release ? 'survive release' : 'die with the watchdog owner'}`,
    { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
      const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
      const pids: number[] = []
      t.after(() => { for (const pid of pids.reverse()) { try { process.kill(pid) } catch { /* already exited */ } } })
      const leaf = 'setInterval(() => {}, 30000)'
      // Detached children avoid libuv's own per-parent job masking a missing
      // watchdog assignment. The IPC barrier establishes both descendants first.
      const branch = `
        const leaf = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { detached: true, windowsHide: true, stdio: 'ignore' })
        process.send(leaf.pid)
        setInterval(() => {}, 30000)
      `
      const root = spawn(process.execPath, ['-e', `
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(branch)}], { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
        child.once('message', leaf => process.send([child.pid, leaf]))
        setInterval(() => {}, 30000)
      `], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
      assert.ok(root.pid)
      pids.push(root.pid)
      const [descendants] = await once(root, 'message') as [number[]]
      pids.push(...descendants)
      assert.equal(descendants.length, 2)
      assert.ok(pids.every(alive))
      const owner = spawn(process.execPath, ['--input-type=module', '-e', `
        import { startWindowsProcessWatchdog } from ${JSON.stringify(new URL('./windows-process-watchdog.js', import.meta.url).href)}
        const lease = startWindowsProcessWatchdog(${root.pid})
        ${release ? 'lease.release(); lease.release()' : ''}
        process.send('ready')
        setInterval(() => {}, 30000)
      `], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      t.after(() => owner.kill())
      await once(owner, 'message')
      const exited = once(owner, 'exit'); owner.kill(); await exited
      if (release) {
        await delay(300)
        assert.ok(pids.every(alive), 'release killed an existing member of the tree')
      } else {
        const deadline = Date.now() + 3000
        while (pids.some(alive) && Date.now() < deadline) await delay(50)
        assert.deepEqual(pids.filter(alive), [], 'pre-existing descendants survived owner death')
      }
    })
}

/** Run a script that enrolls processes in an owner of its own, since a failure is reported only once per process. */
async function watchdogFailures(t: TestContext, script: string): Promise<string[]> {
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    import { configureWindowsProcessWatchdogReporter, startWindowsProcessWatchdog, windowsProcessInventory } from ${JSON.stringify(new URL('./windows-process-watchdog.js', import.meta.url).href)}
    const failures = []
    configureWindowsProcessWatchdogReporter(message => failures.push(message))
    const sleeper = 'setInterval(() => {}, 30000)'
    // Freeing this memory keeps a killed child exiting for long enough to be found in that state.
    const holder = 'globalThis.held = Buffer.alloc(256 * 1024 * 1024, 1); process.once("disconnect", () => process.exit()); process.send(0); ' + sleeper
    const root = spawn(process.execPath, ['-e', \`
      const child = require('node:child_process').spawn(process.execPath, ['-e', \${JSON.stringify(holder)}], { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
      child.once('message', () => process.send(child.pid))
      \${sleeper}
    \`], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    const [child] = await once(root, 'message')
    windowsProcessInventory() // Load the native library now: a killed process may be gone by the time it has loaded.
    const kill = pid => { try { process.kill(pid) } catch { /* already exited */ } }
    try { ${script} } finally { kill(child); root.kill() }
    process.send(failures, () => process.exit())
  `], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => owner.kill())
  const [failures] = await once(owner, 'message') as [string[]]
  return failures
}

// Windows refuses to add a terminated process to a job before it signals that process as exited.
for (const [name, script] of [
  ['descendant', 'kill(child); startWindowsProcessWatchdog(root.pid)'],
  ['root', 'root.kill(); startWindowsProcessWatchdog(root.pid)'],
] as const) {
  test(`a ${name} that is already exiting is not reported as a watchdog failure`,
    { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
      assert.deepEqual(await watchdogFailures(t, script), [])
    })
}

test('a running descendant that cannot join the job is still reported',
  { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
    // The child's own job cannot nest with a job that already holds its parent.
    const failures = await watchdogFailures(t, 'startWindowsProcessWatchdog(child); startWindowsProcessWatchdog(root.pid)')
    assert.equal(failures.length, 1)
    assert.match(failures[0]!, /Could not assign descendant \d+ \(5\)/)
  })

test('abrupt owner death kills the tracked Windows tree and preserves a released child',
  { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const sleeper = 'setTimeout(() => {}, 30000)'
    const tracked = spawn(process.execPath, ['-e', `
      process.once('message', () => {
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: 'ignore', windowsHide: true })
        process.send(child.pid)
      })
    `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
    const released = spawn(process.execPath, ['-e', sleeper], { windowsHide: true, stdio: 'ignore' })
    t.after(() => { tracked.kill(); released.kill() })
    assert.ok(tracked.pid && released.pid)

    const owner = spawn(process.execPath, ['--input-type=module', '-e', `
      import { startWindowsProcessWatchdog } from ${JSON.stringify(new URL('./windows-process-watchdog.js', import.meta.url).href)}
      startWindowsProcessWatchdog(${tracked.pid})
      const lease = startWindowsProcessWatchdog(${released.pid})
      lease.release()
      lease.release()
      process.send('ready')
      setInterval(() => {}, 30000)
    `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true })
    t.after(() => { owner.kill() })
    await once(owner, 'message')
    const childStarted = once(tracked, 'message')
    tracked.send('start')
    const [grandchild] = await childStarted
    assert.ok(Number.isInteger(grandchild) && grandchild > 0)
    const alive = (): boolean => { try { process.kill(grandchild, 0); return true } catch { return false } }
    assert.ok(alive())
    const ownerExited = once(owner, 'exit')
    owner.kill()
    await ownerExited
    const deadline = Date.now() + 10000
    while ((tracked.exitCode === null && tracked.signalCode === null || alive()) && Date.now() < deadline) await delay(50)
    assert.ok(tracked.exitCode !== null || tracked.signalCode !== null, 'tracked process survived owner exit')
    assert.equal(alive(), false, 'grandchild survived owner exit')
    assert.equal(released.exitCode, null)
    assert.equal(released.signalCode, null)
  })

interface FakeProcess { pid: number; parent: number; created: bigint; ended?: boolean; stubborn?: boolean; protected?: boolean; onEnd?: () => void }
/** Windows as `endProcessTree` sees it. Handles are the process objects, so one whose ID was reused stays the old one. */
function fakeWindows(...list: FakeProcess[]) {
  const open = new Map<FakeProcess, number>()
  const log: number[] = []
  const state = {
    list, log, inventories: 0, failAt: 0, leaked: () => [...open.values()].some(count => count !== 0),
    /** What the inventory says, when that is not the truth any more. */
    listed: undefined as FakeProcess[] | undefined,
  }
  const system: ProcessTreeSystem = {
    open(pid) {
      const found = state.list.find(process => process.pid === pid)
      if (!found || found.protected) return null
      open.set(found, (open.get(found) ?? 0) + 1)
      return found
    },
    created: process => (process as FakeProcess).created,
    ending: process => (process as FakeProcess).ended === true,
    ended: process => (process as FakeProcess).ended === true,
    terminate(handle) {
      const process = handle as FakeProcess
      assert.ok(open.get(process), 'the handle is still open')
      log.push(process.pid)
      if (process.stubborn) return false
      process.ended = true
      process.onEnd?.()
      return true
    },
    close(handle) { open.set(handle as FakeProcess, open.get(handle as FakeProcess)! - 1) },
    processes() {
      if (++state.inventories === state.failAt) throw new Error('inventory failed')
      const children = new Map<number, { pid: number; created: bigint }[]>()
      for (const { pid, parent, created, ended } of state.listed ?? state.list) {
        if (!ended) children.set(parent, [...children.get(parent) ?? [], { pid, created }])
      }
      return children
    },
  }
  return Object.assign(state, { system })
}

test('a process tree is ended from its root, without older or unrelated processes', async () => {
  const windows = fakeWindows(
    { pid: 10, parent: 1, created: 100n }, { pid: 11, parent: 10, created: 101n }, { pid: 12, parent: 11, created: 102n },
    { pid: 13, parent: 10, created: 50n }, { pid: 14, parent: 13, created: 200n }, { pid: 20, parent: 2, created: 103n })
  assert.equal(await endProcessTree(10, windows.system), true)
  assert.deepEqual(windows.log, [10, 11, 12], '13 is older than 10, so 10 only has the ID of its real parent')
  assert.equal(windows.leaked(), false)
})

test('a root that has exited, is missing or cannot be ended leaves its children alone, as taskkill does', async () => {
  const child = { pid: 11, parent: 10, created: 101n }
  for (const [root, tried] of [
    [{ pid: 10, parent: 1, created: 100n, ended: true }, []],
    [{ pid: 10, parent: 1, created: 100n, protected: true }, []],
    [{ pid: 10, parent: 1, created: 100n, stubborn: true }, [10]],
    [undefined, []],
  ] as const) {
    const windows = fakeWindows(...(root ? [root] : []), child)
    assert.equal(await endProcessTree(10, windows.system), false)
    assert.deepEqual(windows.log, tried)
    assert.equal(windows.leaked(), false)
  }
})

test('an ID that was reused after the inventory is not ended, nor anything below it', async () => {
  const windows = fakeWindows({ pid: 10, parent: 1, created: 100n }, { pid: 11, parent: 9, created: 300n })
  windows.listed = [{ pid: 11, parent: 10, created: 101n }, { pid: 12, parent: 11, created: 102n }]
  windows.list.push({ pid: 12, parent: 11, created: 102n })
  assert.equal(await endProcessTree(10, windows.system), true)
  assert.deepEqual(windows.log, [10])
  assert.equal(windows.leaked(), false)
})

test('processes born while the tree is being ended are found, but not without end', async () => {
  const root: FakeProcess = { pid: 10, parent: 1, created: 100n }
  const windows = fakeWindows(root, { pid: 11, parent: 10, created: 101n, onEnd: () => windows.list.push({ pid: 12, parent: 11, created: 102n }) })
  assert.equal(await endProcessTree(10, windows.system), true)
  assert.deepEqual(windows.log, [10, 11, 12])

  let next = 11
  const born = (parent: number): void => { const pid = next++; endless.list.push({ pid, parent, created: BigInt(pid), onEnd: () => born(pid) }) }
  const endless = fakeWindows({ pid: 10, parent: 1, created: 1n, onEnd: () => born(10) })
  assert.equal(await endProcessTree(10, endless.system), true)
  assert.equal(endless.log.length, 11)
  assert.equal(endless.leaked(), false)
})

test('a failed inventory is reported only while nothing has been ended', async () => {
  const tree = (): FakeProcess[] => [{ pid: 10, parent: 1, created: 100n }, { pid: 11, parent: 10, created: 101n }]
  const before = fakeWindows(...tree())
  before.failAt = 1
  await assert.rejects(endProcessTree(10, before.system), /inventory failed/)
  assert.deepEqual(before.log, [])
  assert.equal(before.leaked(), false)
  // Looking the tree up again by number could now reach a process that has nothing to do with it.
  const after = fakeWindows(...tree())
  after.failAt = 2
  assert.equal(await endProcessTree(10, after.system), true)
  assert.deepEqual(after.log, [10, 11])
  assert.equal(after.leaked(), false)
})

test('a process that does not end in time is not reported as ended', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const windows = fakeWindows({ pid: 10, parent: 1, created: 100n })
  windows.system.terminate = () => true
  let result: boolean | undefined
  void endProcessTree(10, windows.system).then(value => { result = value })
  for (; time <= 5_000; time += 10) {
    assert.equal(result, undefined)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(10)
  }
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(10)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(result, false)
  assert.equal(windows.leaked(), false)
})

test('Windows ends a real tree, but not the child of a root that has already exited', { skip: process.platform !== 'win32' }, async t => {
  const forever = 'setInterval(() => {}, 1000)'
  const parent = (then: string): string => `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { stdio: 'ignore', windowsHide: true, detached: true })
    child.unref()
    process.stdout.write(String(child.pid), () => { ${then} })
  `
  const start = async (then: string) => {
    const root = spawn(process.execPath, ['-e', parent(then)], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    const [pid] = await once(root.stdout!, 'data')
    const child = Number(pid)
    t.after(() => { try { process.kill(child) } catch { /* already ended */ } })
    return { root, child }
  }
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
  const running = await start(forever)
  const exit = once(running.root, 'exit')
  assert.equal(await endWindowsProcessTree(running.root.pid!), true)
  await exit
  assert.equal(alive(running.child), false)
  assert.equal(await endWindowsProcessTree(running.root.pid!), false)

  const exited = await start('process.exit(0)')
  if (exited.root.exitCode === null) await once(exited.root, 'exit')
  assert.equal(await endWindowsProcessTree(exited.root.pid!), false)
  await delay(200)
  assert.equal(alive(exited.child), true)
})
