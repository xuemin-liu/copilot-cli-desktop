import assert from 'node:assert/strict'
import { repository } from './test/meeting-repository.js'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { mockSessionLogStat } from './fixtures/session-log-stat.js'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import { desktopNonceLine } from './keep-going.js'
import { LinuxMeetingBinding, WslJoinLog } from './wsl-meeting-binding.js'
import { MAX_MEETING_REPLY_CHARS } from './meeting-messages.js'
import { localReviewGuards, WslReviewIntent } from './wsl-review-intent.js'
import { PromptDraft } from './session-name-sync.js'
import { LinuxSessionRelay } from './wsl-linux-meeting.js'
import { parseWslMeetingCommand } from './wsl-meeting-commands.js'
import { encodeFrame, FrameReader, wslInvitationPrompt, type WslMeetingRequest } from './wsl-protocol.js'

test('pr-start accepts only the current Linux prompt classification and no helper-selected target',async()=>{
  const loop={kind:'review' as const,repository:'owner/repo',number:7}
  const prompt={intent:'other' as const,offset:42,loop}
  assert.deepEqual(await parseWslMeetingCommand('/r',['pr-start'],null,prompt),{command:'pr-start',offset:42,loop})
  await assert.rejects(parseWslMeetingCommand('/r',['pr-start','8'],null,prompt))
  await assert.rejects(parseWslMeetingCommand('/r',['pr-start'],null,{intent:'confirm',offset:0}))
  await assert.rejects(parseWslMeetingCommand('/r',['pr-start'],null,null))
})

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'wsl-binding-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** One request on a relay's socket, as a helper sends it, and everything it answers. */
function exchange(path: string, request: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let data = ''
    socket.on('error', reject).on('data', chunk => { data += chunk }).on('close', () => resolve(data))
    socket.write(JSON.stringify(request) + '\n')
  })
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

test('only the exact active root invitation permits accept, with no manual join or host authority', async t => {
  const path = join(await directory(t), 'events.jsonl')
  const id = 'a'.repeat(32)
  const message = wslInvitationPrompt(id)
  await writeFile(path, ask(message))
  const log = new WslJoinLog(path)
  await log.snapshot()
  assert.equal(await log.active(), null)
  await appendFile(path, record('user.message', { content: message }, { agentId: 'child' })
    + record('user.message', { content: message, parentToolCallId: 'tool' }))
  assert.equal(await log.active(), null)
  for (const value of [message + ' join meeting K7QF', message.replace(id, 'b'.repeat(31))]) {
    await appendFile(path, ask(value))
    assert.equal(await log.active(), null)
  }
  const offset = (await lstat(path)).size
  await appendFile(path, ask(message))
  assert.deepEqual(await log.active(), { accept: { command: 'accept', invitation: id, offset }, join: null, host: null })
  assert.equal(await log.latest(), null)
  await appendFile(path, record('abort', {}))
  assert.equal(await log.active(), null)
  await appendFile(path, ask())
  assert.equal((await log.active())?.accept, undefined)
  assert.equal((await log.latest())?.id, 'K7QF')
})

test('WSL host authorization uses the active root request and keeps the user text in Linux', async t => {
  const path = join(await directory(t), 'events.jsonl')
  const log = new WslJoinLog(path)
  await writeFile(path, ask('/deliver-pr before launch'))
  await log.snapshot()
  assert.equal(await log.active(), null)
  for (const [content, intent] of [['/deliver-pr protected', 'deliver-pr'], ['unrelated\n/deliver-pr protected', 'other'],
    ['/review-and-fix-local check', 'review-and-fix-local'], ['/review-and-fix-locality', 'other'],
    ['/review-meeting test', 'review-meeting'], ['/co-work task', 'co-work'], ['/host-meeting test', 'host-meeting']]) {
    const offset = (await lstat(path)).size
    await appendFile(path, ask(content) + record('user.message', { content: '/deliver-pr stale' }, { agentId: 'sub' }))
    assert.deepEqual((await log.active())?.host, { offset, intent })
    await appendFile(path, record('abort', {}))
    assert.equal(await log.active(), null)
  }
  const offset = (await lstat(path)).size
  const prUrl = 'https://github.com/org/repo/pull/11'
  await appendFile(path, ask('/review-and-fix-pr ' + prUrl))
  assert.deepEqual((await log.active())?.host, { intent: 'review-and-fix-pr', offset, asked: { number: 11, repository: 'org/repo' } })
  await appendFile(path, ask('do not review and fix PR 11'))
  assert.equal((await log.active())?.host?.intent, 'other')
})

