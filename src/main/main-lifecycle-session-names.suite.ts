import assert from 'node:assert/strict'
import {
  mkdir,
  rename,
  utimes,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import type { DesktopSessionsPage } from './desktop-session-catalog.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  passTime,
  pause,
  SOURCE,
  titleGate,
  waitFor,
  writeSessionName,
} from './main-lifecycle.helpers.suite.js'

/** A file saved now by the clock that the app sees, which `passTime` may have moved. */
const writeAtTestTime = async (file: string, text: string): Promise<void> => { await writeFile(file, text); await utimes(file, new Date(), new Date()) }

test('history rename respects manual edits, automatic adoption, duplicates and the close preview', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const title = async () => (await h.request('desktop:get-state')).tabs[0]!.title
  const rename = () => h.request<string | null>('desktop:rename-from-history', tab.id)
  const manual = (name: string) => h.request('desktop:rename-tab', tab.id, name)
  let calls = 0
  async function start() {
    const started = titleGate<AbortSignal>()
    const reply = titleGate<string>()
    h.setCloseSummaryGenerator(async signal => {
      calls++
      started.resolve(signal)
      return { text: await reply.promise, source: 'model' }
    })
    const result = rename()
    const signal = await started.promise
    return { result, signal, finish: () => reply.resolve('Fix Login Redirects') }
  }
  const first = await start()
  assert.equal(await rename(), null)
  assert.equal(calls, 1)
  await writeSessionName(directory, tab.lastSessionId!, 'Automatic name')
  await h.refreshNames()
  assert.equal(await title(), 'Automatic name')
  h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Separate preview' }))
  const preview = await h.request<{ token: string }>('desktop:prepare-close-summary', tab.id, SOURCE)
  first.finish()
  assert.equal(await first.result, null)
  assert.equal(await title(), 'Fix Login Redirects')
  for (const edits of [['Fix Login Redirects'], ['New title', 'Fix Login Redirects']]) {
    const pending = await start()
    for (const edit of edits) await manual(edit)
    assert.ok(pending.signal.aborted)
    assert.equal(await pending.result, null)
    pending.finish()
  }
  const late = await start()
  await h.request('desktop:close-tab', tab.id, preview.token)
  assert.ok(late.signal.aborted)
  late.finish()
  assert.equal(await late.result, null)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const page = await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)
  assert.equal(page.rows[0]?.summary, 'Separate preview')
}))

test('history rename yields to typed and confirmed Copilot renames but allows a pre-existing name', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const file = join(directory, 'session-state', tab.lastSessionId!, 'workspace.yaml')
  // Multiple saves can share one filesystem timestamp on Windows.
  const stamp = new Date(Date.now() + 1000)
  const confirm = async (title: string) => {
    await writeFile(file, 'name: ' + title + '\nuser_named: true\n')
    await utimes(file, stamp, stamp)
    await h.refreshNames()
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, title)
  }
  const start = async () => {
    const started = titleGate<AbortSignal>()
    const reply = titleGate<string>()
    h.setCloseSummaryGenerator(async signal => {
      started.resolve(signal)
      return { text: await reply.promise, source: 'model' }
    })
    const result = h.request('desktop:rename-from-history', tab.id)
    return { result, signal: await started.promise, finish: () => reply.resolve('Generated title') }
  }
  await writeSessionName(directory, tab.lastSessionId!, 'Automatic name')
  await h.refreshNames()
  const typed = await start()
  await h.request('desktop:write-tab', tab.id, '/rename My new title')
  await h.request('desktop:write-tab', tab.id, '\r')
  assert.ok(typed.signal.aborted)
  await confirm('My new title')
  typed.finish()
  await typed.result
  const edited = await start()
  const keys = ['/rename Manual name', '\x1b[D', '\x1b[C', '\r']
  for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
  assert.ok(edited.signal.aborted)
  edited.finish()
  assert.equal(await edited.result, null)
  // Copilot only confirms the edited command after the stale result arrived.
  await confirm('Manual name')
  const observed = await start()
  await confirm('Another manual title')
  assert.ok(observed.signal.aborted)
  observed.finish()
  await observed.result
  assert.deepEqual(h.spawns[0]!.written, ['/rename My new title', '\r', ...keys])
  const next = await start()
  await h.refreshNames()
  assert.ok(!next.signal.aborted)
  next.finish()
  assert.equal(await next.result, null)
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Generated title')
}))

test('history rename waiting for an idle prompt yields to a newer Copilot command or confirmation', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const file = join(directory, 'session-state', tab.lastSessionId!, 'workspace.yaml')
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  const spawn = h.spawns[0]!
  spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
  await writeSessionName(directory, tab.lastSessionId!, 'Original')
  await h.refreshNames()
  h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Payroll task' }))
  for (const typed of [true, false]) {
    const name = typed ? 'Newer name' : 'Other manual name'
    await h.request('desktop:write-tab', tab.id, typed ? '/rename ' + name : 'draft')
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    assert.equal((await current()).title, 'Payroll task')
    await h.request('desktop:write-tab', tab.id, typed ? '\r' : '\x03')
    if (typed) assert.equal((await current()).renamePending, undefined)
    await writeFile(file, 'name: ' + name + '\nuser_named: true\n')
    await h.refreshNames()
    assert.equal((await current()).title, name)
    assert.equal((await current()).renamePending, undefined)
  }
  await h.request('desktop:close-tab', tab.id)
  assert.deepEqual(spawn.written, ['/rename Newer name', '\r', 'draft', '\x03'])
}))

