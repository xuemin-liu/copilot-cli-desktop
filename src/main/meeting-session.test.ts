import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MeetingControlServer, prepareMeetingSessionEnvironment, pruneMeetingFolders, writeMeetingFile, type MeetingCommand, type MeetingRequest, type MeetingStartReceipt } from './meeting-session.js'
import { shareablePatch } from './meeting-messages.js'
import { supportsTaskReporting } from './workflow-capabilities.js'
import { PR_WORKFLOW_SKILL_NAMES } from './pr-workflow-skills.js'

function post(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePost, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolvePost({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

test('only supported local shell-capable sessions receive task reporting instructions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'task-instructions-'))
  const server = new MeetingControlServer(() => ({ ok:true, message:'Reported' }))
  try {
    const control = await server.register('task-tab')
    const cases = [
      {version:'1.0.129',sideChat:false,preset:'full-auto' as const,tempReviewer:true},
      {version:'1.0.82',sideChat:false,preset:'default' as const},
      {version:'1.0.105',sideChat:true,preset:'read-only' as const},
      {version:'1.0.105',sideChat:false,preset:'read-only' as const},
      {version:'1.0.105',sideChat:false,preset:'default' as const,remote:true},
      {version:'1.0.105',sideChat:false,preset:'default' as const},
    ]
    for (const [index, capability] of cases.entries()) {
      const dir = join(root,String(index))
      const env = await prepareMeetingSessionEnvironment(dir,control,process.env,capability)
      const instructions = await readFile(join(dir,'.github','instructions','meeting.instructions.md'),'utf8')
      assert.match(instructions,/make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
      assert.equal(instructions.includes('Reporting is optional'),supportsTaskReporting(capability))
      if (!supportsTaskReporting(capability)) continue
      assert.match(instructions,/ONE shell invocation/)
      assert.match(instructions,/can require the person's approval/)
      const file = join(env.COPILOT_DESKTOP_TASK_REPORT_DIR!, 'report-11111111-1111-4111-8111-111111111111.json')
      await writeFile(file,'{}')
      const args = process.platform === 'win32'
        ? ['-NoProfile','-ExecutionPolicy','Bypass','-File',env.COPILOT_DESKTOP_MEETING_HELPER!,'task-report','-File',file]
        : [env.COPILOT_DESKTOP_MEETING_HELPER!,'task-report','-File',file]
      await new Promise<void>((resolve,reject) => execFile(process.platform === 'win32' ? 'powershell.exe' : 'sh',args,{env,windowsHide:true},error => error ? reject(error) : resolve()))
      await assert.rejects(stat(file),{code:'ENOENT'})
    }
  } finally { await server.close(); await rm(root,{recursive:true,force:true}) }
})

test('PowerShell can pipe task-status into ConvertFrom-Json and detects a failed lookup', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'task-pipeline-'))
  const assignment = { taskId: 'task', assignmentId: 'assignment', scopeRevision: 3 }
  let calls = 0
  const server = new MeetingControlServer(() => ++calls === 1
    ? { ok: true, message: JSON.stringify(assignment) }
    : { ok: false, message: 'No active task is tracked.' })
  try {
    const env = await prepareMeetingSessionEnvironment(directory, await server.register('task-tab'), process.env)
    const script = `
      $ErrorActionPreference = 'Stop'
      $s = & "$env:COPILOT_DESKTOP_MEETING_HELPER" task-status | ConvertFrom-Json
      if ($s.taskId -ne 'task' -or $s.assignmentId -ne 'assignment' -or $s.scopeRevision -ne 3) { exit 2 }
      $failure = & "$env:COPILOT_DESKTOP_MEETING_HELPER" task-status | ConvertFrom-Json
      if ($LASTEXITCODE -ne 1 -or $null -ne $failure) { exit 3 }
      exit 0
    `
    await new Promise<void>((resolve, reject) => execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env, windowsHide: true }, error => error ? reject(error) : resolve()))
    assert.equal(calls, 2)
  } finally { await server.close(); await rm(directory, {recursive: true, force: true}) }
})