test('a new submission cancels pending Copilot reviews and follow-ups', () => {
  const intent = new WslReviewIntent()
  const verified = intent.capture('review-and-fix-local')!
  intent.invalidate()
  assert.equal(verified.current(), false)
  for (const kind of ['review-meeting', 'other'] as const) {
    assert.equal(intent.capture(kind)?.current(), true)
  }
  for (const kind of ['confirm', 'deliver-pr', 'review-and-fix-pr', 'co-work', 'host-meeting'] as const) {
    assert.equal(intent.capture(kind), undefined)
  }
})

test('local review stays authorized after a fix confirmation, but a pending start or revoked grant does not', () => {
  const intent = new WslReviewIntent()
  let authorized = true
  let settings = true
  const guards = localReviewGuards(() => authorized, () => settings, intent.capture('review-and-fix-local'))
  const external = localReviewGuards(() => authorized, () => settings)
  assert.ok(guards.opening())
  intent.invalidate()
  assert.equal(guards.opening(), false)
  assert.ok(external.opening())
  settings = false
  assert.equal(external.opening(), false)
  assert.ok(guards.meeting() && external.meeting())
  authorized = false
  assert.equal(guards.meeting(), false)
  assert.equal(external.meeting(), false)
})

test('a new submission or cancellation invalidates delayed starts even when the draft is unknown', () => {
  const intent = new WslReviewIntent()
  const draft = new PromptDraft()
  const type = (data: string) => { if (draft.note(data) !== undefined) intent.invalidate() }
  for (const input of ['\x1b[A', '/rev\t', '/review-meeting plan\x1b[D', 'text\n/review-meeting plan', 'review this too']) {
    const before = intent.capture('review-meeting')!
    type(input)
    type('\r')
    assert.equal(before.current(), false)
    const after = intent.capture('other')!
    assert.ok(after.current())
    type('\x03')
    assert.equal(after.current(), false)
  }
  const waiting = intent.capture('review-meeting')!
  type('\x1b')
  assert.equal(waiting.current(), false)
})

test('WSL host files stay on Linux and argument parsing refuses links, oversized posts and unrelated flags', { skip: process.platform !== 'linux' }, async t => {
  const dir = await directory(t)
  const path = join(dir, 'opening.md')
  const prompt = { offset: 120, intent: 'review-meeting' } as const
  const parse = (...args: string[]) => parseWslMeetingCommand(dir, args, '', prompt)
  await writeFile(path, 'Opening ✓')
  await symlink(path, join(dir, 'linked'))
  const start = ['start', '-Reviewers', '-Changes', '-Topic', 'Check', '-File']
  assert.deepEqual(await parse(...start, path), {
    command: 'start', topic: 'Check', text: 'Opening ✓', changes: true, coWork: false, reviewers: true, prompt,
  })
  const reviewerOverrides = [{ cli: 'codex', model: 'astra' }]
  const list = join(dir, 'reviewers.json')
  await writeFile(list, JSON.stringify(reviewerOverrides))
  assert.deepEqual(await parse(...start, path, '-ReviewersFile', list), { ...await parse(...start, path), reviewerOverrides })
  const prStart = ['pr-reviewers', '-Action', 'start', '-Pr', '42']
  assert.deepEqual(await parse(...prStart, '-ReviewersFile', list), { ...await parse(...prStart), reviewerOverrides })
  await assert.rejects(parse(...prStart, '-ReviewersFile', 'linked'))
  await assert.rejects(parse('start', '-File', path, '-ReviewersFile', list))
  await assert.rejects(parse('round', '-File', path, '-ReviewersFile', list))
  assert.deepEqual(await parse(...start, path, '-RequireCode'), { ...await parse(...start, path), requireCode: true })
  await assert.rejects(parse('start', '-RequireCode', '-File', path))
  await assert.rejects(parse(...start, path, '-RequireCode', '-CoWork'))
  await assert.rejects(parse(...start, path, '-RequireCode', '-RequireCode'))
  assert.deepEqual(await parse('round', '-File', 'opening.md'), { command: 'round', text: 'Opening ✓', changes: false })
  assert.deepEqual(await parse('retry-reviewer', '-SeatId', 'test'), { command: 'retry-reviewer', seatId: 'test' })
  const command = 'pr-reviewers'
  const head = 'a'.repeat(40), base = 'b'.repeat(40)
  const pr = 'https://github.com/org/repo/pull/12'
  const review = (...args: string[]) => parse(command, '-Action', ...args)
  assert.deepEqual(await review('start', '-Pr', pr, '-Head', head, '-Base', base), { command, action: 'start', pr, head, base, prompt })
  assert.deepEqual(await review('round', '-Head', head, '-Base', base, '-File', path), { command, action: 'round', head, base, text: 'Opening ✓' })
  assert.deepEqual(await review('wait', '-Wait', '35'), { command, action: 'wait', seconds: 35 })
  await assert.rejects(review('wait', '-Wait', '46'))
  await assert.rejects(review('finish', '-ConfirmedRemoteTags'))
  await assert.rejects(review('round', '-Force', '-File', path))
  await assert.rejects(review('start', '-Pr', pr, '-Pr', pr))
  for (const bad of ['linked', '/etc/passwd', '/mnt/c/windows', 'C:\\note.md', '.', 'missing']) await assert.rejects(parse(...start, bad))
  await assert.rejects(parse(...start, path, '-Topic', 'other'))
  await assert.rejects(parse('propose-close', '-File', path, '-Changes'))
  await assert.rejects(parse('start', '-Token', 'forged', '-File', path))
  const local = { snapshot: 'a'.repeat(64), untracked: ['one.txt'] }
  const file = join(dir, 'selection.json')
  const args = ['start', '-Reviewers', '-RequireCode', '-File', path, '-LocalReview', file]
  const explicit = { ...prompt, intent: 'review-and-fix-local' } as const
  for (const bad of [{ ...local, extra: true }, { ...local, untracked: ['a', 'a'] }, { ...local, untracked: ['../x'] }]) {
    await writeFile(file, JSON.stringify(bad))
    await assert.rejects(parseWslMeetingCommand(dir, args, '', explicit))
  }
  await writeFile(file, JSON.stringify(local))
  await assert.rejects(parse(...args))
  await assert.rejects(parseWslMeetingCommand(dir, [...args, '-Changes'], '', explicit))
  await assert.rejects(parse('round', '-File', path, '-LocalReview', 'linked'))
  await assert.rejects(parse('show', '-Name', 'post', '-VerifySnapshot', local.snapshot))
  assert.deepEqual(await parse('round', '-File', path, '-LocalReview', file),
    { command: 'round', text: 'Opening ✓', localReview: local, changes: false })
  await writeFile(path, 'a'.repeat(256 * 1024 + 1))
  await assert.rejects(parse(...start, path))
})