for (const sent of [false, true]) {
  test('history rename cannot follow a conversation switch ' + (sent ? 'on retry' : 'before first delivery'), async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const first = tab.lastSessionId!
    const current = async () => (await h.request('desktop:get-state')).tabs[0]!
    const spawn = h.spawns[0]!
    const lock = (id: string) => join(directory, 'session-state', id, 'inuse.11.lock')
    for (const id of [first, FORK]) {
      await writeSessionName(directory, id, id === first ? 'Original' : 'Other conversation')
      await writeFile(join(dirname(lock(id)), 'events.jsonl'), JSON.stringify({
        type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString() },
      }) + '\n')
    }
    await writeFile(lock(first), '')
    h.configureBinding(tab.id, 10, [10, 11])
    await h.refreshRecords(tab.id)
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Payroll task' }))
    await h.request('desktop:write-tab', tab.id, 'draft')
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    assert.equal((await current()).title, 'Payroll task')
    const saved = profile.tabs?.find(candidate => candidate.lastSessionId === first)
    assert.equal(saved?.title, 'Payroll task')
    assert.equal(saved?.renamePending, undefined)
    await h.request('desktop:write-tab', tab.id, '\x03')
    if (sent) {
      await passTime(2_200)
      await h.refreshNames()
      await waitFor(() => spawn.written, keys => keys.at(-1) === '\r', 'delivery to the original chat')
      assert.deepEqual(spawn.written.slice(-2), ['/rename Payroll task', '\r'])
    }
    // No native confirmation yet. Neither a retry nor a close may send this command to B.
    await h.request('desktop:write-tab', tab.id, '/resume')
    await h.request('desktop:write-tab', tab.id, '\r')
    await rename(lock(first), lock(FORK))
    const binding = await h.bindingReader(tab.id).read(first, undefined, true)
    assert.equal(binding.kind === 'bound' && binding.sessionId, FORK)
    await h.refreshRecords(tab.id)
    assert.equal((await current()).lastSessionId, FORK)
    await passTime(2_200)
    await h.refreshNames()
    assert.equal((await current()).title, 'Other conversation')
    assert.equal((await current()).renamePending, undefined)
    await h.request('desktop:close-tab', tab.id)
    assert.deepEqual(spawn.written.slice(-2), ['/resume', '\r'])
    assert.equal(spawn.written.filter(key => key === '/rename Payroll task').length, sent ? 1 : 0)
  }))
}

for (const { confirmedFirst, original, closing } of [
  { confirmedFirst: true, original: 'Initial', closing: false },
  { confirmedFirst: false, original: 'Initial', closing: false },
  { confirmedFirst: false, original: 'Repair login', closing: false },
  { confirmedFirst: false, original: 'Repair login', closing: true },
]) {
  const when = confirmedFirst ? 'before' : 'after'
  test(`history rename survives acknowledgement ${when} click from ${original}, closing=${closing}`, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    const file = join(directory, 'session-state', tab.lastSessionId!, 'workspace.yaml')
    const confirmEarlier = async () => {
      await writeFile(file, 'name: Earlier title\nuser_named: true\n')
      await h.refreshNames()
    }
    await writeSessionName(directory, tab.lastSessionId!, original)
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    await h.request('desktop:rename-tab', tab.id, 'Earlier  title')
    await waitFor(() => spawn.written, keys => keys.at(-1) === '\r', 'earlier rename submitted')
    assert.deepEqual(spawn.written, ['/rename Earlier title', '\r'])
    if (confirmedFirst) await confirmEarlier()
    await h.request('desktop:write-tab', tab.id, 'draft')
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    await h.refreshNames()
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.renamePending, true)
    if (closing) {
      // The on-disk name still matches, but the first command can overwrite it.
      const close = h.request('desktop:close-tab', tab.id)
      await waitFor(() => spawn.written, keys => keys.includes('/rename Repair login'), 'corrective rename at close')
      await confirmEarlier()
      await waitFor(() => spawn.written, keys => keys.at(-1) === '\r', 'corrective Enter')
      await writeSessionName(directory, tab.lastSessionId!, 'Repair login')
      await close
      assert.deepEqual(spawn.written.slice(-2), ['/rename Repair login', '\r'])
      return
    }
    if (!confirmedFirst) await confirmEarlier()
    await h.refreshNames()
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
    await h.request('desktop:write-tab', tab.id, '\x03')
    await passTime(2_200)
    await h.refreshNames()
    await waitFor(() => spawn.written, keys => keys.at(-1) === '\r', 'newer rename submitted')
    assert.deepEqual(spawn.written.slice(-2), ['/rename Repair login', '\r'])
  }))
}

for (const moved of [false, true]) for (const during of [true, false]) {
  test('history rename survives confirmation of a typed command ' + (moved ? 'with caret movement ' : '') + (during ? 'during generation' : 'after generation'), async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    const id = tab.lastSessionId!
    await writeSessionName(directory, id, 'Initial')
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    const keys = ['/rename Earlier title', ...(moved ? ['\x1b[D', '\x1b[C'] : []), '\r']
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    const started = titleGate<AbortSignal>()
    const reply = titleGate<string>()
    h.setCloseSummaryGenerator(async signal => {
      started.resolve(signal)
      return { source: 'local', text: await reply.promise }
    })
    const click = h.request('desktop:rename-from-history', tab.id)
    const signal = await started.promise
    const confirm = async () => {
      await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), 'name: Earlier title\nuser_named: true\n')
      await h.refreshNames()
      await h.refreshNames()
    }
    if (during) await confirm()
    assert.ok(!signal.aborted)
    reply.resolve('Repair login')
    assert.equal(await click, null)
    if (!during) await confirm()
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
    await passTime(2_200)
    await h.refreshNames()
    await waitFor(() => spawn.written, writes => writes.length >= keys.length + 2, 'new name submitted')
    assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
  }))
}

