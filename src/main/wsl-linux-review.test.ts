import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { folderChanges } from './meeting-folder-changes.js'
import { repository } from './test/meeting-repository.js'
import { copilotFixture } from './test/linux-copilot.js'
import { LinuxReviewSeat, linuxReviewPin } from './wsl-linux-review.js'
import { linuxReviewPrompt, reviewArgs, runLinuxReview, type ReviewCommand } from './wsl-review-command.js'
import { EVIDENCE_RULE } from './meeting-messages.js'
import { REGRESSION_ATTRIBUTION, REVIEW_DISCOVERY } from './review-guidance.js'
import { LinuxReview } from './wsl-local-review.js'

const linux = { skip: process.platform !== 'linux' }
const fixture = (code: string): ReviewCommand => ({ cli: 'copilot', program: process.execPath, args: ['-e', code], env: process.env })
const responder = copilotFixture(String.raw`
  const data = JSON.parse(input.split('\n').at(-2))
  if (!data.changes.includes('+staged') || !data.changes.includes('+working') || !data.changes.includes('+included')) process.exit(1)
  return process.cwd()
`)

test('only posts-only Codex meetings run outside Git and keep the read-only sandbox', linux, async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const reviewer = { cli: 'codex', id: 'codex' } as const
  const normal = reviewArgs(reviewer)
  assert.ok(!normal.includes('--skip-git-repo-check'))
  const seat = new LinuxReviewSeat(repo.folder, repo, async (entry, _signal, postsOnly) => {
    const args = reviewArgs(entry, postsOnly)
    assert.ok(args.includes('--skip-git-repo-check'))
    assert.deepEqual(args.filter(arg => arg !== '--skip-git-repo-check'), normal)
    assert.ok(args.includes('read-only'))
    return { cli: 'codex', program: 'codex', args, env: {} }
  })
  t.after(() => seat.close())
  const dir = await seat.request({ op: 'reviewer-open', code: null, reviewer })
  assert.ok(typeof dir === 'string')
  await assert.rejects(access(join(dir, '.git')))
})

test('Linux discovery follows current patches, verified snapshots and source-only PRs', () => {
  const post = { kind: 'post', round: 1, post: 'Check', replies: '', changes: 'patch', snapshot: '' } as const
  const meeting = { ...post, mode: 'meeting', changesRound: 1 } as const
  const local = { ...post, snapshot: 'a'.repeat(64) }
  for (const turn of [meeting, { ...meeting, round: 3, changesRound: 3 }, local]) {
    const prompt = linuxReviewPrompt(turn, 'end')
    assert.equal(prompt.split(REVIEW_DISCOVERY).length, 2)
    assert.equal(prompt.split(EVIDENCE_RULE).length, 2)
    assert.match(prompt, /Never edit, run commands/)
  }
  for (const turn of [meeting, local]) {
    for (const kind of ['vote', 'discussion'] as const) {
      assert.ok(!linuxReviewPrompt({ ...turn, kind }, 'end').includes(REVIEW_DISCOVERY))
    }
  }
  assert.ok(!linuxReviewPrompt({ ...meeting, round: 2 }, 'end').includes(REVIEW_DISCOVERY))
  assert.ok(!linuxReviewPrompt({ ...meeting, changes: '' }, 'end').includes(REVIEW_DISCOVERY))
  assert.ok(!linuxReviewPrompt({ ...post, mode: 'chat' }, 'end').includes(REVIEW_DISCOVERY))
  const pr = linuxReviewPrompt({ ...post, mode: 'pr', changes: '', verification: 'deep' }, 'end')
  assert.ok(pr.includes(REVIEW_DISCOVERY) && pr.includes(REGRESSION_ATTRIBUTION))
  assert.match(pr, /Execution is unavailable/)
  assert.match(pr, /Review the full diff/)
  assert.doesNotMatch(pr, /run a focused check|temporary reproduction|git merge-base/)
})

test('Linux meetings include the trusted post and vote deferral rules only when active', linux, async () => {
  const echo = copilotFixture("return input.split('\\nReceipt: ')[0]")
  for (const kind of ['post', 'vote'] as const) {
    const turn = { mode: 'meeting', kind, round: 6, post: 'Check', replies: '', changes: '', snapshot: '' } as const
    const prompt = (deferral: boolean) => runLinuxReview(echo, '/', { ...turn, deferral }, new AbortController().signal)
    const plain = await prompt(false)
    assert.doesNotMatch(plain, /Deferring minor findings is on/)
    assert.match(plain, kind === 'post' ? /For each finding, say what supports it/ : /After OBJECT, name each open item and what supports it/)
    assert.match(plain, /Use source evidence/)
    assert.match(await prompt(true), kind === 'post' ? /record eligible minor points/ : /you may AGREE/)
  }
})