test('Linux workspace worker recaptures the exact CLI snapshot and refuses stale or filtered material',
  { skip: process.platform !== 'linux', timeout: 30_000 }, async t => {
    const repo = await repository()
    t.after(repo.cleanup)
    const worker = spawn(process.execPath, [fileURLToPath(new URL('./wsl-worker.bundle.mjs', import.meta.url)),
      '0123456789abcdef', repo.folder], { stdio: ['pipe', 'pipe', 'inherit'] })
    const stopped = once(worker, 'exit')
    t.after(async () => { worker.stdin.end(); await stopped })
    const replies = new EventEmitter()
    const frames = new FrameReader(message => {
      if (message.event === 'approval') worker.stdin.write(encodeFrame({ id: message.id, approvalResult: false }))
      else if (message.id) replies.emit(String(message.id), message)
    })
    worker.stdout.on('data', chunk => frames.push(chunk))
    const untracked = ['new.txt']
    const capture = async (snapshot: string) => {
      const answer = once(replies, '1')
      worker.stdin.write(encodeFrame({ id: 1, request: { op: 'meeting-changes', localReview: { snapshot, untracked } } }))
      return (await answer)[0]
    }
    const path = join(repo.folder, 'new.txt')
    await writeFile(path, 'public change\n')
    await writeFile(join(repo.folder, 'other.txt'), 'unselected\n')
    const { snapshot } = repo.snapshot(untracked)
    const reply = await capture(snapshot)
    assert.equal(reply.error, undefined)
    assert.match(reply.result, new RegExp(snapshot))
    assert.match(reply.result, /public change/)
    assert.doesNotMatch(reply.result, /unselected/)
    await writeFile(path, 'other content\n')
    assert.match((await capture(snapshot)).error, /snapshot changed/i)
    await writeFile(path, '-----BEGIN PRIVATE KEY-----\n')
    assert.match((await capture(repo.snapshot(untracked).snapshot)).error, /filter/i)
  })