for (const during of [true, false]) {
  const timing = during ? 'across generation' : 'after generation'
  test('history rename survives repeated name confirmations ' + timing, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    const id = tab.lastSessionId!
    await writeSessionName(directory, id, 'Initial')
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    const names = ['Alpha', 'Beta', 'Alpha']
    const keys = names.flatMap(name => ['/rename ' + name, '\r'])
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    const file = join(directory, 'session-state', id, 'workspace.yaml')
    let stamp = Date.now()
    const confirm = async (name: string) => {
      await writeFile(file, 'name: ' + name + '\nuser_named: true\n')
      const modified = new Date(stamp += 1000)
      await utimes(file, modified, modified)
    }
    h.setCloseSummaryGenerator(async () => {
      if (during) await confirm('Alpha')
      return { source: 'local', text: 'Repair login' }
    })
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    for (const name of during ? names.slice(1) : names) {
      await confirm(name)
      await h.refreshNames()
      assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
    }
    await passTime(2_200)
    await h.refreshNames()
    await waitFor(() => spawn.written, writes => writes.length >= keys.length + 2, 'new name submitted')
    assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
  }))
}

for (const timing of ['first read', 'metadata before Enter', 'metadata after Enter']) {
  test('history rename ignores the saved baseline on ' + timing, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    const id = tab.lastSessionId!
    const root = join(directory, 'session-state', id)
    await mkdir(root, { recursive: true })
    const save = async (name: string, count: number, modified: number) => {
      const file = join(root, 'workspace.yaml')
      await writeFile(file, 'name: ' + name + '\nuser_named: true\nsummary_count: ' + count + '\n')
      await utimes(file, new Date(modified), new Date(modified))
    }
    await save('Alpha', 0, Date.now() - 30_000)
    if (timing !== 'first read') await h.refreshNames()
    if (timing === 'metadata before Enter') await save('Alpha', 1, Date.now() - 15_000)
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    const keys = ['/rename Beta', '\r', '/rename Alpha', '\r']
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    if (timing === 'metadata after Enter') {
      await save('Alpha', 1, Date.now() + 500)
      assert.match(await h.request<string | null>('desktop:rename-from-history', tab.id) ?? '', /try again/i)
      await save('Beta', 1, Date.now() + 750)
      await h.refreshNames()
      await save('Alpha', 1, Date.now() + 1000)
      await h.refreshNames()
      await passTime(2_200)
    }
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    const stamp = Date.now() + 1000
    const remaining = timing === 'metadata after Enter' ? [] : ['Beta', 'Alpha']
    for (const [index, name] of remaining.entries()) {
      await save(name, 1, stamp + index * 1000)
      await h.refreshNames()
      const current = (await h.request('desktop:get-state')).tabs[0]!
      assert.equal(current.title, 'Repair login')
      assert.equal(current.renamePending, true)
    }
    await passTime(2_200)
    await h.refreshNames()
    await waitFor(() => spawn.written, writes => writes.length >= keys.length + 2, 'new name submitted')
    assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
  }))
}

test('history rename survives panel dismissal after a submitted command', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const spawn = h.spawns[0]!
  const id = tab.lastSessionId!
  await writeSessionName(directory, id, 'Alpha')
  await h.refreshNames()
  spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
  const keys = ['/rename Beta', '\r', '/session', '\r', '\x1b']
  for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
  h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
  assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
  const file = join(directory, 'session-state', id, 'workspace.yaml')
  await writeFile(file, 'name: Beta\nuser_named: true\n')
  await h.refreshNames()
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
  await passTime(2_200)
  await h.refreshNames()
  await waitFor(() => spawn.written, writes => writes.length >= keys.length + 2, 'new name submitted')
  assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
}))

for (const { action, keys, confirmations, firstRead } of [
  { action: 'edited command before the first poll', keys: ['/rename Bea', '\x1b[D', 't', '\r'], confirmations: ['Beta'], firstRead: true },
  { action: 'known then edited commands', keys: ['/rename Beta', '\r', '/rename Gama', '\x1b[D', 'm', '\r'], confirmations: ['Beta', 'Gamma'] },
  { action: 'same-name correction', keys: ['/rename Alpa', '\x1b[D', 'h', '\r'], confirmations: ['Alpha'] },
  { action: 'edit into ordinary text', keys: ['/rename Alpha', '\x1b[H', 'Explain ', '\r'], confirmations: [] },
]) {
  test('history rename waits for uncertain input after ' + action, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    const root = join(directory, 'session-state', tab.lastSessionId!)
    await mkdir(root, { recursive: true })
    const file = join(root, 'workspace.yaml')
    const save = (name: string, count = 0) => writeAtTestTime(file, 'name: ' + name + '\nuser_named: true\nsummary_count: ' + count + '\n')
    await save('Alpha')
    if (!firstRead) await h.refreshNames()
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    if (firstRead) await save('Alpha', 1)
    let calls = 0
    h.setCloseSummaryGenerator(async () => {
      calls++
      return { source: 'local', text: 'Repair login' }
    })
    const click = () => h.request<string | null>('desktop:rename-from-history', tab.id)
    assert.match(await click() ?? '', /try again/i)
    assert.equal(calls, 0)
    for (const name of confirmations) {
      await save(name)
      await h.refreshNames()
    }
    await passTime(2_200)
    await h.request('desktop:write-tab', tab.id, 'draft')
    assert.equal(await click(), null)
    const current = async () => (await h.request('desktop:get-state')).tabs[0]!
    assert.equal((await current()).title, 'Repair login')
    await h.request('desktop:write-tab', tab.id, '\x03')
    await save('Newer name')
    await h.refreshNames()
    assert.equal((await current()).title, 'Newer name')
    assert.equal((await current()).renamePending, undefined)
    await h.request('desktop:close-tab', tab.id)
    assert.deepEqual(spawn.written, [...keys, 'draft', '\x03'])
  }))
}

