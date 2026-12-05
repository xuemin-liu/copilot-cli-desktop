import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CrewStore, type CrewIdentity, type CrewTab } from './crew.js'

const current = () => true
const alpha: CrewTab = { tabId: 'tab-1', workspaceId: 'one', sessionId: 'session-a', provider: 'copilot', workspace: 'One', title: 'API', model: null }
const beta: CrewTab = { tabId: 'tab-2', workspaceId: 'two', sessionId: 'session-b', provider: 'claude', workspace: 'Two', title: 'UI', model: null }

async function fixture(t: TestContext, now = Date.now) {
  const folder = await mkdtemp(join(tmpdir(), 'crew-tasks-'))
  const file = join(folder, 'crew.json')
  const stores: CrewStore[] = []
  const reopen = () => { const store = new CrewStore(file, now); stores.push(store); return store }
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()))
    await rm(folder, { recursive: true, force: true })
  })
  const store = reopen()
  const { id: crew } = await store.create('Deliver together')
  const a = await store.join(crew, alpha, current)
  const b = await store.join(crew, beta, current)
  return { file, store, reopen, crew, a, b }
}

function draft(title: string, assignee: CrewIdentity, prerequisites: string[] = []) {
  return { title, instructions: `Complete ${title}.`, assigneeId: assignee.memberId, prerequisites }
}

test('ready tasks fan out safely, failed prerequisites block fan-in, and replay is idempotent', async t => {
  const { store, crew, a, b } = await fixture(t)
  const api = await store.saveTask(crew, draft('API', a))
  const ui = await store.saveTask(crew, draft('UI', b))
  const integration = await store.saveTask(crew, draft('Integration', a, [api, ui]))
  await assert.rejects(store.saveTask(crew, { id: api, ...draft('API', a, [integration]) }), /cycle/)
  await assert.rejects(store.updateTaskBoard(crew, { action: 'delete', taskId: ui }), /dependents/)
  assert.equal(await store.claim(a, current), null)
  await store.updateTaskBoard(crew, { action: 'start' })
  const [a1, replay, b1] = await Promise.all([store.claim(a, current), store.claim(a, current), store.claim(b, current)])
  assert.ok(a1 && b1)
  assert.deepEqual(replay, a1)
  assert.equal(a1.taskId, api)
  assert.equal(b1.taskId, ui)

  await store.updateTaskBoard(crew, { action: 'pause' })
  assert.deepEqual(await store.claim(a, current), a1)
  const artifact = { attemptId: a1.attemptId, requestId: 'api-doc', kind: 'text', title: 'API notes', value: 'Use the new endpoint.' }
  const published = await store.publish(a, artifact, current)
  assert.deepEqual(await store.publish(a, artifact, current), published)
  await assert.rejects(store.publish(a, { ...artifact, value: 'Different' }, current), /different artifact/)
  await assert.rejects(store.publish(a, { ...artifact, requestId: 'invalid-link', kind: 'link', value: 'file:///tmp/example' }, current), /safe HTTP link/)
  await assert.rejects(store.publish(b, artifact, current), /no longer current/)
  const done = await store.finish(a, a1.attemptId, 'succeeded', 'API shipped.', current)
  assert.deepEqual(await store.finish(a, a1.attemptId, 'succeeded', 'API shipped.', current), done)
  await assert.rejects(store.finish(a, a1.attemptId, 'succeeded', 'Different note.', current), /conflicts/)
  await assert.rejects(store.finish(a, a1.attemptId, 'failed', '', current), /conflicts/)
  await assert.rejects(store.publish(a, { ...artifact, requestId: 'late' }, current), /active attempt/)
  assert.equal(await store.claim(a, current), null)

  await store.finish(b, b1.attemptId, 'failed', 'UI test failed.', current)
  const blocked = await store.tasks(a)
  assert.equal(blocked.tasks?.find(task => task.id === integration)?.status, 'blocked')
  await store.updateTaskBoard(crew, { action: 'retry', taskId: ui })
  await assert.rejects(store.finish(b, b1.attemptId, 'failed', 'UI test failed.', current), /no longer current/)
  assert.equal(await store.claim(b, current), null)
  await store.updateTaskBoard(crew, { action: 'start' })
  const b2 = await store.claim(b, current)
  assert.ok(b2 && b2.attemptId !== b1.attemptId)
  assert.equal(await store.claim(a, current), null)
  await store.finish(b, b2.attemptId, 'succeeded', 'UI works.', current)
  const combined = await store.claim(a, current)
  assert.equal(combined?.taskId, integration)
  assert.deepEqual(combined?.prerequisites[0]?.artifacts, [published])
  const old = await store.tasks(a, 0, 1, ui)
  assert.equal(old.task?.attempts[0]?.outcome, 'failed')
  assert.equal(old.nextOffset, 1)
})

