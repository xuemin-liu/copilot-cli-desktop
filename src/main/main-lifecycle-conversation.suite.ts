import assert from 'node:assert/strict'
import type { ConversationView } from './conversation-view.js'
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
