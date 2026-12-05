import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, get, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CrewMcpServer } from './crew-mcp.js'
import { CrewStore, type CrewTab } from './crew.js'
import { CREW_WAKE_NOTICE, type CrewWakeQueue } from './crew-wake.js'

const first: CrewTab = { tabId: 'tab-10', workspaceId: 'one', sessionId: 'abc-111', workspace: 'One', title: 'Build', provider: 'claude', model: 'a' }
const second: CrewTab = { ...first, tabId: 'tab-11', workspaceId: 'two', sessionId: 'abc-222', workspace: 'Two', title: 'Review', model: 'b' }
const livePeer = { isCurrent: () => true, ownsSocket: async () => true }

function rpc(url: string, method: string, params?: unknown, session?: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

async function initialize(url: string, name = 'test'): Promise<string> {
  const response = await rpc(url, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name, version: '1' } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).result.serverInfo.name, 'crew')
  const id = response.headers.get('mcp-session-id')
  assert.match(id ?? '', /^[a-f0-9]{64}$/)
  return id!
}

async function call(url: string, connection: string, tool: string, args: object = {}, meta?: object) {
  const response = await rpc(url, 'tools/call', { name: tool, arguments: args, _meta: meta }, connection)
  assert.equal(response.status, 200)
  const { result } = await response.json()
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text)
}

async function wakeFixture(t: TestContext, queue?: CrewWakeQueue) {
  const folder = await mkdtemp(join(tmpdir(), 'crew-wake-'))
  const store = new CrewStore(join(folder, 'crew.json'))
  const server = new CrewMcpServer(store, Date.now, queue)
  t.after(async () => { await server.close(); await rm(folder, { recursive: true, force: true }) })
  await server.listen(0)
  const { id: crew } = await store.create('Wake workers')
  const url = (await server.desktopView(crew, [])).url ?? assert.fail('The Crew server did not start.')
  async function attach(tab: CrewTab, peer = livePeer) {
    const session = await initialize(url, tab.provider === 'codex' ? 'codex-mcp-client' : 'claude-code')
    const callTool = (tool: string, args?: object, meta?: object) => call(url, session, tool, args, meta)
    await server.pair((await callTool('crew_join')).code, crew, tab, peer)
    const { id } = (await callTool('crew_join')).you
    const current = async () => (await server.desktopView(crew, [])).selected?.members.find(member => member.id === id)
    return { id, session, callTool, current }
  }
  return { store, server, crew, attach, folder }
}

const commandUrl = (armed: { command: string }): string => new URL(armed.command.split(' ').at(-1)!).href
const wakePost = (url: string, signal = AbortSignal.timeout(5_000)) => fetch(url, { method: 'POST', signal })

test('Claude wake scopes inbox activity, latches a notice before connect and rejects replay', async t => {
  const { server, crew, attach } = await wakeFixture(t)
  const a = await attach(first)
  const b = await attach(second)
  let denyNextSocket = false
  const c = await attach({ ...first, workspaceId: 'three', sessionId: 'abc-333', tabId: 'tab-12' }, {
    isCurrent: () => true, ownsSocket: async () => {
      if (!denyNextSocket) return true
      denyNextSocket = false
      return false
    },
  })
  assert.equal((await c.callTool('crew_arm')).status, 'unavailable')
  await server.setWakePreference(crew, c.id, { minutes: 1, inbox: true })
  assert.match((await c.callTool('crew_arm', { afterSeq: 99 })).error, /afterSeq/)
  const armed = await c.callTool('crew_arm', { afterSeq: 0, seconds: 10 })
  assert.equal(armed.status, 'armed')
  const endpoint = commandUrl(armed)
  denyNextSocket = true
  const denied = await new Promise<number | undefined>((resolve, reject) => {
    request(endpoint, { method: 'POST', agent: false }, response => {
      response.resume()
      resolve(response.statusCode)
    }).once('error', reject).end()
  })
  assert.equal(denied, 403)
  assert.match((await c.callTool('crew_arm')).error, /already has/)
  assert.equal((await c.current())?.wake?.state, 'armed')
  await a.callTool('crew_send', { requestId: 'private', recipientId: b.id, text: 'Unrelated' })
  await c.callTool('crew_send', { requestId: 'own', text: 'Own broadcast' })
  const direct = await a.callTool('crew_send', { requestId: 'relevant', recipientId: c.id, text: 'Private artifact' })
  const received = await wakePost(endpoint)
  assert.equal(received.status, 200)
  assert.equal(await received.text(), CREW_WAKE_NOTICE)
  assert.equal((await wakePost(endpoint)).status, 404)
  assert.equal((await c.current())?.wake?.state, 'delivered')
  assert.deepEqual(await c.callTool('crew_arm', { afterSeq: 0 }), { status: 'available', task: false, inbox: true })
  const next = await c.callTool('crew_arm', { afterSeq: direct.sequence, seconds: 5 })
  assert.equal(next.status, 'armed')
  await a.callTool('crew_send', { requestId: 'relevant', recipientId: c.id, text: 'Private artifact' })
  await server.setWakePreference(crew, c.id, null)
  assert.equal((await wakePost(commandUrl(next))).status, 404)
  assert.match((await c.current())?.wake?.detail ?? '', /settings changed/)
})