test('a Linux launch identifies descendants across conversation changes without proving delivery intent', { skip: process.platform !== 'linux' }, async t => {
  const root = await directory(t)
  const child = spawn('sleep', ['30'])
  t.after(() => { child.kill() })
  await once(child, 'spawn')
  assert.ok(child.pid)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    const id = randomUUID()
    const binding = new LinuxMeetingBinding(root, id, cli)
    await assert.rejects(binding.verify(child.pid, process.pid, id, 'host'), /does not belong/)
    for (const session of [id, randomUUID(), id]) {
      assert.deepEqual(await binding.verify(process.pid, child.pid, session, 'host'), { intent: 'confirm', offset: 0 })
    }
  }
})

test('other Linux CLIs get confirm intent even for a delivery plan and before-push, with or without a known session ID', { skip: process.platform !== 'linux' }, async t => {
  const root = await directory(t)
  const text = '<!-- deliver-pr {"repository":"org/repo","base":"main","head":"fix/task"} -->\nReview the plan'
  await writeFile(join(root, 'meeting.md'), text)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    const seen: WslMeetingRequest[] = []
    const relay = new LinuxSessionRelay(root, cli === 'claude' ? randomUUID() : null, (value) => {
      const { id, request } = value as { id: number; request: WslMeetingRequest }
      seen.push(request)
      relay.answer(id, { ok: true, message: 'received' })
    }, cli)
    const dir = await relay.open()
    try {
      await writeFile(join(dir, 'pid'), String(process.pid))
      const run = (...args: string[]) => promisify(execFile)('sh', [join(dir, 'meeting.sh'), ...args], { cwd: root, env: { PATH: process.env.PATH } })
      await run('join', 'k7qf', '-Role', 'reviewer')
      await run('start', '-File', 'meeting.md', '-Topic', 'Plan', '-Reviewers')
      await run('pr-reviewers', '-Action', 'before-push')
      await run('pr-reviewers', '-Action', 'start', '-Pr', 'https://github.com/org/repo/pull/1', '-Head', 'a'.repeat(40), '-Base', 'b'.repeat(40))
      const prompt = { intent: 'confirm', offset: 0 }
      assert.deepEqual(seen.splice(0), [
        { command: 'join', id: 'K7QF', role: 'reviewer', offset: 0 },
        { command: 'start', topic: 'Plan', text, changes: false, coWork: false, reviewers: true, prompt },
        { command: 'pr-reviewers', action: 'before-push', prompt },
        { command: 'pr-reviewers', action: 'start', pr: 'https://github.com/org/repo/pull/1', head: 'a'.repeat(40), base: 'b'.repeat(40), prompt },
      ])
      const work = await directory(t)
      const localReview = { snapshot: 'b'.repeat(64), untracked: ['new.txt'] }
      await writeFile(join(work, 'local.json'), JSON.stringify(localReview))
      await promisify(execFile)('sh', [join(dir, 'meeting.sh'), 'start', '-File', join(root, 'meeting.md'),
        '-Topic', 'Review', '-Reviewers', '-RequireCode', '-LocalReview', 'local.json'], { cwd: work })
      await run('show', '-Name', 'changes', '-VerifySnapshot', localReview.snapshot)
      assert.deepEqual(seen, [
        { command: 'start', topic: 'Review', text, changes: false, coWork: false, reviewers: true, requireCode: true, localReview, prompt },
        { command: 'show', name: 'changes', round: 1, offset: 0, verifySnapshot: localReview.snapshot },
      ])
      await assert.rejects(run('join'))
    } finally { await relay.close() }
  }
})

test('a command that comes while another one runs is told so, whatever it sends, and never that Desktop disconnected', { skip: process.platform !== 'linux', timeout: 20_000 }, async t => {
  const root = await directory(t)
  const events = new EventEmitter()
  const relay = new LinuxSessionRelay(root, null, value => {
    const { id, event, request } = value as { id: number; event: string; request: WslMeetingRequest }
    if (event === 'relay') events.emit('request', id, request)
  }, 'claude')
  const dir = await relay.open()
  t.after(() => relay.close())
  await writeFile(join(dir, 'pid'), String(process.pid))
  const start = (...args: string[]) => {
    const child = spawn('sh', [join(dir, 'meeting.sh'), ...args], { cwd: root, env: { PATH: process.env.PATH } })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const done = once(child, 'close').then(([code]) => ({ code: code as number, output: output.trim() }))
    return { child, done }
  }
  const asked = once(events, 'request')
  const next = start('next')
  const [id] = await asked
  const reply = start('reply')
  reply.child.stdin.end('x'.repeat(MAX_MEETING_REPLY_CHARS))
  for (const second of [start('status'), reply]) {
    const { code, output } = await second.done
    assert.equal(code, 1)
    assert.match(output, /still running.*Nothing was sent/)
    assert.doesNotMatch(output, /[Rr]estart|disconnected/)
  }
  relay.answer(id as number, { ok: true, message: 'the reply' })
  assert.deepEqual(await next.done, { code: 0, output: 'the reply' }, 'the running command is untouched')
  // The same command works once the first is done.
  const again = once(events, 'request')
  const status = start('status')
  relay.answer((await again)[0] as number, { ok: true, message: 'free again' })
  assert.deepEqual(await status.done, { code: 0, output: 'free again' })
})

