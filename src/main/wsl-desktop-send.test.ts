import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopNonceLine, KEEP_GOING_MARKER } from './keep-going.js'
import { WslPromptRelay } from './wsl-desktop-send.js'
import { WslPromptLog } from './wsl-prompt-log.js'
import { visitSessionHistoryLines } from './session-history.js'
import type { WslClient } from './wsl-client.js'
import type { WslPromptStatus } from './wsl-protocol.js'

const id = randomUUID()
const line = (type: string, data: object = {}) => JSON.stringify({ type, data }) + '\n'
const start = line('session.start', { sessionId: id, startTime: '2026-01-01T00:00:00Z', context: { cwd: '/project' }, copilotVersion: '1.0.105' })
const nonce = desktopNonceLine('scheduled', '0123456789ab')
const prompt = (content: string) => line('user.message', { interactionId: 'abc', content })
const finish = line('assistant.turn_start', { turnId: '1' }) + line('tool.execution_start', { toolCallId: 'x' })
  + line('assistant.message', { interactionId: 'abc', content: 'private answer\n' + KEEP_GOING_MARKER, phase: 'final_answer' })
  + line('assistant.turn_end', { turnId: '1' })

test('only a resume of the original history keeps the WSL prompt identity', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  await writeFile(path, start + prompt('original') + finish)
  const original = (await new WslPromptLog(id, 0).read(path))!
  const resume = line('session.resume', { context: { cwd: '/project' } })
  await appendFile(path, resume)
  for (const recover of [false, true]) {
    const reader = new WslPromptLog(id, original.status.offset, recover)
    assert.equal((await reader.read(path, nonce))?.history, original.history)
  }
  await rm(path)
  await writeFile(path, start.replace('2026-01-01', '2026-01-02') + prompt('replacement') + finish)
  const replacement = (await new WslPromptLog(id, 0).read(path))!
  assert.notEqual(replacement.history, original.history)
  await writeFile(path, resume)
  assert.equal(await new WslPromptLog(id, 0).read(path), null)
  await writeFile(path, line('session.start', { sessionId: id }))
  await assert.rejects(new WslPromptLog(id, 0).read(path), /start time/)
})

test('a completed WSL turn without an interaction ID retains only its receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-prompt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  await writeFile(path, start + prompt('original') + finish)
  const log = new WslPromptLog(id, 0)
  await log.read(path, nonce)
  await appendFile(path, line('user.message', { content: nonce + '\nmessage' }) + finish)
  for (const reader of [log, new WslPromptLog(id, 0, true)]) {
    const s = (await reader.read(path, nonce))!.status
    assert.deepEqual([s.recorded, s.interrupted, s.end, s.done], [true, true, null, false])
  }
  assert.equal((await log.read(path))!.status.interrupted, undefined)
})

test('Linux cursor arms only new receipts, retains the completed turn across takeover and supports restart reconciliation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-prompt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  await writeFile(path, start + prompt('original') + finish + line('session.permissions_changed', { mode: 'manual' }))
  const log = new WslPromptLog(id, 0)
  const seed = await log.read(path, nonce)
  assert.equal(seed?.status.idle, true)
  assert.equal(seed?.cwd, '/project')
  assert.equal(seed?.status.mode, 'manual')
  await appendFile(path, prompt(nonce + '\nprivate text').trimEnd())
  assert.equal(await log.read(path, nonce), null)
  assert.equal(log.partial, true)
  await appendFile(path, '\n')
  const recorded = (await log.read(path, nonce))!.status
  assert.equal(log.partial, false)
  assert.equal(recorded.recorded, true)
  assert.equal(recorded.idle, false)
  assert.equal(recorded.end, null)
  await appendFile(path, finish + prompt('takeover'))
  const result = (await log.read(path, nonce))!.status
  assert.deepEqual([result.end, result.tool, result.done, result.takeover, result.idle], ['final', true, true, true, false])
  assert.doesNotMatch(JSON.stringify(result), /private|012345/)
  await appendFile(path, line('session.resume', { context: { cwd: '/project' } }))
  const resumed = new WslPromptLog(id, result.offset)
  const next = (await resumed.read(path, nonce))!.status
  assert.equal(next.recorded, false)
  assert.equal(next.version, null)
  const recovery = new WslPromptLog(id, result.offset, true)
  assert.equal((await recovery.read(path, nonce))?.status.done, true)
  await appendFile(path, prompt(nonce + ' wrong') + finish)
  assert.equal((await resumed.read(path, nonce))?.status.recorded, false)
})

