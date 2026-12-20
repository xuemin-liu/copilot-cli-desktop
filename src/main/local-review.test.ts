import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { folderChanges } from './meeting-folder-changes.js'
import { repository } from './test/meeting-repository.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('private snapshots retain a staged bug cancelled in the working tree and share only selected new files', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const { folder, git, snapshot } = repo
  const path = join(folder, 'login.cfg')
  await writeFile(path, 'retry = -1\n')
  git('add', 'login.cfg')
  await writeFile(path, 'retry = 1\n')
  assert.equal(git('diff', 'HEAD'), '')
  await writeFile(join(folder, 'include me.txt'), 'selected text\n')
  await writeFile(join(folder, 'private.txt'), 'private notes\n')
  const untracked = ['include me.txt']
  const first = snapshot(untracked)
  const patch = await folderChanges(folder, repo, { snapshot: first.snapshot, untracked })
  assert.match(patch, /# Layer: staged\n[^]*\+retry = -1\n# Layer: unstaged\n[^]*-retry = -1\n\+retry = 1\n# Layer: combined\n# Layer: selected\n/)
  assert.match(patch, /\+selected text/)
  assert.doesNotMatch(patch, /private/)
  assert.doesNotMatch(await folderChanges(folder, repo), /# Layer: staged/)
  assert.match(await folderChanges(folder, repo), /private notes/)
  await assert.rejects(folderChanges(folder, repo, { snapshot: first.snapshot, untracked: [] }), /changed/)
  await writeFile(join(folder, 'include me.txt'), 'concurrent edit\n')
  await assert.rejects(folderChanges(folder, repo, { snapshot: first.snapshot, untracked }), /changed/)
  assert.equal(git('show', ':login.cfg'), 'retry = -1\n')
})

test('an exact working fix preserves partial staging, detects collateral edits and cannot certify the index', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const { folder, git, cli, snapshot } = repo
  const file = join(folder, 'login.cfg')
  await writeFile(file, 'retry = -1\n')
  git('add', 'login.cfg')
  const index = git('ls-files', '-v', '--stage', '-z')
  await writeFile(file, 'retry = -1\nmy unrelated line\n')
  const first = snapshot()
  const fixed = 'retry = 3\nmy unrelated line\n'
  const plan = { before: first.manifest, expected: [{ path: 'login.cfg', sha256: sha(fixed) }] }
  await writeFile(file, fixed)
  const checked = cli('check-edit', [], plan)
  assert.equal(checked.status, 0, checked.stderr)
  const updated = JSON.parse(checked.stdout)
  assert.notEqual(updated.snapshot, first.snapshot)
  assert.equal(git('ls-files', '-v', '--stage', '-z'), index)
  assert.equal(await readFile(file, 'utf8'), fixed)
  const evidence = { receipt: { complete: true, snapshot: updated.snapshot, head: updated.manifest.head, hostRead: true, round: 2, reviewers: [{ delivered: true }] },
    required: ['test'], checks: [{ command: 'test', snapshot: updated.snapshot, passed: true }], findings: [], gaps: [], agreed: true }
  const pending = cli('verdict', [], evidence)
  assert.equal(pending.status, 1)
  assert.deepEqual(JSON.parse(pending.stdout).blockers, ['staged review pending'])
  await writeFile(file, fixed + 'concurrent edit\n')
  assert.match(cli('check-edit', [], plan).stderr, /Unexpected edits in login.cfg/)
  assert.match(await readFile(file, 'utf8'), /concurrent edit/)
  await writeFile(file, fixed)
  await writeFile(join(folder, 'test-generated.txt'), 'output')
  assert.match(cli('check-edit', [], plan).stderr, /inventory/)
  assert.match(cli('verdict', [], evidence).stdout, /stale reviewer delivery/)
  assert.equal(git('ls-files', '-v', '--stage', '-z'), index)
})

