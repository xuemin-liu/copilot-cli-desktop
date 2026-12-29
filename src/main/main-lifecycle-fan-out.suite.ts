import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type {
  FanOutResult,
  WorkspaceProfile,
} from './types.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import { WslWorktreeStore } from './wsl-worktree-store.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  pause,
  waitFor,
  wslCreationPlan,
} from './main-lifecycle.helpers.suite.js'

test('fan-out readiness answers one word per session: waiting, ready, in its own window, or gone', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  const readiness = (id: unknown): Promise<unknown> => Promise.resolve(harness.request('desktop:fan-out-readiness', id))
  assert.equal(await readiness(tab), 'waiting')
  harness.spawns[0]!.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  assert.equal(await readiness(tab), 'ready')
  await harness.request('desktop:pop-out-tab', tab)
  assert.equal(await readiness(tab), 'elsewhere')
  assert.equal(await readiness('tab-99'), 'gone')
  await assert.rejects(async () => readiness('../etc'), /Invalid session tab/)
  await assert.rejects(async () => readiness(7), /Invalid session tab/)
}))

function wslFanOutFixture(h: Harness, multipleDocuments = false) {
  const target = { name: 'Ubuntu', guid: randomUUID(), root: '/home/u/repo' }
  const project = createWorkspaceProfile(target, 'read-only')
  const run = { runId: randomUUID(), target }
  const head = 'a'.repeat(40)
  const starts: string[] = []
  const hooks: { checkout?: () => Promise<void> } = {}
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), multipleDocuments, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(async (id, request, root) => {
    assert.equal(id, project.id)
    const { name, start, session } = request as unknown as { name: string; start: string; session: import('./wsl-protocol.js').WslSession }
    const path = target.root + '.worktrees/' + name
    switch (request.op) {
      case 'fan-out-base':
        assert.equal(session.launch.worktree, false)
        return { main: target.root, head }
      case 'fan-out-inspect': return { path, branch: false, folder: false, registered: false }
      case 'worktree-prepare':
        assert.equal(start, head)
        return wslCreationPlan(name, start)
      case 'worktree':
        assert.equal(start, head)
        starts.push(path)
        await hooks.checkout?.()
        return { path, proof: 'e'.repeat(64) }
      case 'worktrees': {
        const branch = request.path?.split('/').at(-1)
        return [{ path: request.path, name: branch, branch }]
      }
      case 'launch': {
        assert.equal(root, starts.at(-1))
        assert.equal(session.preset, 'read-only')
        assert.equal(session.automatic, undefined)
        const sessionId = randomUUID()
        return { program: '/bin/copilot', args: ['--session-id=' + sessionId], sessionId, warning: null, version: '1.0.129' }
      }
      default: throw new Error('Unexpected request: ' + request.op)
    }
  }, path => path)
  h.startableWsl()
  const start = async () => h.request<FanOutResult>('desktop:fan-out', project.id, 'fan-out · Compare', 2, run)
  return { project, run, hooks, starts, start }
}

for (const multiple of [false, true]) test('WSL fan-out groups the exact sessions and pastes once without Enter, multiple documents ' + multiple, () => fixture(async h => {
  const { project, run, starts, start } = wslFanOutFixture(h, multiple)
  const result = await start()
  assert.equal(result.stopped, null)
  const tabs = (await h.request('desktop:get-state')).tabs
  assert.equal(new Set(starts).size, 2)
  assert.deepEqual(tabs.map(tab => tab.wslWorktree?.path), starts)
  assert.deepEqual(tabs.map(tab => tab.id), result.tabIds)
  assert.ok(tabs[0]?.fanOutGroupId)
  assert.ok(tabs.every(tab => tab.wslWorktreeOwner))
  assert.equal(new Set(tabs.map(tab => tab.wslWorktreeOwner)).size, 2)
  for (const tab of tabs) {
    assert.equal(tab.workspaceProfileId, project.id)
    assert.equal(tab.fanOutLabel, result.label)
    assert.equal(tab.fanOutGroupId, tabs[0]?.fanOutGroupId)
    assert.equal(tab.wslDistro, 'Ubuntu')
    const control = h.simulateLinuxPrompt(tab.id, async () => null)
    const paste = (id: string) => h.request<string>('desktop:paste-wsl-fan-out', id, tab.id, 'Compare')
    assert.equal(await paste(randomUUID()), 'skipped')
    control.screen = 'approval'
    assert.equal(await paste(run.runId), 'waiting')
    control.screen = 'empty'
    assert.equal(await paste(run.runId), 'pasted')
    assert.equal(await paste(run.runId), 'skipped')
  }
  for (const spawn of h.spawns) assert.deepEqual(spawn.written, ['\x1b[200~Compare\x1b[201~'])
}))

