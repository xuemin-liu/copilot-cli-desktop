import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs, { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { antigravityConversation, antigravityFiles } from './conversation-antigravity.js'
import { ConversationReader } from './conversation-reader.js'
import { linuxConversationView } from './wsl-linux-conversation.js'

const id = randomUUID()
const question = 'Describe 🛠️\nthis change'
const answer = 'Done\n\n~~~js\n  console.log("yes")\n~~~'
const completed = { prompts: [question], updates: [], answer, state: 'complete' }
const pending = { prompts: [question], updates: [], answer: null, state: 'pending' }
const ready = { kind: 'ready', turns: [completed] }
// The Antigravity fixture has planner text before its answer.
const planned = { ...completed, updates: [{ after: 1, text: 'Working…' }] }
const plannedReady = { kind: 'ready', turns: [planned] }
const line = (record: object) => JSON.stringify(record) + '\n'

async function folder(t: TestContext, beforeRemove?: () => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-reader-')))
  t.after(async () => {
    await beforeRemove?.()
    await rm(home, { recursive: true, force: true })
  })
  return home
}

async function claude(home: string, pid: number) {
  const project = join(home, 'projects', 'project')
  await mkdir(project, { recursive: true })
  await mkdir(join(home, 'sessions'))
  const owner = join(home, 'sessions', pid + '.json')
  const file = join(project, id + '.jsonl')
  await writeFile(owner, JSON.stringify({ sessionId: id, pid, cwd: home }))
  const base = { sessionId: id, cwd: home }
  const user = line({ ...base, type: 'user', parentUuid: null, uuid: 'a', promptSource: 'typed',
    origin: { kind: 'human' }, message: { role: 'user', content: question } })
  const reply = line({ ...base, type: 'assistant', parentUuid: 'a', uuid: 'b',
    message: { role: 'assistant', id: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] } })
  await writeFile(file, user + reply)
  return { file, user, reply, owner }
}

test('Claude reader follows complete records, rebuilds on rewrite and checks ownership and workspace', async t => {
  const cwd = await folder(t)
  const pid = process.pid
  const { file, user, reply, owner } = await claude(cwd, pid)
  const source = { cli: 'claude', id, pid, cwd, env: { CLAUDE_CONFIG_DIR: cwd } } as const
  const reader = new ConversationReader(source)
  await writeFile(file, user + reply.slice(0, -1))
  const first = await reader.read()
  assert.deepEqual(first, { kind: 'ready', turns: [pending] })
  await appendFile(file, '\n')
  assert.deepEqual(await reader.read(), ready)
  assert.deepEqual(first, { kind: 'ready', turns: [pending] })
  assert.deepEqual(await new ConversationReader(source).read(), ready)
  await appendFile(file, user + reply)
  assert.deepEqual(await reader.read(), ready, 'duplicate UUIDs after reconnect')
  await writeFile(file, user.replace('Describe', 'Rewrite'))
  assert.deepEqual(await reader.read(), { kind: 'ready', turns: [{ ...pending, prompts: [question.replace('Describe', 'Rewrite')] }] })
  await appendFile(file, 'malformed\n')
  assert.equal((await reader.read()).kind, 'unsupported')
  await writeFile(file, user + reply)
  assert.deepEqual(await reader.read(), ready)
  await writeFile(owner, JSON.stringify({ sessionId: randomUUID(), pid, cwd }))
  assert.equal((await reader.read()).kind, 'unverified', 'a /resume can leave the old file untouched')
  await writeFile(owner, JSON.stringify({ sessionId: id, pid, cwd }))
  await writeFile(file, user.replace(JSON.stringify(cwd), JSON.stringify(tmpdir())))
  assert.equal((await reader.read()).kind, 'unsupported')
  assert.equal((await new ConversationReader({ ...source, id: '../invalid' }).read()).kind, 'unverified')
})

test('Claude verifies the launch folder even when a shell tool changes directory mid-turn', async t => {
  const cwd = await folder(t)
  const pid = process.pid
  const { file, user, reply } = await claude(cwd, pid)
  const subfolder = join(cwd, 'src')
  await mkdir(subfolder)
  const changed = (line: string) => line.replace(JSON.stringify(cwd), JSON.stringify(subfolder))
  const reader = new ConversationReader({ cli: 'claude', id, cwd, pid, env: { CLAUDE_CONFIG_DIR: cwd } })
  await writeFile(file, user)
  assert.deepEqual(await reader.read(), { kind: 'ready', turns: [pending] })
  await appendFile(file, changed(reply))
  assert.deepEqual(await reader.read(), ready)
  await writeFile(file, changed(user) + reply)
  assert.equal((await reader.read()).kind, 'unsupported', 'a later matching directory cannot prove the launch folder')
})

