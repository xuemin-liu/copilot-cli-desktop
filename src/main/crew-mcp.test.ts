import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CrewMcpServer } from './crew-mcp.js'
import { CrewStore, type CrewTab } from './crew.js'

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

async function initialize(url: string): Promise<string> {
  const response = await rpc(url, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '1' } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).result.serverInfo.name, 'crew')
  const id = response.headers.get('mcp-session-id')
  assert.match(id ?? '', /^[a-f0-9]{64}$/)
  return id!
}

async function call(url: string, connection: string, tool: string, args: object = {}) {
  const response = await rpc(url, 'tools/call', { name: tool, arguments: args }, connection)
  assert.equal(response.status, 200)
  const { result } = await response.json()
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text)
}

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
