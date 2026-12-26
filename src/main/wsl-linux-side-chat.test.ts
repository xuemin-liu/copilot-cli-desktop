import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { claudeConfigRoot, codexSessionsRoot } from './agent-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { linuxSession } from './wsl-linux-session.js'
import { linuxSideFork, linuxSideSession } from './wsl-linux-side-chat.js'
import type { LinuxSideForkRequest, WslSession } from './wsl-protocol.js'
import { assertWslSideChatCommand } from './wsl-side-chat.js'

const linux = { skip: process.platform !== 'linux' }
const never = new AbortController().signal

/** Disposable home whose CLIs are small Node programs. `FIXTURE` changes what they answer. */
async function linuxHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'wsl-side-chat-'))
  const original = process.env
  const bin = join(home, '.local', 'bin')
  process.env = { HOME: home, PATH: bin, COPILOT_HOME: join(home, '.copilot'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') }
  t.after(async () => { process.env = original; await rm(home, { recursive: true, force: true }) })
  const cwd = join(home, 'Project with spaces')
  await mkdir(cwd)
  await mkdir(bin, { recursive: true })
  const write = async (path: string, text: string) => {
    assert.ok(path.startsWith(home + '/'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, { mode: 0o700 })
  }
  const settings = { copilot: { version: '1.0.120', help: '--available-tools\n  -C <directory>  x', behavior: 'fork' },
    claude: { version: '2.1.0', help: '--tools --strict-mcp-config --resume --fork-session --session-id --model --effort' },
    codex: { version: '0.180.0', help: '--no-daemon --sandbox --ask-for-approval --disable app-server resume mcp --model --no-alt-screen', servers: ['own'], stuck: false, forkTo: cwd } }
  type Settings = typeof settings
  // The CLI's version tells Desktop to read its options again, so every change of the options changes it too.
  let build = 0
  const cli = async <K extends keyof Settings>(name: K, change: Partial<Settings[K]> = {}) => {
    Object.assign(settings[name], change)
    const { version, ...rest } = settings[name]
    await write(join(bin, name), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const s = ${JSON.stringify(rest)}, args = process.argv.slice(2)
if (args.includes('--version')) { console.log(${JSON.stringify(`${version}-${++build}`)}); process.exit() }
if (args.includes('--help')) { console.log(s.help); process.exit() }
fs.appendFileSync(path.join(process.env.HOME, 'ran.log'), JSON.stringify([${JSON.stringify(name)}, ...args]) + '\\n')
${name === 'copilot' ? `
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const head = /^Content-Length: (\\d+)\\r\\n\\r\\n/.exec(buffer)
    if (!head || buffer.length < head[0].length + Number(head[1])) return
    const message = JSON.parse(buffer.slice(head[0].length, head[0].length + Number(head[1])))
    buffer = buffer.slice(head[0].length + Number(head[1]))
    let result = {}
    if (message.method === 'sessions.fork') {
      if (s.behavior === 'hang') { fs.writeFileSync(path.join(process.env.HOME, 'hanging'), ''); return }
      const root = path.join(process.env.COPILOT_HOME, 'session-state'), id = ${JSON.stringify(randomUUID())}.replace(/^.{8}/, String(Date.now()).slice(-8))
      const text = fs.readFileSync(path.join(root, message.params.sessionId, 'events.jsonl'), 'utf8')
      fs.mkdirSync(path.join(root, id))
      fs.writeFileSync(path.join(root, id, 'events.jsonl'), text.replace(message.params.sessionId, id))
      fs.writeFileSync(path.join(root, id, 'workspace.yaml'), fs.readFileSync(path.join(root, message.params.sessionId, 'workspace.yaml')))
      result = { sessionId: id }
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
  }
})` : name === 'codex' ? `
if (args.includes('mcp')) {
  const off = args.filter(a => /^mcp_servers\\..*\\.enabled=false$/.test(a)).map(a => a.split('.')[1])
  console.log(JSON.stringify([...s.servers, 'codex_tui'].map(name => ({ name, enabled: s.stuck || !off.includes(name) }))))
} else if (args.at(-1) === 'app-server') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'thread/fork') {
      const id = '99999999-9999-4999-8999-' + String(Date.now()).slice(-12).padStart(12, '0')
      if (s.forkTo) {
        const day = new Date(), folder = path.join(process.env.CODEX_HOME, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(path.join(folder, 'rollout-x-' + id + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, cwd: s.forkTo } }) + '\\n')
      }
      console.log(JSON.stringify({ id: message.id, result: { thread: { id } } }))
    } else if (message.id) console.log(JSON.stringify({ id: message.id, result: {} }))
  })
}` : ''}
`)
  }
  for (const name of ['copilot', 'claude', 'codex'] as const) await cli(name)
  const ran = async () => (await readFile(join(home, 'ran.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
  return { home, cwd, write, cli, ran }
}

const fork = (cli: LinuxSideForkRequest['cli'], sourceId: string, more: Partial<LinuxSideForkRequest> = {}): LinuxSideForkRequest =>
  ({ op: 'side-fork', cli, sourceId, own: false, title: 'Side', ...more })
/** Workspace settings a side chat must not take: full access, autopilot and an open approval mode. */
const side = (cli: WslSession['cli'], id: string, forkFrom?: string, more: Partial<WslSession> = {}): WslSession => ({
  cli, id, title: 'Side', preset: 'full-access', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG, mode: 'autopilot', agent: 'builder' },
  resumeMode: 'auto-resume', config: { approval: 'allow-all', sandbox: 'danger-full-access', model: 'm' }, side: forkFrom ? { forkFrom } : {}, ...more,
})
async function opens(cwd: string, session: WslSession): Promise<string[]> {
  const command = await linuxSideSession(cwd, session)
  assertWslSideChatCommand(session, command, cwd)
  return command.args
}

test('a Linux Copilot side chat copies a conversation that began in this folder and stays restricted', linux, async t => {
  const { home, cwd, write, cli, ran } = await linuxHome(t)
  const id = randomUUID()
  const store = copilotSessionRoot(process.env)
  const events = (sessionId: string, folder: string) => [{ type: 'session.start', id: 'a', data: { sessionId, context: { cwd: folder } } },
    { type: 'user.message', id: 'b', data: { content: 'Remember this' } }].map(line => JSON.stringify(line) + '\n').join('')
  const save = async (folder: string, now = folder, sessionId = id) => {
    await write(join(store, sessionId, 'events.jsonl'), events(sessionId, folder))
    await write(join(store, sessionId, 'workspace.yaml'), 'cwd: ' + now + '\n')
  }
  await save(cwd)
  const { id: child } = await linuxSideFork(cwd, fork('copilot', id.toUpperCase()), never)
  assert.notEqual(child, id)
  assert.equal(await readFile(join(store, id, 'events.jsonl'), 'utf8'), events(id, cwd), 'the source is only read')
  assert.equal(await readFile(join(store, child, 'events.jsonl'), 'utf8'), events(child, cwd))
  const args = await opens(cwd, side('copilot', child))
  assert.ok(args.includes('--available-tools=view,glob,grep,ask_user') && args.includes('--mode=interactive') && args.includes('--resume=' + child))
  assert.ok(!args.some(arg => /autopilot|builder|allow-all|yolo/.test(arg)), args.join(' '))
  // An ordinary launch never takes a side chat, and the other way round.
  await assert.rejects(linuxSession(cwd, side('copilot', child)), /side chat/i)
  await assert.rejects(linuxSideSession(cwd, { ...side('copilot', child), side: undefined } as unknown as WslSession), /Invalid/)

  // Moved away with /cwd: the copy opens back here. One that began elsewhere is another folder's, wherever it is now.
  await save(cwd, '/elsewhere')
  const moved = await linuxSideFork(cwd, fork('copilot', id), never)
  assert.equal((await opens(cwd, side('copilot', moved.id))).includes('-C'), true)
  const spawned = (await ran()).length
  await save('/elsewhere', cwd)
  await assert.rejects(linuxSideFork(cwd, fork('copilot', id), never), /began in this tab's Linux folder/)
  await assert.rejects(linuxSideFork(cwd, fork('copilot', randomUUID()), never), /began in this tab's Linux folder/)
  await write(join(store, child, 'events.jsonl'), events(child, '/elsewhere'))
  await assert.rejects(linuxSideSession(cwd, side('copilot', child)), /began in this tab's Linux folder/)
  assert.equal((await ran()).length, spawned, 'refused before any Copilot process')

  // What the installed CLI cannot restrict or fork is said, never approximated.
  await save(cwd)
  await cli('copilot', { help: '  -C <directory>  x' })
  await assert.rejects(linuxSideFork(cwd, fork('copilot', id), never), /tool allowlists/)
  await assert.rejects(linuxSideSession(cwd, side('copilot', moved.id)), /tool allowlists/)
  await cli('copilot', { version: '1.0.81', help: '--no-remote --no-remote-export --available-tools\n  -C <directory>  x' })
  await assert.rejects(linuxSideFork(cwd, fork('copilot', id), never), /1\.0\.82 or newer/)

  // Desktop disconnects while Copilot copies: its helper ends, nothing is published and no staged copy stays.
  await cli('copilot', { version: '1.0.121', behavior: 'hang' })
  const before = (await readdir(store)).sort()
  const stopping = new AbortController()
  const pending = linuxSideFork(cwd, fork('copilot', id), stopping.signal)
  const ended = assert.rejects(pending)
  const deadline = Date.now() + 10_000
  while (!(await readdir(home)).includes('hanging')) {
    assert.ok(Date.now() < deadline, 'the fork never reached Copilot')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  stopping.abort()
  await ended
  assert.deepEqual((await readdir(store)).sort(), before, 'no copy and no staging folder')

  // A copy left by a distribution that was shut down is removed by a later fork, a recent one is not.
  const stale = join(store, '.desktop-side-fork-Abc123'), recent = join(store, '.desktop-side-fork-Def456')
  for (const folder of [stale, recent]) await write(join(folder, 'events.jsonl'), 'x')
  const old = new Date(Date.now() - 2 * 60 * 60_000)
  await utimes(stale, old, old)
  await cli('copilot', { behavior: 'fork' })
  await linuxSideFork(cwd, fork('copilot', id), never)
  assert.deepEqual((await readdir(store)).filter(name => name.startsWith('.')), ['.desktop-side-fork-Def456'])
})

test('a Linux Claude Code side chat forks a verified source as it starts and never starts empty by mistake', linux, async t => {
  const { cwd, write, cli } = await linuxHome(t)
  const id = randomUUID()
  const path = (session: string) => join(claudeConfigRoot(), 'projects', 'folder', session + '.jsonl')
  const save = (session: string, folder = cwd) => write(path(session), JSON.stringify({ sessionId: session, cwd: folder }) + '\n')
  await assert.rejects(linuxSideFork(cwd, fork('claude', id), never), /has not stored conversation/)
  // Before its first prompt the main tab has nothing to copy: the side chat opens empty, with a new ID.
  const empty = await linuxSideFork(cwd, fork('claude', id, { own: true }), never)
  assert.equal(empty.forkFrom, undefined)
  const restrictions = ['--model', 'm', '--tools', 'Read,Grep,Glob', '--strict-mcp-config']
  assert.deepEqual(await opens(cwd, side('claude', empty.id)), [...restrictions, '--session-id', empty.id])

  await save(id)
  const copy = await linuxSideFork(cwd, fork('claude', id.toUpperCase()), never)
  assert.equal(copy.forkFrom, id, 'as Claude Code spelled it')
  const request = side('claude', copy.id, id)
  assert.deepEqual(await opens(cwd, request), [...restrictions, '--resume', id, '--fork-session', '--session-id', copy.id])
  // A repair or a new installation allows only what is stored: the unused copy is refused, never started empty.
  await assert.rejects(linuxSideSession(cwd, { ...request, requireStored: true }), /never used.*fork a new one/)
  await save(copy.id)
  for (const stored of [request, { ...request, requireStored: true as const }]) {
    const args = await opens(cwd, stored)
    assert.deepEqual(args.slice(-5), ['--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--resume', copy.id])
    assert.ok(!args.includes('--dangerously-skip-permissions'))
  }
  // Another folder's conversation, on either side.
  await save(id, '/elsewhere')
  await assert.rejects(linuxSideFork(cwd, fork('claude', id, { own: true }), never), /ran in this tab's Linux folder/)
  await save(copy.id, '/elsewhere')
  await assert.rejects(linuxSideSession(cwd, request), /ran in this tab's Linux folder/)
  await rm(path(copy.id))
  await assert.rejects(linuxSideSession(cwd, request), /ran in this tab's Linux folder/)
  await rm(path(id))
  await assert.rejects(linuxSideSession(cwd, request), /source is no longer stored/)
  // A file of the right name that is a sub-agent's log, another conversation's, or one of two, on either side.
  const twin = join(claudeConfigRoot(), 'projects', 'other', id + '.jsonl')
  const record = { sessionId: id, cwd }
  for (const [file, text] of [[path(id), { ...record, isSidechain: true }], [path(id), { ...record, sessionId: randomUUID() }], [twin, record]] as const) {
    await save(id)
    await write(file, JSON.stringify(text) + '\n')
    await assert.rejects(linuxSideFork(cwd, fork('claude', id, { own: true }), never), /ran in this tab's Linux folder/)
    await assert.rejects(linuxSideSession(cwd, side('claude', id)), /ran in this tab's Linux folder/)
    await assert.rejects(linuxSideSession(cwd, request), /ran in this tab's Linux folder/)
  }
  await rm(twin)
  await save(id)
  await cli('claude', { help: '--resume --fork-session --session-id --strict-mcp-config' })
  await assert.rejects(linuxSideFork(cwd, fork('claude', id), never), /--tools|Update Claude/)
  await assert.rejects(linuxSideSession(cwd, request), /--tools|Update Claude/)
})

test('a Linux Codex side chat verifies its copy, turns every MCP server off and resumes only that copy', linux, async t => {
  const { cwd, write, cli, ran } = await linuxHome(t)
  const id = randomUUID()
  const day = new Date()
  const folder = join(codexSessionsRoot(), String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
  const save = (cwdOf: string) => write(join(folder, 'rollout-a-' + id + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, cwd: cwdOf } }) + '\n')
  await assert.rejects(linuxSideFork(cwd, fork('codex', id, { own: true }), never), /has not stored conversation/)
  await save(cwd)
  const { id: child } = await linuxSideFork(cwd, fork('codex', id.toUpperCase()), never)
  const forking = (await ran()).at(-1)!
  assert.equal(forking.at(-1), 'app-server')
  assert.ok(forking.includes('read-only') && forking.includes('mcp_servers.own.enabled=false'), 'the copy is made under the same restrictions')
  const args = await opens(cwd, side('codex', child))
  assert.deepEqual(args.slice(-5), ['-c', 'mcp_servers.own.enabled=false', '--no-alt-screen', 'resume', child])
  assert.ok(!args.some(arg => /danger|bypass|workspace-write/.test(arg)), args.join(' '))
  await assert.doesNotReject(opens(cwd, { ...side('codex', child), requireStored: true }))
  await assert.rejects(linuxSideSession(cwd, side('codex', randomUUID())), /not stored in this Linux folder/)
  await assert.rejects(linuxSideSession(cwd, side('codex', child, id)), /Invalid/)

  const forks = async () => (await ran()).filter(line => line.at(-1) === 'app-server').length
  const before = await forks()
  await save('/elsewhere')
  await assert.rejects(linuxSideFork(cwd, fork('codex', id), never), /ran in this tab's Linux folder/)
  await save(cwd)
  await cli('codex', { stuck: true })
  await assert.rejects(linuxSideFork(cwd, fork('codex', id), never), /stayed on/)
  await assert.rejects(linuxSideSession(cwd, side('codex', child)), /stayed on/)
  assert.equal(await forks(), before, 'refused before anything is copied')
  // A copy Desktop cannot find here is named, and not opened.
  for (const forkTo of ['', '/elsewhere']) {
    await cli('codex', { stuck: false, forkTo })
    await assert.rejects(linuxSideFork(cwd, fork('codex', id), never), /reported fork [0-9a-f-]{36}.*could not verify/)
  }
  await assert.rejects(linuxSideFork(cwd, { ...fork('codex', id), cli: 'antigravity' as never }, never), /Invalid/)
})