test('WSL recovers an exact receipt across pages of a >128 MiB live and reopened log', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-large-prompt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  await writeFile(path, start + prompt(nonce + ' wrong') + finish)
  const live = new WslPromptLog(id, 0)
  await live.read(path, nonce)
  const tool = Buffer.from(line('tool.execution_complete', { result: 'x'.repeat(1024 * 1024) }))
  // The receipt and answer land on different pages. Each page also
  // ends inside a tool record, which must be read exactly once.
  await appendFile(path, prompt(nonce + '\nactual request'))
  for (let i = 1; i <= 129; i++) {
    await appendFile(path, tool)
    if (i % 12 === 0) assert.equal((await live.read(path, nonce))?.status.recorded, true)
  }
  await appendFile(path, finish)
  const receipt = (await live.read(path, nonce))!.status
  assert.ok(receipt.offset > 128 * 1024 * 1024)
  assert.equal(receipt.done, true)
  await assert.rejects(visitSessionHistoryLines(path, () => {}), /128 MiB/)
  async function catchUp(reader: WslPromptLog) {
    for (let page = 0; page < 20; page++) {
      const result = await reader.read(path, nonce)
      if (!reader.more) {
        assert.ok(page > 0 && result)
        return result.status
      }
      assert.equal(result, null)
      assert.equal(reader.partial, true)
    }
    assert.fail('log scan did not advance')
  }
  assert.deepEqual(await catchUp(new WslPromptLog(id, 0, true)), receipt)
  await appendFile(path, line('session.resume', { context: { cwd: '/project' } }))
  const reopened = await catchUp(new WslPromptLog(id, receipt.offset))
  assert.deepEqual([reopened.recorded, reopened.userMessages], [false, 0])
  const recovered = await catchUp(new WslPromptLog(id, receipt.offset, true))
  assert.deepEqual([recovered.recorded, recovered.end, recovered.done, recovered.offset],
    [true, 'final', true, reopened.offset])
})

test('manual turn evidence counts only new root prompts and requires completion or abort for idle', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-manual-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  const previous = start + prompt('old') + finish
  await writeFile(path, previous + line('session.resume', { context: { cwd: '/project' } }))
  const log = new WslPromptLog(id, Buffer.byteLength(previous))
  const state = async () => {
    const { userMessages, idle } = (await log.read(path))!.status
    return [userMessages, idle]
  }
  assert.deepEqual(await state(), [0, true])
  await appendFile(path, line('user.message', { parentToolCallId: 'child', content: 'ignore' }) + line('abort'))
  assert.deepEqual(await state(), [0, true])
  await appendFile(path, prompt('quick'))
  assert.deepEqual(await state(), [1, false])
  await appendFile(path, finish)
  assert.deepEqual(await state(), [1, true])
  await appendFile(path, prompt('stop') + line('abort'))
  assert.deepEqual(await state(), [2, true])
  const check = (text: string) => log.read(path, undefined, createHash('sha256').update(text).digest('hex'))
  assert.equal((await check('quick'))?.status.manualMatch, undefined)
  assert.equal((await check('stop'))?.status.manualMatch, true)
  assert.equal((await log.read(path))?.status.manualMatch, undefined)
})

test('only a completed turn is idle across historical shutdown and verified resume', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-resume-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  for (const completed of [true, false]) {
    const history = start + prompt('original') + (completed ? finish : '') + line('session.shutdown')
    const monitor = new WslPromptLog(id, Buffer.byteLength(history))
    await writeFile(path, history)
    assert.equal(await monitor.read(path), null)
    await appendFile(path, line('session.resume', { context: { cwd: '/project' } }))
    assert.equal((await monitor.read(path))?.status.idle, completed)
    await appendFile(path, line('session.shutdown'))
    assert.equal((await monitor.read(path))?.status.idle, false)
  }
})

test('recovery counts an interrupted nonce without assigning the resumed answer to it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')
  const old = start + prompt(nonce) + line('assistant.turn_start', { turnId: '1' })
  await writeFile(path, old)
  const live = await new WslPromptLog(id, 0, true).read(path, nonce)
  assert.ok(live?.status.recorded && !live.status.interrupted && !live.status.end)
  await appendFile(path, line('session.resume', { context: { cwd: '/project' } }) + finish)
  const summary = (await new WslPromptLog(id, Buffer.byteLength(old), true).read(path, nonce))!.status
  assert.deepEqual([summary.recorded, summary.interrupted, summary.end, summary.done], [true, true, null, false])
})

test('a recovery probe follows bounded pages for the same nonce and stops at a torn tail', async t => {
  const status: WslPromptStatus = { identity: 'a'.repeat(64), offset: 40, version: null, mode: null, idle: true,
    end: 'final', tool: false, done: true, takeover: false, recorded: true }
  const options = { recover: true, nonce }
  const calls: unknown[] = []
  const replies = ['more', 'more', 'partial', 'more', status]
  const relay = new WslPromptRelay({ started: true, target: { name: 'Ubuntu', root: '/project', guid: randomUUID() },
    call: (async (request: unknown) => {
      calls.push(request)
      return replies.shift() ?? 'more'
    }) as WslClient['call'] }, { close() {}, request: async () => ({ ok: false, message: '' }) }, id)
  assert.equal(await relay.probe(options), null)
  assert.equal(calls.length, 3)
  assert.equal(await relay.probe(options), status)
  assert.equal(calls.length, 5)
  assert.equal(relay.status, null, 'recovery cannot authorize live input')
  assert.equal(await relay.probe(options), 'checking-history')
  assert.equal(calls.length, 5 + 32)
  replies.push(status)
  assert.equal(await relay.probe(options), status)
  for (const call of calls) assert.deepEqual(call, { op: 'prompt-status', ...options })
})

