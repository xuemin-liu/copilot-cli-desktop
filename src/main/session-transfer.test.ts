import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { readTransfer } from './session-transfer.js'
import { importTransfer, writeTransfer } from './session-transfer-file.js'
import { MAX_TRANSFER_BYTES, MAX_TRANSFER_CHARS, transferPrompt, validateTransfer, type SessionTransfer } from './session-transfer-format.js'

const id = '12345678-1234-4234-8234-123456789012'
const other = '22345678-1234-4234-8234-123456789012'
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const example: SessionTransfer = { version: 1, cli: 'copilot', text: 'Check the fixtures.', partial: false }

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'session-transfer-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'removed-project')
  const env = { COPILOT_HOME: home, CLAUDE_CONFIG_DIR: home, CODEX_HOME: home, ANTIGRAVITY_GEMINI_DIR: home }
  async function roundTrip(data: SessionTransfer | null) {
    assert.ok(data)
    const path = join(home, 'out.json')
    await writeTransfer(path, data)
    assert.deepEqual(await importTransfer(path), data)
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0)
    assert.ok(!(await readFile(path, 'utf8')).includes(id))
    return data
  }
  return { home, cwd, env, roundTrip }
}

test('Copilot exports multiline root text and code, removes controls and common secrets, and honors updated cwd', async t => {
  const { home, cwd, env, roundTrip } = await fixture(t)
  const directory = join(home, 'session-state', id)
  await mkdir(directory, { recursive: true })
  const code = '~~~ts\n  const hash = "' + 'a'.repeat(40) + '"\n~~~'
  await writeFile(join(directory, 'events.jsonl'), lines(
    { type: 'session.start', data: { sessionId: id, context: { cwd: home } } },
    { type: 'user.message', data: { content: 'Check\n' + code + '\ntoken=SENSITIVE' } },
    { type: 'tool.execution_complete', data: { content: 'SENSITIVE' } },
    { type: 'session.start', agentId: 'nested', data: { sessionId: other } },
    { type: 'session.start', data: { sessionId: other, parentToolCallId: 'child' } },
    { type: 'assistant.message', agentId: 'nested', data: { content: 'SENSITIVE' } },
    { type: 'assistant.message', data: { content: 'OK\x1b[201~\u202E\n-----BEGIN PRIVATE KEY-----\nSENSITIVE\n-----END PRIVATE KEY-----' } },
  ))
  const load = () => readTransfer('copilot', id, cwd, env)
  assert.equal(await load(), null)
  await writeFile(join(directory, 'workspace.yaml'), 'cwd: ' + JSON.stringify(cwd))
  const result = await roundTrip(await load())
  assert.ok(result.text.includes(code))
  assert.match(result.text, /Assistant\nOK/)
  assert.doesNotMatch(result.text, /SENSITIVE|\x1b|\u202E|201~/)
  assert.equal(await readTransfer('copilot', '../outside', cwd, env), null)
  await writeFile(join(directory, 'events.jsonl'), lines({ type: 'session.start', data: { sessionId: other } }), { flag: 'a' })
  assert.equal(await load(), null)
})

test('Claude text parts exclude local command output, tool results, side chains and mismatched IDs', async t => {
  const { home, cwd, env, roundTrip } = await fixture(t)
  const folder = join(home, 'projects', 'fixture')
  await mkdir(folder, { recursive: true })
  const user = { type: 'user', cwd, sessionId: id, message: { role: 'user', content: 'hello' } }
  const log = lines(user, { ...user, sessionId: other }, { ...user, isMeta: true }, { ...user, isSidechain: true },
    { ...user, message: { role: 'user', content: '<local-command-stdout>secret' } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', content: [
      { type: 'tool_result', text: 'secret' }, { type: 'thinking', text: 'secret' }, { type: 'text', text: 'world' },
    ] } })
  await writeFile(join(folder, id + '.jsonl'), log)
  const result = await roundTrip(await readTransfer('claude', id, cwd, env))
  assert.equal(result.text, 'User\nhello\n\nAssistant\nworld')
  await mkdir(cwd)
  const alias = join(home, 'alias')
  await symlink(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await readTransfer('claude', id, alias, env), result)
  const duplicate = join(home, 'projects', 'second')
  await mkdir(duplicate)
  await writeFile(join(duplicate, id + '.jsonl'), log)
  assert.equal(await readTransfer('claude', id, cwd, env), null)
})

test('Codex keeps the original goal and recent final answers across a byte gap without harness context', async t => {
  const { home, cwd, env, roundTrip } = await fixture(t)
  const day = join(home, 'sessions', '2026', '12', '10')
  await mkdir(day, { recursive: true })
  const path = join(day, 'rollout-fixture-' + id + '.jsonl')
  const meta = (id: string) => ({ type: 'session_meta', payload: { id, cwd } })
  const answer = (phase: string, text: string) => ({ type: 'response_item', payload: {
    type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }],
  } })
  await writeFile(path, lines(meta(other), answer('final_answer', 'wrong')))
  assert.equal(await readTransfer('codex', id, cwd, env), null)
  await writeFile(path, lines(meta(id),
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'First' }] } } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(5 * 1024 * 1024) } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'secret' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Next' } },
    answer('commentary', 'secret'), answer('final_answer', 'Done')))
  const result = await roundTrip(await readTransfer('codex', id, cwd, env))
  assert.equal(result.partial, true)
  assert.match(result.text, /First.*Next.*Done/s)
  assert.doesNotMatch(result.text, /secret/)
})

