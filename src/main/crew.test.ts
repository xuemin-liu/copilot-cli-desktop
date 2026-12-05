import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CrewStore, type CrewTab } from './crew.js'

const alpha: CrewTab = { tabId: 'tab-1', workspaceId: 'workspace-a', sessionId: 'alpha-123', provider: 'copilot', workspace: 'Alpha', title: 'API', model: 'model-a' }
const beta: CrewTab = { tabId: 'tab-2', workspaceId: 'workspace-b', sessionId: 'beta-456', provider: 'claude', workspace: 'Beta', title: 'UI', model: 'model-b' }
const gamma: CrewTab = { ...beta, tabId: 'tab-3', sessionId: 'gamma-789', title: 'Docs' }
const active = () => true

test('Crew inboxes are scoped to membership and reliable through retry and restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-store-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'crew.json')
  const store = new CrewStore(file)
  const { id } = await store.create('Deliver work across workspaces')
  const [a, b] = await Promise.all([store.join(id, alpha, active), store.join(id, beta, active)])
  const broadcast = await store.send(a, { requestId: 'hello', text: 'An opening broadcast' }, active)
  const c = await store.join(id, gamma, active)
  const direct = await store.send(a, { requestId: 'direct', text: 'Private details', recipientId: b.memberId }, active)
  const reply = await store.send(b, { requestId: 'hello', text: 'A separate broadcast with the same request ID' }, active)

  assert.deepEqual((await store.inbox(c)).messages, [reply])
  const page = await store.inbox(b, 0, 1)
  assert.deepEqual(page, { messages: [broadcast], nextCursor: 1, hasMore: true, historyGap: false })
  assert.deepEqual(await store.inbox(b, 0, 1), page)
  assert.deepEqual((await store.inbox(b, page.nextCursor)).messages, [direct, reply])
  assert.deepEqual((await store.inbox(a)).messages, [broadcast, reply])
  assert.equal((await store.members(b)).members.length, 3)

  const restarted = new CrewStore(file)
  assert.deepEqual(await restarted.join(id, { ...alpha, tabId: 'tab-98', title: 'API integration', workspace: 'Alpha services', model: 'model-a2' }, active), a)
  assert.deepEqual((await new CrewStore(file).members(a)).you, {
    id: a.memberId, title: 'API integration', workspace: 'Alpha services', provider: alpha.provider, model: 'model-a2',
  })
  assert.deepEqual(await restarted.send(a, { requestId: 'direct', text: 'Private details', recipientId: b.memberId }, active), direct)
  await assert.rejects(restarted.send(a, { requestId: 'direct', text: 'Different body', recipientId: b.memberId }, active), /different message/)
  await assert.rejects(restarted.send(a, { requestId: 'self', text: 'Self send', recipientId: a.memberId }, active), /another Crew member/)
  await restarted.leave(id, b.memberId)
  await assert.rejects(restarted.inbox(b), /no longer active/)
  await assert.rejects(restarted.send(a, { requestId: 'gone', text: 'Removed recipient', recipientId: b.memberId }, active), /no longer active/)
  assert.equal((await restarted.desktopView(id)).selected?.history[1]?.recipient?.title, 'UI')
  const anotherCrew = await restarted.create('Other work')
  await assert.rejects(restarted.members({ crewId: anotherCrew.id, memberId: a.memberId }), /no longer active/)
})

test('Crew reports pruned history and rejects pending tab changes and excessive sends', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-history-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  let now = 100_000
  const store = new CrewStore(join(folder, 'crew.json'), () => now)
  const { id } = await store.create('Retention')
  const a = await store.join(id, alpha, active)
  await assert.rejects(store.join(id, beta, () => false), /tab changed/)
  await assert.rejects(store.send(a, { requestId: 'stale', text: 'Detached' }, () => false), /current Desktop session/)
  for (let sequence = 1; sequence <= 251; sequence++) {
    if (sequence === 21) {
      await assert.rejects(store.send(a, { requestId: 'limited', text: 'Too many sends' }, active), /Message limit/)
    }
    if (sequence % 20 === 1) now += 60_001
    await store.send(a, { requestId: `req-${sequence}`, text: `Message ${sequence}` }, active)
  }
  const page = await store.inbox(a, 0, 2)
  assert.equal(page.historyGap, true)
  assert.deepEqual(page.messages.map(message => message.sequence), [2, 3])
  assert.equal((await store.inbox(a, page.nextCursor)).historyGap, false)
  const b = await store.join(id, beta, active)
  assert.deepEqual(await store.inbox(b), { messages: [], nextCursor: 251, hasMore: false, historyGap: false })
})

test('unknown store versions stay intact and can be reread after repair', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'crew-invalid-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'crew.json')
  const store = new CrewStore(file)
  const original = '{"version":3,"crews":[]}'
  await writeFile(file, original)
  await assert.rejects(store.create('New Crew'), (error: Error) => error.message.includes('could not be loaded') && error.message.includes(file))
  assert.equal(await readFile(file, 'utf8'), original)
  await writeFile(file, '{"version":1,"crews":[]}')
  assert.equal((await store.create('New Crew')).objective, 'New Crew')
})