test('expired, stopped, and removed attempts stay closed and retain their history', async t => {
  let now = 100_000
  const { store, crew, a, b } = await fixture(t, () => now)
  const root = await store.saveTask(crew, draft('Build', a))
  const dependent = await store.saveTask(crew, draft('Check', b, [root]))
  await store.updateTaskBoard(crew, { action: 'configure', concurrency: 1, minutes: 1 })
  await store.updateTaskBoard(crew, { action: 'start' })
  const a1 = await store.claim(a, current)
  assert.ok(a1)
  now += 60_001
  await assert.rejects(store.finish(a, a1.attemptId, 'succeeded', '', current), /ended/)
  assert.equal((await store.tasks(b)).tasks?.[0]?.status, 'interrupted')
  assert.equal(await store.claim(b, current), null)
  await store.updateTaskBoard(crew, { action: 'retry', taskId: root })
  const a2 = await store.claim(a, current)
  assert.ok(a2)
  await store.updateTaskBoard(crew, { action: 'stop', taskId: root })
  await assert.rejects(store.finish(a, a2.attemptId, 'succeeded', '', current), /ended/)
  await store.updateTaskBoard(crew, { action: 'retry', taskId: root })
  const a3 = await store.claim(a, current)
  assert.ok(a3)
  await store.leave(crew, a.memberId)
  const aNew = await store.join(crew, alpha, current)
  assert.notEqual(aNew.memberId, a.memberId)
  assert.equal(await store.claim(aNew, current), null)
  await assert.rejects(store.finish(aNew, a3.attemptId, 'succeeded', '', current), /no longer current/)
  const orphaned = (await store.tasks(b)).tasks?.find(task => task.id === root)
  assert.equal(orphaned?.assigneeId, null)
  assert.equal(orphaned?.status, 'interrupted')
  assert.equal(orphaned?.latestAttempt?.owner.title, 'API')
  await store.updateTaskBoard(crew, { action: 'assign', taskId: root, assigneeId: aNew.memberId })
  await store.updateTaskBoard(crew, { action: 'retry', taskId: root })
  await assert.rejects(store.claim(aNew, () => false), /current Desktop session/)
  const a4 = await store.claim(aNew, current)
  assert.ok(a4)
  await store.updateTaskBoard(crew, { action: 'cancel' })
  await assert.rejects(store.finish(aNew, a4.attemptId, 'succeeded', '', current), /ended/)
  assert.equal((await store.tasks(b)).tasks?.find(task => task.id === dependent)?.status, 'stopped')
  assert.equal(await store.claim(b, current), null)
})

test('the serialized claim checks capacity and pause at commit time', async t => {
  const { store, crew, a, b } = await fixture(t)
  await store.saveTask(crew, draft('Independent API', a))
  await store.saveTask(crew, draft('Independent UI', b))
  await store.updateTaskBoard(crew, { action: 'configure', concurrency: 1, minutes: 30 })
  await store.updateTaskBoard(crew, { action: 'start' })
  const [first, second] = await Promise.all([store.claim(a, current), store.claim(b, current)])
  assert.ok(first)
  assert.equal(second, null)
  await store.finish(a, first.attemptId, 'succeeded', '', current)
  const pause = store.updateTaskBoard(crew, { action: 'pause' })
  const next = store.claim(b, current)
  await pause
  assert.equal(await next, null)
  await store.updateTaskBoard(crew, { action: 'start' })
  assert.ok(await store.claim(b, current))
})