test('task wakes respect free slots and leave durable claims to the workers', async t => {
  const { store, server, crew, attach } = await wakeFixture(t)
  const a = await attach(first)
  const b = await attach(second)
  await server.setWakePreference(crew, a.id, { minutes: 1, inbox: false })
  await server.setWakePreference(crew, b.id, { minutes: 1, inbox: false })
  assert.match((await b.callTool('crew_arm', { afterSeq: 0 })).error, /Inbox wake is disabled/)
  await store.updateTaskBoard(crew, { action: 'configure', concurrency: 1, minutes: 1 })
  const taskA = await store.saveTask(crew, { title: 'A', instructions: 'Work A', assigneeId: a.id, prerequisites: [] })
  const taskB = await store.saveTask(crew, { title: 'B', instructions: 'Work B', assigneeId: b.id, prerequisites: [] })
  const armedA = commandUrl(await a.callTool('crew_arm', { seconds: 10 }))
  const armedB = commandUrl(await b.callTool('crew_arm', { seconds: 10 }))
  await store.updateTaskBoard(crew, { action: 'start' })
  assert.equal(await (await wakePost(armedA)).text(), CREW_WAKE_NOTICE)
  assert.equal((await b.current())?.wake?.state, 'armed')
  assert.equal((await a.callTool('crew_status')).tasks[0].status, 'ready')
  const { attempt } = await a.callTool('crew_wait', { waitSeconds: 0 })
  assert.equal(attempt.taskId, taskA)
  await a.callTool('crew_done', { attemptId: attempt.attemptId })
  assert.equal(await (await wakePost(armedB)).text(), CREW_WAKE_NOTICE)
  assert.deepEqual(await b.callTool('crew_arm'), { status: 'available', task: true, inbox: false })
  assert.equal((await b.callTool('crew_wait', { waitSeconds: 0 })).attempt.taskId, taskB)
})