// Keep the filesystem's actual identity and size. Only this log's write times
// stay fixed, as they can for two writes close together.
async function withFixedLogTimes(t: TestContext, check: (reader: ConversationReader, log: Awaited<ReturnType<typeof claude>>) => Promise<void>) {
  const cwd = await folder(t)
  const pid = process.pid
  const log = await claude(cwd, pid)
  const reader = new ConversationReader({ cli: 'claude', id, cwd, pid, env: { CLAUDE_CONFIG_DIR: cwd } })
  const lstat = fs.lstat
  const { mtimeMs, ctimeMs } = await lstat(log.file)
  try {
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
      const info = await lstat(...args)
      if (args[0] === log.file) Object.assign(info, { mtimeMs, ctimeMs })
      return info
    })
    syncBuiltinESMExports()
    await check(reader, log)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}

test('Claude rechecks the prompt and launch folder on a same-size rewrite with unchanged timestamps', t =>
  withFixedLogTimes(t, async (reader, { file, user, reply }) => {
    // The changed prompt sits outside the first and last 4 KiB.
    const padding = ' '.repeat(16 * 1024)
    const log = padding + user + padding + reply
    await writeFile(file, log)
    const first = await reader.read()
    assert.deepEqual(first, ready)
    assert.equal(await reader.read(), first)
    await writeFile(file, log.replace('Describe', 'Rephrase'))
    assert.deepEqual(await reader.read(), { kind: 'ready', turns: [{ ...completed, prompts: [question.replace('Describe', 'Rephrase')] }] })

    const { cwd } = reader.source
    const subfolder = join(cwd, 'src')
    await mkdir(subfolder)
    const changed = (record: string) => record.replace(JSON.stringify(cwd), JSON.stringify(subfolder))
    await writeFile(file, user + changed(reply))
    assert.deepEqual(await reader.read(), ready)
    await writeFile(file, changed(user) + reply)
    assert.equal((await reader.read()).kind, 'unsupported')
  }))

test('Claude notices a final newline replacing a space even when no complete records were cached', t =>
  withFixedLogTimes(t, async (reader, { file, user, reply }) => {
    await writeFile(file, user.slice(0, -1) + ' ')
    assert.equal((await reader.read()).kind, 'waiting')
    await writeFile(file, user)
    assert.deepEqual(await reader.read(), { kind: 'ready', turns: [pending] })
    await appendFile(file, reply.slice(0, -1) + ' ')
    assert.deepEqual(await reader.read(), { kind: 'ready', turns: [pending] })
    await writeFile(file, user + reply)
    assert.deepEqual(await reader.read(), ready)
  }))

test('Claude reuses an unchanged limit result and recovers after a same-size rewrite', t =>
  withFixedLogTimes(t, async (reader, { file, user, reply }) => {
    const long = user.replace('Describe', 'x'.repeat(512 * 1024))
    await writeFile(file, long)
    const limited = await reader.read()
    assert.equal(limited.kind, 'limit')
    assert.equal(await reader.read(), limited)
    await writeFile(file, user.trimEnd().padEnd(long.length - 1) + '\n')
    assert.deepEqual(await reader.read(), { kind: 'ready', turns: [pending] })
    await appendFile(file, reply)
    assert.deepEqual(await reader.read(), ready)
  }))

function database(file: string, setup: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file)
  try { setup(db) } finally { db.close() }
}

async function antigravity(home: string) {
  const root = join(home, 'antigravity-cli')
  const index = join(root, 'conversation_summaries.db')
  const trajectory = join(root, 'conversations', id + '.db')
  await mkdir(join(root, 'conversations'), { recursive: true })
  database(trajectory, db => {
    db.exec('CREATE TABLE trajectory_meta(cascade_id); CREATE TABLE parent_references(parent); CREATE TABLE steps(idx,step_type,status)')
    db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id)
    db.exec('INSERT INTO steps VALUES (0,14,3),(1,15,3),(2,20,3),(3,15,3)')
  })
  database(index, db => {
    db.exec('CREATE TABLE conversation_summaries(conversation_id,workspace_uris,parent_conversation_id,nesting_depth,non_top_level,status,not_fully_idle,has_waiting_steps);'
      + 'CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id,chunk_index,user_body,user_step_byte_offsets,agent_body,agent_step_byte_offsets)')
    db.prepare("INSERT INTO conversation_summaries VALUES (?,?,'',0,0,'CASCADE_RUN_STATUS_IDLE',0,0)")
      .run(id, JSON.stringify([pathToFileURL(home).href]))
    const progress = 'Working…'
    db.prepare('INSERT INTO conversations_fts VALUES (?,0,?,?,?,?)').run(id, question, Buffer.from('[[0,0]]'),
      progress + answer, Buffer.from(JSON.stringify([[1, 0], [3, Buffer.byteLength(progress)]])))
  })
  return { trajectory, index }
}

