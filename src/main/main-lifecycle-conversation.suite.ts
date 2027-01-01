import assert from 'node:assert/strict'
import {
  appendFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import type { ConversationView } from './conversation-view.js'
import type { PendingEdit } from './pending-edit.js'
import {
  after,
  before,
  encode,
  pendingEditFixture,
  record,
} from './fixtures/pending-edit.js'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  titleGate,
} from './main-lifecycle.helpers.suite.js'
import type { WslRequest } from './wsl-protocol.js'

const toggle = 'desktop:set-conversation-only'
const read = 'desktop:read-conversation'
const ready = { kind: 'ready', turns: [{ state: 'complete', prompts: ['Hi'], updates: [], answer: 'Hello' }] }
const unavailable = { kind: 'unverified' }

test('conversation view uses the saved default until overridden, survives docking and leaves the draft in the same PTY', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const current = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab.id)!
  const save = (conversationOnly: unknown) => h.requestSettings('desktop-settings:update-preferences', { conversationOnly, trayEnabled: false })
  assert.ok(!tab.conversationOnly)
  await assert.rejects(async () => save(1))
  await assert.rejects(async () => h.request(toggle, tab.id, 'true'))
  await assert.rejects(async () => h.request(read, { id: tab.id, path: '/other' }))
  await h.request('desktop:write-tab', tab.id, 'my draft')
  await save(true)
  assert.equal((await current()).conversationOnly, true)
  assert.deepEqual(await h.request(read, tab.id), unavailable, 'no independent proof of the inert Copilot process')
  await h.request(toggle, tab.id, false)
  await save(false)
  await save(true)
  assert.equal((await current()).conversationOnly, false)
  const next = await h.createMain()
  assert.equal(next.tabs.find(t => t.id !== tab.id)?.conversationOnly, true)
  await h.request('desktop:pop-out-tab', tab.id)
  await assert.rejects(async () => h.request(read, tab.id))
  await assert.rejects(async () => h.request(toggle, tab.id, true))
  await h.requestIn(tab.id, toggle, tab.id, true)
  await h.request('desktop:dock-tab', tab.id)
  await save(false)
  assert.equal((await current()).conversationOnly, true)
  assert.equal((await current()).lastSessionId, tab.lastSessionId)
  assert.equal(h.spawns.length, 2)
  assert.deepEqual(h.spawns[0]!.written, ['my draft'])
}))

test('conversation view uses a passive WSL connection for the exact worktree and drops malformed, concurrent and stale replies', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  let connected = false
  let opened = false
  let reply: unknown = ready
  let called = titleGate<void>()
  const requests: { profile: string; request: WslRequest; root?: string }[] = []
  h.stubWsl((profile, request, root) => {
    if (request.op !== 'conversation-view') return
    requests.push({ profile, request: request as WslRequest, ...(root ? { root } : {}) })
    called.resolve()
    return reply
  }, path => path, () => connected, { opened: () => { opened = true } })
  h.startableWsl(true)
  const path = '/home/u/worktree'
  const id = await h.createWslCli(profile.id, 'codex', undefined, { name: 'worktree', branch: 'task', path })
  const get = () => h.request<ConversationView>(read, id)
  const before = (await h.request('desktop:get-state')).tabs[0]!
  assert.deepEqual(await get(), unavailable)
  await h.request(toggle, id, true)
  assert.deepEqual(await get(), unavailable)
  assert.equal(requests.length, 0)
  connected = true
  assert.deepEqual(await get(), ready)
  assert.equal(requests[0]!.profile, profile.id)
  assert.equal(requests[0]!.root, path)
  const request = requests[0]!.request
  assert.ok(request.op === 'conversation-view')
  assert.equal(request.project, profile.wsl!.root)
  assert.equal(request.source.id, before.lastSessionId)
  assert.equal(request.source.cli, 'codex')
  assert.ok(request.source.launchId)
  reply = { ...ready, raw: 'internal' }
  assert.deepEqual(await get(), unavailable)
  for (const change of ['disable', 'resume']) {
    called = titleGate<void>()
    const release = titleGate<unknown>()
    reply = release.promise
    const pending = get()
    await called.promise
    assert.deepEqual(await get(), unavailable)
    if (change === 'disable') await h.request(toggle, id, false)
    else h.updateSessionId(id, FORK)
    release.resolve(ready)
    assert.deepEqual(await pending, unavailable)
    await h.request(toggle, id, true)
  }
  assert.equal(opened, false)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

const preview = 'desktop:read-pending-edit'

test('the running host terminal rechecks its pinned lock, input and approval completion', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  const get = () => h.request<PendingEdit | null>(preview, tab.id)
  const spawn = h.spawns[0]!
  spawn.pid = 7700
  spawn.emitData('Do you want to proceed with this edit?')
  assert.equal(await get(), null, 'screen text alone is insufficient')
  const f = await pendingEditFixture(directory, directory, directory, tab.lastSessionId!)
  const lock = join(f.directory, 'inuse.7701.lock')
  await writeFile(lock, '')
  h.configureBinding(tab.id, 7700, [7700, 7701])
  await h.refreshRecords(tab.id)
  const shown = await get()
  assert.ok(shown?.revision)
  assert.deepEqual(shown, { sessionId: f.id, requestId: f.requestId, root: directory, file: f.file, before, after, revision: shown.revision })
  assert.deepEqual(spawn.written, [])
  await rm(lock)
  assert.equal(await get(), null)
  await writeFile(lock, '')
  assert.ok(await get())
  await h.request('desktop:write-tab', tab.id, '\r')
  assert.equal(await get(), null, 'the response precedes the journal flush')
  await appendFile(f.log, encode([record('permission.completed', { requestId: f.requestId, result: { kind: 'approved' } })]))
  assert.equal(await get(), null)
  assert.deepEqual(spawn.written, ['\r'])
}))

