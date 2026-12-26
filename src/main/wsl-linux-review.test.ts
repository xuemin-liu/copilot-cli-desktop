import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { folderChanges } from './meeting-folder-changes.js'
import { repository } from './test/meeting-repository.js'
import { LinuxReviewSeat, linuxReviewPin } from './wsl-linux-review.js'
import { linuxReviewPrompt, reviewArgs, runLinuxReview, type ReviewCommand } from './wsl-review-command.js'
import { EVIDENCE_RULE } from './meeting-messages.js'
import { REGRESSION_ATTRIBUTION, REVIEW_DISCOVERY } from './review-guidance.js'
import { LinuxReview } from './wsl-local-review.js'

const linux = { skip: process.platform !== 'linux' }
const fixture = (code: string): ReviewCommand => ({ cli: 'copilot', program: process.execPath, args: ['-e', code], env: process.env })
const responder = fixture(String.raw`
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => input += chunk)
  process.stdin.on('end', () => {
    const data = JSON.parse(input.split('\n').at(-2))
    if (!data.changes.includes('+staged') || !data.changes.includes('+working') || !data.changes.includes('+included')) process.exit(1)
    console.log(process.cwd() + '\n' + input.split('Receipt: ').at(-1))
  })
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
  const echo = fixture("console.log(require('node:fs').readFileSync(0, 'utf8').replace('Receipt: ', ''))")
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
  const echo = fixture("console.log(require('node:fs').readFileSync(0, 'utf8').replace('Receipt: ', ''))")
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
  await assert.rejects(run("console.log('OK')"))
  await assert.rejects(run("process.stdin.resume().on('end', () => console.log('OK'))"), /Incomplete/)
  const pending = run('setInterval(() => {}, 5000)')
  controller.abort()
  await assert.rejects(pending)
})