test('the tools relay refuses a second large request without losing its answer, and closes while refusing', { skip: process.platform !== 'linux', timeout: 20_000 }, async t => {
  const root = await directory(t)
  const relay = new LinuxSessionRelay(root, null, () => {}, 'claude', { program: '', browserGuide: '' })
  const dir = await relay.open()
  t.after(() => relay.close())
  const socket = join(dir, 'socket')
  const first = connect(socket)
  t.after(() => first.destroy())
  await once(first, 'connect')
  const refused = JSON.parse(await exchange(socket, { tool: 'x'.repeat(8 * 1024 * 1024) }))
  assert.equal(refused.ok, false)
  assert.equal(refused.rejected, true, 'a browser test reports that nothing ran')
  assert.match(refused.message, /Nothing was sent/)
  // One that never finishes its request does not outlive the relay.
  const lingering = connect({ path: socket, allowHalfOpen: true })
  await once(lingering, 'data')
  await relay.close()
  const broken = new Promise<NodeJS.ErrnoException>(resolve => lingering.once('error', resolve))
  lingering.write('more')
  assert.equal((await broken).code, 'EPIPE')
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
    await assert.rejects(log.latest(), kind === 'malformed' ? SyntaxError : /session log changed/, kind)
  }
})

test('the WSL log distinguishes file and device IDs that round to the same number', async t => {
  const path = join(await directory(t), 'events.jsonl')
  await writeFile(path, ask())
  const stat = mockSessionLogStat(t, path)
  stat.dev = stat.ino
  for (const key of ['ino', 'dev'] as const) {
    const log = new WslJoinLog(path)
    const id = stat[key]!
    await log.snapshot()
    assert.equal(log.size, Buffer.byteLength(ask()))
    await log.checkIdentity()
    stat[key] = id + 1n
    assert.equal(Number(id), Number(stat[key]))
    await assert.rejects(log.checkIdentity(), /session log changed/, key)
    stat[key] = id
  }
})

