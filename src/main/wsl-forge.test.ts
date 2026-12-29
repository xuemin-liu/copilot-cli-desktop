import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { access, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { repository } from './test/meeting-repository.js'
import { linuxForge } from './wsl-forge.js'
import { linuxGithubPages } from './pr-forge-evidence.js'
import { LinuxReviewSeat } from './wsl-linux-review.js'
import { meetingHeadChange } from './wsl-local-review.js'
import { reviewerEnvironment } from './wsl-review-command.js'
import { exactLinuxPost, linuxVerdict, validLinuxPull } from './wsl-verdict.js'
import type { CodePin, PullCheck, WslRequest } from './wsl-protocol.js'

test('Linux GitHub reads include later pages without requiring gh api --slurp', async () => {
  const root = 'repos/org/repo/issues/12/comments?per_page=100'
  const urls: string[] = []
  const items = await linuxGithubPages(root, async path => {
    urls.push(path)
    return urls.length === 1 ? Array.from({ length: 100 }, (_, i) => i) : ['last']
  })
  assert.deepEqual(urls, [root + '&page=1', root + '&page=2'])
  assert.equal(items.length, 101)
  assert.equal(items.at(-1), 'last')
  await assert.rejects(linuxGithubPages(root, async () => ({})), /Invalid GitHub page/)
})

const tag = '[Codex CLI]'
const approval = { verdict: 'approved', summary: 'Checked callers.', findings: [], followUps: [] }
test('reviewer input cannot choose publication headers, hide findings or inherit forge credentials', () => {
  const format = (data: unknown) => linuxVerdict(JSON.stringify(data), tag, 'a'.repeat(40), 'b'.repeat(40), 'generation', false)
  for (const summary of ['🤖 author', 'Approved at anything', 'header\n[Claude Code]', 'Blocking: failure']) {
    assert.throws(() => format({ ...approval, summary }))
  }
  assert.throws(() => format({ ...approval, findings: ['Nit: x'] }))
  assert.throws(() => format({ ...approval, followUps: ['later'] }))
  const carry = (followUps: string[], active = false, pending: string[] = []) =>
    linuxVerdict(JSON.stringify({ ...approval, followUps }), tag, 'a'.repeat(40), 'b'.repeat(40), 'generation', active, pending)
  const prior = carry(['Rename for consistency (deferred at round 6)'], true)
  assert.match(carry(prior.followUps, false, prior.followUps).body, /Follow-up: Rename/)
  assert.throws(() => carry([...prior.followUps, 'new item'], false, prior.followUps))
  assert.throws(() => carry(['Blocking: failure'], false, ['Blocking: failure']))
  assert.match(format(approval).body, /^Approved at a{40}\n\[Codex CLI\]\nReviewed head: a{40}\nReviewed base: b{40}/)
  assert.deepEqual(reviewerEnvironment({ GH_TOKEN: 'x', GH_ENTERPRISE_TOKEN: 'x', GITHUB_TOKEN: 'x',
    GITEA_TOKEN: 'x', GITLAB_TOKEN: 'x', GITEE_TOKEN: 'x', FORGEJO_TOKEN: 'x', PATH: '/bin' }), { PATH: '/bin' })
})

test('Linux linked delivery, detached meeting history, divergent PR review and verified publication', { skip: process.platform !== 'linux' }, async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const root = repo.folder + '-linked'
  repo.git('worktree', 'add', '-q', '--detach', root)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, encoding: 'utf8' }).trim()
  const run = (request: WslRequest, authorized = true) => {
    if (request.op !== 'code-pin' && request.op !== 'pull-check' && request.op !== 'pull-publish') throw Error()
    return linuxForge(root, repo, request, async () => authorized)
  }
  const commit = async (file: string, text: string) => {
    await writeFile(join(root, file), text + '\n')
    git('add', file)
    git('commit', '-qm', text)
    return git('rev-parse', 'HEAD')
  }
  await commit('legacy.bat', 'echo legacy\r')
  await commit('.gitattributes', '*.bat text eol=crlf')
  let base = await commit('linked.txt', 'only linked')
  assert.notEqual(repo.git('rev-parse', 'HEAD').trim(), base)
  const code = await run({ op: 'code-pin' }) as CodePin
  assert.equal(code.head, base)
  const turn = { kind: 'post', post: 'check', round: 1, snapshot: '', replies: '', changes: '+patch' } as const
  const reviewer = { id: 'seat', cli: 'copilot' } as const
  async function review(pin: CodePin, hostHead?: string) {
    const script = [
      "const input = require('fs').readFileSync(0, 'utf8')",
      "const { context, changes } = JSON.parse(input.split('\\n').at(-2))",
      "if (!context.history.includes('only linked') || changes !== '+patch') process.exit(2)",
      "if (context.base && (!context.diff.includes('+fix') || context.diff.includes('target-only'))) process.exit(3)",
      "if (context.base && (!context.binary || !context.diff.includes('icon.png') || !context.diff.includes('\\ufffd'))) process.exit(4)",
      "if (context['file:linked.txt'] && !context['unavailable:deleted.txt']) process.exit(5)",
      "if (context.base && context['file:linked.txt'] && !context['unavailable:icon.png']) process.exit(6)",
      "if (context['file:linked.txt'] && !context['unavailable:../outside']) process.exit(7)",
      "console.log(context['file:linked.txt'] === 'only linked\\n' ? 'OK' : context.readError ? 'READ [\"linked.txt\",\"deleted.txt\",\"icon.png\",\"../outside\"]' : 'READ [\"linked.txt\"] extra')",
      "console.log(input.split('Receipt: ').at(-1))",
    ].join('\n')
    const seat = new LinuxReviewSeat(root, repo, async () => ({ cli: 'copilot', program: process.execPath, args: ['-e', script], env: {} }))
    t.after(() => seat.close())
    const dir = await seat.request({ op: 'reviewer-open', code: pin, reviewer, ...(hostHead ? { hostHead } : {}) })
    assert.ok(typeof dir === 'string')
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), pin.head)
    assert.equal(execFileSync('git', ['remote'], { cwd: dir, encoding: 'utf8' }), '')
    assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), / M legacy\.bat/)
    const steps: number[] = []
    assert.equal(await seat.request({ op: 'reviewer-turn', turn: { ...turn, mode: pin.base ? 'pr' : 'meeting' } },
      step => steps.push(step)), 'OK')
    assert.deepEqual(steps, [1, 2])
    await seat.close()
    await assert.rejects(access(dir))
  }
  await review(code)
  const shallow = join(repo.folder, '.git', 'shallow')
  await writeFile(shallow, base + '\n', { flag: 'wx' })
  try { await review(code) } finally { await unlink(shallow) }
  let head = '', occupied = false, authenticated = true
  let staleBranchOnce = false
  const notes: unknown[] = []
  const user = { id: 7, login: 'fixture' }
  const project = { id: 1, full_name: 'org/repo' }
  const target = { repository: project.full_name, base: 'main', head: 'feat/task' }
  const server = createServer(async (req, res) => {
    const path = req.url!.split('?')[0]!
    if (path.endsWith('/info/refs')) return res.end(base + '\trefs/heads/main\n' + (occupied ? head + '\trefs/heads/feat/task\n' : ''))
    if (path.endsWith('/HEAD')) return res.end('ref: refs/heads/main\n')
    const json = (value: unknown) => res.end(JSON.stringify(value))
    if (path === '/api/v1/version') return json({ version: '1.22.0' })
    if (path === '/swagger.v1.json') return json({ info: { title: 'Gitea API' } })
    if (path === '/api/v1/user') return json(authenticated ? user : {})
    if (path.endsWith('/branches/main')) {
      const id = staleBranchOnce ? code.head : base
      staleBranchOnce = false
      return json({ name: target.base, commit: { id } })
    }
    if (path.endsWith('/branches/feat%2Ftask')) return json({ name: target.head, commit: { id: head } })
    if (path.endsWith('/reviews')) return json([{ id: 50, user, comments_count: 1 }])
    if (path.endsWith('/reviews/50/comments')) {
      return json([{ id: 51, user, body: 'Keep this unchanged', path: 'fix.txt', line: 1, side: 'RIGHT', new_position: 1 }])
    }
    if (path.endsWith('/comments')) {
      if (req.method === 'POST') {
        let payload = ''
        for await (const chunk of req) payload += chunk
        notes.push({ id: 100, user, body: JSON.parse(payload).body })
        return res.destroy() // Accepted but response lost.
      }
      return json(notes)
    }
    return json({ number: 12, state: 'open', title: 'Timeout', body: 'Client only', user, head: { sha: head, ref: target.head, repo: project },
      base: { sha: code.head, ref: target.base, repo: project } })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const origin = 'http://127.0.0.1:' + addr.port
  const url = origin + '/org/repo'
  process.env.GITEA_URL = origin
  process.env.GITEA_TOKEN = 'fixture'
  git('remote', 'add', 'origin', url + '.git')
  const planned = await run({ op: 'code-pin', target }) as CodePin
  assert.equal(planned.actorId, user.id)
  git('switch', '-qc', target.head)
  await writeFile(join(root, 'icon.png'), Buffer.from([137, 80, 78, 71, 0, 1]))
  git('add', 'icon.png')
  head = await commit('fix.txt', 'fix \ufffd')
  const check = { op: 'code-pin', target, beforePush: planned } as const
  assert.equal((await run(check) as CodePin).head, head)
  await assert.rejects(run({ ...check, beforePush: { ...planned, actorId: 88 } }), /same Linux forge account/)
  occupied = true
  await assert.rejects(run(check))
  occupied = false
  git('remote', 'set-url', '--push', 'origin', url + '2.git')
  await assert.rejects(run(check))
  git('remote', 'set-url', '--push', 'origin', url + '.git')
  git('switch', '--detach', '-q', base)
  base = await commit('other.txt', 'target-only')
  // A replacement meeting seat still sees the original source, not the host commit.
  const movedPin = await run({ op: 'code-pin' }) as CodePin
  assert.equal(meetingHeadChange(code, movedPin, false), base)
  assert.throws(() => meetingHeadChange(code, movedPin, true), /changed/)
  assert.throws(() => meetingHeadChange(code, { ...movedPin, identity: 'other' }, false), /changed/)
  await review(code, base)
  await assert.rejects(run(check))
  occupied = true
  git('update-ref', 'refs/remotes/origin/main', base)
  git('update-ref', 'refs/remotes/origin/feat/task', head)
  const pull = { url: url + '/pulls/12', head, base, identity: planned.identity, target }
  const inspect = { op: 'pull-check', pull, inspect: true } as const
  staleBranchOnce = true
  const checked = await run(inspect) as PullCheck
  assert.ok(validLinuxPull(pull, checked))
  assert.equal(checked.snapshot.base, base)
  assert.equal(checked.snapshot.reportedBase, code.head)
  assert.deepEqual(checked.snapshot.reviewContext, { title: 'Timeout', description: 'Client only' })
  const inline = checked.snapshot.items.find(item => item.kind === 'inline')
  assert.equal(inline?.body, 'Keep this unchanged')
  assert.deepEqual(inline?.location, { path: 'fix.txt', line: 1, side: 'RIGHT', new_position: 1 })
  await review(checked.pin)
  await assert.rejects(run({ ...inspect, pull: { ...pull, url: url + '2/pulls/12' } }))
  await assert.rejects(run({ ...inspect, pull: { ...pull, head: base } }))
  authenticated = false
  await assert.rejects(run(inspect), /Sign in/)
  authenticated = true
  const { body } = linuxVerdict(JSON.stringify(approval), tag, head, base, 'unique', false)
  const publish = { op: 'pull-publish', pull, body, actor: '7' } as const
  await assert.rejects(run({ ...publish, pull: { url: pull.url, head, base, refs: { head: target.head, base: 'retargeted' } } }), /identity/)
  await assert.rejects(run(publish, false), /cancelled/)
  assert.equal(notes.length, 0)
  assert.equal(await run(publish), 100)
  assert.equal(notes.length, 1)
  const { snapshot } = await run(inspect) as PullCheck
  assert.equal(exactLinuxPost(snapshot, 100, body), true)
  snapshot.items.find(item => item.id === 100)!.body += 'edited'
  assert.equal(exactLinuxPost(snapshot, 100, body), false)
  assert.equal(exactLinuxPost(checked.snapshot, 100, body), false)
  base = await commit('moved.txt', 'base moved')
  await assert.rejects(run(inspect))
  await assert.rejects(run(publish), error => error instanceof Error && error.message.includes(pull.base) && error.message.includes(base))
  const handoff = { op: 'pull-check', pull, handoff: true } as const
  const live = await run(handoff) as PullCheck
  assert.ok(validLinuxPull({ ...pull, base }, live, checked.snapshot))
  assert.ok(!validLinuxPull(pull, live, checked.snapshot))
  assert.equal((await run({ ...handoff, metadata: true }) as PullCheck).pin.base, base)
  assert.equal(live.advance, undefined, 'only an approval check asks')
  // The Linux checkout itself judges the advance, beside the evidence of the same read.
  const advanced = async (from: string) => (await run({ ...handoff, advancedFrom: from }) as PullCheck).advance
  assert.deepEqual(await advanced(pull.base), { ancestry: 'ancestor', merge: 'clean' })
  await assert.rejects(advanced('main'), /Invalid target branch commit/)
  const accepted = base
  base = await commit('fix.txt', 'conflicting')
  assert.deepEqual(await advanced(accepted), { ancestry: 'ancestor', merge: 'conflict' })
  base = pull.base
  assert.deepEqual(await advanced(accepted), { ancestry: 'rewritten', merge: 'unknown' }, 'back at the reviewed base after it moved')
  assert.equal(await advanced(pull.base), undefined, 'the reviewed base needs no check')
  const recheck = await run({ ...handoff, advancedFrom: pull.base, checkMerge: true }) as PullCheck
  assert.deepEqual(recheck.advance, { ancestry: 'ancestor', merge: 'clean' }, 'a conflict can clear even when the target returns to the original tip')
  base = 'e'.repeat(40)
  assert.deepEqual(await advanced(accepted), { ancestry: 'missing', merge: 'unknown' })
  await assert.rejects(run({ ...handoff, pull: { ...pull, target: { ...target, base: 'other' } } }), /identity/)
  assert.equal(notes.length, 1)
})