test('explicit Git readiness verifies timely Linux evidence without updating the workflow sample', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const identity = 'a'.repeat(64)
  const replies: unknown[] = ['more', { identity, idle: true }, { identity, idle: false }, 'partial',
    { identity: 'b'.repeat(64), idle: true }, { identity, idle: 'yes' }, { identity, idle: true }, { identity, idle: true }]
  const calls: unknown[] = []
  const client = { started: true, target: { name: 'Ubuntu', root: '/project', guid: randomUUID() },
    call: (async (request: unknown) => { calls.push(request); return replies.shift() }) as WslClient['call'] }
  const relay = new WslPromptRelay(client, { close() {}, request: async () => ({ ok: false, message: '' }) }, id)
  const first = relay.gitQuestionReadiness()
  assert.equal(await relay.gitQuestionReadiness(), null, 'a concurrent click cannot borrow this proof')
  assert.equal(await first, true)
  assert.equal(relay.status, null)
  assert.equal(relay.observedMessages, undefined)
  assert.equal(await relay.gitQuestionReadiness(), false)
  for (const reason of ['torn log', 'changed history', 'malformed reply']) assert.equal(await relay.gitQuestionReadiness(), null, reason)
  const delayed = relay.gitQuestionReadiness()
  t.mock.timers.tick(3001)
  assert.equal(await delayed, null)
  const disconnected = relay.gitQuestionReadiness()
  client.started = false
  assert.equal(await disconnected, null)
  assert.equal(await relay.gitQuestionReadiness(), null)
  assert.equal(calls.length, 8)
  for (const call of calls) assert.deepEqual(call, { op: 'git-question-readiness' })
})

test('late and unanswered checks block input and share a bounded retry window until fresh verification', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const status: WslPromptStatus = { identity: 'a'.repeat(64), offset: 40, version: null, mode: null, idle: true,
    end: null, tool: false, done: false, takeover: false, recorded: false }
  let outcome = 'ok'
  const relay = new WslPromptRelay({ started: true, target: { name: 'Ubuntu', root: '/project', guid: randomUUID() },
    call: (async () => {
      if (outcome === 'late') t.mock.timers.tick(3100)
      if (outcome === 'lost') throw new Error('Read timeout')
      return outcome === 'invalid' ? null : status
    }) as WslClient['call'] }, { close() {}, request: async () => ({ ok: false, message: '' }) }, id)
  assert.equal(await relay.probe({}), status)
  outcome = 'late'
  assert.equal(await relay.probe({}), null)
  assert.equal(relay.status, null)
  assert.equal(relay.awaitingRefresh, true)
  outcome = 'lost'
  t.mock.timers.tick(4000)
  assert.equal(await relay.probe({ fresh: true }), null)
  t.mock.timers.tick(1001)
  assert.equal(relay.awaitingRefresh, false)
  outcome = 'ok'
  assert.equal(await relay.probe({}), status)
  outcome = 'lost'
  await relay.probe({})
  assert.equal(relay.awaitingRefresh, true)
  outcome = 'invalid'
  assert.equal(await relay.probe({}), null)
  assert.equal(relay.awaitingRefresh, false)
})

test('a stopped distribution cannot be started by polling or a late probe, and identity changes invalidate verification', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const status: WslPromptStatus = { identity: 'a'.repeat(64), offset: 40, version: null, mode: null, idle: true,
    end: null, tool: false, done: false, takeover: false, recorded: false }
  let calls = 0
  let reply = status
  const client = { started: true, target: { name: 'Ubuntu', root: '/project', guid: randomUUID() },
    call: (async () => { calls++; return reply }) as WslClient['call'] }
  const endpoint = { close() {}, request: async () => ({ ok: false, message: '' }) }
  const relay = new WslPromptRelay(client, endpoint, id)
  assert.equal(await relay.probe({}), status)
  t.mock.timers.tick(10_000)
  assert.equal(relay.status, null)
  assert.equal(relay.awaitingRefresh, true)
  assert.equal(await relay.probe({ fresh: true }), status)
  assert.equal(relay.awaitingRefresh, false)
  assert.notEqual(relay.recipient('project'), relay.recipient('another'))
  const other = new WslPromptRelay({ ...client, target: { ...client.target, guid: randomUUID() } }, endpoint, id)
  await other.probe({})
  assert.notEqual(relay.recipient('project'), other.recipient('project'))
  reply = { ...status, identity: 'b'.repeat(64) }
  assert.equal(await relay.probe({ fresh: true }), null)
  assert.equal(relay.awaitingRefresh, false)
  reply = status
  const pending = relay.probe({ fresh: true })
  client.started = false
  assert.equal(await pending, null)
  assert.equal(relay.status, null)
  assert.equal(await relay.probe({ recover: true, nonce }), null)
  assert.equal(calls, 5)
})