test('the WSL log accepts only regular files with safe byte offsets', async t => {
  const dir = await directory(t)
  await assert.rejects(new WslJoinLog(dir).snapshot(), /regular Copilot log/)
  const path = join(dir, 'events.jsonl')
  await writeFile(path, '')
  const stat = mockSessionLogStat(t, path)
  const log = new WslJoinLog(path)
  stat.size = BigInt(Number.MAX_SAFE_INTEGER)
  await log.snapshot()
  assert.equal(log.size, Number.MAX_SAFE_INTEGER)
  await log.checkIdentity()
  for (const size of [stat.size + 1n, -1n]) {
    stat.size = size
    await assert.rejects(new WslJoinLog(path).snapshot(), /log size/)
    await assert.rejects(log.checkIdentity(), /log size/)
    assert.equal(log.size, Number.MAX_SAFE_INTEGER)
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

test('Linux desktop prompts require the launch PID, its sole lock and the exact folder', { skip: process.platform !== 'linux' }, async t => {
  const home = await directory(t)
  const original = process.env.COPILOT_HOME
  process.env.COPILOT_HOME = join(home, 'isolated')
  t.after(() => {
    if (original === undefined) delete process.env.COPILOT_HOME
    else process.env.COPILOT_HOME = original
  })
  const id = randomUUID(), launchId = randomUUID()
  const requests: WslMeetingRequest[] = []
  const relay = new LinuxSessionRelay(home, id, value => {
    const { id, request } = value as { id: number; request: WslMeetingRequest }
    requests.push(request)
    relay.answer(id, { ok: true, message: 'Received' })
  }, 'copilot', undefined, launchId)
  const folder = await relay.open()
  t.after(() => relay.close())
  const tools = new LinuxSessionRelay(home, id, () => assert.fail('receipt checks never call Desktop'), 'copilot',
    { program: '', browserGuide: '' }, launchId)
  const toolFolder = await tools.open()
  t.after(() => tools.close())
  // Run the real sh helper as a descendant of the process holding this isolated conversation.
  const child = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', launchId, process.execPath, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const result = require('node:child_process').spawnSync('/bin/sh', JSON.parse(line), { encoding: 'utf8' })
      console.log(JSON.stringify({ ok: result.status === 0, message: result.stdout + result.stderr }))
    })
    console.log('ready')
  `], { env: { ...process.env, COPILOT_AGENT_SESSION_ID: id } })
  t.after(() => { child.kill() })
  await once(child.stdout, 'data')
  await writeFile(join(folder, 'pid'), String(child.pid))
  const store = copilotSessionRoot(process.env)
  const create = async (sessionId: string) => {
    const dir = join(store, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), record('session.start', {
      sessionId, context: { cwd: home }, startTime: new Date().toISOString(), copilotVersion: '1.0.105',
    }))
    await writeFile(join(dir, 'inuse.' + child.pid + '.lock'), '')
    return dir
  }
  const dir = await create(id)
  const probe = () => relay.probe({ op: 'prompt-status', fresh: true })
  const first = probe()
  assert.equal(await probe(), 'partial', 'overlap with a slow read waits without invalidating the owner')
  const verified = await first
  assert.ok(verified && verified !== 'partial' && verified !== 'more')
  assert.equal(verified.version, '1.0.105')
  const path = join(dir, 'events.jsonl')
  const send = async (...args: string[]) => {
    const answer = once(child.stdout, 'data')
    child.stdin.write(JSON.stringify([join(folder, 'meeting.sh'), ...args]) + '\n')
    return JSON.parse(String((await answer)[0]))
  }
  const invitation = 'f'.repeat(32)
  const message = wslInvitationPrompt(invitation)
  await relay.probe({ op: 'prompt-status', fresh: true, nonce: message })
  await appendFile(path, ask(message))
  await writeFile(join(toolFolder, 'pid'), String(child.pid))
  const manualDigest = createHash('sha256').update(message).digest('hex')
  const gitProbe = { op: 'prompt-status', fresh: true, manualDigest } as const
  assert.equal(await tools.probe({ op: 'prompt-status', fresh: true }), null)
  assert.equal(await tools.probe({ ...gitProbe, manualDigest: 'invalid' }), null)
  assert.equal(await tools.probe({ ...gitProbe, fresh: false }), null)
  assert.equal(await tools.probe({ ...gitProbe, nonce: message }), null)
  assert.equal(await tools.probe({ ...gitProbe, recover: true }), null)
  assert.equal(await relay.gitQuestionReadiness(), null, 'Git readiness is restricted to the tools connection')
  assert.deepEqual(await tools.gitQuestionReadiness(), { identity: verified.identity, idle: false },
    'a Git question sees only the current history and activity')
  const checked = await tools.probe(gitProbe)
  assert.ok(checked && checked !== 'partial' && checked !== 'more' && checked.manualMatch && !checked.idle)
  const refuseOtherCommands = async () => {
    for (const command of [['join'], ['start'], ['pr-start'], ['pr-reviewers', '-Action', 'start'], ['pr-reviewers', '-Action', 'before-push']]) {
      assert.match((await send(...command)).message, /only permits accept/)
    }
    assert.equal((await send('accept', invitation)).ok, false)
  }
  await refuseOtherCommands()
  assert.equal((await send('accept')).ok, true)
  await refuseOtherCommands()
  await appendFile(path, ask('new question') + ask(message))
  assert.equal((await send('accept')).ok, false, 'a copy after another turn cannot race the first receipt')
  assert.deepEqual(requests, [{ command: 'accept', invitation, offset: verified.offset }])
  const nonce = desktopNonceLine('scheduled', '0123456789ab')
  const recover = (nonce: string) => relay.probe({ op: 'prompt-status', recover: true, nonce })
  await appendFile(path, record('user.message', { content: nonce, interactionId: 'abc' }))
  const tool = Buffer.from(record('tool.execution_complete', { result: 'x'.repeat(1024 * 1024) }))
  for (let i = 0; i < 17; i++) await appendFile(path, tool)
  assert.equal(await recover(nonce), 'more')
  const other = desktopNonceLine('scheduled', '9876543210ab')
  assert.equal(await recover(other), 'more', 'a different nonce must start its own scan')
  assert.equal(await recover(nonce), 'more')
  const receipt = await recover(nonce)
  assert.ok(receipt && typeof receipt === 'object' && receipt.recorded)
  assert.equal(receipt.identity, verified.identity)
  assert.equal(receipt.offset, (await lstat(path)).size)
  assert.equal(await probe(), 'more', 'recovery does not advance the live cursor')
  await mkdir(join(home, 'sub'))
  await writeFile(join(dir, 'workspace.yaml'), 'cwd: ' + home + '/sub\n')
  assert.equal(await probe(), null)
  await writeFile(join(dir, 'workspace.yaml'), 'cwd: ' + home + '\n')
  assert.ok(await probe())
  const retained = await create(randomUUID())
  assert.equal(await probe(), null, 'a retained conversation blocks automatic input')
  await rm(join(retained, 'inuse.' + child.pid + '.lock'))

  const restart = async (resume: boolean) => {
    if (!resume) await rename(path, path + '.old')
    const binding = new LinuxMeetingBinding(home, id)
    await binding.snapshot()
    if (resume) await appendFile(path, record('session.resume', { context: { cwd: home }, copilotVersion: '1.0.105' }))
    else await create(id)
    const read = () => binding.probe(child.pid!, launchId, { op: 'prompt-status', fresh: true })
    const firstPage = await read()
    const result = firstPage === 'more' ? await read() : firstPage
    assert.ok(result && typeof result === 'object')
    return result.identity
  }
  assert.equal(await restart(true), verified.identity)
  assert.notEqual(await restart(false), verified.identity, 'a fresh history cannot inherit the old recipient')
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
    const relay = new LinuxSessionRelay(home, id, value => {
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
    // Copilot's invitation is read from its own log. An ID on the command line is never taken from it.
    await assert.rejects(run('accept', 'a'.repeat(32)), /Accept takes no arguments/)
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
    assert.equal(requests.length, 0)
    assert.equal((await run('join')).stdout.trim(), 'Received')
    await run('show', '-Name', 'post', '-Round', '2', '-Offset', '12')
    assert.deepEqual([...requests], [
      { command: 'join', id: 'K7QF', role: 'tester', offset: Buffer.byteLength(start) },
      { command: 'show', name: 'post', round: 2, offset: 12 },
    ])
    const waiting = execFile('/bin/sh', [helper, 'next'], { env })
    await once(events, 'poll')
    waiting.kill()
    await once(events, 'cancel')
    await appendFile(file, ask('/review-meeting this plan'))
    await writeFile(join(home, 'plan'), 'Linux host post')
    await run('start', '-Topic', 'Plan', '-Reviewers', '-File', join(home, 'plan'))
    const host = requests.at(-1)
    assert.ok(host?.command === 'start')
    assert.equal(host.text, 'Linux host post')
    assert.equal(host.prompt.intent, 'review-meeting')
    await appendFile(file, record('abort', {}))
    await assert.rejects(run('start', '-Topic', 'Plan', '-File', join(home, 'plan')))
    // After /cwd the helper works in a subfolder. Elsewhere it says how to return, without naming where the session went.
    await mkdir(join(home, 'packages'))
    await writeFile(join(dir, 'workspace.yaml'), 'cwd: ' + home + '/packages\n')
    assert.equal((await run('status')).stdout.trim(), 'Received')
    const before = requests.length
    for (const folder of ['/other', '/' + 'x'.repeat(2000)]) {
      await writeFile(join(dir, 'workspace.yaml'), 'cwd: ' + folder + '\n')
      await assert.rejects(run('status'), (error: { stderr: string }) => error.stderr.includes('/cwd ' + home) && !error.stderr.includes(folder))
    }
    assert.equal(requests.length, before)
    const tools = new LinuxSessionRelay(home, id, () => assert.fail('nothing reaches Desktop'), 'copilot',
      { program: '', browserGuide: '' })
    const toolFolder = await tools.open()
    try {
      await writeFile(join(toolFolder, 'pid'), String(process.pid))
      const { secret } = JSON.parse(await readFile(join(toolFolder, 'state.json'), 'utf8'))
      // Verification accepts a descendant or the owner itself, so this process can speak for the shell tool.
      const refused = JSON.parse(await exchange(join(toolFolder, 'socket'), { secret, pid: process.pid, sessionId: id, args: [], tool: {} }))
      assert.equal(refused.rejected, true)
      assert.match(refused.message, /enter \/cwd /)
    } finally { await tools.close() }
    // Notes follow the process into a new conversation and another folder. Nothing else does, nor does another process.
    const received: unknown[] = []
    const notes = new LinuxSessionRelay(home, id, value => {
      const { id, request } = value as { id: number; request: unknown }
      received.push(request)
      notes.answer(id, { ok: true, message: 'Received' })
    }, 'copilot', { program: '', browserGuide: '' })
    const notesFolder = await notes.open()
    const caller = spawn('sleep', ['30'])
    try {
      await once(caller, 'spawn')
      await writeFile(join(notesFolder, 'pid'), String(process.pid))
      const { secret } = JSON.parse(await readFile(join(notesFolder, 'state.json'), 'utf8'))
      const gitNotes = { kind: 'git-notes', request: { action: 'current' } }
      const send = async (change: object) => JSON.parse(await exchange(join(notesFolder, 'socket'),
        { secret, pid: caller.pid, sessionId: randomUUID(), args: [], tool: gitNotes, ...change }))
      assert.equal((await send({})).ok, true)
      assert.deepEqual(received, [{ tool: gitNotes, caller: 'process' }])
      for (const change of [
        { secret: 'x' }, { pid: process.ppid }, { pid: process.pid }, { pid: undefined },
        { tool: { kind: 'terminal', request: { action: 'list' } } }, { tool: { kind: 'browser', command: 'tabs', args: [] } },
        { tool: { kind: 'desktop', command: 'windows', args: [] } }, { tool: { kind: 'terminal', request: { action: 'list' } }, caller: 'process' },
      ]) assert.equal((await send(change)).ok, false, JSON.stringify(change))
      assert.equal(received.length, 1)
    } finally {
      caller.kill()
      await notes.close()
    }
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

test('other Linux CLIs hand in the one-time ID of a direct invitation, and only in the exact command', { skip: process.platform !== 'linux' }, async t => {
  const root = await directory(t)
  const invitation = 'a1b2c3d4'.repeat(4)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    const seen: WslMeetingRequest[] = []
    const relay = new LinuxSessionRelay(root, cli === 'claude' ? randomUUID() : null, (value) => {
      const { id, request } = value as { id: number; request: WslMeetingRequest }
      seen.push(request)
      relay.answer(id, { ok: true, message: 'received' })
    }, cli)
    const dir = await relay.open()
    try {
      const run = (...args: string[]) => promisify(execFile)('sh', [join(dir, 'meeting.sh'), ...args], { cwd: root, env: { PATH: process.env.PATH } })
      // Before the launch is known, nobody can accept.
      await assert.rejects(run('accept', invitation))
      await writeFile(join(dir, 'pid'), String(process.pid))
      for (const bad of [[], ['A1B2C3D4'.repeat(4)], [invitation.slice(1)], [invitation + '0'], [invitation, invitation], [invitation, '-Role', 'host'], ['K7QF']]) {
        await assert.rejects(run('accept', ...bad), /Run the exact accept command of the Desktop invitation/)
      }
      assert.deepEqual(seen, [])
      assert.equal((await run('accept', invitation)).stdout.trim(), 'received')
      assert.deepEqual(seen, [{ command: 'accept', invitation, offset: 0 }])
      // The launch folder was replaced: the same check as for a manual join.
      const moved = root + '-moved'
      await rename(root, moved)
      try {
        await symlink(moved, root)
        await assert.rejects(promisify(execFile)('sh', [join(dir, 'meeting.sh'), 'accept', invitation], { cwd: moved, env: { PATH: process.env.PATH } }))
      } finally {
        await rm(root, { force: true })
        await rename(moved, root)
      }
      assert.equal(seen.length, 1)
    } finally { await relay.close() }
  }
})

test('the helper names a shell sandbox that blocks its socket, and not a lost Desktop',
  { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async t => {
    const root = await directory(t)
    const relay = new LinuxSessionRelay(root, null, () => assert.fail('nothing reaches Desktop'), 'codex')
    const dir = await relay.open()
    try {
      await writeFile(join(dir, 'pid'), String(process.pid))
      const run = (...args: string[]) => promisify(execFile)('sh', [join(dir, 'meeting.sh'), ...args], { cwd: root, env: { PATH: process.env.PATH } })
      // Codex's sandbox answers the connection with EPERM. A socket without permissions answers EACCES here.
      await chmod(join(dir, 'socket'), 0)
      for (const args of [['accept', 'a'.repeat(32)], ['join', 'K7QF'], ['next']]) {
        await assert.rejects(run(...args), (error: { stderr: string }) => {
          assert.equal(error.stderr.trim(), "This CLI's shell sandbox blocked the meeting helper. Run the same command outside the sandbox, with the person's approval.")
          return true
        })
      }
      // A socket that is gone is a lost relay, as before.
      await rm(join(dir, 'socket'))
      await assert.rejects(run('join', 'K7QF'), /The WSL meeting helper disconnected/)
    } finally { await relay.close() }
  })