for (const keys of [['\r'], ['\x1b[B', '\r'], ['2', '\r'], ['1'], ['2']]) test('WSL fan-out waits through folder trust with a worktree relay: ' + JSON.stringify(keys), () => fixture(async h => {
  const { start, run } = wslFanOutFixture(h)
  const result = await start()
  assert.equal(result.stopped, null)
  const id = result.tabIds[0]!
  const spawn = h.spawns[0]!
  h.simulateLinuxPrompt(id, async () => null, true)
  const paste = () => h.request<string>('desktop:paste-wsl-fan-out', run.runId, id, 'Compare')
  spawn.emitData('\x1b[?2004hDo you trust the files in this folder?\r\n❯ 1. Yes\r\n2. Yes, and remember')
  assert.equal(await paste(), 'waiting')
  for (const key of keys) {
    await h.request('desktop:write-tab', id, key)
    assert.equal(await paste(), 'waiting')
  }
  assert.deepEqual(spawn.written, keys)
  spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands')
  await waitFor(paste, outcome => outcome === 'pasted', 'one task after answering folder trust')
  assert.equal(await paste(), 'skipped')
  assert.deepEqual(spawn.written, [...keys, '\x1b[200~Compare\x1b[201~'])
}))

test('WSL fan-out treats a digit in a real composer as user input even when the transcript mentions folder trust', () => fixture(async h => {
  const { start, run } = wslFanOutFixture(h)
  const result = await start()
  const id = result.tabIds[0]!
  h.simulateLinuxPrompt(id, async () => null, true)
  h.spawns[0]!.emitData('\x1b[?2004h\x1b[2J\x1b[HExample: Do you trust the files in this folder?\r\n────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands')
  await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.screenActivity, value => value === 'idle', 'real prompt')
  await h.request('desktop:write-tab', id, '2')
  assert.equal(await h.request<string>('desktop:paste-wsl-fan-out', run.runId, id, 'Compare'), 'skipped')
  assert.deepEqual(h.spawns[0]!.written, ['2'])
}))

test('WSL fan-out skips a user-edited draft and never follows a popped-out terminal', () => fixture(async h => {
  const { start, run } = wslFanOutFixture(h)
  const result = await start()
  assert.equal(result.stopped, null)
  const [first, second] = result.tabIds
  h.simulateLinuxPrompt(first!, async () => null)
  h.simulateLinuxPrompt(second!, async () => null)
  await h.request('desktop:write-tab', first, 'My own task')
  await h.request('desktop:write-tab', first, '\x03')
  await h.request('desktop:pop-out-tab', second)
  const paste = (id: string) => h.request<string>('desktop:paste-wsl-fan-out', run.runId, id, 'Compare')
  assert.equal(await paste(first!), 'skipped')
  assert.equal(await paste(second!), 'elsewhere')
  assert.ok(!h.spawns.some(spawn => spawn.written.join('').includes('Compare')))
}))

