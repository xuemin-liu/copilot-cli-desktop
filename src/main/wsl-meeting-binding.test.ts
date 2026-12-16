import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { appendFile, lstat, mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import { WslJoinLog } from './wsl-meeting-binding.js'
import { LinuxMeetingRelay } from './wsl-linux-meeting.js'
import type { WslMeetingRequest } from './wsl-protocol.js'

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'wsl-binding-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const record = (type: string, data: unknown, extra = {}) => JSON.stringify({ type, data, ...extra }) + '\n'
const ask = (content = 'join meeting K7QF as tester') => record('user.message', { content })
  + record('assistant.turn_start', { turnId: 'one' })

test('WSL joins use the live root prompt after the resume baseline, including across large tool results', async t => {
  const path = join(await directory(t), 'events.jsonl')
  const old = ask()
  await writeFile(path, old)
  const log = new WslJoinLog(path)
  await log.snapshot()
  assert.equal(await log.latest(), null)
  const nested = record('user.message', { content: 'join meeting A2BC' }, { agentId: 'child' })
    + record('user.message', { content: 'join meeting A2BC', parentToolCallId: 'tool' })
  await appendFile(path, nested + ask('[meeting K7QF · round 1 · from the desktop] join meeting K7QF'))
  assert.equal(await log.latest(), null)
  await appendFile(path, ask('Check the logs ✓'))
  assert.equal(await log.latest(), null)
  const offset = (await lstat(path)).size
  await appendFile(path, ask() + nested + record('tool.execution_complete', { content: 'x'.repeat(900_000) }))
  const expected = { command: 'join', id: 'K7QF', role: 'tester', offset }
  assert.deepEqual(await log.latest(), expected)
  assert.deepEqual(await log.latest(), expected, 'a retry keeps the same prompt identity')
  await appendFile(path, '{"type":"abort"')
  assert.equal(await log.latest(), null, 'an incomplete event cannot authorize the preceding prompt')
  await appendFile(path, '}\n')
  assert.equal(await log.latest(), null)
  for (const end of [record('assistant.message', { content: 'done', toolRequests: [] }) + record('assistant.turn_end', { turnId: 'one' }),
    record('assistant.message', { phase: 'final_answer' }), record('session.error', {}), record('session.resume', {}),
    record('session.shutdown', {}), ask('ignore that')]) {
    await appendFile(path, ask() + end)
    assert.equal(await log.latest(), null)
  }
})

test('a replaced, truncated or malformed Linux log cannot reuse a live request', async t => {
  const dir = await directory(t)
  for (const kind of ['replaced', 'truncated', 'malformed']) {
    const path = join(dir, kind)
    const log = new WslJoinLog(path)
    await log.snapshot()
    await writeFile(path, ask())
    assert.ok(await log.latest())
    if (kind === 'replaced') {
      await rename(path, path + '.old')
      await writeFile(path, ask() + ask())
    } else if (kind === 'truncated') await writeFile(path, '')
    else await appendFile(path, 'not JSON\n')
    await assert.rejects(log.latest())
  }
})

test('only the live WSL scan can skip an oversized saved history while retaining its read limit', async t => {
  const path = join(await directory(t), 'events.jsonl')
  const offset = 129 * 1024 * 1024
  await writeFile(path, '')
  await truncate(path, offset)
  const log = new WslJoinLog(path)
  await log.snapshot()
  await appendFile(path, ask())
  await assert.rejects(visitSessionHistoryLines(path, () => {}, { offset }), /128 MiB/)
  assert.equal((await log.latest())?.offset, offset)
  await truncate(path, 2 * offset + 1024)
  await assert.rejects(log.latest(), /128 MiB/)
})

test('Linux sh helper requires the bound caller and private socket, forwards no paths and cancels a lost poll',
  { skip: process.platform !== 'linux', timeout: 20_000 }, async t => {
    const home = await directory(t)
    const original = process.env.COPILOT_HOME
    process.env.COPILOT_HOME = join(home, 'isolated')
    t.after(() => {
      if (original === undefined) delete process.env.COPILOT_HOME
      else process.env.COPILOT_HOME = original
    })
    const id = randomUUID()
    const dir = join(copilotSessionRoot(process.env), id)
    assert.ok(dir.startsWith(home + '/'))
    await mkdir(dir, { recursive: true })
    const requests: WslMeetingRequest[] = []
    const events = new EventEmitter()
    const relay = new LinuxMeetingRelay(home, id, value => {
      const { id: seq, event, request } = value as { id: number; event: string; request: WslMeetingRequest }
      if (event === 'cancel') { events.emit('cancel'); return }
      requests.push(request)
      if (request.command === 'next') { events.emit('poll'); return }
      relay.answer(seq, { ok: true, message: 'Received' })
    })
    const folder = await relay.open()
    t.after(() => relay.close())
    assert.equal((await lstat(folder)).mode & 0o777, 0o700)
    await writeFile(join(folder, 'pid'), String(process.pid))
    const helper = join(folder, 'meeting.sh')
    const env = { HOME: home, PATH: '/missing', COPILOT_AGENT_SESSION_ID: id }
    const run = (...args: string[]) => promisify(execFile)('/bin/sh', [helper, ...args], { env })
    const file = join(dir, 'events.jsonl')
    const start = record('session.start', { startTime: new Date().toISOString(), sessionId: id, context: { cwd: home } })
    await writeFile(file, start + ask())
    await writeFile(join(dir, 'inuse.' + process.pid + '.lock'), '')
    for (const foreign of ['', randomUUID()]) {
      await assert.rejects(promisify(execFile)('/bin/sh', [helper, 'join'], { env: { ...env, COPILOT_AGENT_SESSION_ID: foreign } }))
    }
    await assert.rejects(run('join', 'K7QF'))
    await assert.rejects(run('start'))
    await assert.rejects(run('pr-start'))
    await assert.rejects(run('reply', '-File', 'C:\\example'))
    const forged = await new Promise<string>((resolve, reject) => {
      const socket = connect(join(folder, 'socket'))
      let data = ''
      socket.on('error', reject).on('data', chunk => { data += chunk }).on('end', () => resolve(data))
      socket.write(JSON.stringify({ secret: 'x', args: ['join'], pid: process.pid, sessionId: id }) + '\n')
    })
    assert.equal(JSON.parse(forged).ok, false)
    assert.deepEqual(requests, [])
    assert.equal((await run('join')).stdout.trim(), 'Received')
    await run('show', '-Name', 'post', '-Round', '2', '-Offset', '12')
    assert.deepEqual(requests, [
      { command: 'join', id: 'K7QF', role: 'tester', offset: Buffer.byteLength(start) },
      { command: 'show', name: 'post', round: 2, offset: 12 },
    ])
    const waiting = execFile('/bin/sh', [helper, 'next'], { env })
    await once(events, 'poll')
    waiting.kill()
    await once(events, 'cancel')
    await writeFile(join(dir, 'workspace.yaml'), 'cwd: /other\n')
    await assert.rejects(run('status'))
    await rm(join(dir, 'workspace.yaml'))
    await rename(file, file + '.old')
    await writeFile(file, start + ask())
    await assert.rejects(run('status'), 'a replacement log cannot inherit the attendee')
    await relay.close()
    await assert.rejects(lstat(folder), { code: 'ENOENT' })
    await rm(file)
    await symlink(file + '.old', file)
    await assert.rejects(new WslJoinLog(file).snapshot(), /regular/)
  })