test('a typed rename supersedes a pending sidebar rename even when the poll sees both names', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const spawn = h.spawns[0]!
  const id = tab.lastSessionId!
  const file = join(directory, 'session-state', id, 'workspace.yaml')
  await writeSessionName(directory, id, 'Initial')
  await h.refreshNames()
  spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:rename-tab', tab.id, 'Alpha')
  await waitFor(() => spawn.written, keys => keys.at(-1) === '\r', 'sidebar rename submitted')
  await writeFile(file, 'name: Alpha\nuser_named: true\n')
  for (const key of ['/rename Beta', '\r']) await h.request('desktop:write-tab', tab.id, key)
  await h.refreshNames()
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.renamePending, undefined)
  await writeFile(file, 'name: Beta\nuser_named: true\n')
  await h.refreshNames()
  await passTime(2_200)
  await h.refreshNames()
  await h.request('desktop:close-tab', tab.id)
  assert.deepEqual(spawn.written, ['/rename Alpha', '\r', '/rename Beta', '\r'])
}))

for (const edited of [true, false]) {
  test('history rename yields to reuse of a skipped name after ' + (edited ? 'an edited command' : 'a file-only change'), async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const current = async () => (await h.request('desktop:get-state')).tabs[0]!
    const spawn = h.spawns[0]!
    const id = tab.lastSessionId!
    const file = join(directory, 'session-state', id, 'workspace.yaml')
    const save = (name: string) => writeAtTestTime(file, 'name: ' + name + '\nuser_named: true\n')
    await writeSessionName(directory, id, 'Initial')
    await h.refreshNames()
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    const first = ['/rename Beta', '\r']
    const second = !edited ? [] : ['/rename Gama', '\x1b[D', 'm', '\r']
    for (const key of first) await h.request('desktop:write-tab', tab.id, key)
    await save('Beta')
    for (const key of second) await h.request('desktop:write-tab', tab.id, key)
    await save('Gamma')
    await h.refreshNames()
    assert.equal((await current()).title, 'Gamma')
    await passTime(2_200)
    await h.request('desktop:write-tab', tab.id, 'draft')
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    assert.equal((await current()).title, 'Repair login')
    await h.request('desktop:write-tab', tab.id, '\x03')
    await save('Beta')
    await h.refreshNames()
    assert.equal((await current()).title, 'Beta')
    assert.equal((await current()).renamePending, undefined)
    await h.request('desktop:close-tab', tab.id)
    assert.deepEqual(spawn.written, [...first, ...second, 'draft', '\x03'])
  }))
}

for (const { action, names, sidebar } of [
  { action: 'first read', names: ['Beta', 'Gamma'], sidebar: false },
  { action: 'repeated target', names: ['Gamma', 'Beta', 'Gamma'], sidebar: false },
  { action: 'file-only change', names: ['Beta'], sidebar: false },
  { action: 'first read', names: ['Beta', 'Gamma'], sidebar: true },
  { action: 'repeated target', names: ['Gamma', 'Beta', 'Gamma'], sidebar: true },
  { action: 'newer native change', names: ['Gamma', 'Beta', 'Gamma'], sidebar: true },
]) {
  test('history rename reconciles missed confirmations on ' + action + ', sidebar=' + sidebar, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const current = async () => (await h.request('desktop:get-state')).tabs[0]!
    const spawn = h.spawns[0]!
    const id = tab.lastSessionId!
    const file = join(directory, 'session-state', id, 'workspace.yaml')
    await writeSessionName(directory, id, 'Initial')
    if (names.length === 3) await h.refreshNames()
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    let stamp = Date.now()
    const save = async (name: string) => {
      await writeFile(file, 'name: ' + name + '\nuser_named: true\n')
      const time = new Date(stamp += 1000)
      await utimes(file, time, time)
    }
    const typed = async (keys: string[]) => {
      for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    }
    for (const name of names) {
      await typed(['/rename ' + name, '\r'])
      await save(name)
    }
    if (names.length === 1) await save('Gamma')
    if (sidebar) await h.request('desktop:rename-tab', tab.id, 'Gamma')
    await h.refreshNames()
    assert.equal((await current()).title, 'Gamma')
    const keys = [...spawn.written]
    if (sidebar) {
      const edit = action === 'newer native change' ? [] : ['/rename Dela', '\x1b[D', 't', '\r']
      if (!edit.length) {
        await passTime(2_200)
        await h.refreshNames()
        assert.equal((await current()).renamePending, undefined)
      }
      await typed(edit)
      await save('Delta')
      await h.refreshNames()
      assert.equal((await current()).renamePending, undefined)
      assert.equal((await current()).title, 'Gamma')
      keys.push(...edit)
    } else {
      h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
      await typed(['draft'])
      const click = () => h.request<string | null>('desktop:rename-from-history', tab.id)
      assert.match(await click() ?? '', /try again/i)
      await passTime(2_200)
      assert.equal(await click(), null)
      assert.equal((await current()).title, 'Repair login')
      await typed(['\x03'])
      await save('Beta')
      await h.refreshNames()
      assert.equal((await current()).title, 'Beta')
      assert.equal((await current()).renamePending, undefined)
      keys.push('draft', '\x03')
    }
    await passTime(2_200)
    await h.refreshNames()
    await h.request('desktop:close-tab', tab.id)
    assert.deepEqual(spawn.written, keys)
  }))
}