test('WSL fan-out records a created checkout when PTY startup rolls back after registration', () => fixture(async (h, directory) => {
  const { start, starts, hooks, run } = wslFanOutFixture(h)
  hooks.checkout = async () => {
    if (starts.length === 2) h.setNextSpawn(async () => { throw new Error('Launch failed') })
  }
  const result = await start()
  assert.match(result.stopped ?? '', /Launch failed/)
  assert.deepEqual(result.wsl?.attempts.map(row => row.path), starts)
  assert.deepEqual(result.wsl?.attempts.map(row => row.status), ['started', 'created'])
  assert.equal(result.tabIds.length, 1)
  const tabs = (await h.request('desktop:get-state')).tabs
  assert.deepEqual(tabs.map(t => t.id), result.tabIds)
  const records = await new WslWorktreeStore(join(directory, 'wsl-worktrees.json')).list(run.target)
  assert.deepEqual(records.map(record => record.plan.path), starts)
  assert.ok(records.every(record => record.proof && record.purpose === 'session'))
  assert.deepEqual(tabs.map(tab => tab.wslWorktreeOwner), [records[0]!.id])
}))

test('WSL fan-out keeps a lost checkout reply available for inspection without giving it an owner', () => fixture(async (h, directory) => {
  const { start, starts, hooks, run } = wslFanOutFixture(h)
  hooks.checkout = async () => {
    if (starts.length === 2) throw new Error('WSL disconnected during checkout')
  }
  const result = await start()
  assert.match(result.stopped ?? '', /disconnected/)
  assert.deepEqual(result.wsl?.attempts.map(row => row.status), ['started', 'uncertain'])
  const records = await new WslWorktreeStore(join(directory, 'wsl-worktrees.json')).list(run.target)
  assert.deepEqual(records.map(record => record.plan.path), starts)
  assert.ok(records[0]!.proof)
  assert.equal(records[1]!.proof, undefined)
  assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.wslWorktreeOwner), [records[0]!.id])
}))

test('WSL fan-out checks saved capacity before the first checkout', () => fixture(async h => {
  const target = { name: 'Ubuntu', guid: randomUUID(), root: '/home/u/repo' }
  const project = createWorkspaceProfile(target)
  project.tabs = Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, () => ({ title: 'Saved', lastSessionId: randomUUID() }))
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.stubWsl(() => { throw new Error('Unexpected Linux call') }, path => path)
  await assert.rejects(h.request('desktop:fan-out', project.id, 'Compare', 2, { runId: randomUUID(), target }), /room for 1 more saved tab/)
}))

test('WSL fan-out ignores stale Stop and waits for an in-flight checkout', () => fixture(async h => {
  const { run, hooks, starts, start } = wslFanOutFixture(h)
  hooks.checkout = async () => {
    await h.request('desktop:stop-wsl-fan-out', randomUUID())
    await assert.rejects(start(), /already starting/)
    if (starts.length === 2) await h.request('desktop:stop-wsl-fan-out', run.runId)
  }
  const result = await start()
  assert.match(result.stopped ?? '', /Stopped at your request/)
  assert.deepEqual(result.wsl?.attempts.map(row => row.status), ['started', 'created'])
  assert.equal(h.spawns.length, 1)
}))

test('WSL fan-out ignores stale scrollback at folder trust and recognizes a live narrow prompt', () => fixture(async h => {
  const { start, run } = wslFanOutFixture(h)
  const result = await start()
  assert.equal(result.stopped, null)
  const [first, second] = result.tabIds
  const paste = (id: string) => h.request<string>('desktop:paste-wsl-fan-out', run.runId, id, 'Compare')
  h.spawns[0]!.emitData('open sidebar\r\nDo you trust this folder?')
  h.spawns[1]!.emitData('\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands')
  await waitFor(() => paste(second!), result => result === 'pasted', 'narrow WSL prompt')
  assert.equal(await paste(first!), 'waiting')
  assert.deepEqual(h.spawns[0]!.written, [])
  h.spawns[0]!.emitExit(1)
  assert.equal(await paste(first!), 'gone')
  assert.deepEqual(h.spawns[1]!.written, ['\x1b[200~Compare\x1b[201~'])
}))

