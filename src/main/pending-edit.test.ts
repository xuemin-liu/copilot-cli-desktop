import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { editText, validPendingEdit } from './pending-edit.js'
import { readPendingEdit } from './pending-edit-reader.js'
import { linuxPendingEdit } from './wsl-linux-conversation.js'
import { before, after, record, stamp, encode, pendingEditFixture as fixture } from './fixtures/pending-edit.js'

async function temporary(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desktop-proposal-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('only the live native request supplies complete snapshots, including a project-relative edit argument', async t => {
  const f = await fixture(await temporary(t))
  const initial = await stat(f.file)
  const expected = { sessionId: f.id, requestId: f.requestId, before, after, root: f.root, file: f.file }
  const shown = await f.read()
  assert.match(shown!.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(shown, { ...expected, revision: shown!.revision })
  assert.deepEqual(await f.read(), shown)
  f.args.path = 'sample.txt'
  const relative = await f.replace(f.events)
  assert.deepEqual(relative, { ...expected, revision: relative!.revision })
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.deepEqual((await stat(f.file)).mtimeMs, initial.mtimeMs)
  assert.equal(await readFile(f.log, 'utf8'), encode(f.events))
})

test('never infer approval from terminal prose, history, shell, auto, hooks, replay or a second permission', async t => {
  const f = await fixture(await temporary(t))
  const { start, turn, tool, pending, requestId, data } = f
  const second = { ...record('permission.requested', { ...data, requestId: randomUUID() }), agentId: 'child' }
  const spoof = record('assistant.message', { content: 'Approve this edit? ' + JSON.stringify(pending) })
  for (const rows of [
    [start, turn, spoof], [start, turn, tool, spoof], [start, turn, tool], [start, tool, pending],
    [start, turn, tool, spoof, pending], [start, turn, tool, pending, spoof],
    [start, turn, second, tool, pending],
    [start, turn, record('program.permission_requested', {}), tool, pending],
    [start, turn, pending, record('permission.completed', { requestId }), tool, { ...pending, id: randomUUID() }],
    [start, turn, record('abort', {}), tool, pending],
    [start, turn, { ...tool, agentId: 'child' }, pending],
    [start, turn, { ...tool, data: { ...tool.data, toolName: 'shell' } }, pending],
    [start, turn, { ...tool, data: { ...tool.data, turnId: 'other' } }, pending],
    [start, turn, tool, { ...pending, timestamp: 'bad' }],
    [start, turn, tool, { ...pending, timestamp: new Date(Date.now() + 100_000).toISOString() }],
    [start, turn, tool, { ...pending, parentId: randomUUID() }],
    [start, turn, tool, { ...pending, agentId: 'child' }],
    [start, turn, tool, { ...pending, checkpoint: true }],
    [start, turn, tool, { ...pending, occurredAt: stamp() }],
    [start, turn, tool, { ...pending, ephemeral: true }],
  ]) assert.equal(await f.replace(rows), null)
  for (const fields of [
    { requestId: '' }, { requestId: 'fake' }, { permissionMode: 'autopilot' }, { agentMode: 'plan' },
    { approvalPolicy: { canAcceptAssistedApproval: true } }, { assistedApprovalAssessment: { status: 'approved' } },
    { resolvedByHook: true }, { ownerSessionId: randomUUID() }, { ownerAgentId: 'child' },
    { recoveryEpisodeId: 'retry' }, { parentToolCallId: 'parent' }, { promptRequest: { ...f.write, kind: 'shell' } },
  ]) assert.equal(await f.replace([start, turn, tool, { ...pending, data: { ...data, ...fields } }]), null)
})

test('resuming retires abandoned permissions but preserves continuing work and rejects reused IDs', async t => {
  const f = await fixture(await temporary(t))
  const abandoned = { ...record('permission.requested', { ...f.data, requestId: randomUUID() }), timestamp: f.start.timestamp }
  const shutdown = record('session.shutdown', {})
  const resume = (extra: object = {}) => record('session.resume', {
    context: { cwd: f.root }, resumeTime: f.turn.timestamp, ...extra,
  })
  const read = (...history: object[]) => f.replace([f.start, abandoned, ...history, f.turn, f.tool, f.pending])
  assert.equal(await read(shutdown), null)
  assert.equal((await read(shutdown, resume()))?.requestId, f.requestId)
  assert.equal((await read(resume({ continuePendingWork: false })))?.requestId, f.requestId)
  assert.equal(await read(resume({ continuePendingWork: true })), null)
  assert.equal(await read(shutdown, resume({ continuePendingWork: true })), null)
  assert.equal(await read(resume({ continuePendingWork: 'false' })), null)
  assert.equal(await read(resume({ context: { cwd: '/other' } })), null)
  assert.equal(await read({ ...resume(), checkpoint: true }), null)
  const replay = record('permission.requested', f.data)
  assert.equal(await f.replace([f.start, replay, shutdown, resume(), f.turn, f.tool, f.pending]), null)
})

test('a matched subagent completion permits a later root edit without promoting a delegated request', async t => {
  const f = await fixture(await temporary(t))
  const requestId = randomUUID()
  const child = { ...record('permission.requested', { ...f.data, requestId }), agentId: 'child' }
  const complete = record('permission.completed', { requestId, result: { kind: 'approved' } })
  const read = (...history: object[]) => f.replace([f.start, f.turn, ...history, f.tool, f.pending])
  assert.equal((await read(child, { ...complete, agentId: 'child' }))?.requestId, f.requestId)
  assert.equal(await read(child), null)
  assert.equal(await read(child, complete), null)
  assert.equal(await read(child, { ...complete, agentId: 'sibling' }), null)
  assert.equal(await read(child, { ...complete, agentId: 'child', checkpoint: true }), null)
  assert.equal(await read(record('permission.requested', child.data), { ...complete, agentId: 'child' }), null)
  assert.equal(await f.replace([f.start, f.turn, f.tool, { ...f.pending, agentId: 'child' }]), null)
})

test('no complete-looking preview for extra files, operations, conflicting evidence or unsupported text', async t => {
  const f = await fixture(await temporary(t))
  const { start, turn, tool, change, pending, data, write } = f
  for (const fields of [
    { kind: 'shell' }, { fileEdits: [] }, { fileEdits: null }, { fileEdits: [null] }, { fileEdits: [change, change] },
    { fileEdits: [{ after: change.after }] }, { fileEdits: [{ before: change.before }] },
    { fileEdits: [{ ...change, after: { path: f.file + '.moved', content: after } }] },
    { fileEdits: [{ ...change, otherFiles: [change] }] }, { fileEdits: [{ ...change, after: { path: f.file } }] },
    { toolCallId: 'wrong' }, { resolvedPath: f.file + '.bak' }, { newFileContents: 'conflict' },
    { sandboxPathGrant: {} }, { requestSandboxBypass: true }, { extraFiles: ['other.txt'] },
  ]) {
    const request = { ...write, ...fields }
    assert.equal(await f.replace([start, turn, tool, { ...pending, data: {
      ...data, permissionRequest: request, promptRequest: request,
    } }]), null)
  }
  f.args.new_str = 'unexpected'
  assert.equal(await f.replace(f.events), null)
  for (const content of ['a\0', '\x1b[31m', 'a\u202Eb', '\ud800', 'a\rb', 'é'.repeat(32769), '\n'.repeat(2001), '\n'.repeat(2000) + 'a']) {
    assert.equal(editText(content), false)
    f.args.new_str = content
    write.newFileContents = change.after.content = before.replace('lime', content)
    assert.equal(await f.replace(f.events), null)
  }
  assert.ok(editText('a'.repeat(65536)) && editText('line\r\n'.repeat(2000)) && editText('😀'))
})

test('completion, changed files, session replacement, loss of ownership and races retire the snapshot', async t => {
  const f = await fixture(await temporary(t))
  for (const kind of ['approved', 'denied', 'cancelled']) {
    const completed = record('permission.completed', { requestId: f.requestId, result: { kind } })
    assert.equal(await f.replace([...f.events, completed]), null)
  }
  for (const type of ['abort', 'session.resume', 'session.shutdown', 'assistant.turn_end', 'user.message']) {
    assert.equal(await f.replace([...f.events, record(type, {})]), null)
  }
  assert.ok(await f.replace(f.events))
  assert.equal(await readPendingEdit({ ...f.source, since: Date.now() }), null)
  assert.equal(await readPendingEdit({ ...f.source, id: randomUUID() }), null)
  assert.equal(await readPendingEdit({ ...f.source, owns: async () => false }), null)
  const competing = join(f.directory, 'inuse.7702.lock')
  await writeFile(competing, '')
  assert.equal(await f.read(), null, 'another process also has this journal open')
  await rm(competing)
  for (const change of [
    async () => false,
    async () => { await appendFile(f.log, encode([record('abort', {})])); return true },
    async () => { await writeFile(f.file, 'changed on disk'); return true },
  ]) {
    let first = true
    assert.ok(await f.replace(f.events))
    assert.equal(await readPendingEdit({ ...f.source, owns: async () => {
      if (!first) return change()
      first = false
      return true
    } }), null)
  }
  assert.equal(await f.read(), null)
  await writeFile(f.file, Buffer.from([255, 254]))
  assert.equal(await f.read(), null)
  await writeFile(f.file, before)
  await writeFile(f.workspace, 'cwd: /wrong\n')
  assert.equal(await f.read(), null)
})

test('reject partial, malformed, invalid UTF-8 and excessive journals', async t => {
  const f = await fixture(await temporary(t))
  const valid = encode(f.events)
  for (const text of [valid.slice(0, -1), 'invalid\n' + valid, valid + '{"type":', Buffer.from([255, 10]),
    ' '.repeat(8 * 1024 * 1024) + valid, '\n'.repeat(20_000) + valid]) {
    await writeFile(f.log, text)
    assert.equal(await f.read(), null)
  }
})

test('never follow out-of-root paths, directory links, hard links or inconsistent tool paths', async t => {
  const dir = await temporary(t)
  const f = await fixture(dir)
  const outside = join(dir, 'repo-other')
  await mkdir(outside)
  await writeFile(join(outside, 'sample.txt'), before)
  await symlink(outside, join(f.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(join(outside, 'sample.txt'), join(f.root, 'duplicate'))
  for (const path of ['../repo/sample.txt', 'other.txt', join(outside, 'sample.txt')]) {
    f.args.path = path
    assert.equal(await f.replace(f.events), null)
  }
  for (const path of [join(outside, 'sample.txt'), join(f.root, 'alias', 'sample.txt'), join(f.root, 'duplicate'),
    f.root + sep + '..' + sep + 'repo' + sep + 'sample.txt', f.file + '\n', 'sample.txt', '\\\\host\\share\\file']) {
    f.args.path = f.write.fileName = f.change.before.path = f.change.after.path = path
    assert.equal(await f.replace(f.events), null)
  }
})

test('simultaneous requests stay scoped to their own verified Git worktree and native conversation', async t => {
  const dir = await temporary(t)
  const project = join(dir, 'project')
  await mkdir(project)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, 'empty'), GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base')
  for (const name of ['one', 'two']) git('worktree', 'add', '-q', '-b', name, join(dir, name))
  const a = await fixture(dir, join(dir, 'one'), project)
  const b = await fixture(dir, join(dir, 'two'), project)
  b.args.new_str = 'pear'
  b.write.newFileContents = b.change.after.content = before.replace('lime', 'pear')
  const [one, two] = await Promise.all([a.read(), b.replace(b.events)])
  assert.equal(one?.requestId, a.requestId)
  assert.equal(one?.after, after)
  assert.equal(two?.requestId, b.requestId)
  assert.equal(two?.after, b.write.newFileContents)
  assert.equal(await readPendingEdit({ ...a.source, root: b.root }), null)
  assert.equal(await readPendingEdit({ ...b.source, project: dir }), null)
  await appendFile(a.log, encode([record('abort', {})]))
  assert.equal(await a.read(), null)
  assert.deepEqual(await b.read(), two)
})

test('Linux reads require the marked launch, its cwd and a unique live in-use lock', { skip: process.platform !== 'linux' }, async t => {
  const dir = await temporary(t)
  const original = process.env
  process.env = { HOME: dir, COPILOT_HOME: dir }
  t.after(() => { process.env = original })
  const f = await fixture(dir)
  const launchId = randomUUID()
  const child = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', launchId, process.execPath,
    'console.log("ready"); process.stdin.resume()'], { cwd: f.root })
  t.after(() => { child.kill() })
  await once(child.stdout, 'data')
  const request = { op: 'pending-edit', id: f.id, launchId, project: f.root, maxAgeMs: 10_000 } as const
  const get = () => linuxPendingEdit(f.root, request)
  assert.equal(await get(), null)
  await rm(join(f.directory, 'inuse.7701.lock'))
  await writeFile(join(f.directory, 'inuse.' + child.pid + '.lock'), '')
  const edit = await get()
  assert.equal(edit?.requestId, f.requestId)
  assert.ok(validPendingEdit(edit, f.id, f.root))
  const host = Date.now()
  for (const skew of [-5000, 5000]) {
    const guest = host + skew
    const timestamp = new Date(guest - 500).toISOString()
    const clock = t.mock.method(Date, 'now', () => guest)
    try {
      const rows = f.events.map(event => ({ ...event, timestamp, data: event === f.start
        ? { ...event.data, startTime: timestamp } : event.data }))
      await writeFile(f.log, encode(rows))
      const read = (maxAgeMs: number) => linuxPendingEdit(f.root, { ...request, maxAgeMs })
      assert.equal((await read(1000))?.requestId, f.requestId, 'the request followed host input')
      assert.equal(await read(100), null, 'the user already answered, before the CLI flushed completion')
      assert.equal(await read(0), null)
    } finally { clock.mock.restore() }
  }
  await writeFile(f.log, encode(f.events))
  assert.equal(await linuxPendingEdit(dir, { ...request, project: dir }), null)
  await assert.rejects(linuxPendingEdit(f.root, { ...request, launchId: randomUUID() }))
  child.kill()
  await once(child, 'exit')
  await assert.rejects(get())
})
