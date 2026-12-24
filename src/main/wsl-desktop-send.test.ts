import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopNonceLine, KEEP_GOING_MARKER } from './keep-going.js'
import { WslPromptRelay } from './wsl-desktop-send.js'
import { WslPromptLog } from './wsl-prompt-log.js'
import type { WslClient } from './wsl-client.js'
import type { WslPromptStatus } from './wsl-protocol.js'

const id = randomUUID()
const line = (type: string, data: object = {}) => JSON.stringify({ type, data }) + '\n'
const start = line('session.start', { sessionId: id, context: { cwd: '/project' }, copilotVersion: '1.0.105' })
const nonce = desktopNonceLine('scheduled', '0123456789ab')
const prompt = (content: string) => line('user.message', { interactionId: 'abc', content })
const finish = line('assistant.turn_start', { turnId: '1' }) + line('tool.execution_start', { toolCallId: 'x' })
  + line('assistant.message', { interactionId: 'abc', content: 'private answer\n' + KEEP_GOING_MARKER, phase: 'final_answer' })
  + line('assistant.turn_end', { turnId: '1' })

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
  await appendFile(path, '\n')
  const recorded = (await log.read(path, nonce))!.status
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

test('a stopped distribution cannot be started by polling or a late probe, and identity changes invalidate verification', async () => {
  const status: WslPromptStatus = { identity: 'a'.repeat(64), offset: 40, version: null, mode: null, idle: true,
    end: null, tool: false, done: false, takeover: false, recorded: false }
  let calls = 0
  let reply = status
  const client = { started: true, target: { name: 'Ubuntu', root: '/project', guid: randomUUID() },
    call: (async () => { calls++; return reply }) as WslClient['call'] }
  const endpoint = { close() {}, request: async () => ({ ok: false, message: '' }) }
  const relay = new WslPromptRelay(client, endpoint, id)
  assert.equal(await relay.probe({}), status)
  assert.notEqual(relay.recipient('project'), relay.recipient('another'))
  const other = new WslPromptRelay({ ...client, target: { ...client.target, guid: randomUUID() } }, endpoint, id)
  await other.probe({})
  assert.notEqual(relay.recipient('project'), other.recipient('project'))
  reply = { ...status, identity: 'b'.repeat(64) }
  assert.equal(await relay.probe({ fresh: true }), null)
  reply = status
  const pending = relay.probe({ fresh: true })
  client.started = false
  assert.equal(await pending, null)
  assert.equal(relay.status, null)
  assert.equal(await relay.probe({ recover: true, nonce }), null)
  assert.equal(calls, 4)
})
