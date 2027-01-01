import assert from 'node:assert/strict'
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { wslKey } from './wsl-location.js'
import type { DesktopState } from './types.js'
import type { DesktopSessionsPage } from './desktop-session-catalog.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  CODEX_FORK,
  configure,
  configureWsl,
  previewSwitch,
  SOURCE,
  titleGate,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('a confirmed close saves the preview and discards it after a browser veto', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  harness.setCloseSummaryGenerator(async () => ({ source: 'model', text: 'Fixed refresh token recovery.' }))
  const prepare = (key: string) => harness.request('desktop:prepare-close-summary', tabId, key) as Promise<import('./session-close-summary.js').CloseSummaryPreview>
  const vetoed = await prepare(SOURCE)
  assert.equal(vetoed.text, 'Fixed refresh token recovery.')
  assert.equal(vetoed.source, 'model')
  assert.equal((await list())[0]?.summary, '')
  await harness.request('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tabId, vetoed.token)
  assert.equal((await list())[0]?.summary, '')
  assert.equal((await list())[0]?.status, 'running')
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'Existing manual note')
  const confirmed = await prepare(FORK)
  assert.notEqual(confirmed.token, vetoed.token)
  assert.equal(confirmed.previous, 'Existing manual note')
  assert.equal((await list())[0]?.summary, confirmed.previous, 'reading the Sessions list does not invalidate the preview')
  await harness.request('desktop:close-tab', tabId, confirmed.token)
  const [closed] = await list()
  assert.equal(closed?.summary, confirmed.text)
  assert.equal(closed?.status, 'closed')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(saved.sessionArchive.summaries[closed!.id], confirmed.text)
  assert.deepEqual(saved.sessionArchive.recentCloses.map((item: { id: string }) => item.id), [closed!.id])
  await harness.request('desktop:save-session-summary', closed!.id, 'Reviewed and edited')
  assert.equal((await list())[0]?.summary, 'Reviewed and edited')
}))

test('canceling a close summary aborts generation and an edit after preview wins on close', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const catalogId = (await list())[0]!.id
  let didStart!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { didStart = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'A late preview' }), { once: true })
    didStart(signal)
  }))
  const canceled = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  const signal = await started
  await harness.request('desktop:cancel-close-summary', SOURCE)
  assert.equal(await canceled, null)
  assert.equal(signal.aborted, true)
  assert.equal((await list())[0]?.status, 'running')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, FORK) as import('./session-close-summary.js').CloseSummaryPreview
  // Even an explicit clear of an already blank note is a newer edit.
  await harness.request('desktop:save-session-summary', catalogId, '')
  await harness.request('desktop:close-tab', tabId, preview.token)
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, '')
}))

test('close summary requires ownership for fresh Codex tabs and remembers it after exit', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(directory, 'codex')
  try {
    const date = new Date().toISOString().slice(0, 10)
    const rollouts = join(process.env.CODEX_HOME, 'sessions', ...date.split('-'))
    await mkdir(rollouts, { recursive: true })
    const store = (id: string) => writeFile(join(rollouts, 'rollout-' + date + '-' + id + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: directory } }) + '\n')
    const create = async (title: string) => {
      const state = await harness.request('desktop:create-tab', 'new', profile.id, title, { cli: 'codex' })
      return state.tabs.find(tab => tab.title === title)!
    }
    const calls: string[][] = []
    const generate: Parameters<Harness['setCloseSummaryGenerator']>[0] = async (_signal, cli, id) => {
      calls.push([cli, id])
      return { source: 'local', text: 'Checked the release notes.' }
    }
    harness.setCloseSummaryGenerator(generate)
    const unowned = await create('Unowned')
    assert.equal(unowned.lastSessionId, null)
    await store(SOURCE)
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, SOURCE), null)
    assert.match(await harness.request<string>('desktop:rename-from-history', unowned.id), /verify/)
    assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === unowned.id)?.lastSessionId, SOURCE)
    assert.deepEqual(calls, [], 'a workspace match alone does not read the transcript')
    harness.spawns.at(-1)!.emitExit()
    await assert.rejects(previewSwitch(harness, unowned.id), /before the agent stopped/)
    await harness.request('desktop:unload-tab', unowned.id)
    await assert.rejects(previewSwitch(harness, unowned.id), /before the agent stopped/)
    await harness.request('desktop:close-tab', unowned.id)

    const owned = await create('Owned')
    const ownedId = '44444444-4444-4444-8444-444444444444'
    harness.ownedCloseSummarySessions().add(ownedId)
    await store(ownedId)
    const storedId = async (tabId: string) => (await harness.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)?.lastSessionId
    await waitFor(() => storedId(owned.id), id => id === ownedId, 'the running PTY discovers its ID before exit')
    const checking = titleGate<void>()
    const resume = titleGate<void>()
    harness.setCloseSummaryGenerator(async () => {
      harness.setCloseSummaryOwnershipHook(async () => {
        checking.resolve()
        await resume.promise
        return true
      })
      return { source: 'local', text: 'Stale title' }
    })
    const naming = harness.request('desktop:rename-from-history', owned.id)
    await checking.promise
    await harness.request('desktop:rename-tab', owned.id, 'Manual title')
    resume.resolve()
    assert.equal(await naming, null)
    harness.setCloseSummaryOwnershipHook(null)
    assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === owned.id)?.title, 'Manual title')
    harness.setCloseSummaryGenerator(generate)
    harness.spawns.at(-1)!.emitExit()
    harness.ownedCloseSummarySessions().delete(ownedId)
    const completed = await harness.request<import('./session-close-summary.js').CloseSummaryPreview>('desktop:prepare-close-summary', owned.id, FORK)
    assert.equal(completed.source, 'local', 'a completed PTY retains its previously verified native ID')
    await harness.request('desktop:close-tab', owned.id, completed.token)

    const first = await create('First')
    const second = await create('Second')
    assert.equal(first.lastSessionId, null)
    assert.equal(second.lastSessionId, null)
    await store(FORK)
    await store(CODEX_FORK)
    assert.equal(await harness.request('desktop:prepare-close-summary', first.id, FORK), null)
    await harness.request('desktop:close-tab', first.id)
    await waitFor(() => storedId(second.id), id => Boolean(id), 'the remaining overlapping tab discovers an ID')
    assert.equal(await harness.request('desktop:prepare-close-summary', second.id, CODEX_FORK), null)
    assert.deepEqual(calls, [['codex', ownedId]], 'neither ambiguous preview read a transcript')
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  }
}))