// Preparing a worktree launch and discovering its folder can each be slow on a busy runner.
// The app's folder deadline starts only once the tab has been created.
const FAN_OUT_TEST_WAIT_MS = 30_000

function startTestFanOut(harness: Harness, directory: string, profile: WorkspaceProfile, label: string, count: number,
  holdPlan: Promise<void> = Promise.resolve()) {
  const before = harness.spawns.length
  const memberFolders = async () => (await harness.request('desktop:get-state')).tabs
    .filter(tab => tab.fanOutLabel === label).map(tab => tab.sessionCwd)
  const foldersAtPlan: ReturnType<typeof memberFolders>[] = []
  harness.blockSpawnPlanWhen(candidate => {
    if (!candidate.launch.worktree) return false
    // Snapshot at plan entry. By the time the PTY actually spawns, a late report could hide a premature launch.
    foldersAtPlan.push(memberFolders())
    return true
  }, holdPlan)
  const result = harness.request<FanOutResult>('desktop:fan-out', profile.id, label, count)
  let ended: string | undefined
  void result.then(value => { ended = value.stopped ?? 'Fan-out finished before all folders were reported' },
    error => { ended = String(error) })
  const waitForProgress = <T>(read: () => T | Promise<T>, done: (value: T) => boolean, description: string) =>
    waitFor(read, value => {
      if (done(value)) return true
      if (ended !== undefined) assert.fail(ended)
      return false
    }, description, FAN_OUT_TEST_WAIT_MS)

  async function reportFolders(): Promise<string[]> {
    const folders: string[] = []
    for (let index = 0; index < count; index++) {
      // Keep spawn environments out of timeout messages.
      const { names, registered } = await waitForProgress(async () => ({
        names: harness.spawns.slice(before).flatMap(spawn => spawn.args.filter(arg => arg.startsWith('--worktree='))),
        registered: (await memberFolders()).length,
      }), state => state.names.length > index && state.registered > index, `fan-out launch ${index + 1} of ${count}`)
      assert.equal(names.length, index + 1)
      assert.equal(registered, index + 1)
      assert.deepEqual(await foldersAtPlan[index], folders, 'each previous folder was known before the next launch')
      if (index === 0) {
        // Hold the first report back for more than two polls after registration.
        await pause(600)
        assert.equal(foldersAtPlan.length, 1, 'the second waits for the first to report its folder')
      }
      const cwd = join(directory, 'project.worktrees', names[index]!.slice('--worktree='.length))
      const sessionId = randomUUID()
      const sessionDirectory = join(directory, 'session-state', sessionId)
      await mkdir(sessionDirectory, { recursive: true })
      await writeFile(join(sessionDirectory, 'events.jsonl'), JSON.stringify({
        type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd } },
      }) + '\n')
      await waitForProgress(async () => (await memberFolders())[index], folder => folder === cwd, `folder for session ${index + 1}`)
      folders.push(cwd)
    }
    return folders
  }
  const waitForFirstPlan = () => waitForProgress(() => foldersAtPlan.length, n => n > 0, 'first worktree plan')
  return { result, reportFolders, waitForFirstPlan }
}