test('the Linux Chat prompt describes a read-only question, discussion and pinned HEAD without a vote or PR verdict', linux, async () => {
  const echo = copilotFixture("return input.split('\\nReceipt: ')[0]")
  for (const kind of ['post', 'discussion'] as const) {
    const turn = { mode: 'chat', kind, round: 2, post: 'Why?', replies: '', changes: '', snapshot: '', hostHead: 'b'.repeat(40) } as const
    const prompt = await runLinuxReview(echo, '/', turn, new AbortController().signal)
    assert.match(prompt, /read-only participant in a Desktop session chat/)
    assert.match(prompt, kind === 'post' ? /Answer the question directly/ : /Discuss the other answers/)
    assert.match(prompt, /project HEAD moved/)
    assert.doesNotMatch(prompt, /AGREE|OBJECT|verdict|Check all four layers/)
  }
})

test('Linux reviewer arguments are independent of workspace permission presets', () => {
  for (const cli of ['codex', 'copilot', 'claude', 'antigravity'] as const) {
    const args = reviewArgs({ cli, id: cli, model: 'test' })
    assert.ok(args.includes('test'))
    assert.doesNotMatch(args.join(' '), /allow-all|bypass|danger-full/)
    assert.ok(args.includes({ codex: 'read-only', copilot: '--available-tools=view,glob,grep', claude: '--restricted', antigravity: '--no-server' }[cli]))
  }
})

test('Copilot takes its only prompt from stdin and reports JSON events without syncing the session', () => {
  const args = reviewArgs({ id: 'review', cli: 'copilot', model: 'example', reasoningEffort: 'high' })
  assert.deepEqual(args, [
    '--no-auto-update', '--no-custom-instructions', '--disable-builtin-mcps', '--available-tools=view,glob,grep',
    '--sync-session=off', '--stream=off', '--output-format', 'json', '--model', 'example', '--reasoning-effort', 'high',
  ])
})

test('Copilot reads the complete UTF-8 patch and only its final answer reaches the host', linux, async () => {
  const turn = { kind: 'post', round: 1, post: 'Check', replies: '', changes: '+世界\n'.repeat(150_000), snapshot: 'a'.repeat(64) } as const
  const signal = new AbortController().signal
  const cli = copilotFixture(String.raw`
    const turn = JSON.parse(input.split('\n').at(-2))
    if (turn.changes !== '+世界\n'.repeat(150_000) || !receipt.startsWith('END-')) process.exit(1)
    return 'Verified'
  `)
  // The JSONL user event includes two copies of the input, larger than the normal 2 MiB output limit.
  assert.equal(await runLinuxReview(cli, '/tmp', turn, signal), 'Verified')
  const noisy = fixture(String.raw`
    const input = require('fs').readFileSync(0, 'utf8')
    console.log(JSON.stringify({ type: 'user.message', data: { content: input } }))
    process.stderr.write(Buffer.alloc(2 * 1024 * 1024))
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'OK\n' + input.split('\nReceipt: ').at(-1) } }))
    console.log(JSON.stringify({ type: 'result', exitCode: 0 }))
  `)
  await assert.rejects(runLinuxReview(noisy, '/tmp', turn, signal), /Linux reviewer failed/)
  const pr = { ...turn, mode: 'pr', changes: '', snapshot: '', verification: 'deep' } as const
  const verdict = '{"verdict":"approved"}'
  assert.equal(await runLinuxReview(copilotFixture("return '" + verdict + "'"), '/tmp', pr, signal), verdict)
})

test('Copilot preserves Unicode line and paragraph separators inside JSONL records', linux, async () => {
  const text = 'first\u2028second\u2029last'
  const turn = { kind: 'post', round: 1, post: 'Check', replies: '', changes: '+' + text, snapshot: 'a'.repeat(64) } as const
  const cli = fixture(String.raw`
    const input = require('fs').readFileSync(0, 'utf8')
    const receipt = input.split('\nReceipt: ').at(-1)
    const text = JSON.parse(input.split('\n').at(-2)).changes.slice(1)
    const events = [
      { type: 'user.message', data: { content: input } },
      { type: 'tool.execution_complete', data: { result: { content: text.repeat(12000) } } },
      { type: 'assistant.message', data: { content: text + '\n' + receipt } },
      { type: 'result', exitCode: 0 },
    ]
    // Include a multi-chunk file read, CRLF records and an unterminated final result.
    process.stdout.write(events.map(event => JSON.stringify(event)).join('\r\n'))
  `)
  assert.equal(await runLinuxReview(cli, '/tmp', turn, new AbortController().signal), text)
})