test('Claude leases expire and end on displacement or socket close', async t => {
  const { server, crew, attach } = await wakeFixture(t)
  const a = await attach(first)
  await server.setWakePreference(crew, a.id, { minutes: 1, inbox: false })
  const expiring = commandUrl(await a.callTool('crew_arm', { seconds: 1 }))
  const expired = await wakePost(expiring)
  assert.match(await expired.text(), /lease expired.*Nothing to do/)
  assert.equal((await a.current())?.wake?.state, 'ended')

  const displaced = commandUrl(await a.callTool('crew_arm', { seconds: 30 }))
  let socketOpened = (): void => undefined
  const newTab = await attach({ ...first, tabId: 'replacement' }, {
    isCurrent: () => true, ownsSocket: async () => { socketOpened(); return true },
  })
  assert.equal(newTab.id, a.id)
  assert.equal((await wakePost(displaced)).status, 404)
  assert.match((await newTab.current())?.wake?.detail ?? '', /paired connection ended/)
  const aborted = commandUrl(await newTab.callTool('crew_arm', { seconds: 30 }))
  const response = request(aborted, { method: 'POST', agent: false })
  const failure = new Promise<Error>(resolve => response.once('error', resolve))
  await new Promise<void>(resolve => { socketOpened = resolve; response.end() })
  const duplicate = await wakePost(aborted)
  assert.equal(duplicate.status, 409)
  response.destroy()
  assert.match((await failure).message, /socket hang up/)
  for (let tries = 0; tries < 100 && (await newTab.current())?.wake?.state === 'armed'; tries++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.match((await newTab.current())?.wake?.detail ?? '', /disconnected/)
  server.detachTab('replacement')
  assert.match((await newTab.callTool('crew_arm')).error, /approve pairing/)
})

test('Codex queues only a verified thread with fixed text and honors revocation before dispatch', async t => {
  const threadId = randomUUID()
  const received: Array<{ thread: string; text: string }> = []
  let release: () => void = () => undefined
  let rejected = false
  const { server, crew, attach } = await wakeFixture(t, async (thread, text, current) => {
    await new Promise<void>(resolve => { release = resolve })
    if (!current()) return false
    received.push({ thread, text })
    return !rejected
  })
  const a = await attach(first)
  const b = await attach({ ...second, sessionId: threadId, provider: 'codex' })
  const thread = { threadId }
  await server.setWakePreference(crew, b.id, { minutes: 1, inbox: true })
  assert.equal((await b.callTool('crew_arm')).status, 'unavailable')
  assert.equal((await b.callTool('crew_arm', {}, { threadId: randomUUID() })).status, 'unavailable')
  assert.equal((await b.callTool('crew_arm', { afterSeq: 0 }, thread)).status, 'armed')
  const firstMessage = await a.callTool('crew_send', { requestId: 'cancel', recipientId: b.id, text: 'Private content' })
  await server.setWakePreference(crew, b.id, null)
  release()
  assert.deepEqual(received, [])
  await server.setWakePreference(crew, b.id, { minutes: 1, inbox: true })
  assert.equal((await b.callTool('crew_arm', { afterSeq: firstMessage.sequence }, thread)).status, 'armed')
  rejected = true
  await a.callTool('crew_send', { requestId: 'refused', recipientId: b.id, text: 'More private content' })
  release()
  for (let tries = 0; tries < 100 && (await b.current())?.wake?.state === 'armed'; tries++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await b.current())?.wake?.state, 'unavailable')
  assert.deepEqual(received, [{ thread: threadId, text: CREW_WAKE_NOTICE }])
})

test('Desktop restart retains the preference but expires the old Claude handle', async t => {
  const { server, crew, attach, folder } = await wakeFixture(t)
  const a = await attach(first)
  await server.setWakePreference(crew, a.id, { minutes: 5, inbox: true })
  const endpoint = commandUrl(await a.callTool('crew_arm', { seconds: 10 }))
  await server.close()
  const replacement = new CrewMcpServer(new CrewStore(join(folder, 'crew.json')))
  t.after(() => replacement.close())
  await replacement.listen(0)
  const { url, selected } = await replacement.desktopView(crew, [])
  assert.ok(url)
  assert.deepEqual(selected?.members[0]?.idleWake, { minutes: 5, inbox: true })
  assert.equal(selected?.members[0]?.wake, null)
  const resumed = new URL(new URL(endpoint).pathname, url).href
  const expired = await wakePost(resumed)
  assert.equal(expired.status, 404)
  assert.match(await expired.text(), /lease is no longer active.*Nothing to do/)
})

