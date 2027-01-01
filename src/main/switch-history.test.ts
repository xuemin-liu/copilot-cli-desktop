import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_TRANSFER_CHARS, validateTransfer } from './session-transfer-format.js'
import { checkSourceOwner, switchContext, switchHistory } from './switch-history.js'
import { createContinuation, verifyContinuation } from './switch-destination.js'

test('an unsuccessful Antigravity result still reserves the published conversation ID', async () => {
  const id = randomUUID()
  const result = JSON.stringify({ result: { status: 'ERROR', conversation_id: id } })
  const program = { command: process.execPath, prefixArgs: ['-e',
    `process.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(result)}))`, '--'],
    cwd: tmpdir(), env: process.env }
  const history = { revision: 'example', ...switchContext('claude', [
    { role: 'user', text: 'Remember this' }, { role: 'assistant', text: 'Done' },
  ]) }
  const ids: string[] = []
  await assert.rejects(createContinuation(program, history,
    { cli: 'antigravity', title: 'Test', operation: randomUUID() }, async () => {}, value => ids.push(value)), /confirm/)
  assert.deepEqual(ids, [id])
})

test('switch preserves the first goal, middle constraints and latest reply when condensing long messages', () => {
  const filler = 'An unimportant sentence. '.repeat(2000)
  const messages = [
    { role: 'user', text: 'Goal one. ' + filler },
    { role: 'assistant', text: filler + 'We decided to keep Bluebird. ' + filler },
    { role: 'user', text: filler + 'You must remember Indigo. ' + filler },
    { role: 'assistant', text: filler + 'Outstanding work.' },
  ] as const
  const { transfer, turns } = switchContext('copilot', [...messages])
  assert.equal(transfer.partial, true)
  assert.equal(turns.length, 4)
  assert.ok(transfer.text.length <= MAX_TRANSFER_CHARS)
  assert.match(validateTransfer(transfer).text, /Goal one.*Bluebird.*Indigo.*Outstanding work/s)
  assert.throws(() => switchContext('copilot', messages.slice(0, 3)), /verify/)
  const repeated = messages.map(item => ({ ...item, text: 'short message '.repeat(10) }))
  assert.throws(() => switchContext('copilot', Array(500).fill(repeated).flat()), /size/)
})

test('Copilot honors the current workspace and refuses a second independent conversation', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-history-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const id = randomUUID()
  const root = join(cwd, 'session-state', id)
  await mkdir(root, { recursive: true })
  const program = { command: '', prefixArgs: [], env: { COPILOT_HOME: cwd }, cwd }
  const read = () => switchHistory({ cli: 'copilot', id, pid: null }, program)
  await assert.rejects(read(), error => !String(error).includes(root) && /verify/.test(String(error)))
  const start = (sessionId: string) => ({ type: 'session.start', data: { sessionId, context: { cwd: join(cwd, 'old') } } })
  const messages = [{ type: 'user.message', data: { content: 'Hello' } }, { type: 'assistant.message', data: { content: 'Hi' } }]
  const write = (...records: object[]) => writeFile(join(root, 'events.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
  await write(start(id), { ...start(randomUUID()), agentId: 'child' }, ...messages)
  await assert.rejects(read(), /verify/)
  await writeFile(join(root, 'workspace.yaml'), 'cwd: ' + cwd + '\n')
  assert.equal((await read()).turns.length, 2)
  const error = { type: 'session.error', data: {} }
  await write(start(id), messages[0]!, error, { ...error, agentId: 'child' }, messages[1]!)
  assert.equal((await read()).turns.length, 2)
  await write(start(id), ...messages, { ...error, agentId: 'child' })
  assert.equal((await read()).turns.length, 2)
  await write(start(id), ...messages, error)
  await assert.rejects(read(), /verify/)
  await write(start(id), messages[0]!, { type: 'assistant.message', data: { content: 'Checking', toolRequests: [{}] } },
    { type: 'assistant.turn_end' })
  await assert.rejects(read(), /verify/)
  await write(start(id), ...messages, start(randomUUID()), ...messages)
  await assert.rejects(read(), /verify/)
})

test('a running Claude Code session is confirmed by its own file, or else by the list that the CLI prints', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-owner-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const id = randomUUID(), pid = process.pid
  const source = { cli: 'claude', id, pid } as const
  const listed = (sessions: unknown) => ({ command: process.execPath,
    prefixArgs: ['-e', `console.log(process.argv.slice(1).join(' ') === 'agents --json' ? ${JSON.stringify(JSON.stringify(sessions))} : '')`, '--'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: cwd }, cwd })
  const own = { pid, sessionId: id, cwd, kind: 'interactive' }
  await checkSourceOwner(source, listed([{ ...own, pid: pid + 1 }, own]))
  for (const sessions of [[], null, [own, own], [{ ...own, sessionId: randomUUID() }], [{ ...own, cwd: tmpdir() }], [{ ...own, pid: String(pid) }]]) {
    await assert.rejects(checkSourceOwner(source, listed(sessions)), /verify/, JSON.stringify(sessions))
  }
  // Without the command there is nobody to ask.
  await assert.rejects(checkSourceOwner(source, { cwd, env: { CLAUDE_CONFIG_DIR: cwd } }), /verify/)
  await mkdir(join(cwd, 'sessions'))
  const file = join(cwd, 'sessions', pid + '.json')
  await writeFile(file, JSON.stringify(own))
  await checkSourceOwner(source, { cwd, env: { CLAUDE_CONFIG_DIR: cwd } })
  await writeFile(file, JSON.stringify({ ...own, sessionId: randomUUID() }))
  await assert.rejects(checkSourceOwner(source, listed([own])), /verify/, 'a file that names another session is an answer')
})