test('the meeting endpoint knows each session by its own token and turns away everything else', async () => {
  const calls: Array<{ tabId: string; command: MeetingCommand; request: MeetingRequest }> = []
  const server = new MeetingControlServer((tabId, command, request) => { calls.push({ tabId, command, request }); return { ok: true, message: `${command} by ${tabId}` } })
  try {
    const a = await server.register('tab-a')
    const b = await server.register('tab-b')
    assert.equal(a.port, b.port, 'one server for every session')
    const ok = await post(a.port, '/round', { authorization: `Bearer ${b.token}` }, JSON.stringify({ text: 'v2', changes: 'patch' }))
    assert.deepEqual(JSON.parse(ok.body), { ok: true, message: 'round by tab-b' })
    assert.deepEqual(calls[0]!.request, { topic: '', text: 'v2', changes: 'patch' })
    assert.equal((await post(a.port, '/round', { authorization: 'Bearer nope' }, '{}')).status, 401)
    assert.equal((await post(a.port, '/round', { authorization: `Bearer ${a.token}`, origin: 'http://evil.test' }, '{}')).status, 403)
    assert.equal((await post(a.port, '/delete', { authorization: `Bearer ${a.token}` }, '{}')).status, 404)
    server.forget('tab-a')
    assert.equal((await post(a.port, '/status', { authorization: `Bearer ${a.token}` }, '{}')).status, 401, 'a closed session\'s token stops working')
    assert.equal(calls.length, 1)
  } finally { await server.close() }
})

test('the meeting endpoint awaits the event-log refresh before answering a host command', async () => {
  let release!: () => void
  const refreshed = new Promise<void>(resolve => { release = resolve })
  const server = new MeetingControlServer(async () => { await refreshed; return { ok: false, message: 'no active user turn observed' } })
  try {
    const session = await server.register('tab-a')
    const answer = post(session.port, '/start', { authorization: `Bearer ${session.token}` }, '{}')
    release()
    assert.deepEqual(JSON.parse((await answer).body), { ok: false, message: 'no active user turn observed' })
  } finally { release(); await server.close() }
})

test('the meeting endpoint captures the start receipt with the authenticated headers', { timeout: 5_000 }, async () => {
  let headersReceived!: () => void
  const headersCaptured = new Promise<void>(resolve => { headersReceived = resolve })
  let pendingAtCapture = true
  let routedAtCapture: string | undefined
  let received: MeetingStartReceipt | null | undefined
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const server = new MeetingControlServer((_tabId, _command, _body, _signal, receipt) => {
    received = receipt
    return { ok: true, message: 'Captured' }
  }, undefined, undefined, undefined, (_tabId, hint) => {
    routedAtCapture = hint
    headersReceived()
    return { confirmationPending: pendingAtCapture, agreed: null }
  })
  const session = await server.register('tab-a')
  let answer!: (status: number) => void, failed!: (error: Error) => void
  const response = new Promise<number>((resolve, reject) => { answer = resolve; failed = reject })
  const outgoing = request({ host: '127.0.0.1', port: session.port, path: '/start', method: 'POST',
    headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json', 'x-copilot-session-id': sessionId } }, (incoming) => {
    incoming.resume()
    incoming.on('end', () => answer(incoming.statusCode ?? 0))
  })
  outgoing.on('error', failed)
  void response.catch(() => {})
  try {
    outgoing.flushHeaders()
    await headersCaptured
    assert.equal(received, undefined, 'the command awaits its body')
    assert.equal(routedAtCapture, sessionId, 'the routing hint arrives in the headers')
    pendingAtCapture = false
    outgoing.end(JSON.stringify({ text: 'Review the update', sessionId }))
    assert.equal(await response, 200)
    assert.deepEqual(received, { confirmationPending: true, agreed: null })
    received = undefined
    const conflicting = await post(session.port, '/start', {
      authorization: `Bearer ${session.token}`, 'x-copilot-session-id': sessionId,
    }, JSON.stringify({ text: 'Review the update', sessionId: 'different-session' }))
    assert.equal(conflicting.status, 400)
    assert.equal(received, undefined, 'conflicting hints never reach the command handler')
  } finally {
    outgoing.destroy()
    await server.close()
  }
})