test('prepareCloseSummary logs allowlisted path-free diagnostics when unavailable and stays quiet on cancel', async t => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(directory, 'codex')
  try {
    const date = new Date().toISOString().slice(0, 10)
    const rollouts = join(process.env.CODEX_HOME, 'sessions', ...date.split('-'))
    await mkdir(rollouts, { recursive: true })
    const store = (id: string) => writeFile(join(rollouts, 'rollout-' + date + '-' + id + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: directory } }) + '\n')
    const create = async (title: string) => {
      const state = await harness.request('desktop:create-tab', 'new', profile.id, title, { cli: 'codex' })
      return state.tabs.find(tab => tab.title === title)!
    }
    const readAppLog = async () => {
      await harness.flushAppLog()
      return readFile(join(directory, 'logs', 'app.log'), 'utf8').catch(() => '')
    }

    // Pre-generation ownership failure logs allowlisted detail and sanitizes non-allowlisted strings/paths.
    const unowned = await create('Diag Unowned')
    await store(SOURCE)
    harness.closeSummaryOwnerReasons().set(SOURCE, 'no-store-handle')
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, SOURCE), null)
    harness.closeSummaryOwnerReasons().set(SOURCE, 'C:\\secret\\user\\path\\leak.db')
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, FORK), null)
    // Pre-generation exited-unverified after PTY stops without prior proof.
    harness.spawns.at(-1)!.emitExit()
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, CODEX_FORK), null)
    await harness.request('desktop:close-tab', unowned.id)

    // Post-generation ownership failure (both live handle failure and exit during post-generation check).
    const postFail = await create('Diag Post Fail')
    const postId = '55555555-5555-4555-8555-555555555555'
    harness.ownedCloseSummarySessions().add(postId)
    await store(postId)
    harness.setCloseSummaryGenerator(async () => {
      harness.ownedCloseSummarySessions().delete(postId)
      harness.closeSummaryOwnerReasons().set(postId, 'handle-query-failed')
      return { source: 'local', text: 'Generated before ownership dropped.' }
    })
    assert.equal(await harness.request('desktop:prepare-close-summary', postFail.id, SOURCE), null)

    harness.ownedCloseSummarySessions().add(postId)
    harness.closeSummaryOwnerReasons().delete(postId)
    let ownershipCalls = 0
    harness.setCloseSummaryOwnershipHook(async id => {
      ownershipCalls++
      if (ownershipCalls === 2) {
        harness.spawns.at(-1)!.emitExit()
        return true
      }
      return harness.ownedCloseSummarySessions().has(id)
    })
    harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated before exit.' }))
    assert.equal(await harness.request('desktop:prepare-close-summary', postFail.id, FORK), null)
    harness.setCloseSummaryOwnershipHook(null)
    await harness.request('desktop:close-tab', postFail.id)

    // Empty result, thrown error with sensitive message, and 30 s timeout each log allowlisted reasons only.
    const errors = await create('Diag Errors')
    const errId = '66666666-6666-4666-8666-666666666666'
    harness.ownedCloseSummarySessions().add(errId)
    await store(errId)
    harness.setCloseSummaryGenerator(async () => null)
    assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, SOURCE), null)
    harness.setCloseSummaryGenerator(async () => { throw new Error('SECRET_TOKEN C:\\private\\leak.txt') })
    assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, FORK), null)

    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const mockedTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => realTimeout(ms === 30_000 ? 50 : ms))
    try {
      harness.setCloseSummaryGenerator(signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
      assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, CODEX_FORK), null)
    } finally { mockedTimeout.mock.restore() }

    const beforeCancel = await readAppLog()
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:no-store-handle/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:unverified/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:exited-unverified/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:handle-query-failed/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): empty-or-unsupported/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): error/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): timeout/)
    assert.doesNotMatch(beforeCancel, /secret|SECRET_TOKEN|leak\.db|leak\.txt/i)
    const exitedMatches = beforeCancel.match(/Close summary unavailable \(codex\): ownership-unverified:exited-unverified/g) ?? []
    assert.equal(exitedMatches.length, 2, 'logs exited-unverified on both pre- and post-generation checks')

    // User cancel and late completion after cancel must not log any diagnostic line.
    let started!: (signal: AbortSignal) => void
    const waitStarted = new Promise<AbortSignal>(resolve => { started = resolve })
    let releaseLate!: () => void
    const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
    harness.setCloseSummaryGenerator(signal => {
      started(signal)
      return lateGate.then(() => ({ source: 'local', text: 'Late after cancel' }))
    })
    const canceled = harness.request('desktop:prepare-close-summary', errors.id, SOURCE)
    const signal = await waitStarted
    await harness.request('desktop:cancel-close-summary', SOURCE)
    assert.equal(signal.aborted, true)
    releaseLate()
    assert.equal(await canceled, null)
    assert.equal(await readAppLog(), beforeCancel)
  } finally {
    harness.setCloseSummaryOwnershipHook(null)
    harness.closeSummaryOwnerReasons().clear()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  }
}))