test('Copilot can read many files without spending the reply budget on tool results', linux, async () => {
  const turn = { kind: 'post', round: 1, post: 'Check', replies: '', changes: '', snapshot: 'a'.repeat(64) } as const
  const run = (files: number, noise = 0) => runLinuxReview(fixture(String.raw`
    const input = require('fs').readFileSync(0, 'utf8')
    const receipt = input.split('\nReceipt: ').at(-1)
    const content = '界'.repeat(6144) + '\n' + receipt
    const emit = (type, data) => console.log(JSON.stringify({ type, data }))
    emit('user.message', { content: input })
    emit('assistant.message', { content: 'Checking files', toolRequests: [{ name: 'view' }] })
    for (let i = 0; i < ${files}; i++) {
      emit('tool.execution_complete', { result: { content, detailedContent: content } })
    }
    if (${noise}) emit('session.info', { message: 'x'.repeat(${noise}) })
    emit('assistant.message', { content: 'Verified\n' + receipt })
    console.log(JSON.stringify({ type: 'result', exitCode: 0 }))
  `), '/tmp', turn, new AbortController().signal)
  // Sixty 18 KiB views already produce more than 2 MiB of JSONL on both tested CLIs.
  assert.equal(await run(60), 'Verified')
  await assert.rejects(run(60, 2 * 1024 * 1024), /output exceeded the size limit/)
  await assert.rejects(run(460), /output exceeded the size limit/)
})

test('Copilot rejects incomplete input, stale receipts and unsuccessful or malformed event streams', linux, async () => {
  const turn = { kind: 'post', round: 1, post: 'private-text', replies: '', changes: '', snapshot: 'a'.repeat(64) } as const
  const signal = new AbortController().signal
  const stale = await runLinuxReview(copilotFixture('return receipt'), '/tmp', turn, signal)
  const run = (events: string) => runLinuxReview(fixture(String.raw`
    const input = require('fs').readFileSync(0, 'utf8')
    const receipt = input.split('\nReceipt: ').at(-1)
    const user = { type: 'user.message', data: { content: input } }
    const answer = { type: 'assistant.message', data: { content: 'Answer\n' + receipt } }
    const result = { type: 'result', exitCode: 0 }
    for (const event of [${events}]) console.log(JSON.stringify(event))
  `), '/tmp', turn, signal)
  await assert.rejects(run('answer, result'), /complete review input/)
  await assert.rejects(run('user, user, answer, result'), /complete review input/)
  await assert.rejects(run('{ ...user, data: { content: receipt } }, answer, result'), /complete review input/)
  await assert.rejects(run('user, answer, { type: "session.error" }, result'), /Linux reviewer failed/)
  await assert.rejects(run('user, answer, { ...result, exitCode: 1 }'), /Linux reviewer failed/)
  await assert.rejects(run('user, answer'), /Incomplete/)
  await assert.rejects(run('user, { ...answer, data: { content: "OK" } }, result'), /Incomplete/)
  await assert.rejects(run('user, { ...answer, agentId: "child" }, result'), /Incomplete/)
  await assert.rejects(run('user, { ...answer, isSidechain: true }, result'), /Incomplete/)
  await assert.rejects(run('user, { ...answer, data: { ...answer.data, toolRequests: [{}] } }, result'), /Incomplete/)
  await assert.rejects(run('user, { ...answer, data: { content: "Answer\\n' + stale + '" } }, result'), /Incomplete/)
  await assert.rejects(run('user, answer, result, answer'), /Linux reviewer failed/)
  await assert.rejects(run('user, console.log("private-text"), result'), error =>
    error instanceof Error && error.message.includes('Linux reviewer failed') && !error.message.includes('private-text'))
})