test('Crew MCP pairs connections through Desktop and detaches stale or revoked conversations', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-mcp-'))
  const filename = join(folder, 'crew.json')
  const store = new CrewStore(filename)
  let now = 1_000_000
  const server = new CrewMcpServer(store, () => now)
  t.after(async () => { await server.close(); await rm(folder, { recursive: true, force: true }) })
  await server.listen(0)
  const { id: crew } = await store.create('Pair two clients')
  const { url } = await server.desktopView(crew, [first, second])
  assert.ok(url)
  const a = await initialize(url)
  const b = await initialize(url)
  assert.notEqual(a, b)
  const forged = await rpc(url, 'tools/list', {}, 'invented-id')
  assert.equal(forged.status, 404)
  assert.match((await call(url, a, 'crew_list')).error, /approve pairing/)
  const expired = (await call(url, a, 'crew_join')).code
  now += 301_000
  await assert.rejects(server.pair(expired, crew, first, livePeer), /expired/)
  const codeA = (await call(url, a, 'crew_join')).code
  const codeB = (await call(url, b, 'crew_join')).code
  assert.notEqual(codeA, codeB)

  let current = true
  let socketOwned = false
  await server.pair(codeA, crew, first, { isCurrent: () => current, ownsSocket: async () => socketOwned })
  await assert.rejects(server.pair(codeA, crew, second, livePeer), /expired or been used/)
  assert.match((await call(url, a, 'crew_list')).error, /Only the paired CLI tab/)
  socketOwned = true
  await server.pair(codeB, crew, second, livePeer)
  const alice = (await call(url, a, 'crew_join')).you
  const bob = (await call(url, b, 'crew_list')).you
  assert.notEqual(alice.id, bob.id)
  assert.equal(alice.workspace, 'One')
  assert.equal(bob.model, 'b')
  assert.equal(alice.sessionId, undefined)
  const message = await call(url, a, 'crew_send', { requestId: 'direct', recipientId: bob.id, text: 'See the API notes', sender: bob.id })
  assert.equal(message.sender.id, alice.id)
  assert.deepEqual((await call(url, b, 'crew_inbox')).messages, [message])
  assert.deepEqual((await call(url, a, 'crew_inbox')).messages, [])
  const raw = await readFile(filename, 'utf8')
  for (const secret of [a, b, codeA, codeB]) assert.equal(raw.includes(secret), false)

  current = false
  assert.match((await call(url, a, 'crew_inbox')).error, /approve pairing/)
  const codeAgain = (await call(url, a, 'crew_join')).code
  await server.pair(codeAgain, crew, { ...first, tabId: 'tab-20' }, livePeer)
  assert.equal((await call(url, a, 'crew_list')).you.id, alice.id)
  server.detachTab('tab-20')
  assert.match((await call(url, a, 'crew_list')).error, /approve pairing/)
  await server.leave(crew, bob.id)
  assert.match((await call(url, b, 'crew_inbox')).error, /approve pairing/)
  const view = await server.desktopView(crew, [])
  assert.equal(view.selected?.timeline[0]?.recipient?.id, bob.id)
})