test('a fan-out starts sessions one after another in their own worktrees, each only after the previous one reported its folder', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = String(FAN_OUT_TEST_WAIT_MS)
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      const before = harness.spawns.length
      const fanOut = startTestFanOut(harness, directory, profile, 'fan-out · fix login', 3)
      const folders = await fanOut.reportFolders()
      const result = await fanOut.result
      assert.equal(result.stopped, null, result.stopped ?? '')
      assert.equal(result.tabIds.length, 3)
      assert.equal(result.requested, 3)
      assert.equal(harness.spawns.length, before + 3)
      assert.equal(new Set(folders).size, 3, 'three distinct worktree names')
      for (const spawn of harness.spawns.slice(before)) {
        assert.ok(spawn.args.some((arg) => arg.startsWith('--worktree=desktop-')), spawn.args.join(' '))
        assert.ok(!spawn.args.some((arg) => arg.startsWith('--session-id=')))
        assert.ok(!spawn.args.some((arg) => arg.includes('fix login')), 'the task is never passed on the command line')
      }
      const state = await harness.request('desktop:get-state')
      const started = state.tabs.filter((tab) => result.tabIds.includes(tab.id))
      assert.deepEqual(started.map((tab) => tab.fanOutLabel), ['fan-out · fix login', 'fan-out · fix login', 'fan-out · fix login'])
      assert.deepEqual(started.map((tab) => tab.title), ['desktop-lifecycle-unit 1/3', 'desktop-lifecycle-unit 2/3', 'desktop-lifecycle-unit 3/3'].map((title) => title.replace('desktop-lifecycle-unit', profile.name)))
      assert.deepEqual(started.map(tab => tab.sessionCwd), folders, 'every session reported its own folder')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})

test('a fan-out stops, and says so, when a session does not report its folder in time; bad requests start nothing', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = '700'
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      const before = harness.spawns.length
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 1), /2 to 5 sessions/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 6), /2 to 5 sessions/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, '', 2), /Invalid fan-out label/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 20), /2 to 5 sessions/)
      assert.equal(harness.spawns.length, before, 'nothing started')
      const result = await (harness.request('desktop:fan-out', profile.id, 'fan-out · slow', 2) as Promise<{ tabIds: string[]; stopped: string | null }>)
      assert.equal(harness.spawns.length, before + 1, 'the second was never started blind')
      assert.equal(result.tabIds.length, 1)
      assert.match(result.stopped ?? '', /Session 1 of 2 did not report where it runs within 1 seconds?/)
      const state = await harness.request('desktop:get-state')
      assert.equal(state.tabs.find((tab) => tab.id === result.tabIds[0])?.fanOutLabel, 'fan-out · slow')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})

test('a fan-out labels and waits on exactly the tabs it created, even when an ordinary tab is created at the same time', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = String(FAN_OUT_TEST_WAIT_MS)
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      // Only the fan-out's worktree launch waits on its spawn plan; an ordinary New session, started while it waits,
      // registers first. A member chosen as "the first tab not seen before" would be that ordinary tab.
      const known = new Set((await harness.request('desktop:get-state')).tabs.map((tab) => tab.id))
      let release!: () => void
      const holdPlan = new Promise<void>(resolve => { release = resolve })
      const fanOut = startTestFanOut(harness, directory, profile, 'fan-out · exact', 2, holdPlan)
      let ordinaryId: string
      try {
        await fanOut.waitForFirstPlan()
        const ordinaryState = await harness.request('desktop:create-tab', 'new', profile.id)
        const ordinaryTab = ordinaryState.tabs.find(tab => !known.has(tab.id))
        assert.ok(ordinaryTab && !ordinaryTab.title.includes('/'), 'the ordinary tab registered while the fan-out member was still being prepared')
        ordinaryId = ordinaryTab.id
      } finally { release() }
      const folders = await fanOut.reportFolders()
      const result = await fanOut.result
      assert.equal(result.stopped, null, result.stopped ?? '')
      assert.equal(result.tabIds.length, 2)
      assert.ok(!result.tabIds.includes(ordinaryId), 'the ordinary tab is not a member')
      const state = await harness.request('desktop:get-state')
      assert.equal(state.tabs.find((tab) => tab.id === ordinaryId)?.fanOutLabel ?? null, null, 'the ordinary tab carries no label')
      const members = state.tabs.filter((tab) => result.tabIds.includes(tab.id))
      assert.deepEqual(members.map((tab) => [tab.title, tab.fanOutLabel]), [[`${profile.name} 1/2`, 'fan-out · exact'], [`${profile.name} 2/2`, 'fan-out · exact']])
      assert.deepEqual(members.map(tab => tab.sessionCwd), folders, 'both members reported their own folders')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})