for (const linked of [false, true]) test('Linux private review without a remote, linked host ' + linked, linux, async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const root = linked ? repo.folder + '-linked' : repo.folder
  if (linked) repo.git('worktree', 'add', '--detach', root, 'HEAD')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  await writeFile(join(root, 'login.cfg'), 'staged\n')
  git(root, 'add', 'login.cfg')
  await writeFile(join(root, 'login.cfg'), 'working\n')
  await writeFile(join(root, 'added.txt'), 'included\n')
  const index = join(git(root, 'rev-parse', '--absolute-git-dir').trim(), 'index')
  const before = await readFile(index)
  const snapshot = () => {
    const untracked = ['added.txt']
    const json = execFileSync(process.execPath, [resolve('resources/pr-workflows/local-review.mjs'), 'snapshot', ...untracked], { cwd: root, encoding: 'utf8' })
    return { snapshot: JSON.parse(json).snapshot as string, untracked }
  }
  const local = snapshot()
  const pin = await linuxReviewPin(root, repo, local)
  const review = new LinuxReview(pin, local, () => true, descriptor => linuxReviewPin(root, repo, descriptor))
  const changes = await folderChanges(root, repo, local)
  const open = { op: 'reviewer-open', pin, local, reviewer: { id: 'one', cli: 'copilot' } } as const
  const turn = { kind: 'post', round: 1, post: 'Check', replies: '', changes, snapshot: local.snapshot } as const
  const list = repo.git('worktree', 'list', '--porcelain')
  const seats = [1, 2].map(() => new LinuxReviewSeat(root, repo, async () => responder))
  const dirs = new Set<string>()
  for (const seat of seats) {
    t.after(() => seat.close())
    const path = await seat.request(open)
    assert.equal(typeof path, 'string')
    const dir = String(path)
    dirs.add(dir)
    assert.equal(git(dir, 'remote'), '')
    assert.equal(git(dir, 'rev-parse', 'HEAD').trim(), pin.head)
    assert.equal(git(dir, 'branch', '--show-current'), '')
    assert.equal(await readFile(join(dir, 'login.cfg'), 'utf8'), 'retry = 1\n')
    assert.equal(await seat.request({ op: 'reviewer-turn', turn }), dir)
  }
  assert.equal(dirs.size, 2)
  assert.equal(repo.git('worktree', 'list', '--porcelain'), list)
  await writeFile(join(root, 'added.txt'), 'changed\n')
  await assert.rejects(review.validate(local), /changed/)
  await review.validate(snapshot())
  assert.deepEqual(await readFile(index), before)
  for (const seat of seats) await seat.close()
  for (const dir of dirs) await assert.rejects(access(dir))
  assert.equal(await readFile(join(root, 'login.cfg'), 'utf8'), 'working\n')
  // The commit need not exist in any Windows clone or origin-tracking branch.
  repo.git('remote', 'add', 'origin', 'https://example.invalid/unused')
  assert.deepEqual(await linuxReviewPin(root, repo, snapshot()), pin)
  const cancelled = new LinuxReviewSeat(root, repo, async () => fixture('setInterval(() => {}, 5000)'))
  const fresh = snapshot()
  const dir = String(await cancelled.request({ ...open, local: fresh }))
  const freshChanges = await folderChanges(root, repo, fresh)
  const running = cancelled.request({ op: 'reviewer-turn', turn: { ...turn, snapshot: fresh.snapshot, changes: freshChanges } })
  const stopped = assert.rejects(running)
  await new Promise(done => setTimeout(done, 100))
  await cancelled.close()
  await stopped
  await assert.rejects(access(dir))
  const missing = new LinuxReviewSeat(root, repo, async () => { throw new Error('Install Linux CLI') })
  await assert.rejects(missing.request(open), /Install Linux CLI/)
  const dirty = new LinuxReviewSeat(root, repo, async () => responder)
  const privateRoot = String(await dirty.request({ ...open, local: snapshot() }))
  t.after(() => rm(privateRoot, { recursive: true, force: true }))
  await writeFile(join(privateRoot, 'unexpected'), 'keep')
  await assert.rejects(dirty.close(), /Inspect/)
  assert.equal(await readFile(join(privateRoot, 'unexpected'), 'utf8'), 'keep')
})

test('a short read, plausible output without a receipt and cancellation cannot complete a reviewer turn', linux, async () => {
  const turn = { kind: 'post', round: 1, post: 'Review', replies: '', changes: 'x'.repeat(2_000_000), snapshot: 'a'.repeat(64) } as const
  const controller = new AbortController()
  const run = (code: string) => runLinuxReview(fixture(code), '/tmp', turn, controller.signal)
  await assert.rejects(run("require('fs').closeSync(0); console.log('OK')"), /complete review input/)
  await assert.rejects(run("process.stdin.resume().on('end', () => console.log('OK'))"), /Linux reviewer failed/)
  const pending = run('setInterval(() => {}, 5000)')
  controller.abort()
  await assert.rejects(pending)
})