for (const scenario of ['return to baseline', 'first metadata update', 'outside reuse']) {
  test('history rename reconciles a single pending name after ' + scenario, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const current = async () => (await h.request('desktop:get-state')).tabs[0]!
    const spawn = h.spawns[0]!
    const root = join(directory, 'session-state', tab.lastSessionId!)
    await mkdir(root, { recursive: true })
    let stamp = Date.now()
    const save = async (name: string, count = 0) => {
      const file = join(root, 'workspace.yaml')
      await writeFile(file, 'name: ' + name + '\nuser_named: true\nsummary_count: ' + count + '\n')
      const date = new Date(stamp += 1000)
      await utimes(file, date, date)
    }
    await save('Alpha')
    if (scenario !== 'first metadata update') await h.refreshNames()
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    const submit = async (name: string) => {
      await h.request('desktop:write-tab', tab.id, '/rename ' + name)
      await h.request('desktop:write-tab', tab.id, '\r')
    }
    if (scenario === 'outside reuse') {
      await submit('Gamma')
      await save('Gamma')
    }
    await submit('Beta')
    const click = () => h.request<string | null>('desktop:rename-from-history', tab.id)
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    if (scenario === 'first metadata update') {
      await save('Alpha', 1)
      assert.match(await click() ?? '', /try again/i)
      await save('Beta')
      await h.refreshNames()
      await passTime(2_200)
      assert.equal(await click(), null)
      await waitFor(() => spawn.written, keys => keys.length >= 4, 'fresh rename')
      assert.deepEqual(spawn.written, ['/rename Beta', '\r', '/rename Repair login', '\r'])
    } else {
      await save('Beta')
      await save(scenario === 'outside reuse' ? 'Gamma' : 'Alpha')
      await h.refreshNames()
      await passTime(2_200)
      await h.refreshNames()
      await h.request('desktop:write-tab', tab.id, 'draft')
      assert.equal(await click(), null)
      assert.equal((await current()).title, 'Repair login')
      await h.request('desktop:write-tab', tab.id, '\x03')
      await save('Beta')
      await h.refreshNames()
      assert.equal((await current()).title, 'Beta')
      assert.equal((await current()).renamePending, undefined)
      await h.request('desktop:close-tab', tab.id)
      assert.ok(!spawn.written.includes('/rename Repair login'))
    }
  }))
}

for (const scenario of ['wide', 'filtered', 'narrow', 'another command', 'immediate close', 'arrows before click', 'arrows after click']) {
  test('history rename syncs after selecting the current session with Enter, ' + scenario, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    await writeSessionName(directory, tab.lastSessionId!, 'Alpha')
    await h.refreshNames()
    const footer = '> \r\n <- open sidebar | / commands\r\n'
    spawn.emitData(footer)
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    const navigation = scenario.startsWith('arrows') ? ['\x1b[B', '\x1b[A'] : scenario === 'filtered' ? ['Al'] : []
    const keys = ['/session', '\r', ...navigation, '\r']
    const write = (key: string) => h.request('desktop:write-tab', tab.id, key)
    await write(keys[0]!)
    await write(keys[1]!)
    spawn.emitData('↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
    const click = () => h.request('desktop:rename-from-history', tab.id)
    if (scenario === 'arrows after click') assert.equal(await click(), null)
    for (const key of navigation) await write(key)
    await write('\r')
    const immediate = scenario === 'immediate close'
    if (scenario === 'wide') await passTime(2_200)
    else if (scenario === 'narrow') {
      spawn.emitData('────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands\r\n')
    } else spawn.emitData(footer)
    if (scenario === 'another command') {
      keys.push('/context', '\r')
      await write('/context')
      await write('\r')
      spawn.emitData(footer)
    }
    if (!immediate && scenario !== 'wide') await passTime(2_200)
    if (scenario !== 'arrows after click') assert.equal(await click(), null)
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
    if (scenario === 'wide') {
      // The old footer is insufficient. Wait for the prompt to return after Enter.
      await h.refreshNames()
      await pause(350)
      assert.deepEqual(spawn.written, keys)
      spawn.emitData(footer)
    }
    await h.refreshNames()
    const closing = immediate ? h.request('desktop:close-tab', tab.id) : undefined
    await waitFor(() => spawn.written, writes => writes.length >= keys.length + 2, 'rename after selection', 5_000)
    await writeSessionName(directory, tab.lastSessionId!, 'Repair login')
    await (closing ?? h.request('desktop:close-tab', tab.id))
    assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
  }))
}

for (const change of ['early wake', 'typing', 'dismissal', 'session switch', 'clock rollback', 'frozen clock']) {
  test('closing immediately after selection handles ' + change, async t => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    await writeSessionName(directory, tab.lastSessionId!, 'Alpha')
    await h.refreshNames()
    const footer = '> \r\n <- open sidebar | / commands\r\n'
    spawn.emitData(footer)
    const write = (key: string) => h.request('desktop:write-tab', tab.id, key)
    await write('/session')
    await write('\r')
    spawn.emitData('↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
    await write('\r')
    spawn.emitData(footer)
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)

    // Control the draft's quiet time and the retry budget independently. A
    // heavily loaded runner must not exhaust the budget between callbacks.
    const draft = h.promptDraft(tab.id)
    let monotonic = 0
    t.mock.method(performance, 'now', () => monotonic)
    let remaining = 20
    const waits: number[] = []
    draft.quiet = () => remaining === 0
    Object.defineProperty(draft, 'remainingQuietMs', { get() {
      if (!remaining) return 0
      waits.push(remaining)
      queueMicrotask(() => {
        monotonic += remaining
        if (change === 'typing') draft.note('x')
        else if (change === 'dismissal') draft.note('\x1b')
        else if (change === 'session switch' && waits.length === 2) h.updateSessionId(tab.id, FORK)
        if (change === 'clock rollback') remaining = 2_000
        else if (change === 'early wake' || change === 'session switch') remaining = [2, 1, 0][waits.length - 1] ?? 0
      })
      return remaining
    } })
    const closing = h.request('desktop:close-tab', tab.id)
    const expected = ['/session', '\r', '\r']
    if (change === 'early wake' || change === 'dismissal') {
      await waitFor(() => spawn.written, writes => writes.length >= 5, 'rename on close')
      expected.push('/rename Repair login', '\r')
      await writeSessionName(directory, tab.lastSessionId!, 'Repair login')
    }
    await closing
    assert.deepEqual(spawn.written, expected)
    assert.equal(waits[0], 20)
    if (change === 'early wake') assert.deepEqual(waits, [20, 2, 1])
    if (change === 'typing' || change === 'dismissal') assert.deepEqual(waits, [20])
    if (change === 'session switch') assert.deepEqual(waits, [20, 2])
    if (change === 'clock rollback') assert.deepEqual(waits, [20, 2_000])
    if (change === 'frozen clock') assert.equal(waits.length, 7, 'six 20 ms waits exhaust the 120 ms budget')
  }))
}