test('Crew MCP refuses browser origins, invalid hosts and unbounded requests', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-mcp-http-'))
  const blocker = createServer()
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const address = blocker.address()
  assert.ok(address && typeof address !== 'string')
  const server = new CrewMcpServer(new CrewStore(join(folder, 'crew.json')))
  t.after(async () => {
    await server.close()
    await new Promise<void>(resolve => blocker.close(() => resolve()))
    await rm(folder, { recursive: true, force: true })
  })
  await server.listen(address.port)
  const view = await server.desktopView(null, [])
  assert.ok(view.url)
  assert.equal(view.fallbackPort, true)
  assert.equal((await fetch(view.url, { headers: { origin: 'https://example.test' } })).status, 403)
  const url = view.url
  const alienHost = await new Promise<number | undefined>((resolve, reject) => {
    get(url, { headers: { host: 'example.test' } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).once('error', reject)
  })
  assert.equal(alienHost, 403)
  assert.equal((await fetch(view.url)).status, 405)
  for (const [body, status] of [['[]', 400], ['x'.repeat(25_000), 413]] as const) {
    assert.equal((await fetch(view.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, status)
  }
})

test('Crew task waits wake on committed dependencies and end when pairing is displaced', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-mcp-tasks-'))
  const store = new CrewStore(join(folder, 'crew.json'))
  const server = new CrewMcpServer(store)
  t.after(async () => { await server.close(); await rm(folder, { recursive: true, force: true }) })
  await server.listen(0)
  const { id: crew } = await store.create('Schedule work')
  const { url } = await server.desktopView(crew, [first, second])
  assert.ok(url)
  const a = await initialize(url)
  const b = await initialize(url)
  await server.pair((await call(url, a, 'crew_join')).code, crew, first, livePeer)
  await server.pair((await call(url, b, 'crew_join')).code, crew, second, livePeer)
  const alpha = (await call(url, a, 'crew_list')).you
  const beta = (await call(url, b, 'crew_list')).you
  const firstTask = await store.saveTask(crew, { title: 'Build', instructions: 'Build it', assigneeId: alpha.id, prerequisites: [] })
  const nextTask = await store.saveTask(crew, { title: 'Review', instructions: 'Review it', assigneeId: beta.id, prerequisites: [firstTask] })
  await store.updateTaskBoard(crew, { action: 'start' })

  async function untilWaiting(): Promise<void> {
    for (let tries = 0; tries < 100; tries++) {
      if ((await server.desktopView(crew, [])).selected?.members.some(member => member.id === beta.id && member.waiting)) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('The Crew wait did not register.')
  }

  const waiting = call(url, b, 'crew_wait', { waitSeconds: 5 })
  await untilWaiting()
  assert.match((await call(url, b, 'crew_wait', { waitSeconds: 0 })).error, /already has an open task wait/)
  const status = await call(url, b, 'crew_status')
  assert.equal(status.tasks[1].status, 'waiting')
  assert.equal(status.readyOrWaitingForPrerequisites, 1)
  const { attempt: claimed } = await call(url, a, 'crew_wait', { waitSeconds: 0 })
  assert.equal(claimed.taskId, firstTask)
  const artifact = await call(url, a, 'crew_publish', {
    attemptId: claimed.attemptId, requestId: 'result-1', kind: 'commit', title: 'Build commit', value: 'abcdef1',
  })
  await call(url, a, 'crew_done', { attemptId: claimed.attemptId, note: 'Delivered' })
  const { attempt: dependency } = await waiting
  assert.equal(dependency.taskId, nextTask)
  assert.deepEqual(dependency.prerequisites[0].artifacts, [artifact])
  await call(url, b, 'crew_done', { attemptId: dependency.attemptId })
  assert.equal((await call(url, b, 'crew_status')).readyOrWaitingForPrerequisites, 0)

  const abandoned = call(url, b, 'crew_wait', { waitSeconds: 15 })
  await untilWaiting()
  const replacement = await initialize(url)
  const nextCode = (await call(url, replacement, 'crew_join')).code
  await server.pair(nextCode, crew, second, livePeer)
  assert.match((await abandoned).error, /wait ended/)
  assert.equal((await call(url, replacement, 'crew_list')).you.id, beta.id)
  assert.equal((await call(url, replacement, 'crew_wait', { waitSeconds: 0 })).attempt, null)
})

test('a restarted Crew server rejects completion from an interrupted attempt after pairing again', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-mcp-restart-'))
  const filename = join(folder, 'crew.json')
  const store = new CrewStore(filename)
  const firstServer = new CrewMcpServer(store)
  const restarted = new CrewMcpServer(new CrewStore(filename))
  t.after(async () => {
    await firstServer.close()
    await restarted.close()
    await rm(folder, { recursive: true, force: true })
  })
  await firstServer.listen(0)
  const { id: crew } = await store.create('Restart work')
  const initial = (await firstServer.desktopView(crew, [first])).url!
  const connection = await initialize(initial)
  await firstServer.pair((await call(initial, connection, 'crew_join')).code, crew, first, livePeer)
  const member = (await call(initial, connection, 'crew_list')).you
  await store.saveTask(crew, { title: 'Build', instructions: 'Build it', assigneeId: member.id, prerequisites: [] })
  await store.updateTaskBoard(crew, { action: 'start' })
  const { attempt } = await call(initial, connection, 'crew_wait', { waitSeconds: 0 })
  await firstServer.close()
  await restarted.listen(0)
  const currentUrl = (await restarted.desktopView(crew, [first])).url!
  const newConnection = await initialize(currentUrl)
  await restarted.pair((await call(currentUrl, newConnection, 'crew_join')).code, crew, { ...first, tabId: 'tab-15' }, livePeer)
  assert.equal((await call(currentUrl, newConnection, 'crew_list')).you.id, member.id)
  assert.equal((await call(currentUrl, newConnection, 'crew_status')).tasks[0].status, 'interrupted')
  assert.match((await call(currentUrl, newConnection, 'crew_done', { attemptId: attempt.attemptId })).error, /ended/)
  assert.equal((await call(currentUrl, newConnection, 'crew_wait', { waitSeconds: 0 })).attempt, null)
})