test('closing before the close summary arrives cancels generation and preserves the saved note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Fast close', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state')).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'My original summary')
  let notifyStarted!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { notifyStarted = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Late summary' }), { once: true })
    notifyStarted(signal)
  }))
  const pending = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  const signal = await started
  await harness.request('desktop:close-tab', tabId)
  assert.equal(await pending, null)
  assert.equal(signal.aborted, true)
  assert.equal((await list())[0]?.summary, 'My original summary')
  assert.equal((await list())[0]?.status, 'closed')
}))

test('a close summary write failure keeps the session and its previous note in the catalog', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'Existing note')
  await harness.request('desktop:set-session-triage', (await list())[0]!.id, 'done')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  harness.blockCloseSummaryConfigWrites()
  await assert.rejects(harness.request('desktop:close-tab', tabId, preview.token), /summary could not be saved/)
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, 'Existing note')
  assert.equal((await list())[0]?.triage?.state, 'done')
  await assert.rejects(harness.request('desktop:reopen-session'), /no readable copy/)
  await assert.rejects(harness.request('desktop:reopen-session'), /No recently closed/)
}))

test('a manual summary save queued ahead of close still finds the tab and wins', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  await harness.flushConfig()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const catalogId = (await list())[0]!.id
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  let release!: () => void
  harness.configureBlockedConfig(new Promise<void>(resolve => { release = resolve }))
  const reached = harness.waitForCloseSummaryWrite()
  const edit = harness.request('desktop:save-session-summary', catalogId, 'Queued manual note')
  const close = harness.request('desktop:close-tab', tabId, preview.token)
  try {
    await reached
  } finally { release() }
  await Promise.all([edit, close])
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, 'Queued manual note')
}))

test('a concurrent ordinary close overlapping a failed close summary write preserves the earlier note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.createTestWindow()
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const rowA = (await list()).find(row => row.title === 'Session A')!
  const rowB = (await list()).find(row => row.title === 'Session B')!
  await harness.request('desktop:save-session-summary', rowA.id, 'Existing note')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabA, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(preview.text, 'Generated note')
  assert.equal(preview.previous, 'Existing note')
  await harness.flushConfig()

  let writeStarted!: () => void
  const started = new Promise<void>(resolve => { writeStarted = resolve })
  let finishWrite!: (error: Error) => void
  let settled = false
  const heldWrite = new Promise<void>((_resolve, reject) => {
    finishWrite = error => { if (!settled) { settled = true; reject(error) } }
  })
  harness.holdDesktopConfigWrite(
    config => (config.sessionArchive as { summaries?: Record<string, string> } | undefined)?.summaries?.[rowA.id] === 'Generated note',
    () => heldWrite,
    writeStarted,
  )

  let closeBResolved = false
  let closeA!: Promise<unknown>
  let closeB!: Promise<unknown>
  try {
    closeA = harness.request('desktop:close-tab', tabA, preview.token)
    void closeA.catch(() => {})
    await started
    const queuedB = harness.waitForCloseArchiveEnqueue(tabB)
    closeB = harness.request('desktop:close-tab', tabB).then(result => { closeBResolved = true; return result })
    await queuedB
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(closeBResolved, false, 'ordinary close B must wait behind A on configWriteQueue')
  } finally {
    finishWrite(new Error('Simulated disk write failure'))
  }

  await assert.rejects(closeA, /summary could not be saved/)
  await closeB
  await harness.flushConfig()

  const rows = await list()
  const archivedA = rows.find(row => row.id === rowA.id)
  const archivedB = rows.find(row => row.id === rowB.id)
  assert.equal(archivedA?.status, 'closed')
  assert.equal(archivedB?.status, 'closed')
  assert.equal(archivedA?.summary, 'Existing note')

  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as {
    profiles: { tabs: { catalogId?: string }[] }[]
    sessionArchive: { closed: { id: string }[]; summaries: Record<string, string> }
  }
  assert.deepEqual(saved.sessionArchive.closed.map(row => row.id).sort(), [rowA.id, rowB.id].sort())
  assert.equal(saved.sessionArchive.summaries[rowA.id], 'Existing note')
  assert.ok(!Object.values(saved.sessionArchive.summaries).includes('Generated note'), 'rejected preview must not be persisted under any key')
  const openCatalogIds = saved.profiles.flatMap(p => p.tabs.map(t => t.catalogId))
  assert.ok(!openCatalogIds.includes(rowA.id) && !openCatalogIds.includes(rowB.id), 'neither closed session remains in saved open tabs')
}))