test('Antigravity checks native steps against indexed UTF-8 bytes and shows earlier planner output only as an update', async t => {
  const cwd = await folder(t)
  const { index, trajectory } = await antigravity(cwd)
  const files = await antigravityFiles(id, { ANTIGRAVITY_GEMINI_DIR: cwd })
  const read = (folder = cwd) => antigravityConversation(id, folder, files)
  const update = (sql: string) => database(trajectory, db => db.exec(sql))
  assert.deepEqual(await read(), plannedReady)
  await assert.rejects(read(tmpdir()))
  update('INSERT INTO steps VALUES (4,14,3),(5,15,3),(6,21,3),(7,15,3)')
  database(index, db => {
    db.prepare('INSERT INTO conversations_fts VALUES (?,1,?,?,?,?)')
      .run(id, question, Buffer.from('[[4,0]]'), 'Progress', Buffer.from('[[5,0]]'))
  })
  const updates = [{ after: 1, text: 'Progress' }]
  const said = [...updates, { after: 1, text: answer }]
  const unavailable = { kind: 'ready', turns: [planned, { ...pending, state: 'unconfirmed', updates }] }
  assert.deepEqual(await read(), unavailable, 'the index is behind the trajectory')
  database(index, db => {
    db.prepare('INSERT INTO conversations_fts VALUES (?,2,?,?,?,?)').run(id, '', Buffer.from('[]'), answer, Buffer.from('[[7,0]]'))
    db.exec('UPDATE conversation_summaries SET has_waiting_steps = 1')
  })
  assert.deepEqual(await read(), { kind: 'ready', turns: [planned, { ...pending, updates: said }] })
  database(index, db => db.exec('UPDATE conversation_summaries SET has_waiting_steps = 0'))
  assert.deepEqual(await read(), { kind: 'ready', turns: [planned, { ...completed, updates }] })
  update('UPDATE steps SET status = 4 WHERE idx = 7')
  assert.deepEqual(await read(), unavailable, 'interrupted planner')
  update('UPDATE steps SET status = 3; INSERT INTO steps VALUES (8,132,3)')
  assert.deepEqual(await read(), { kind: 'ready', turns: [planned, { ...pending, state: 'unconfirmed', updates: said }] }, 'unknown trailing step')
  database(index, db => db.exec('UPDATE conversation_summaries SET non_top_level = 1'))
  await assert.rejects(read())
  database(index, db => {
    db.exec('UPDATE conversation_summaries SET non_top_level = 0')
    db.prepare('UPDATE conversations_fts SET user_step_byte_offsets = ? WHERE chunk_index = 0').run(Buffer.from('[[0,1]]'))
  })
  await assert.rejects(read())
  database(index, db => db.exec('DROP TABLE conversations_fts'))
  await assert.rejects(read())
})

test('Antigravity ignores transient WAL housekeeping, but detects committed changes in an active WAL', async t => {
  const cwd = await folder(t)
  const env = { ANTIGRAVITY_GEMINI_DIR: cwd }
  const { index, trajectory } = await antigravity(cwd)
  for (const file of [index, trajectory]) database(file, db => db.exec('PRAGMA journal_mode=WAL'))
  const stamp = async () => (await antigravityFiles(id, env)).stamp
  const before = await stamp()
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await antigravityConversation(id, cwd, await antigravityFiles(id, env)), plannedReady)
    assert.equal(await stamp(), before)
  }
  const writer = new DatabaseSync(index)
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0; UPDATE conversation_summaries SET has_waiting_steps=1')
    const changed = await stamp()
    assert.notEqual(changed, before)
    assert.deepEqual(await antigravityConversation(id, cwd, await antigravityFiles(id, env)), { kind: 'ready', turns: [
      { ...pending, updates: [...planned.updates, { after: 1, text: answer }] }] })
    assert.equal(await stamp(), changed)
    writer.exec('UPDATE conversation_summaries SET has_waiting_steps=0')
    assert.notEqual(await stamp(), changed)
    assert.deepEqual(await antigravityConversation(id, cwd, await antigravityFiles(id, env)), plannedReady)
  } finally { writer.close() }
})