for (const panel of ['/session', '/resume']) {
  test('history rename pauses for ' + panel + ' then resumes after dismissal', async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const tab = (await h.createMain()).tabs[0]!
    const spawn = h.spawns[0]!
    await writeSessionName(directory, tab.lastSessionId!, 'Alpha')
    await h.refreshNames()
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
    h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
    const write = (key: string) => h.request('desktop:write-tab', tab.id, key)
    await write('draft')
    assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
    await write('\x03')
    await write(panel)
    await write('\r')
    await passTime(2_200)
    await h.refreshNames()
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'Repair login')
    assert.deepEqual(spawn.written, ['draft', '\x03', panel, '\r'])
    await write('\x1b')
    await passTime(2_200)
    await h.refreshNames()
    await waitFor(() => spawn.written, keys => keys.length >= 7, 'rename after dismissal')
    assert.deepEqual(spawn.written, ['draft', '\x03', panel, '\r', '\x1b', '/rename Repair login', '\r'])
  }))
}

test('history rename after a recalled prompt finishes exactly once when closed before Enter', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const spawn = h.spawns[0]!
  const id = tab.lastSessionId!
  await writeSessionName(directory, id, 'Initial')
  const folder = join(directory, 'session-state', id)
  await writeFile(join(folder, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString() } }) + '\n')
  await writeFile(join(folder, 'inuse.11.lock'), '')
  h.configureBinding(tab.id, 10, [10, 11])
  await h.refreshRecords(tab.id)
  spawn.emitData('> \r\n <- open sidebar | / commands\r\n')
  const keys = ['\x1b[A', '\r', 'ordinary prompt', '\r']
  for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
  await h.refreshRecords(tab.id)
  await passTime(2_200)
  h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Repair login' }))
  assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
  await h.refreshNames()
  await waitFor(() => spawn.written, writes => writes.length > keys.length, 'rename text')
  assert.deepEqual(spawn.written, [...keys, '/rename Repair login'])
  const closing = h.request('desktop:close-tab', tab.id)
  await waitFor(() => spawn.written, writes => writes.at(-1) === '\r', 'one guarded Enter')
  await writeSessionName(directory, id, 'Repair login')
  await closing
  assert.deepEqual(spawn.written, [...keys, '/rename Repair login', '\r'])
}))

test('history rename requires the terminal owner and ignores late results after a transition', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Before', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  const { id } = await current()
  const action = 'desktop:rename-from-history'
  h.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Popout title' }))
  await h.request('desktop:pop-out-tab', id)
  await assert.rejects(async () => h.request(action, id), /Invalid session title request/)
  await assert.rejects(async () => h.requestIn(id, action, 'tab-99'), /Invalid session title request/)
  assert.equal(await h.requestIn(id, action, id), null)
  assert.equal((await current()).title, 'Popout title')
  for (const transition of ['dock', 'restart', 'switch']) {
    const started = titleGate<AbortSignal>()
    const finish = titleGate<void>()
    h.setCloseSummaryGenerator(async signal => {
      started.resolve(signal)
      await finish.promise
      return { source: 'local', text: 'Should be ignored' }
    })
    const request = transition === 'dock' ? h.requestIn(id, action, id) : h.request(action, id)
    const signal = await started.promise
    if (transition === 'dock') await h.request('desktop:dock-tab', id)
    else if (transition === 'restart') await h.request('desktop:restart-tab', id)
    else h.updateSessionId(id, FORK)
    assert.ok(signal.aborted, transition)
    finish.resolve()
    assert.equal(await request, null)
    assert.equal((await current()).title, 'Popout title')
  }
}))