test('a concurrent ordinary close overlapping a failed manual summary save preserves the earlier note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.createTestWindow()
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const rowA = (await list()).find(row => row.title === 'Session A')!
  const rowB = (await list()).find(row => row.title === 'Session B')!
  await harness.request('desktop:save-session-summary', rowA.id, 'Existing note')
  await harness.flushConfig()

  let writeStarted!: () => void
  const started = new Promise<void>(resolve => { writeStarted = resolve })
  let finishWrite!: (error: Error) => void
  let settled = false
  const heldWrite = new Promise<void>((_resolve, reject) => {
    finishWrite = error => { if (!settled) { settled = true; reject(error) } }
  })
  harness.holdDesktopConfigWrite(
    config => (config.sessionArchive as { summaries?: Record<string, string> } | undefined)?.summaries?.[rowA.id] === 'Failed manual note',
    () => heldWrite,
    writeStarted,
  )

  let saveA!: Promise<unknown>
  let closeB!: Promise<unknown>
  try {
    saveA = harness.request('desktop:save-session-summary', rowA.id, 'Failed manual note')
    void saveA.catch(() => {})
    await started
    const queuedB = harness.waitForCloseArchiveEnqueue(tabB)
    closeB = harness.request('desktop:close-tab', tabB)
    await queuedB
  } finally {
    finishWrite(new Error('Simulated manual save failure'))
  }

  await assert.rejects(saveA, /Simulated manual save failure/)
  await closeB
  await harness.flushConfig()

  const rows = await list()
  assert.equal(rows.find(row => row.id === rowA.id)?.summary, 'Existing note')
  assert.equal(rows.find(row => row.id === rowB.id)?.status, 'closed')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as {
    sessionArchive: { closed: { id: string }[]; summaries: Record<string, string> }
  }
  assert.ok(saved.sessionArchive.closed.some(row => row.id === rowB.id))
  assert.equal(saved.sessionArchive.summaries[rowA.id], 'Existing note')
  assert.ok(!Object.values(saved.sessionArchive.summaries).includes('Failed manual note'))
}))

test('multiple-document close summary authorizes only the owning window and isolates concurrent previews', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  harness.setCloseSummaryGenerator(async (_signal, _cli, id) => ({ source: 'local', text: `Summary for ${id}` }))

  // Single-document pop-out cannot prepare, cancel, or submit a close summary preview.
  await harness.request('desktop:pop-out-tab', tabA)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:prepare-close-summary', tabA, SOURCE), /Invalid session summary request/)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:cancel-close-summary', SOURCE), /Invalid session summary request/)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:close-tab', tabA, SOURCE), /Invalid session summary preview/)
  await harness.request('desktop:dock-tab', tabA)

  // Switch to multiple-document mode and open both session windows.
  await harness.requestSettings('desktop-settings:update-preferences', { multipleDocuments: true })
  await harness.request('desktop:activate-tab', tabA)
  await harness.request('desktop:activate-tab', tabB)

  await assert.rejects(async () => harness.requestIn(tabB, 'desktop:rename-from-history', tabA), /Invalid session title request/)
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Session A' }))
  assert.equal(await harness.requestIn(tabA, 'desktop:rename-from-history', tabA), null)
  harness.setCloseSummaryGenerator(async (_signal, _cli, id) => ({ source: 'local', text: 'Summary for ' + id }))

  // Cross-window summary preparation is rejected; sibling cancel cannot abort another window's request.
  await assert.rejects(async () => harness.requestIn(tabB, 'desktop:prepare-close-summary', tabA, SOURCE), /Invalid session summary request/)
  const previewA = await harness.requestIn(tabA, 'desktop:prepare-close-summary', tabA, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(previewA.text, `Summary for ${SOURCE}`)
  await harness.requestIn(tabB, 'desktop:cancel-close-summary', SOURCE)

  // Concurrent preparation in window B does not evict window A's ready preview, and closing window B aborts only window B's request.
  let signalB!: AbortSignal
  let startedB!: () => void
  const waitingB = new Promise<void>(resolve => { startedB = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signalB = signal
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Late B' }), { once: true })
    startedB()
  }))
  const pendingB = harness.requestIn(tabB, 'desktop:prepare-close-summary', tabB, FORK)
  await waitingB
  // Sibling window A trying to cancel B's request is a no-op.
  await harness.requestIn(tabA, 'desktop:cancel-close-summary', FORK)
  assert.equal(signalB.aborted, false)
  // Closing window B cancels B's in-flight summary without affecting A's ready preview.
  harness.windowFor(tabB).close()
  assert.equal(await pendingB, null)
  assert.equal(signalB.aborted, true)

  // Confirming A from A's own window destroys A's window and saves A's preview.
  await harness.requestIn(tabA, 'desktop:close-tab', tabA, previewA.token)
  assert.equal(harness.windowFor(tabA)?.destroyed ?? true, true)
  const closedA = (await list()).find(row => row.title === 'Session A')
  assert.equal(closedA?.status, 'closed')
  assert.equal(closedA?.summary, `Summary for ${SOURCE}`)

  // Late cancel from an open document window after completion is a harmless no-op.
  await harness.request('desktop:activate-tab', tabB)
  await harness.requestIn(tabB, 'desktop:cancel-close-summary', FORK)
}))