for (const fixture of ['copilot', 'claude', 'codex', 'antigravity', 'antigravity-presence'] as const) {
  test('conversation reader verifies the live ' + fixture + ' launch in its own workspace', {
    skip: !['linux', 'darwin', 'win32'].includes(process.platform),
  }, async t => {
    const cli = fixture === 'antigravity-presence' ? 'antigravity' : fixture
    let holder: ChildProcess | undefined
    const home = await folder(t, async () => {
      // Windows cannot remove a running child process's working directory.
      if (!holder?.pid || holder.exitCode !== null || holder.signalCode !== null) return
      const stopped = once(holder, 'exit')
      holder.kill()
      await stopped
    })
    const original = process.env
    t.after(() => { process.env = original })
    const env = { HOME: home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: home, CODEX_HOME: home, COPILOT_HOME: home, ANTIGRAVITY_GEMINI_DIR: home }
    const ready = { kind: 'ready', turns: [cli === 'antigravity' ? planned : completed] }
    const linux = process.platform === 'linux'
    if (linux) process.env = env
    const launchId = randomUUID()
    let store = ''
    if (cli === 'antigravity') {
      const { index, trajectory } = await antigravity(home)
      for (const file of [index, trajectory]) database(file, db => db.exec('PRAGMA journal_mode=WAL'))
      store = trajectory
      if (fixture === 'antigravity-presence') {
        const presence = join(home, 'antigravity-cli', 'presence')
        await mkdir(presence)
        store = join(presence, id + '.lock')
      }
    }
    if (cli === 'codex') {
      const folder = join(home, 'sessions', '2026', '12', '28')
      await mkdir(folder, { recursive: true })
      store = join(folder, 'rollout-2026-12-28T12-00-00-' + id + '.jsonl')
      const event = (type: string, data: object = {}) => line({ type: 'event_msg', payload: { type, turn_id: 'a', ...data } })
      await writeFile(store, line({ type: 'session_meta', payload: { id, cwd: home, source: 'cli', thread_source: 'user' } })
        + event('task_started') + event('user_message', { message: question })
        + line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer }] } })
        + event('task_complete'))
    }
    const script = 'if (process.argv[1]) require("node:fs").openSync(process.argv[1], "a"); console.log("ready"); process.stdin.resume()'
    const child = linux
      ? spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3" "$4"', 'sh', launchId, process.execPath, script, store], { cwd: home })
      : spawn(process.execPath, ['-e', script, store], { cwd: home, windowsHide: true })
    holder = child
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('Fixture exited') })])
    assert.ok(child.pid)
    if (cli === 'claude') await claude(home, child.pid)
    if (cli === 'copilot') {
      const dir = join(home, 'session-state', id)
      await mkdir(dir, { recursive: true })
      const event = (type: string, data: object) => line({ type, data })
      store = join(dir, 'events.jsonl')
      await writeFile(join(dir, 'inuse.' + child.pid + '.lock'), '')
      await writeFile(join(dir, 'workspace.yaml'), 'cwd: ' + home + '\n')
      await writeFile(store, event('session.start', { sessionId: id, context: { cwd: home }, startTime: new Date().toISOString() })
        + event('user.message', { interactionId: 'i', content: question }) + event('assistant.turn_start', { turnId: 'a' })
        + event('assistant.message', { phase: 'final_answer', interactionId: 'i', content: answer }) + event('assistant.turn_end', { turnId: 'a' }))
    }
    const before = store && await readFile(store)
    const local = { id, cli, cwd: home, env, pid: child.pid }
    const reader = new ConversationReader(local)
    assert.deepEqual(await reader.read(), ready)
    assert.deepEqual(await reader.read(), ready)
    assert.notDeepEqual(await new ConversationReader({ ...local, cwd: tmpdir() }).read(), ready)
    const source = { id, cli, launchId }
    const request = { op: 'conversation-view', source, project: home } as const
    if (linux) {
      assert.deepEqual(await linuxConversationView(home, request), ready)
      assert.deepEqual(await linuxConversationView(home, request), ready)
      assert.notDeepEqual(await linuxConversationView(tmpdir(), { ...request, project: tmpdir() }), ready)
      await assert.rejects(linuxConversationView(home, { ...request, source: { ...source, launchId: randomUUID() } }))
    }
    if (store) assert.deepEqual(await readFile(store), before)
    const exit = once(child, 'exit')
    child.stdin.end()
    await exit
    if (linux) await assert.rejects(linuxConversationView(home, request))
  })
}