test('Antigravity interleaves UTF-8 indexed steps across chunks, excludes children and labels index partial', async t => {
  const { home, cwd, env, roundTrip } = await fixture(t)
  const root = join(home, 'antigravity-cli')
  await mkdir(root)
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  try {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id, workspace_uris, parent_conversation_id, nesting_depth);
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id, chunk_index, user_body, user_step_byte_offsets, agent_body, agent_step_byte_offsets)`)
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, '', 0)").run(id, JSON.stringify([pathToFileURL(cwd).href]))
    const insert = db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?, ?)')
    insert.run(id, 0, '你好\nNext', Buffer.from('[[0,0],[2,7]]'), 'Hi', Buffer.from('[[1,0]]'))
    insert.run(id, 1, 'Last', Buffer.from('[[4,0]]'), 'Yes\nDone', Buffer.from('[[3,0],[5,4]]'))
    const result = await roundTrip(await readTransfer('antigravity', id, cwd, env))
    assert.equal(result.partial, true)
    assert.match(result.text, /你好.*Hi.*Next.*Yes.*Last.*Done/s)
    assert.equal(result.text.match(/你好/g)?.length, 1)
    for (let i = 2; i < 40; i++) insert.run(id, i, 'question ' + i, Buffer.from(JSON.stringify([[i + 10, 0]])), null, null)
    insert.run(id, 40, null, null, 'Latest', Buffer.from('[[50,0]]'))
    const long = await readTransfer('antigravity', id, cwd, env)
    assert.match(long!.text, /你好.*question 39.*Latest/s)
    assert.equal(await readTransfer('antigravity', id, home, env), null)
    db.exec('UPDATE conversation_summaries SET nesting_depth = 1')
    assert.equal(await readTransfer('antigravity', id, cwd, env), null)
  } finally { db.close() }
})

test('transfer file and edited preview reject unknown authority, controls, oversized or malformed input and overwrites', async t => {
  const { home, roundTrip } = await fixture(t)
  await roundTrip(example)
  const path = join(home, 'out.json')
  await assert.rejects(writeTransfer(path, { ...example, text: 'replace' }), /new name/)
  assert.deepEqual(await importTransfer(path), example)
  for (const bad of [{ version: 2 }, { cli: 'shell' }, { partial: 0 }, { cwd: home }, { flags: [] },
    { text: '\x1b[201~\r' }, { text: 'x\u202E' }, { text: ' ' }, { text: 'a'.repeat(MAX_TRANSFER_CHARS + 1) }]) {
    const value = { ...example, ...bad }
    assert.throws(() => validateTransfer(value), /Invalid/)
    await writeFile(path, JSON.stringify(value))
    await assert.rejects(importTransfer(path), /Invalid/)
  }
  assert.throws(() => transferPrompt({ ...example, text: 'unsafe\x00' }))
  assert.match(transferPrompt(example), /background.*\n\nCheck the fixtures\.\n\n\[End of imported conversation\]$/)
  await writeFile(path, Buffer.alloc(MAX_TRANSFER_BYTES + 1))
  await assert.rejects(importTransfer(path), /256 KiB/)
  await writeFile(path, '{bad')
  await assert.rejects(importTransfer(path), /UTF-8/)
  await assert.rejects(importTransfer(home), /regular file/)
  if (process.platform !== 'win32') {
    await symlink(path, join(home, 'link'))
    await assert.rejects(importTransfer(join(home, 'link')), /regular file/)
  }
})

test('bounded previews retain the first prompt and latest reply and flag incomplete records', async t => {
  const { home, cwd, env, roundTrip } = await fixture(t)
  const directory = join(home, 'session-state', id)
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'events.jsonl')
  const start = { type: 'session.start', data: { sessionId: id, context: { cwd } } }
  const prompt = { type: 'user.message', data: { content: 'original goal' } }
  const answer = (content: string) => ({ type: 'assistant.message', data: { content } })
  await writeFile(path, lines(start, prompt, ...Array.from({ length: 230 }, (_, i) => answer('reply-' + i)), answer('final')))
  const load = () => readTransfer('copilot', id, cwd, env)
  const result = await roundTrip(await load())
  assert.equal(result.partial, true)
  assert.match(result.text, /original goal.*final/s)
  assert.doesNotMatch(result.text, /reply-0/)
  assert.equal(result.text.split('Assistant\n').length, 200)
  await writeFile(path, lines(start, prompt, answer('💡 '.repeat(MAX_TRANSFER_CHARS))) + '{"type":')
  const long = validateTransfer(await load())
  assert.ok(long.text.length <= MAX_TRANSFER_CHARS)
  assert.equal(long.partial, true)
  if (process.platform !== 'win32') {
    await rm(path)
    await symlink(join(home, 'out.json'), path)
    await assert.rejects(load(), /regular file/)
  }
})