test('same-tab beforeunload Stay preserves a peer window close summary and committed close aborts peer generation', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Guarded session', lastSessionId: SOURCE, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  await harness.request('desktop:activate-tab', tabId)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows

  let count = 0
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: `Preview ${++count}` }))
  const launcherPreview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  const docPreview = await harness.requestIn(tabId, 'desktop:prepare-close-summary', tabId, FORK) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(launcherPreview.text, 'Preview 1')
  assert.equal(docPreview.text, 'Preview 2')

  // Guarded browser tab vetoes launcher close (Stay); document window's ready preview survives intact.
  await harness.requestIn(tabId, 'desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tabId, launcherPreview.token)
  assert.equal((await list())[0]?.status, 'running')

  // Start a fresh in-flight summary in launcher, then confirm the surviving document preview.
  let launcherSignal!: AbortSignal
  let launcherStarted!: () => void
  const waitingLauncher = new Promise<void>(resolve => { launcherStarted = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    launcherSignal = signal
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Aborted launcher preview' }), { once: true })
    launcherStarted()
  }))
  const pendingLauncher = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  await waitingLauncher

  await harness.requestIn(tabId, 'desktop:close-tab', tabId, docPreview.token)
  assert.equal(await pendingLauncher, null)
  assert.equal(launcherSignal.aborted, true, 'committed close aborts peer window summary generation')
  const [closed] = await list()
  assert.equal(closed?.status, 'closed')
  assert.equal(closed?.summary, 'Preview 2', 'surviving document preview was persisted after peer Stay')
}))

test('mainWindow reload cancels its close summary and destroyed document summary write failure alerts launcher', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Notice session', lastSessionId: SOURCE, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  await harness.request('desktop:activate-tab', tabId)

  const startPendingInMain = async (reqId: string) => {
    let signal!: AbortSignal
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    harness.setCloseSummaryGenerator(s => new Promise(resolve => {
      signal = s
      s.addEventListener('abort', () => resolve({ source: 'local', text: 'Aborted' }), { once: true })
      started()
    }))
    const pending = harness.request('desktop:prepare-close-summary', tabId, reqId)
    await ready
    return { pending, signal }
  }

  const nav = await startPendingInMain(SOURCE)
  harness.windowFor().webContents.emit('did-navigate')
  assert.equal(await nav.pending, null)
  assert.equal(nav.signal.aborted, true, 'mainWindow did-navigate aborts its pending close summary')

  const gone = await startPendingInMain(FORK)
  harness.windowFor().webContents.emit('render-process-gone', {}, { reason: 'clean-exit' })
  assert.equal(await gone.pending, null)
  assert.equal(gone.signal.aborted, true, 'mainWindow render-process-gone aborts its pending close summary')

  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Unwritable note' }))
  const preview = await harness.requestIn(tabId, 'desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  const docWindow = harness.windowFor(tabId)
  harness.blockCloseSummaryConfigWrites()
  await assert.rejects(harness.requestIn(tabId, 'desktop:close-tab', tabId, preview.token), /summary could not be saved/)
  assert.equal(docWindow.destroyed, true)
  assert.ok(
    harness.windowFor().messages.some(
      message => message.channel === 'desktop:tool-window-notice'
        && message.payload === 'The session closed, but its summary could not be saved.',
    ),
    'destroyed session window surfaces summary write failure directly to the launcher alert channel',
  )
}))

type Preview = import('./session-close-summary.js').CloseSummaryPreview
const SESSIONS = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }

/** A WSL workspace whose worker answers `session-summary` with `reply`. Nothing here runs wsl.exe. */
function wslSummaries(h: Harness, reply: (request: import('./wsl-protocol.js').WslRequest, root?: string) => unknown) {
  const profile = configureWsl(h, false)
  h.createTestWindow()
  const state = { connected: true, opens: 0, requests: [] as { request: unknown; root: string | undefined }[] }
  h.stubWsl((_id, raw, root) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'session-name') return { value: null, stamp: 10, ageMs: 10, idle: null }
    if (request.op !== 'session-summary' && request.op !== 'session-model') return undefined
    state.requests.push({ request, root })
    return reply(request, root)
  }, path => path, () => state.connected, { opened: () => { state.opens++ } })
  const rows = async () => (await h.request('desktop:list-desktop-sessions', SESSIONS) as DesktopSessionsPage).rows
  const prepare = (tabId: string, key: string) => h.request('desktop:prepare-close-summary', tabId, key) as Promise<Preview | null>
  return { profile, state, rows, prepare }
}

