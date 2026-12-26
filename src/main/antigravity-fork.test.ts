import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { antigravityDataRoot, type AgentCliResolution } from './agent-cli.js'
import { assertAntigravityForkVersion, checkAntigravityForkStore, forkAntigravitySession } from './antigravity-fork.js'
import { LinuxDiscoveries, linuxSession } from './wsl-linux-session.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { readJsonLines } from './cli-model-catalog.js'

const resolution: AgentCliResolution = { cli: 'antigravity', command: 'agy', prefixArgs: [], version: '1.6.4', error: null, resolvedPath: null }
const cap = { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } }

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'desktop agy fork '))
  const env = { ANTIGRAVITY_GEMINI_DIR: join(cwd, '.gemini') }
  const root = antigravityDataRoot(env)
  await mkdir(join(root, 'conversations'), { recursive: true })
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  t.after(async () => {
    db.close()
    await rm(cwd, { recursive: true, force: true })
  })
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT DEFAULT '',
    nesting_depth INTEGER DEFAULT 0, non_top_level INTEGER DEFAULT 0, status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
    not_fully_idle INTEGER DEFAULT 0, has_waiting_steps INTEGER DEFAULT 0)`)
  const file = (id: string) => join(root, 'conversations', id + '.db')
  const save = (id: string, paths = [pathToFileURL(cwd).href]) => {
    db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)').run(id, JSON.stringify(paths))
    const session = new DatabaseSync(file(id))
    session.exec('CREATE TABLE trajectory_meta (cascade_id TEXT)')
    session.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id)
    session.close()
  }
  const source = randomUUID()
  save(source)
  const sent: object[] = []
  let copies = 0
  const run = (messages: Record<string, unknown>[], copy?: () => void, signal?: AbortSignal) => {
    const exchange: typeof readJsonLines = async (cli, args, folder, environment, processMessages, stop) => {
      assert.equal(cli, resolution)
      assert.deepEqual(args, ['acp', '--stdio', '--include-default-customizations=false'])
      assert.equal(folder, cwd)
      assert.equal(environment, env)
      assert.ok(stop)
      return processMessages(message => {
        sent.push(message)
        if ('method' in message && message.method === 'session/fork') copy?.()
      }, async () => messages.shift()!)
    }
    return forkAntigravitySession(resolution, cwd, env, source, async () => { copies++ }, signal, exchange)
  }
  return { cwd, env, db, file, source, save, run, sent, copies: () => copies }
}

test('Antigravity rejects unsupported versions before starting ACP', () => {
  for (const version of [null, 'unknown', '1.5.23', '1.6.3', '1.6.4-rc.1']) assert.throws(() => assertAntigravityForkVersion(version), /1.6.4/)
  for (const version of ['1.6.4', '1.10.0', '2.0.0']) assertAntigravityForkVersion(version)
})

test('Antigravity copies only through ACP, refuses server callbacks and leaves the source intact', async t => {
  const { cwd, file, source, save, run, sent, copies } = await fixture(t)
  const before = await readFile(file(source))
  const id = randomUUID()
  assert.equal(await run([cap, { jsonrpc: '2.0', id: 2, method: 'session/request_permission' },
    { jsonrpc: '2.0', method: 'session/update' }, { jsonrpc: '2.0', id: 2, result: { sessionId: id } }], () => save(id)), id)
  assert.equal(copies(), 1)
  assert.deepEqual(sent, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/fork', params: { sessionId: source, cwd, mcpServers: [] } },
    { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Unsupported request' } },
  ])
  assert.deepEqual(await readFile(file(source)), before)
})

test('Antigravity refuses unsupported, mismatched, reused, missing or misplaced fork IDs', async t => {
  const { source, save, run, copies } = await fixture(t)
  await assert.rejects(run([{ jsonrpc: '2.0', id: 1, result: {} }]), /Update/)
  await assert.rejects(run([cap], undefined, AbortSignal.abort()), /could not complete/)
  assert.equal(copies(), 0)
  await assert.rejects(run([cap, { jsonrpc: '2.0', id: 2, error: { code: -32000 } }]), /Sign in/)
  const existing = randomUUID()
  save(existing)
  const response = (sessionId: unknown) => ({ jsonrpc: '2.0', id: 2, result: { sessionId } })
  for (const id of [existing, null, '../bad', source.toUpperCase()]) {
    await assert.rejects(run([cap, response(id)]), /independent/)
  }
  await assert.rejects(run([cap, { ...response(randomUUID()), id: 9 }]), /independent/)
  const missing = randomUUID()
  await assert.rejects(run([cap, response(missing)]), new RegExp(missing))
  await assert.rejects(run([cap, response(missing)], () => save(missing, [pathToFileURL(tmpdir()).href])), /verified/)
})

test('Antigravity requires an idle, top-level session with an exact folder and a matching store', async t => {
  const { db, file, cwd, env, source, save } = await fixture(t)
  const check = (id: string) => checkAntigravityForkStore(id, cwd, env)
  for (const field of ['non_top_level = 1', 'nesting_depth = 1', "parent_conversation_id = 'parent'", 'not_fully_idle = 1',
    'has_waiting_steps = 1', "status = 'RUNNING'", "workspace_uris = 'invalid'"]) {
    const id = randomUUID()
    save(id)
    db.prepare('UPDATE conversation_summaries SET ' + field + ' WHERE conversation_id = ?').run(id)
    await assert.rejects(check(id), /verify/)
  }
  for (const uri of ['bad', pathToFileURL(tmpdir()).href]) {
    const id = randomUUID()
    save(id, [pathToFileURL(cwd).href, uri])
    await assert.rejects(check(id), /verify/)
  }
  await writeFile(file(source), 'invalid')
  await assert.rejects(check(source), /verify/)
  await rm(file(source))
  await assert.rejects(check(source), /verify/)
})

test('Linux verifies the live Antigravity owner, reserves the copy and resumes only that ID', { skip: process.platform !== 'linux' }, async t => {
  const { cwd, env, source, file } = await fixture(t)
  const home = process.env
  const bin = join(cwd, '.local', 'bin')
  await mkdir(bin, { recursive: true })
  process.env = { HOME: cwd, PATH: bin, ...env }
  t.after(() => { process.env = home })
  const launch = randomUUID()
  const child = randomUUID()
  const owner = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3" "$4"', 'test',
    launch, process.execPath, 'require("node:fs").openSync(process.argv[1], "r+"); console.log("ready"); process.stdin.resume()', file(source)],
  { cwd, stdio: 'pipe' })
  t.after(() => { owner.kill() })
  await once(owner.stdout, 'data')
  await writeFile(join(bin, 'agy'), `#!${process.execPath}