test('pending edit IPC accepts only an owned live Copilot tab ID and never writes to the PTY', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.createTestWindow()
  const tab = (await h.createMain()).tabs[0]!
  await assert.rejects(async () => h.request(preview, { id: tab.id, path: '/other' }))
  assert.equal(await h.request(preview, tab.id), null, 'no process proof in the inert session')
  await h.request('desktop:pop-out-tab', tab.id)
  await assert.rejects(async () => h.request(preview, tab.id))
  assert.equal(await h.requestIn(tab.id, preview, tab.id), null)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('pending edits use only the running WSL worker and reject wrong, concurrent or late snapshots', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  let connected = false, opened = false
  let reply: unknown = null
  let called = titleGate<void>()
  const requests: { profile: string; request: WslRequest; root?: string }[] = []
  h.stubWsl((profile, request, root) => {
    if (request.op !== 'pending-edit') return
    requests.push({ profile, request: request as WslRequest, ...(root ? { root } : {}) })
    called.resolve()
    return reply
  }, path => path, () => connected, { opened: () => { opened = true } })
  h.startableWsl(true)
  const root = '/home/u/worktree'
  const id = await h.createWslCopilot(profile.id, undefined, { name: 'worktree', branch: 'task', path: root })
  h.spawns[0]!.pid = 4242
  h.spawns[0]!.emitData('Do you want to proceed with this edit?')
  const tab = (await h.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.status, 'approval-needed')
  assert.equal(tab.processId, 4242)
  const snapshot = { sessionId: tab.lastSessionId, requestId: FORK, revision: 'a'.repeat(64),
    root, file: root + '/file', before: 'a', after: 'b' }
  const get = () => h.request(preview, id)
  reply = snapshot
  assert.equal(await get(), null)
  assert.equal(requests.length, 0)
  connected = true
  assert.deepEqual(await get(), snapshot)
  assert.equal(requests[0]!.profile, profile.id)
  assert.equal(requests[0]!.root, root)
  const request = requests[0]!.request
  assert.ok(request.op === 'pending-edit')
  assert.equal(request.id, tab.lastSessionId)
  assert.equal(request.project, profile.wsl!.root)
  assert.ok(Number.isSafeInteger(request.maxAgeMs) && request.maxAgeMs >= 0 && request.maxAgeMs < 60_000 && request.launchId)
  assert.ok(!('since' in request), 'never compare a Windows timestamp with a Linux record')
  for (const fields of [
    { raw: 'internal' }, { root: '/other' }, { file: root + '/../file' }, { file: 'C:\\worktree\\file' },
    { file: root + '-other/file' }, { after: 'x'.repeat(65537) }, { sessionId: FORK }, { revision: '' }, { requestId: '' },
  ]) {
    reply = { ...snapshot, ...fields }
    assert.equal(await get(), null)
  }
  const other = await h.createWslCli(profile.id, 'codex')
  const count = requests.length
  assert.equal(await h.request(preview, other), null)
  assert.equal(requests.length, count)
  for (const change of ['disconnect', 'input', 'resume']) {
    called = titleGate<void>()
    const release = titleGate<unknown>()
    reply = release.promise
    const pending = get()
    await called.promise
    assert.equal(await get(), null)
    if (change === 'disconnect') connected = false
    else if (change === 'input') await h.request('desktop:write-tab', id, '\r')
    else h.updateSessionId(id, FORK)
    release.resolve(snapshot)
    assert.equal(await pending, null, change)
    connected = true
  }
  assert.equal(opened, false)
  assert.deepEqual(h.spawns[0]!.written, ['\r'])
}))