test('unsupported, unsafe or masked input never becomes a partial local attachment', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const { folder, cli, git, snapshot } = repo
  const file = join(folder, 'login.cfg')
  for (const name of ['../escape', 'login.cfg', 'missing']) assert.equal(cli('snapshot', [name]).status, 1)
  if (process.platform !== 'win32') {
    await symlink(file, join(folder, 'link'))
    assert.match(cli('snapshot', ['link']).stderr, /links/)
  }
  git('update-index', '--assume-unchanged', 'login.cfg')
  assert.match(cli('snapshot').stderr, /Unsupported index/)
  git('update-index', '--no-assume-unchanged', 'login.cfg')
  await writeFile(file, '-----BEGIN PRIVATE KEY-----\nsecret value\n-----END PRIVATE KEY-----\n')
  await assert.rejects(folderChanges(folder, repo, { snapshot: snapshot().snapshot, untracked: [] }), /filtering.*login.cfg/)
  await writeFile(join(folder, '.env'), 'secret value\n')
  git('add', '.env')
  await assert.rejects(folderChanges(folder, repo, { snapshot: snapshot().snapshot, untracked: [] }), /sensitive files: .env/)
  await writeFile(file, Buffer.from([0, 1]))
  assert.match(cli('snapshot').stderr, /binary/)
  await writeFile(file, 'retry = 2\n')
  await writeFile(join(folder, 'intent'), 'new\n')
  git('add', '-N', 'intent')
  assert.match(cli('snapshot').stderr, /intent-to-add/)
  await assert.rejects(access(join(folder, '.git', 'index.lock')))
})

test('sign-off requires successful checks and every seat on the exact restaged snapshot', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const file = join(repo.folder, 'login.cfg')
  await writeFile(file, 'retry = 3\n')
  const working = repo.snapshot()
  repo.git('add', 'login.cfg') // the person stages between invocations
  const staged = repo.snapshot()
  const receipt = { snapshot: staged.snapshot, head: staged.manifest.head, complete: true, hostRead: true, round: 1,
    reviewers: [{ id: 'one', delivered: true }] }
  const check = { command: 'build', snapshot: staged.snapshot, passed: true }
  const evidence = { receipt, required: ['build'], checks: [check], findings: [], gaps: [], agreed: true, exhausted: false }
  const verdict = (extra: object) => {
    const result = repo.cli('verdict', [], { ...evidence, ...extra })
    assert.ok(result.stdout, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal(verdict({}).signedOff, true)
  assert.equal(verdict({ checks: [{ ...check, snapshot: working.snapshot }] }).signedOff, false)
  assert.equal(verdict({ checks: [check, { ...check, passed: false }] }).signedOff, false)
  assert.equal(verdict({ receipt: { ...receipt, reviewers: [{ delivered: false }] } }).signedOff, false)
  assert.deepEqual(verdict({ findings: ['login.cfg:1'], exhausted: true, agreed: false }).blockers,
    ['Outstanding findings', 'Round limit without consensus'])
  assert.equal(repo.git('remote'), '')
})

test('unselected nested repositories and POSIX-only names stay private while inventory changes invalidate coverage', async t => {
  const repo = await repository()
  t.after(repo.cleanup)
  const { folder, snapshot, git } = repo
  await writeFile(join(folder, 'login.cfg'), 'retry = 2\n')
  const initial = snapshot()
  git('init', '-q', 'vendor/lib')
  assert.notEqual(snapshot().snapshot, initial.snapshot)
  if (process.platform !== 'win32') {
    await writeFile(join(folder, 'notes:1.txt'), 'personal notes\n')
    await writeFile(join(folder, 'notes\\2.txt'), 'unshared text\n')
    assert.match(repo.cli('snapshot', ['notes:1.txt']).stderr, /literal repository-relative/)
  }
  const patch = await folderChanges(folder, repo, { snapshot: snapshot().snapshot, untracked: [] })
  assert.match(patch, /\+retry = 2/)
  assert.doesNotMatch(patch, /vendor|notes|unshared/)
})

test('host and Desktop resolve the same ignore rules with a custom XDG_CONFIG_HOME', async t => {
  const xdg = await mkdtemp(join(tmpdir(), 'local-review-config-'))
  t.after(() => rm(xdg, { recursive: true, force: true }))
  await mkdir(join(xdg, 'git'))
  await writeFile(join(xdg, 'git', 'ignore'), '*.scratch-592\n')
  const repo = await repository({ XDG_CONFIG_HOME: xdg })
  t.after(repo.cleanup)
  await writeFile(join(repo.folder, 'login.cfg'), 'retry = 2\n')
  const before = repo.snapshot()
  await writeFile(join(repo.folder, 'run.scratch-592'), 'test output\n')
  const current = repo.snapshot()
  assert.notEqual(current.manifest.inventory, before.manifest.inventory)
  const patch = await folderChanges(repo.folder, repo, { snapshot: current.snapshot, untracked: [] })
  assert.match(patch, /\+retry = 2/)
  assert.doesNotMatch(patch, /scratch-592|test output/)
})
