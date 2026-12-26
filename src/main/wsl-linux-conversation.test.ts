import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copilotSessionRoot } from './session-fork.js'
import { linuxSessionName, linuxTransferReady } from './wsl-linux-conversation.js'
import { linuxRemoteSession, linuxSessionExport } from './wsl-linux-session.js'

const linux = { skip: process.platform !== 'linux' }

test('Linux remote Copilot launches only supported connections and reconnects without local permissions or identity', linux, async t => {
  const home = await mkdtemp(join(tmpdir(), 'desktop-connect-'))
  const original = process.env
  t.after(async () => { process.env = original; await rm(home, { recursive: true, force: true }) })
  const bin = join(home, '.local', 'bin')
  await mkdir(bin, { recursive: true })
  process.env = { HOME: home, PATH: bin, COPILOT_HOME: join(home, '.copilot') }
  const id = 'fixture-remote-194'
  for (const input of ['--resume', 'a b c d', 'short', id + '\n', 'x'.repeat(129)]) {
    await assert.rejects(linuxRemoteSession(input), /valid remote/)
  }
  const program = join(bin, 'copilot')
  const install = (flags: string) => writeFile(program, [
    '#!/bin/sh', 'case "$1" in', '  --version) echo 1.2.3 ;;',
    '  --help) echo "' + flags + '" ;;', '  *) printf "%s\\n" "$@" ;;', 'esac', '',
  ].join('\n'), { mode: 0o700 })
  await install('--session-id --name')
  await assert.rejects(linuxRemoteSession(id), /Update Linux Copilot/)
  await install('--remote --connect')
  for (let attempt = 0; attempt < 2; attempt++) {
    const connection = await linuxRemoteSession(id)
    assert.equal(connection.sessionId, null)
    assert.equal(connection.program, program)
    assert.equal(connection.workflows, undefined)
    assert.equal(execFileSync(program, connection.args, { encoding: 'utf8' }), '--mouse=on\n--connect=' + id + '\n')
  }
})

test('Linux transfer and name probes bind the launch, folder, conversation, activity and metadata in a disposable store', linux, async t => {
  const home = await mkdtemp(join(tmpdir(), 'desktop-conversation-'))
  const original = process.env
  process.env = { HOME: home, PATH: home, COPILOT_HOME: join(home, '.copilot') }
  t.after(async () => { process.env = original; await rm(home, { recursive: true, force: true }) })
  const id = randomUUID(), launchId = randomUUID()
  const store = copilotSessionRoot(process.env)
  assert.ok(store.startsWith(home + '/'))
  const dir = join(store, id)
  await mkdir(dir, { recursive: true })
  const child = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', launchId, process.execPath,
    'console.log("ready"); process.stdin.resume()'], { cwd: home })
  t.after(() => { child.kill() })
  await once(child.stdout, 'data')
  const source = { id, launchId, cli: 'copilot' } as const
  const ready = () => linuxTransferReady(home, { op: 'transfer-ready', ...source })
  const name = { op: 'session-name', id, launchId, project: home, checkIdle: false } as const
  assert.equal(await ready(), true, 'the first paste can precede creation of a lock')
  assert.equal(await linuxTransferReady(tmpdir(), { op: 'transfer-ready', ...source }), false)
  const log = join(dir, 'events.jsonl')
  const workspace = join(dir, 'workspace.yaml')
  const record = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const start = record('session.start', { sessionId: id, context: { cwd: home }, startTime: new Date().toISOString() })
  await writeFile(log, start)
  const lock = 'inuse.' + child.pid + '.lock'
  await writeFile(join(dir, lock), '')
  await writeFile(workspace, 'cwd: ' + home + '\nname: "My Linux project"\nuser_named: true\n')
  assert.equal(await ready(), true)
  const read = await linuxSessionName(home, name)
  assert.deepEqual(read?.value, { name: 'My Linux project', userNamed: true })
  assert.equal(await linuxSessionName(home, { ...name, known: read!.stamp }), null)
  assert.equal(await linuxSessionName(tmpdir(), { ...name, project: tmpdir() }), null)
  await assert.rejects(linuxSessionName(home, { ...name, launchId: randomUUID() }))
  await appendFile(log, record('user.message', { content: 'Check this code\ntoken=SENSITIVE' })
    + record('assistant.turn_start', { turnId: 'one' }) + record('tool.execution_complete', { content: 'SENSITIVE' }))
  assert.equal(await ready(), false, 'a submission spent the transfer even if the terminal looks idle')
  const probe = () => linuxSessionName(home, { ...name, checkIdle: true })
  assert.equal((await probe())?.idle, null)
  await appendFile(log, record('assistant.message', { content: 'All done' }) + record('assistant.turn_end', { turnId: 'one' }))
  assert.ok((await probe())?.idle)
  const before = await readFile(log, 'utf8')
  const preview = await linuxSessionExport(home, source)
  assert.match(preview!.text, /User\nCheck this code/)
  assert.match(preview!.text, /Assistant\nAll done/)
  assert.doesNotMatch(preview!.text, /SENSITIVE|session.start|tool.execution/)
  assert.equal(await linuxSessionExport(tmpdir(), source), null)
  const other = randomUUID()
  await mkdir(join(store, other))
  await writeFile(join(store, other, lock), '')
  await writeFile(join(store, other, 'events.jsonl'), start.replace(id, other))
  assert.equal((await probe())?.idle ?? null, null)
  await assert.rejects(linuxSessionExport(home, source))
  await rm(join(store, other, lock))
  await rm(workspace)
  await symlink(log, workspace)
  assert.equal(await linuxSessionName(home, name), null)
  await rm(workspace)
  const exit = once(child, 'exit')
  child.stdin.end()
  await exit
  await assert.rejects(linuxSessionExport(home, source))
  assert.deepEqual(await linuxSessionExport(home, { ...source, launchId: null }), preview, 'offline export needs no installed CLI')
  assert.equal(await readFile(log, 'utf8'), before)
})