test('WSL names adopt verified Linux metadata, retain a pending manual name across restart, and require an idle composer', async () => fixture(async h => {
  const profile = configureWsl(h)
  profile.permissionPreset = 'read-only'
  h.createTestWindow()
  let connected = false, idle = false, stamp = 10
  let value = { name: 'Linux automatic', userNamed: false }
  let probes = 0
  const launches: Array<import('./wsl-protocol.js').WslSession> = []
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'launch') {
      launches.push(request.session)
      return { program: '/bin/copilot', args: [request.session.id ? '--resume=' + SOURCE : '--session-id=' + SOURCE],
        sessionId: SOURCE, version: '1.0.105', warning: null }
    }
    if (request.op === 'session-name') {
      probes++
      assert.equal(request.id, SOURCE)
      assert.ok(request.launchId)
      assert.equal(request.project, profile.wsl!.root)
      return { value, stamp, ageMs: 30, idle: request.checkIdle && idle ? 'verified turn' : null }
    }
  }, path => path, () => connected)
  h.startableWsl()
  const tab = (await h.request('desktop:create-tab', 'new', profile.id)).tabs[0]!
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.autoTitle, true)
  assert.equal(launches[0]?.title, null)
  await h.refreshNames()
  assert.equal(probes, 0, 'passive polling cannot start a Linux connection')
  await h.request('desktop:restart-tab', tab.id)
  assert.ok(launches.every(launch => launch.title === null), 'pre-prompt restart cannot pass a placeholder name')
  connected = true
  await h.refreshNames()
  assert.equal((await current()).title, value.name)
  stamp++
  value = { name: 'Linux manual', userNamed: true }
  await h.refreshNames()
  assert.equal((await current()).title, value.name)
  const prompt = h.simulateLinuxPrompt(tab.id, async () => null)
  prompt.screen = 'draft'
  await h.request('desktop:rename-tab', tab.id, 'My name')
  await h.refreshNames()
  prompt.screen = 'empty'
  await h.refreshNames()
  assert.ok(h.spawns.every(spawn => !spawn.written.length), 'no automatic input in a draft or without Linux idle evidence')
  assert.equal(profile.tabs?.[0]?.renamePending, true)
  await h.request('desktop:restart-tab', tab.id)
  assert.equal((await current()).title, 'My name')
  const pty = h.spawns.at(-1)!
  const frame = (text = '') => '\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ ' + text + '\r\n────────\r\nInteractive · Manual Approval · / commands'
  pty.emitData(frame())
  // This restarted read-only process has no prompt relay. An empty Enter still needs a redraw and fresh idle proof.
  await waitFor(current, live => live.screenActivity === 'idle', 'read-only prompt')
  await h.request('desktop:write-tab', tab.id, '\r')
  pty.emitData(frame())
  await passTime(2200)
  await h.refreshNames()
  assert.deepEqual(pty.written, ['\r'])
  idle = true
  const sending = h.refreshNames()
  await waitFor(() => pty.written[1], text => text === '/rename My name', 'verified rename')
  // The footer is still being drawn. Wait for the cursor at the end of this command.
  pty.emitData(frame('/rename My name'))
  await pause(175)
  assert.deepEqual(pty.written, ['\r', '/rename My name'])
  pty.emitData('\x1b[2;18H')
  await sending
  assert.deepEqual(pty.written, ['\r', '/rename My name', '\r'])
  stamp++
  value = { name: 'My name', userNamed: true }
  pty.emitData(frame())
  await h.refreshNames()
  assert.equal((await current()).renamePending, undefined)
  assert.equal(profile.tabs?.[0]?.renamePending, undefined)
  stamp++
  value = { name: 'Later suggestion', userNamed: false }
  await h.refreshNames()
  assert.equal((await current()).title, 'My name')
  // The acknowledged /rename started no turn. A second verified rename can follow its empty redraw.
  idle = false
  await h.request('desktop:rename-tab', tab.id, 'Next')
  await passTime(1650)
  await h.refreshNames()
  assert.deepEqual(pty.written, ['\r', '/rename My name', '\r'])
  idle = true
  const next = h.refreshNames()
  await waitFor(() => pty.written[3], text => text === '/rename Next', 'second verified rename')
  pty.emitData(frame('/rename Next') + '\x1b[2;15H')
  await next
  assert.deepEqual(pty.written.slice(3), ['/rename Next', '\r'])
  assert.equal(h.spawns.flatMap(s => s.written).includes('\x03'), false)
}))

test('WSL names never submit after Linux changes turns and CLI edits supersede pending Desktop sends', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  let check = 0
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'session-name') return { value: null, stamp: 100, ageMs: 0, idle: request.checkIdle ? 'turn' + ++check : null }
  }, path => path)
  const id = await h.createWslCopilot(profile.id)
  const composer = h.simulateLinuxPrompt(id, async () => null)
  const pty = h.spawns.at(-1)!
  await h.request('desktop:rename-tab', id, 'Uncertain')
  await waitFor(() => pty.written.length, count => count > 0, 'rename text')
  composer.screen = 'draft'
  await waitFor(() => check, count => count === 2, 'second proof')
  await h.refreshNames()
  assert.deepEqual(pty.written, ['/rename Uncertain'])
  await h.request('desktop:write-tab', id, '\x03')
  await h.request('desktop:write-tab', id, '/rename CLI wins')
  await h.request('desktop:write-tab', id, '\r')
  assert.equal((await h.request('desktop:get-state')).tabs[0]?.renamePending, undefined)
  await h.request('desktop:close-tab', id)
  assert.deepEqual(pty.written, ['/rename Uncertain', '\x03', '/rename CLI wins', '\r'])
}))

test('history rename verifies WSL results and defers to an intervening manual Linux name', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  let reply = 'Too many words here'
  let manual = false
  let connected = false
  const requests: unknown[] = []
  h.stubWsl((_id, request) => {
    if (request.op === 'session-name') return { value: manual ? { name: 'New edit', userNamed: true } : null, stamp: manual ? 10 : 5, ageMs: 0, idle: null }
    if (request.op === 'session-title') {
      requests.push(request)
      if (reply === 'Stale title') manual = true
      return reply
    }
  }, path => path, () => connected, { opened: () => { connected = true } })
  const id = await h.createWslCopilot(profile.id)
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  const before = await current()
  const rename = () => h.request<string | null>('desktop:rename-from-history', id)
  await h.refreshNames()
  assert.equal(connected, false, 'passive reads leave the worker asleep')
  assert.ok(await rename())
  assert.equal(connected, true, 'an explicit rename opens the worker before the baseline read')
  assert.equal((await current()).title, before.title)
  reply = 'Stale title'
  assert.equal(await rename(), null)
  assert.equal((await current()).title, before.title)
  connected = false
  reply = 'WSL title'
  assert.equal(await rename(), null)
  assert.equal((await current()).title, reply)
  assert.equal(requests.length, 3)
  const { source } = requests[0] as { source: { id: string; launchId: string } }
  assert.equal(source.id, before.lastSessionId)
  assert.ok(source.launchId)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('history rename times out even when generation ignores cancellation', async t => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const id = (await h.request('desktop:get-state')).tabs[0]!.id
  const timeout = new AbortController()
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  const timer = t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 30_000 ? timeout.signal : realTimeout(ms))
  const finish = titleGate<void>()
  h.setCloseSummaryGenerator(async () => {
    timeout.abort()
    await finish.promise
    return { source: 'model', text: 'Too Late' }
  })
  assert.match(await h.request<string>('desktop:rename-from-history', id), /timed out/)
  timer.mock.restore()
  h.setCloseSummaryGenerator(async () => ({ source: 'model', text: 'New name' }))
  assert.equal(await h.request('desktop:rename-from-history', id), null)
  finish.resolve()
  await pause(10)
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.title, 'New name')
}))