const { DatabaseSync } = require('node:sqlite')
if (process.argv[2] === '--version') console.log('1.6.4')
else if (process.argv[2] === '--help') console.log('  --no-server  --conversation')
else if (process.argv[2] === 'acp') require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return console.log('${JSON.stringify(cap)}')
  if (method !== 'session/fork' || params.sessionId !== '${source}') process.exit(1)
  const root = process.env.ANTIGRAVITY_GEMINI_DIR + '/antigravity-cli/'
  const db = new DatabaseSync(root + 'conversation_summaries.db')
  db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) SELECT ?, workspace_uris FROM conversation_summaries WHERE conversation_id = ?').run('${child}', '${source}')
  db.close()
  const copy = new DatabaseSync(root + 'conversations/${child}.db')
  copy.exec("CREATE TABLE trajectory_meta AS SELECT '${child}' AS cascade_id")
  copy.close()
  console.log(JSON.stringify({jsonrpc:'2.0', id, result:{ sessionId:'${child}' }}))
})
`, { mode: 0o700 })
  const worker = new LinuxDiscoveries()
  const scan = { op: 'discovery', key: randomUUID(), cli: 'antigravity' } as const
  await worker.run(cwd, { ...scan, action: 'start' })
  const signal = AbortSignal.timeout(12_000)
  await assert.rejects(worker.forkAntigravity(cwd, source, randomUUID(), signal))
  assert.equal(await worker.forkAntigravity(cwd, source, launch, signal), child)
  assert.equal(await worker.run(cwd, { ...scan, action: 'check' }), null)
  const request = { cli: 'antigravity', title: 'Fork', id: child, resumeMode: 'auto-resume', launch: DEFAULT_SESSION_LAUNCH_CONFIG,
    preset: 'full-access', requireStored: true, antigravityFork: true } as const
  assert.deepEqual((await linuxSession(cwd, request)).args, ['--no-server', '--conversation', child])
  await rm(file(child))
  await assert.rejects(linuxSession(cwd, request), /saved Linux conversation/)
})