test('meeting files stay inside their meeting folder and never under .github', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meeting-files-'))
  try {
    await writeMeetingFile(root, 'K7QF', join(root, 'K7QF', 'round-1', 'post.md'), 'plan')
    assert.equal(await readFile(join(root, 'K7QF', 'round-1', 'post.md'), 'utf8'), 'plan')
    await assert.rejects(writeMeetingFile(root, 'K7QF', join(root, 'M2NB', 'post.md'), 'x'), /stay in the meeting folder/)
    await assert.rejects(writeMeetingFile(root, 'K7QF', join(root, 'K7QF', '.github', 'agents', 'a.md'), 'x'), /stay in the meeting folder/)
    await assert.rejects(writeMeetingFile(root, '..', join(root, 'x.md'), 'x'), /Invalid meeting id/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('meeting folders older than a week are removed at startup; anything else in the folder is left alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meeting-prune-'))
  try {
    await mkdir(join(root, 'K7QF'))
    await mkdir(join(root, 'M2NB'))
    await mkdir(join(root, 'not-a-meeting'))
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    await utimes(join(root, 'K7QF'), old, old)
    await utimes(join(root, 'not-a-meeting'), old, old)
    await pruneMeetingFolders(root, Date.now())
    await assert.rejects(stat(join(root, 'K7QF')))
    await stat(join(root, 'M2NB'))
    await stat(join(root, 'not-a-meeting'))
    await pruneMeetingFolders(join(root, 'missing'), Date.now())
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the helper sends the file and the uncommitted changes, and prints the desktop\'s answer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-helper-'))
  const repo = join(directory, 'repo')
  const calls: Array<{ tabId: string; command: MeetingCommand; request: MeetingRequest }> = []
  const startSessionHints: Array<string | undefined> = []
  const server = new MeetingControlServer((tabId, command, request) => {
    calls.push({ tabId, command, request })
    return command === 'end' ? { ok: false, message: 'This session does not host an open meeting.' } : { ok: true, message: `Meeting K7QF is open (${command}).` }
  }, undefined, undefined, undefined, (_tabId, hint) => {
    startSessionHints.push(hint)
    return { confirmationPending: false, agreed: null }
  })
  try {
    await mkdir(repo)
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'gitconfig') }
    await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n')
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' })
    git('init', '-q')
    // A repository may print paths without prefixes or with other ones; the helper must still give the desktop a/ and b/.
    git('config', 'diff.noprefix', 'true')
    git('config', 'diff.mnemonicPrefix', 'true')
    await writeFile(join(repo, 'a.txt'), 'one\n')
    await writeFile(join(repo, 'credentials.json'), '{ "endpoint": "none" }\n')
    git('add', '.')
    git('commit', '-q', '-m', 'init')
    await writeFile(join(repo, 'a.txt'), 'one\ntwo ✓\n')
    await writeFile(join(repo, 'credentials.json'), '{ "endpoint": "opaque-tracked-value-94" }\n')
    await writeFile(join(repo, 'new file.txt'), 'brand new\n')
    // Values no credential pattern recognises: only withholding the whole file keeps them out.
    await writeFile(join(repo, '.env'), 'PASSWORD=hunter2-very-secret\nDATABASE_CONNECTION_STRING=Server=db;opaque-untracked-value-93\n')
    await writeFile(join(repo, 'config.txt'), 'API_KEY=sk-live-0123456789abcdef0123456789\n')
    await writeFile(join(directory, 'plan.md'), '# Plan ✓\n\n1. lock\n')
    const env = await prepareMeetingSessionEnvironment(join(directory, 'helper'), await server.register('tab-host'), { ...gitEnv, COPILOT_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111' })
    assert.match(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS!, /helper/)
    assert.match(await readFile(join(directory, 'helper', '.github', 'instructions', 'meeting.instructions.md'), 'utf8'), /join meeting/)
    const run = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolveRun) => {
      // Windows PowerShell runs meeting.ps1; sh runs meeting.sh on macOS and Linux.
      const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
      execFile(shell!, [...shellArgs, env.COPILOT_DESKTOP_MEETING_HELPER!, ...args],
        { cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
        (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
    })
    const started = await run('start', '-Topic', 'login plan', '-File', join(directory, 'plan.md'), '-Changes')
    assert.equal(started.code, 0, started.stderr)
    assert.match(started.stdout, /Meeting K7QF is open \(start\)/)
    const { request: sent } = calls[0]!
    assert.equal(calls[0]!.tabId, 'tab-host')
    assert.equal(sent.topic, 'login plan')
    assert.equal(sent.text.replace(/\r\n/g, '\n'), '# Plan ✓\n\n1. lock\n')
    assert.equal(sent.sessionId, env.COPILOT_AGENT_SESSION_ID, 'the helper carries CLI-provided routing metadata')
    assert.deepEqual(startSessionHints, [sent.sessionId], 'the desktop can route a start before it reads the body')
    assert.match(sent.changes!, /\+two ✓/, 'tracked changes, UTF-8 intact')
    assert.match(sent.changes!, /new file\.txt/)
    assert.match(sent.changes!, /\+brand new/, 'untracked files are included as new files')
    // The helper sends what Git shows; the desktop filters it before any reviewer can read it.
    const shared = shareablePatch(sent.changes!)
    assert.match(sent.changes!, /^diff --git a\/a\.txt b\/a\.txt$/m, 'canonical prefixes despite diff.noprefix')
    assert.match(sent.changes!, /^diff --git a\/\.env b\/\.env$/m, 'untracked files too')
    assert.doesNotMatch(shared, /hunter2|opaque-untracked-value-93/, 'an untracked .env is withheld')
    assert.match(shared, /# Changes to \.env withheld/)
    assert.doesNotMatch(shared, /opaque-tracked-value-94/, 'a tracked credentials file is withheld')
    assert.match(shared, /# Changes to credentials\.json withheld/)
    assert.doesNotMatch(shared, /sk-live-0123456789abcdef/, 'a key in an ordinary file is masked')
    assert.match(shared, /\+brand new/)
    const ended = await run('end')
    assert.equal(ended.code, 1)
    assert.match(ended.stdout, /does not host an open meeting/)
    const joined = await run('join')
    assert.equal(joined.code, 0, joined.stderr)
    assert.deepEqual(calls.at(-1), {
      tabId: 'tab-host', command: 'join', request: { topic: '', text: '', changes: null, sessionId: env.COPILOT_AGENT_SESSION_ID },
    })
    const usage = await run('round')
    assert.equal(usage.code, 1)
    assert.match(usage.stderr, /Usage: meeting\.(ps1|sh) round -File/)
    assert.equal(calls.length, 3, 'a usage error sends nothing')
    // -Reviewers asks the desktop to start hidden reviewer sessions with the meeting; it belongs to start alone.
    assert.equal(calls[0]!.request.reviewers, undefined, 'a plain start asks for none')
    const withReviewers = await run('start', '-Topic', 'login plan', '-File', join(directory, 'plan.md'), '-Reviewers')
    assert.equal(withReviewers.code, 0, withReviewers.stderr)
    assert.equal(calls.length, 4)
    assert.equal(calls.at(-1)!.command, 'start')
    assert.equal(calls.at(-1)!.request.reviewers, true)
    const misplaced = await run('round', '-File', join(directory, 'plan.md'), '-Reviewers')
    assert.equal(misplaced.code, 1)
    assert.match(misplaced.stderr, /Use -Reviewers only with start/)
    assert.equal(calls.length, 4, 'a misplaced -Reviewers sends nothing')
    const retry = await run('retry-reviewer', '-SeatId', 'cli_2-a')
    assert.equal(retry.code, 0, retry.stderr)
    assert.deepEqual(calls.at(-1), {
      tabId: 'tab-host', command: 'retry-reviewer', request: { topic: '', text: '', changes: null, sessionId: env.COPILOT_AGENT_SESSION_ID, seatId: 'cli_2-a' },
    })
    assert.equal((await run('retry-reviewer')).code, 1)
    assert.equal((await run('retry-reviewer', '-SeatId', 'bad id')).code, 1)
    assert.equal((await run('status', '-SeatId', 'cli_2-a')).code, 1)
    assert.equal(calls.length, 5, 'invalid retry arguments do not reach Desktop')
    const file = join(directory, 'review seats.json')
    const choices = [{ cli: 'codex', model: 'astra', reasoningEffort: 'high' }]
    await writeFile(file, JSON.stringify(choices))
    const args = ['start', '-Topic', 'Review', '-File', join(directory, 'plan.md'), '-ReviewersFile', file]
    assert.notEqual((await run(...args)).code, 0)
    const selected = await run(...args, '-Reviewers')
    assert.equal(selected.code, 0, selected.stderr)
    assert.deepEqual(calls.at(-1)?.request.reviewerOverrides, choices)
    await writeFile(file, '[]')
    assert.notEqual((await run(...args, '-Reviewers')).code, 0)
    assert.equal(calls.length, 6)
  } finally {
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the helper sends a PR reply with its target, and refuses a bad target or a stray -To before any request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-reply-helper-'))
  const calls: Array<{ command: MeetingCommand; request: MeetingRequest }> = []
  const server = new MeetingControlServer((_tabId, command, request) => { calls.push({ command, request }); return { ok: true, message: 'Posted: https://github.com/o/r/pull/1#c' } })
  try {
    const env = await prepareMeetingSessionEnvironment(join(directory, 'helper'), await server.register('tab-author'), { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111' })
    assert.match(await readFile(join(directory, 'helper', '.github', 'instructions', 'meeting.instructions.md'), 'utf8'), /pr-reply -To/)
    await writeFile(join(directory, 'reply.md'), '🤖 Fixed in 1234567.\n')
    const run = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolveRun) => {
      const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
      execFile(shell!, [...shellArgs, env.COPILOT_DESKTOP_MEETING_HELPER!, ...args], { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
        (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
    })
    const posted = await run('pr-reply', '-To', '123456', '-File', join(directory, 'reply.md'))
    assert.equal(posted.code, 0, posted.stderr)
    assert.match(posted.stdout, /Posted/)
    assert.equal(calls[0]!.command, 'pr-reply')
    assert.equal(calls[0]!.request.to, '123456')
    assert.equal(calls[0]!.request.text.replace(/\r\n/g, '\n'), '🤖 Fixed in 1234567.\n')
    assert.equal((await run('pr-reply', '-To', 'conversation', '-File', join(directory, 'reply.md'))).code, 0)
    assert.equal(calls[1]!.request.to, 'conversation')
    for (const args of [['pr-reply', '-To', '12; rm -rf /', '-File', join(directory, 'reply.md')], ['pr-reply', '-File', join(directory, 'reply.md')], ['pr-reply', '-To', '1'], ['status', '-To', '1']]) {
      const refused = await run(...args)
      assert.notEqual(refused.code, 0, args.join(' '))
    }
    assert.equal(calls.length, 2, 'nothing else reached the desktop')
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('the helper sends a PR review file and a PR read, and pr-review needs its file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-review-helper-'))
  const calls: Array<{ command: MeetingCommand; request: MeetingRequest }> = []
  const server = new MeetingControlServer((_tabId, command, request) => { calls.push({ command, request }); return { ok: true, message: command === 'pr-read' ? '{"head":"a"}' : 'Posted the review' } })
  try {
    const env = await prepareMeetingSessionEnvironment(join(directory, 'helper'), await server.register('tab-reviewer'), { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111' })
    assert.match(await readFile(join(directory, 'helper', '.github', 'instructions', 'meeting.instructions.md'), 'utf8'), /pr-review -File/)
    await writeFile(join(directory, 'review.json'), '{"body":"Two findings.","comments":[],"approve":false}')
    const run = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolveRun) => {
      const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
      execFile(shell!, [...shellArgs, env.COPILOT_DESKTOP_MEETING_HELPER!, ...args], { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
        (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
    })
    assert.equal((await run('pr-review', '-File', join(directory, 'review.json'))).code, 0)
    assert.equal(calls[0]!.command, 'pr-review')
    assert.match(calls[0]!.request.text, /Two findings/)
    const cursor = '2-1-345-0123456789abcdef'
    const read = await run('pr-read', '-Page', cursor)
    assert.equal(calls.at(-1)?.request.page, cursor)
    assert.equal(read.code, 0); assert.match(read.stdout, /"head"/)
    assert.notEqual((await run('pr-review')).code, 0, 'a review needs its file')
    assert.notEqual((await run('pr-read', '-File', join(directory, 'review.json'))).code, 0, 'a read takes no file')
    assert.equal(calls.length, 2)
    const coWork = await run('start', '-CoWork', '-Topic', 'Coordinate the tests', '-File', join(directory, 'review.json'))
    assert.equal(coWork.code, 0, coWork.stderr)
    assert.equal(calls.at(-1)?.command, 'start')
    assert.equal(calls.at(-1)?.request.coWork, true)
    assert.notEqual((await run('start', '-CoWork', '-Reviewers', '-File', join(directory, 'review.json'))).code, 0)
    assert.equal(calls.length, 3)
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('ordinary local chats discover packaged skills and preserve existing skill directories', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-chat-'))
  try {
    const tools = join(process.cwd(), 'resources', 'pr-workflows')
    const state = join(directory, 'pr-state')
    const control = {port: 1, token: 'test'}
    const capability = {version: '1.0.114', sideChat: false, remote: false, preset: 'default' as const}
    const env = await prepareMeetingSessionEnvironment(directory, control, {COPILOT_SKILLS_DIRS: 'existing'}, capability, {tools, state})
    assert.equal(env.COPILOT_SKILLS_DIRS, 'existing,' + join(tools, 'skills'))
    assert.equal(env.COPILOT_DESKTOP_PR_STATE, state)
    const instructions = await readFile(join(directory, '.github', 'instructions', 'meeting.instructions.md'), 'utf8')
    assert.match(instructions, /invokes \/report-desktop-issue .*--guide report-desktop-issue/)
    assert.match(instructions, /invokes \/work-issue .*--guide work-issue/)
    for (const name of PR_WORKFLOW_SKILL_NAMES) {
      const guide = await readFile(join(tools, 'skills', name, 'SKILL.md'), 'utf8')
      assert.match(guide, new RegExp('name: ' + name))
      assert.equal(execFileSync(process.execPath, [join(tools, 'pr-poll.mjs'), '--guide', name], {encoding: 'utf8'}), guide)
    }
    assert.ok((await stat(join(tools, 'pr-poll.mjs'))).isFile())
    const remote = await prepareMeetingSessionEnvironment(directory, control, {}, {...capability, remote: true}, {tools, state})
    assert.equal(remote.COPILOT_DESKTOP_PR_TOOLS, undefined)
  } finally { await rm(directory, {recursive: true, force: true}) }
})

test('pr-start takes nothing but the person\'s message, and the instructions say when to use it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-start-helper-'))
  const calls: MeetingCommand[] = []
  const server = new MeetingControlServer((_tabId, command) => { calls.push(command); return { ok: true, message: 'Starting a sandboxed review' } })
  try {
    const env = await prepareMeetingSessionEnvironment(join(directory, 'helper'), await server.register('tab'), { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111' })
    const instructions = await readFile(join(directory, 'helper', '.github', 'instructions', 'meeting.instructions.md'), 'utf8')
    assert.match(instructions, /review PR 287/); assert.match(instructions, /pr-start/)
    await writeFile(join(directory, 'x.md'), 'x')
    const run = (...args: string[]): Promise<number> => new Promise((resolveRun) => {
      const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
      execFile(shell!, [...shellArgs, env.COPILOT_DESKTOP_MEETING_HELPER!, ...args], { cwd: directory, env, windowsHide: true, timeout: 60_000 }, (error) => resolveRun(error ? 1 : 0))
    })
    assert.equal(await run('pr-start'), 0)
    assert.notEqual(await run('pr-start', '-File', join(directory, 'x.md')), 0, 'it takes no file: the desktop reads the person\'s own message')
    assert.deepEqual(calls, ['pr-start'])
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('pr-reviewers and pr-wait pass actions, PR targets, wait timeouts, and JSON payloads cleanly', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pr-reviewers-helper-'))
  const calls: Array<{ command: MeetingCommand; request: MeetingRequest }> = []
    const server = new MeetingControlServer((_tabId, command, request) => {
      calls.push({ command, request })
      return { ok: true, message: JSON.stringify({ done: false, command, action: request.action ?? null, pr: request.pr ?? null, head: request.head ?? null, base: request.base ?? null, text: request.text || null, wait: request.wait ?? null }) }
    })
    try {
      const env = await prepareMeetingSessionEnvironment(
        join(directory, 'helper'),
        await server.register('tab-host'),
        { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111' },
      )
      const run = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolveRun) => {
        const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
        execFile(shell!, [...shellArgs, env.COPILOT_DESKTOP_MEETING_HELPER!, ...args], { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
          (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
      })
      const started = await run('pr-reviewers', '-Action', 'start', '-Pr', 'http://omaha:3001/daq/app/pulls/12', '-Head', 'a'.repeat(40), '-Base', 'origin/main')
      assert.equal(started.code, 0, started.stderr)
      assert.deepEqual(JSON.parse(started.stdout.trim()), {
        done: false,
        command: 'pr-reviewers',
        action: 'start',
        pr: 'http://omaha:3001/daq/app/pulls/12',
        head: 'a'.repeat(40),
        base: 'origin/main',
        text: null,
        wait: null,
      })

      const roundFile = join(directory, 'round.md')
      await writeFile(roundFile, '🤖 Fixed buffer wrap.\n')
      const rounded = await run('pr-reviewers', '-Action', 'round', '-Head', 'c'.repeat(40), '-File', roundFile)
      assert.equal(rounded.code, 0, rounded.stderr)
      assert.deepEqual(JSON.parse(rounded.stdout.trim()), {
        done: false,
        command: 'pr-reviewers',
        action: 'round',
        pr: null,
        head: 'c'.repeat(40),
        base: null,
        text: '🤖 Fixed buffer wrap.\n',
        wait: null,
      })

      const waited = await run('pr-reviewers', '-Action', 'Wait', '-Wait', '15')
      assert.equal(waited.code, 0, waited.stderr)
      assert.deepEqual(JSON.parse(waited.stdout.trim()), { done: false, command: 'pr-reviewers', action: 'wait', pr: null, head: null, base: null, text: null, wait: 15 })

      const finished = await run('pr-reviewers', '-Action', 'finish')
      assert.equal(finished.code, 0, finished.stderr)
      assert.deepEqual(JSON.parse(finished.stdout.trim()), { done: false, command: 'pr-reviewers', action: 'finish', pr: null, head: null, base: null, text: null, wait: null })

      const capped = await run('pr-reviewers', '-Action', 'round-limit', '-RecordId', 'note-41', '-ConfirmedRemoteRecord', '-BlockingHead', 'a'.repeat(40))
      assert.equal(capped.code, 0, capped.stderr)
      assert.equal(calls.at(-1)?.request.action, 'round-limit')
      assert.equal(calls.at(-1)?.request.recordId, 'note-41')
      assert.equal(calls.at(-1)?.request.confirmedRemoteRecord, true)
      assert.equal(calls.at(-1)?.request.blockingHead, 'a'.repeat(40))
      const retry = await run('pr-reviewers', '-Action', 'start', '-Pr', '12', '-RetryOf', 'note-41')
      assert.equal(retry.code, 0, retry.stderr)
      assert.equal(calls.at(-1)?.request.retryOf, 'note-41')
      assert.notEqual((await run('pr-reviewers', '-Action', 'start', '-Pr', '12', '-RetryOf', '../other')).code, 0)
      assert.notEqual((await run('pr-reviewers', '-Action', 'round-limit', '-RecordId', '41', '-BlockingHead', 'HEAD')).code, 0)
      assert.notEqual((await run('pr-reviewers', '-Action', 'round-limit')).code, 0)
      for (const invalid of ['note-41\nextra', 'note-41\n', 'n'.repeat(65)]) {
        assert.notEqual((await run('pr-reviewers', '-Action', 'round-limit', '-RecordId', invalid)).code, 0)
      }
      assert.notEqual((await run('pr-reviewers', '-Action', 'finish', '-RecordId', 'note-41')).code, 0)
      assert.notEqual((await run('pr-reviewers', '-Action', 'bogus')).code, 0)
      assert.notEqual((await run('pr-reviewers', '-Action', 'round', '-Head', 'c'.repeat(40))).code, 0, 'round requires -File')
      assert.notEqual((await run('pr-reviewers', '-Action', 'wait', '-Wait', '999')).code, 0)
      assert.equal(calls.length, 6)
      const file = join(directory, 'review seats.json')
      const choices = [{ cli: 'claude', model: 'claude-fable-5-2' }]
      await writeFile(file, JSON.stringify(choices))
      const selected = await run('pr-reviewers', '-Action', 'start', '-Pr', '12', '-ReviewersFile', file)
      assert.equal(selected.code, 0, selected.stderr)
      assert.deepEqual(calls.at(-1)?.request.reviewerOverrides, choices)
      assert.notEqual((await run('pr-reviewers', '-Action', 'status', '-ReviewersFile', file)).code, 0)
  } finally {
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the helper pages meeting material, polls, and sends a local review descriptor', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'local-review-helper-'))
  const calls: Array<{ command: MeetingCommand; request: MeetingRequest }> = []
  const page = `# Desktop local review v1 ${'a'.repeat(64)}\n${'x'.repeat(19_900)}é😀\n[end]`
  const server = new MeetingControlServer((_tabId, command, request) => { calls.push({ command, request }); return { ok: true, message: command === 'show' ? page : 'Nothing yet.' } })
  try {
    const session = '11111111-1111-4111-8111-111111111111'
    const env = await prepareMeetingSessionEnvironment(join(directory, 'helper'), await server.register('tab-host'), { ...process.env, COPILOT_AGENT_SESSION_ID: session },
      undefined, { tools: join(directory, 'tools'), state: join(directory, 'state') })
    const instructions = await readFile(join(directory, 'helper', '.github', 'instructions', 'meeting.instructions.md'), 'utf8')
    assert.match(instructions, /\/review-and-fix-local request is private.*Windows Copilot host commands.*-LocalReview/)
    assert.doesNotMatch(instructions, /requires a local MCP host/)
    const snapshot = 'b'.repeat(64)
    await writeFile(join(directory, 'post.md'), 'Scope and snapshot\n')
    // PowerShell 5 writes UTF-8 files with a byte-order mark.
    await writeFile(join(directory, 'descriptor.json'), '\uFEFF' + JSON.stringify({ snapshot, untracked: ['new.txt'] }))
    await writeFile(join(directory, 'broken.json'), '{"snapshot":')
    const run = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolveRun) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', env.COPILOT_DESKTOP_MEETING_HELPER!, ...args], { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
    })
    const last = () => calls[calls.length - 1]!

    // A whole page reaches standard output, with the characters a shell tends to mangle.
    const shown = await run('show', '-Name', 'changes', '-Round', '2', '-Offset', '20000')
    assert.equal(shown.code, 0, shown.stderr)
    assert.equal(shown.stdout.replace(/\r\n/g, '\n').trimEnd(), page)
    assert.equal(last().command, 'show')
    assert.deepEqual(last().request.show, { name: 'changes', round: 2, offset: 20000 })
    assert.equal(last().request.sessionId, session)
    assert.equal((await run('show', '-Name', 'transcript')).code, 0)
    assert.deepEqual(last().request.show, { name: 'transcript', round: 1, offset: 0 })
    assert.equal((await run('show', '-Name', 'changes', '-Round', '1', '-VerifySnapshot', snapshot)).code, 0)
    assert.deepEqual(last().request.show, { name: 'changes', round: 1, offset: 0, verifySnapshot: snapshot })

    const polled = await run('next')
    assert.equal(polled.code, 0, polled.stderr)
    assert.match(polled.stdout, /Nothing yet\./)
    assert.equal(last().command, 'next')

    assert.equal((await run('start', '-Reviewers', '-Topic', 'Private local review', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'descriptor.json'))).code, 0)
    assert.equal(last().command, 'start')
    assert.deepEqual(last().request.localReview, { snapshot, untracked: ['new.txt'] })
    assert.equal(last().request.reviewers, true)
    assert.equal(last().request.changes, null, 'a local review never carries a helper patch')
    assert.equal((await run('round', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'descriptor.json'))).code, 0)
    assert.equal(last().command, 'round')
    assert.deepEqual(last().request.localReview, { snapshot, untracked: ['new.txt'] })
    // A descriptor that is no JSON still says a local review was meant: Desktop refuses it, and never falls back.
    assert.equal((await run('round', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'broken.json'))).code, 0)
    assert.equal(last().request.localReview, null)
    assert.ok('localReview' in last().request)
    assert.equal((await run('round', '-File', join(directory, 'post.md'))).code, 0)
    assert.ok(!('localReview' in last().request))

    const sent = calls.length
    for (const args of [
      ['show', '-Name', 'secrets'], ['show'], ['show', '-Name', 'changes', '-Round', '-1'],
      ['show', '-Name', 'changes', '-Round', '1', '-Offset', '5', '-VerifySnapshot', snapshot],
      ['show', '-Name', 'post', '-Round', '1', '-VerifySnapshot', snapshot],
      ['show', '-Name', 'changes', '-Round', '1', '-VerifySnapshot', 'not-an-id'],
      ['status', '-Name', 'changes'], ['next', '-Offset', '5'], ['end', '-VerifySnapshot', snapshot],
      ['start', '-Topic', 't', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'descriptor.json')],
      ['start', '-Reviewers', '-Topic', 't', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'descriptor.json'), '-Changes'],
      ['propose-close', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'descriptor.json')],
      ['round', '-File', join(directory, 'post.md'), '-LocalReview', join(directory, 'missing.json')],
      ['round', '-File', join(directory, 'post.md'), '-LocalReview', directory],
    ]) {
      const refused = await run(...args)
      assert.notEqual(refused.code, 0, args.join(' '))
    }
    assert.equal(calls.length, sent, 'a malformed command reaches nobody')
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('the meeting endpoint takes only whole, bounded page requests and a descriptor only where one belongs', async () => {
  const calls: Array<{ command: MeetingCommand; request: MeetingRequest }> = []
  const server = new MeetingControlServer((_tabId, command, request) => { calls.push({ command, request }); return { ok: true, message: 'ok' } })
  try {
    const { port, token } = await server.register('tab-host')
    const send = (command: string, body: Record<string, unknown>) => post(port, `/${command}`, { authorization: `Bearer ${token}` }, JSON.stringify(body))
    assert.equal((await send('show', { name: 'changes', round: '3', offset: '40000' })).status, 200)
    assert.deepEqual(calls[0]!.request.show, { name: 'changes', round: 3, offset: 40000 })
    assert.equal((await send('show', { name: 'replies' })).status, 200)
    assert.deepEqual(calls[1]!.request.show, { name: 'replies', round: 1, offset: 0 })
    for (const body of [{ name: 'secrets' }, {}, { name: 'changes', round: '0' }, { name: 'changes', round: '1001' }, { name: 'changes', round: '1.5' },
      { name: 'changes', round: '1', offset: '-1' }, { name: 'changes', round: '1', offset: 'x' }, { name: 'changes', round: '1', offset: '99999999999' }]) {
      assert.equal((await send('show', body)).status, 400, JSON.stringify(body))
    }
    for (const command of ['end', 'status', 'propose-close', 'next', 'show', 'join']) {
      assert.equal((await send(command, { name: 'changes', localReview: '{}' })).status, 400, command)
    }
    assert.equal(calls.length, 2)
    assert.equal((await send('next', {})).status, 200)
    assert.equal(calls[2]!.command, 'next')
    assert.equal(calls[2]!.request.show, undefined)
    // An oversized descriptor is not parsed, and still marks the request as a local review.
    assert.equal((await send('start', { topic: 't', text: 'post', reviewers: '1', localReview: `{"pad":"${'x'.repeat(300 * 1024)}"}` })).status, 200)
    assert.equal(calls[3]!.request.localReview, null)
  } finally { await server.close() }
})