for (const cli of ['copilot', 'claude', 'codex', 'antigravity'] as const) {
  test('a WSL ' + cli + ' close summary is read by the live Linux worker and saved on a confirmed close', async () => fixture(async h => {
    const { profile, state, rows, prepare } = wslSummaries(h, () => 'Fix login redirects · Latest reply — Redirects now keep the query.')
    const tabId = await h.createWslCli(profile.id, cli)
    const tab = (await h.request('desktop:get-state') as DesktopState).tabs.find(item => item.id === tabId)!
    const preview = await prepare(tabId, SOURCE)
    assert.deepEqual({ text: preview?.text, source: preview?.source },
      { text: 'Fix login redirects · Latest reply — Redirects now keep the query.', source: 'local' })
    const sent = state.requests[0]!.request as { source: { launchId: string } }
    assert.ok(sent.source.launchId)
    assert.deepEqual(state.requests, [{ root: undefined, request: { op: 'session-summary', project: profile.wsl!.root,
      source: { cli, id: tab.lastSessionId, launchId: sent.source.launchId } } }])
    assert.equal(state.opens, 0, 'closing never opens a Linux connection')
    assert.equal((await rows())[0]?.summary, '')
    await h.request('desktop:close-tab', tabId, preview!.token)
    const [closed] = await rows()
    assert.deepEqual({ status: closed?.status, summary: closed?.summary }, { status: 'closed', summary: preview!.text })
  }))

  test('closing a WSL ' + cli + ' tab before its preview returns keeps the existing note', async () => fixture(async h => {
    const linux = titleGate<string>()
    const { profile, state, rows, prepare } = wslSummaries(h, () => linux.promise)
    const tabId = await h.createWslCli(profile.id, cli)
    await h.request('desktop:save-session-summary', (await rows())[0]!.id, 'Keep this note')
    const pending = prepare(tabId, SOURCE)
    try {
      await waitFor(() => state.requests.length, count => count === 1, 'the Linux summary request')
      // No preview token. Both the close and the preview IPC must settle while Linux is still busy.
      const result = Promise.all([h.request('desktop:close-tab', tabId), pending])
      const timeout = new Promise<never>((_, reject) => setTimeout(reject, 8_000, Error('Close waited for Linux')).unref())
      const [, preview] = await Promise.race([result, timeout])
      assert.equal(preview, null)
    } finally { linux.resolve('Late answer') }
    assert.deepEqual((await rows()).map(row => [row.status, row.summary]), [['closed', 'Keep this note']])
  }))
}

function enableHistoryModel(profile: ReturnType<typeof configureWsl>) {
  return profile.wslHistoryModel = {
    location: wslKey(profile.wsl!), auth: 'gh-cli', login: 'tester', host: 'github.com', model: 'auto', title: true, summary: true,
  }
}

for (const cli of ['copilot', 'claude', 'codex', 'antigravity'] as const) {
  test('a WSL ' + cli + ' model upgrade keeps both preview tokens and the correct conversation', async () => fixture(async h => {
    const { profile, state, rows, prepare } = wslSummaries(h, request => request.op === 'session-summary'
      ? 'Local result' : { text: 'Model preview' })
    const selection = enableHistoryModel(profile)
    const tree = cli === 'claude' ? { path: '/home/u/repo.worktrees/example', name: 'example', branch: 'example' } : undefined
    const tabId = await h.createWslCli(profile.id, cli, undefined, tree)
    const current = (await h.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)!
    assert.equal(current.wslHistory?.summary, true)
    const local = (await prepare(tabId, SOURCE))!
    assert.equal(local.historyModel, 'pending')
    assert.equal(local.text, 'Local result')
    const refine = (key: string, token: string) => h.request<Preview | null>('desktop:refine-close-summary', tabId, key, token)
    assert.equal(await refine(FORK, local.token), null)
    assert.equal(await refine(SOURCE, FORK), null)
    assert.equal(state.requests.length, 1)
    const model = (await refine(SOURCE, local.token))!
    assert.equal(await refine(SOURCE, local.token), null, 'the same local result authorizes only one model call')
    assert.equal(model.source, 'model')
    assert.equal(model.text, 'Model preview')
    assert.notEqual(model.token, local.token)
    assert.equal(state.opens, 0)
    assert.equal(state.requests.length, 2)
    const second = state.requests[1]!
    assert.equal(second.root, tree?.path)
    const sent = second.request as Extract<import('./wsl-protocol.js').WslRequest, { op: 'session-model' }>
    assert.equal(sent.op, 'session-model')
    assert.equal(sent.action, 'summary')
    assert.equal(sent.project, profile.wsl!.root)
    assert.deepEqual(sent.selection, selection)
    assert.deepEqual(sent.source, (state.requests[0]!.request as typeof sent).source)
    // Confirm can race a response that main has already returned, but React has not rendered.
    const shown = cli === 'claude' || cli === 'copilot' ? local : model
    await h.request('desktop:close-tab', tabId, shown.token)
    assert.equal((await rows())[0]?.summary, shown.text)
  }))
}

test('WSL model failures and /exit preserve the local preview, while cancel drops a late reply', async () => fixture(async h => {
  let result: unknown = { reason: 'account', stderr: 'not a public diagnostic' }
  const { profile, state, prepare, rows } = wslSummaries(h, request => request.op === 'session-summary' ? 'Local preview' : result)
  enableHistoryModel(profile)
  const tabId = await h.createWslCli(profile.id, 'claude')
  const refine = (token: string) => h.request<Preview | null>('desktop:refine-close-summary', tabId, SOURCE, token)
  const local = (await prepare(tabId, SOURCE))!
  assert.deepEqual(await refine(local.token), { ...local, historyModel: 'account' })
  result = { reason: 'raw native error' }
  const invalid = (await prepare(tabId, SOURCE))!
  assert.deepEqual(await refine(invalid.token), { ...invalid, historyModel: 'unavailable' })
  const pending = titleGate<object>()
  result = pending.promise
  const old = (await prepare(tabId, SOURCE))!
  const late = refine(old.token)
  await waitFor(() => state.requests.length, value => value === 6, 'Linux model request')
  await h.request('desktop:cancel-close-summary', SOURCE)
  const next = (await prepare(tabId, SOURCE))!
  pending.resolve({ text: 'Old model reply' })
  assert.equal(await late, null)
  const exit = titleGate<object>()
  result = exit.promise
  const inFlight = refine(next.token)
  await waitFor(() => state.requests.length, value => value === 8, 'Linux model request')
  h.spawns.at(-1)!.emitExit()
  exit.resolve({ text: 'Late reply' })
  assert.equal((await inFlight)?.text, next.text)
  await h.request('desktop:close-tab', tabId, next.token)
  assert.equal((await rows())[0]?.summary, next.text)
}))