test('canceling a queued retry shows the task stopped and preserves its previous failed attempt', async t => {
  const { store, crew, a } = await fixture(t)
  const taskId = await store.saveTask(crew, draft('Build', a))
  await store.updateTaskBoard(crew, { action: 'start' })
  const attempt = await store.claim(a, current)
  assert.ok(attempt)
  await store.finish(a, attempt.attemptId, 'failed', 'Original failure.', current)
  await store.updateTaskBoard(crew, { action: 'retry', taskId })
  await store.updateTaskBoard(crew, { action: 'cancel' })
  const result = await store.tasks(a, 0, 8, taskId)
  assert.equal(result.task?.status, 'stopped')
  assert.equal(result.task?.attempts[0]?.outcome, 'failed')
  await assert.rejects(store.finish(a, attempt.attemptId, 'failed', 'Original failure.', current), /no longer current/)
})

test('both task views reconcile deadlines when the wall clock advances before the timer runs', async t => {
  let now = 100_000
  const { file, store, crew, a } = await fixture(t, () => now)
  const taskId = await store.saveTask(crew, draft('Build', a))
  await store.updateTaskBoard(crew, { action: 'configure', concurrency: 1, minutes: 1 })
  await store.updateTaskBoard(crew, { action: 'start' })
  assert.ok(await store.claim(a, current))
  now += 60_001
  assert.equal((await store.tasks(a)).tasks?.[0]?.status, 'interrupted')
  await store.updateTaskBoard(crew, { action: 'retry', taskId })
  assert.ok(await store.claim(a, current))
  now += 60_001
  assert.equal((await store.desktopView(crew)).selected?.board.tasks[0]?.attempts.at(-1)?.outcome, 'interrupted')
  const data = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(data.crews[0].board.tasks[0].attempts[1].outcome, 'interrupted')
})

test('version 1 migration keeps messaging and writes only when tasks change', async t => {
  const { file, store, reopen, crew, a } = await fixture(t)
  await store.send(a, { requestId: 'message', text: 'Still here' }, current)
  await store.close()
  const original = JSON.parse(await readFile(file, 'utf8'))
  original.version = 1
  for (const group of original.crews) delete group.board
  const raw = JSON.stringify(original)
  await writeFile(file, raw)
  const migrated = reopen()
  await migrated.initializeTasks()
  assert.equal(await readFile(file, 'utf8'), raw)
  assert.equal((await migrated.members(a)).you.id, a.memberId)
  assert.equal((await migrated.inbox(a)).messages[0]?.text, 'Still here')
  await migrated.saveTask(crew, draft('New task', a))
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 2)
})

test('a new Desktop store durably interrupts claims and the original attempt cannot complete after re-pair', async t => {
  const { file, store, reopen, crew, a } = await fixture(t)
  const taskId = await store.saveTask(crew, draft('Build', a))
  await store.updateTaskBoard(crew, { action: 'start' })
  const previous = await store.claim(a, current)
  assert.ok(previous)
  await store.close()
  const restarted = reopen()
  await restarted.initializeTasks()
  const data = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(data.crews[0].board.tasks[0].attempts[0].outcome, 'interrupted')
  assert.equal((await restarted.tasks(a)).mode, 'paused')
  const rePaired = await restarted.join(crew, { ...alpha, tabId: 'tab-50' }, current)
  assert.deepEqual(rePaired, a)
  assert.equal(await restarted.claim(rePaired, current), null)
  await assert.rejects(restarted.finish(rePaired, previous.attemptId, 'succeeded', '', current), /ended/)
  await restarted.updateTaskBoard(crew, { action: 'retry', taskId })
  await restarted.updateTaskBoard(crew, { action: 'start' })
  const next = await restarted.claim(rePaired, current)
  assert.notEqual(next?.attemptId, previous.attemptId)
  await assert.rejects(restarted.finish(rePaired, previous.attemptId, 'succeeded', '', current), /no longer current/)
})