test('Claude continuation follows the active lineage and refuses missing parents or a different saved receipt', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-history-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const root = join(cwd, 'projects', 'example')
  await mkdir(root, { recursive: true })
  const id = randomUUID()
  const program = { command: '', prefixArgs: [], env: { CLAUDE_CONFIG_DIR: cwd }, cwd }
  const source = { cli: 'claude', id, pid: null } as const
  const entry = (uuid: string, parentUuid: string | null, role: string, content: string) =>
    JSON.stringify({ sessionId: id, cwd, uuid, parentUuid, type: role, message: { role, content } })
  const write = (...lines: string[]) => writeFile(join(root, id + '.jsonl'), lines.join('\n') + '\n')
  const user = entry('1', null, 'user', 'What is the codename?')
  const reply = entry('3', '1', 'assistant', 'Bluebird')
  await write(user, entry('2', '1', 'assistant', 'Discarded'), reply)
  const history = await switchHistory(source, program)
  assert.deepEqual(history.turns.map(turn => turn.text), ['What is the codename?', 'Bluebird'])
  await assert.rejects(verifyContinuation(program, history, { cli: 'claude', title: 'test', operation: randomUUID() }, id), /confirm/)
  const tool = JSON.stringify({ sessionId: id, cwd, uuid: '4', parentUuid: '3', type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', content: 'data' }] } })
  await write(user, reply, tool)
  await assert.rejects(switchHistory(source, program), /verify/)
  const boundary = JSON.stringify({ sessionId: id, cwd, uuid: '4', parentUuid: null, logicalParentUuid: '3',
    type: 'system', subtype: 'compact_boundary' })
  const summary = JSON.stringify({ ...JSON.parse(entry('5', '4', 'user', 'Compact summary')), isCompactSummary: true })
  await write(user, reply, boundary, summary, entry('6', '5', 'user', 'Remember?'), entry('7', '6', 'assistant', 'Yes.'))
  assert.deepEqual((await switchHistory(source, program)).turns.map(turn => turn.text),
    ['What is the codename?', 'Bluebird', 'Remember?', 'Yes.'])
  await write(reply)
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, entry('4', '3', 'user', 'Do more'))
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, 'sensitive invalid record')
  await assert.rejects(switchHistory(source, program), error => !String(error).includes('sensitive') && /verify/.test(String(error)))
})