test('WSL workspace settings validate the account and keep a failed opt-in inactive throughout a write', async () => fixture(async h => {
  const { profile, prepare } = wslSummaries(h, () => 'Offline preview')
  const tabId = await h.createWslCli(profile.id, 'claude')
  const selection = enableHistoryModel(profile)
  delete profile.wslHistoryModel
  const save = (value: unknown) => h.requestSettings('desktop-settings:update-workspace-profile', profile.id, profile.name,
    profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined, undefined, undefined, {}, undefined, undefined, value)
  await assert.rejects(save({ ...selection, location: selection.location + '-other' }), /Check the WSL workspace/)
  await assert.rejects(save({ ...selection, login: '' }), /Check the WSL workspace/)
  await h.flushConfig()
  const gate = titleGate<void>()
  const started = titleGate<void>()
  h.holdDesktopConfigWrite(config => !!config.profiles.find(item => item.id === profile.id)?.wslHistoryModel,
    async () => { await gate.promise; throw new Error('No space') }, () => started.resolve())
  const failed = assert.rejects(save(selection))
  await started.promise
  try {
    assert.equal((await prepare(tabId, SOURCE))?.historyModel, undefined)
  } finally { gate.resolve() }
  await failed
  assert.equal(profile.wslHistoryModel, undefined)
  await save(selection)
  assert.equal((await prepare(tabId, SOURCE))?.historyModel, 'pending')
  await save(null)
  assert.equal((await prepare(tabId, SOURCE))?.historyModel, undefined)
}))

test('Linux Copilot is never asked after opt-out or when disabled, even for another CLI', async () => fixture(async h => {
  const { profile, state, prepare } = wslSummaries(h, () => 'Offline preview')
  enableHistoryModel(profile)
  const tabId = await h.createWslCli(profile.id, 'codex')
  const local = (await prepare(tabId, SOURCE))!
  delete profile.wslHistoryModel
  const old = await h.request<Preview>('desktop:refine-close-summary', tabId, SOURCE, local.token)
  assert.equal(old.historyModel, 'changed')
  const selection = enableHistoryModel(profile)
  profile.wslHistoryModel = { ...selection, summary: false }
  assert.equal((await prepare(tabId, SOURCE))!.historyModel, undefined)
  enableHistoryModel(profile)
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['copilot'] })
  assert.equal((await prepare(tabId, SOURCE))!.historyModel, undefined)
  assert.equal(state.requests.length, 3, 'only the three offline reads')
  await h.request('desktop:close-tab', tabId)
}))

test('a manual WSL wand prefers a valid Linux model name and keeps the local title on invalid or obsolete results', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const selection = enableHistoryModel(profile)
  let reply: unknown = { text: 'Model name' }
  let count = 0
  h.stubWsl((_id, request) => {
    if (request.op === 'session-title') return 'Local choice'
    if (request.op === 'session-model') { count++; return reply }
  }, path => path)
  const tabId = await h.createWslCli(profile.id, 'claude')
  const title = async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)!.title
  const rename = () => h.request('desktop:rename-from-history', tabId)
  assert.deepEqual(await rename(), { source: 'model' })
  assert.equal(await title(), 'Model name')
  reply = { text: 'Too many words here' }
  assert.deepEqual(await rename(), { source: 'local', reason: 'unavailable' })
  assert.equal(await title(), 'Local choice')
  const late = titleGate<object>()
  reply = late.promise
  const naming = rename()
  await waitFor(() => count, value => value === 3, 'Linux model request')
  profile.wslHistoryModel = { ...selection, model: 'other' }
  late.resolve({ text: 'Stale reply' })
  assert.deepEqual(await naming, { source: 'local', reason: 'changed' })
  assert.equal(await title(), 'Local choice')
  profile.wslHistoryModel = { ...selection, title: false }
  assert.equal(await rename(), null)
  assert.equal(count, 3)
}))

test('a WSL close summary keeps a note the person saved after the preview, and survives a CLI that exits first', async () => fixture(async h => {
  const { profile, rows, prepare } = wslSummaries(h, () => 'Linux summary')
  const edited = await h.createWslCopilot(profile.id)
  const first = (await prepare(edited, SOURCE))!
  await h.request('desktop:save-session-summary', (await rows()).find(row => row.status === 'running')!.id, 'Typed by the person')
  await h.request('desktop:close-tab', edited, first.token)
  assert.deepEqual((await rows()).map(row => [row.status, row.summary]), [['closed', 'Typed by the person']])

  const exited = await h.createWslCli(profile.id, 'codex')
  const second = (await prepare(exited, FORK))!
  assert.equal(second.text, 'Linux summary')
  h.spawns.at(-1)!.emitExit()
  await h.request('desktop:close-tab', exited, second.token)
  const closed = (await rows()).find(row => row.cli === 'codex')
  assert.deepEqual({ status: closed?.status, summary: closed?.summary }, { status: 'closed', summary: 'Linux summary' })
}))