test('an unnamed session starts without --name and its tab takes the name Copilot gives it', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const tab = opened.tabs[0]!
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--name=')), harness.spawns[0]!.args.join(' '))
    assert.ok(harness.spawns[0]!.args.some((arg) => arg.startsWith('--session-id=')))
    assert.equal(tab.title, profile.name, 'the project name shows until Copilot names it')
    assert.equal(tab.autoTitle, true)
    await harness.refreshNames()
    assert.equal((await harness.request('desktop:get-state')).tabs[0]?.title, profile.name, 'no name yet: the tab keeps the project name')
    await writeSessionName(directory, tab.lastSessionId!, 'Say hello please')
    await harness.refreshNames()
    const named = await harness.request('desktop:get-state')
    assert.equal(named.tabs[0]?.title, 'Say hello please', 'the tab took the name Copilot gave the session')
    assert.equal(named.tabs[0]?.autoTitle, true, 'it keeps following that name')
    assert.deepEqual(harness.spawns[0]!.written, [], 'nothing is typed for an unnamed session')
    // A session named in the dialog carries its name.
    await harness.request('desktop:create-tab', null, profile.id, 'Fix login')
    assert.ok(harness.spawns[1]!.args.includes('--name=Fix login'), harness.spawns[1]!.args.join(' '))
    assert.equal((await harness.request('desktop:get-state')).tabs[1]?.autoTitle, false)
  })
})

test('renaming a tab types /rename into an idle session at an empty prompt, and waits while the prompt holds a draft', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    const sessionId = opened.tabs[0]!.lastSessionId!
    await writeSessionName(directory, sessionId, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')

    // A draft in the prompt box: nothing is typed, since the draft would be sent with the command.
    await harness.request('desktop:write-tab', id, 'half a thought')
    await harness.request('desktop:rename-tab', id, 'Fix login race')
    await passTime(2_200)
    await harness.refreshNames()
    await pause(400)
    assert.deepEqual(spawn.written, ['half a thought'], 'a draft holds the rename back')
    const renamed = await harness.request('desktop:get-state')
    assert.equal(renamed.tabs[0]?.title, 'Fix login race')
    assert.equal(renamed.tabs[0]?.autoTitle, false, 'the tab no longer follows the Copilot name')

    // Right after Enter the prompt may be starting a turn; once things are quiet the rename goes through.
    await harness.request('desktop:write-tab', id, '\r')
    await harness.refreshNames()
    await pause(400)
    assert.ok(!spawn.written.includes('/rename Fix login race'), 'not right after Enter')
    await passTime(2_000)
    await harness.refreshNames()
    await waitFor(() => spawn.written, (written) => written.at(-1) === '\r' && written.includes('/rename Fix login race'), '/rename typed')
    assert.deepEqual(spawn.written.slice(-3), ['\r', '/rename Fix login race', '\r'])
    // Copilot confirms the name; nothing is typed again.
    await writeSessionName(directory, sessionId, 'Fix login race')
    await harness.refreshNames()
    await pause(400)
    assert.equal(spawn.written.filter((data) => data.startsWith('/rename')).length, 1)
  })
})

test('keys pressed while the desktop is typing /rename wait for its Enter, so they never become part of the name', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    await writeSessionName(directory, opened.tabs[0]!.lastSessionId!, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData(' <- open sidebar | / commands\r\n')
    await passTime(2_200)
    await harness.request('desktop:rename-tab', id, 'Race rename')
    await waitFor(() => spawn.written, (written) => written.includes('/rename Race rename'), '/rename typed')
    // The command is on screen and its Enter has not been pressed yet: someone starts typing.
    await harness.request('desktop:write-tab', id, ' UNSENT_DRAFT')
    assert.deepEqual(spawn.written, ['/rename Race rename'], 'held back while the command is being typed')
    await waitFor(() => spawn.written, (written) => written.length === 3, 'held keys passed on')
    assert.deepEqual(spawn.written, ['/rename Race rename', '\r', ' UNSENT_DRAFT'], 'the rename is sent alone, the keys land in the next prompt')
    // Those keys are now a draft in the prompt box: nothing more is typed over them.
    await harness.request('desktop:rename-tab', id, 'Second rename')
    await passTime(2_200)
    await harness.refreshNames()
    await pause(400)
    assert.deepEqual(spawn.written, ['/rename Race rename', '\r', ' UNSENT_DRAFT'])
  })
})

test('closing a tab whose rename is still waiting clears the draft and renames the session before it stops', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    const sessionId = opened.tabs[0]!.lastSessionId!
    await writeSessionName(directory, sessionId, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData(' <- open sidebar | / commands\r\n')
    await harness.request('desktop:write-tab', id, 'unsent draft')
    await harness.request('desktop:rename-tab', id, 'Keep this name')
    const closing = harness.request('desktop:close-tab', id)
    await waitFor(() => spawn.written, (written) => written.includes('/rename Keep this name'), '/rename typed on close')
    assert.deepEqual(spawn.written.slice(0, 3), ['unsent draft', '\x03', '/rename Keep this name'], 'Ctrl+C clears the draft first')
    assert.equal(spawn.stopped, false, 'the session is still running while it renames')
    await writeSessionName(directory, sessionId, 'Keep this name')
    await closing
    assert.equal(spawn.stopped, true)
  })
})