test('a fresh WSL Codex close summary ends with the dialog while Linux is still looking for its conversation', async t => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  let summaries = 0
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'launch') return { program: '/bin/codex', args: [], sessionId: null, version: '1.0.129', warning: null }
    if (request.op === 'session-summary') summaries++
    return undefined
  }, path => path)
  h.startableWsl(true)
  const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'codex' })).tabs[0]!
  assert.equal(tab.lastSessionId, null)
  // Linux does not answer which conversation this launch started until the end of the test.
  const lookup = titleGate<void>()
  h.holdDiscovery(tab.id, lookup.promise)
  const prepare = (key: string) => h.request('desktop:prepare-close-summary', tab.id, key) as Promise<Preview | null>
  const outcome = (work: Promise<Preview | null>) => Promise.race([work, new Promise<'still waiting'>(done => setTimeout(done, 2_000, 'still waiting'))])
  try {
    const cancelled = prepare(SOURCE)
    await new Promise(done => setTimeout(done, 50))
    await h.request('desktop:cancel-close-summary', SOURCE)
    assert.equal(await outcome(cancelled), null, 'Cancel ends the request')
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const mockedTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => realTimeout(ms === 30_000 ? 50 : ms))
    try { assert.equal(await outcome(prepare(FORK)), null, 'the 30 second limit ends the request') } finally { mockedTimeout.mock.restore() }
    assert.equal(summaries, 0)
  } finally { lookup.resolve() }
  await h.request('desktop:close-tab', tab.id)
}))

test('a WSL close summary in a linked worktree uses that worktree\'s own connection', async () => fixture(async h => {
  const { profile, state, prepare, rows } = wslSummaries(h, () => 'Worktree summary')
  const worktree = { path: '/home/u/repo.worktrees/task', name: 'task', branch: 'task' }
  const tabId = await h.createWslCli(profile.id, 'claude', undefined, worktree)
  const preview = (await prepare(tabId, SOURCE))!
  assert.equal(state.requests[0]!.root, worktree.path)
  assert.equal((state.requests[0]!.request as { project: string }).project, profile.wsl!.root)
  h.invalidateWslWorktree(tabId)
  assert.equal(await prepare(tabId, FORK), null, 'a tab whose worktree is no longer verified has nothing to save to')
  await h.request('desktop:close-tab', tabId, preview.token)
  assert.notEqual((await rows())[0]?.summary, 'Worktree summary')
}))

test('a WSL close summary needs a live connection, a running CLI and an answer Desktop can store', async t => fixture(async h => {
  let reply: unknown = 'Linux summary'
  let during = () => {}
  const { profile, state, prepare, rows } = wslSummaries(h, () => { during(); return reply })
  const tabId = await h.createWslCopilot(profile.id)
  const none = async (key: string, message: string) => {
    const before = state.requests.length
    assert.equal(await prepare(tabId, key), null, message)
    return state.requests.length - before
  }

  state.connected = false
  assert.equal(await none(SOURCE, 'a disconnected worker gives no summary'), 0)
  assert.equal(state.opens, 0, 'and is not reconnected')
  state.connected = true

  for (const bad of ['x'.repeat(281), '', ' \n ', null, 7, { text: 'Linux summary' }]) {
    reply = bad
    assert.equal(await none(FORK, 'rejects ' + JSON.stringify(bad)), 1)
  }
  reply = 'Linux summary'

  // The worker lost its connection while it was reading.
  during = () => { state.connected = false }
  assert.equal(await none(SOURCE, 'an answer from a connection that ended is not used'), 1)
  state.connected = true

  // The conversation changed while Linux was reading the earlier one.
  const original = (await h.request('desktop:get-state') as DesktopState).tabs[0]!.lastSessionId!
  during = () => h.updateSessionId(tabId, CODEX_FORK)
  assert.equal(await none(FORK, 'a summary of an earlier conversation is not shown'), 1)
  h.updateSessionId(tabId, original)
  during = () => {}

  // A request that never settles ends with Cancel, and with the 30 second limit.
  reply = new Promise(() => {})
  const asked = state.requests.length
  const cancelled = prepare(tabId, SOURCE)
  await waitFor(async () => state.requests.length, count => count === asked + 1, 'the pending Linux read')
  await h.request('desktop:cancel-close-summary', SOURCE)
  assert.equal(await cancelled, null)
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  const mockedTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => realTimeout(ms === 30_000 ? 50 : ms))
  try { assert.equal(await prepare(tabId, FORK), null) } finally { mockedTimeout.mock.restore() }

  // None of that cost the session its summary.
  reply = 'Linux summary'
  const preview = (await prepare(tabId, SOURCE))!
  // A token for an earlier conversation saves nothing.
  h.updateSessionId(tabId, CODEX_FORK)
  await h.request('desktop:close-tab', tabId, preview.token)
  assert.deepEqual((await rows()).map(row => row.summary), [''])

  // The CLI has already exited: there is no live launch to verify in Linux.
  const stopped = await h.createWslCli(profile.id, 'antigravity')
  h.spawns.at(-1)!.emitExit()
  const before = state.requests.length
  assert.equal(await prepare(stopped, FORK), null)
  assert.equal(state.requests.length, before)
}))
