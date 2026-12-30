// The git service tests. Split across git-service.shard-*.test.ts so they run in parallel; see fixtures/sharded-test.ts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { groupKillLog, processRows } from './process-tree.js'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type test from 'node:test'
import { shardedTest } from './fixtures/sharded-test.js'
import { checkStagedNotes, commitNotes, stageNotesFixture, summaryAfter, writeStagingFiles } from './fixtures/git-notes.js'
import { createGitFixture, findGitForTests, folderLink, shellPath } from './fixtures/git-fixture.js'
import { TRASH_NAME } from './host-path.js'
import type { GitFixture } from './fixtures/git-fixture.js'
import { GitCancelledError, GitService, GitStaleError, STATUS_TOO_LARGE_MESSAGE, isIndexLockFailure } from './git-service.js'
import { diffChangeSignature } from './git-diff-lines.js'
import { discoverRepos } from './git-discovery.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import { sessionWorktreeCheck } from './wsl-linux-worktree.js'
import { WslRecovery } from './wsl-recovery.js'
import { MAX_WSL_SESSION_WORKTREES, validSessionWorktrees } from './wsl-protocol.js'
import type { GitServiceOptions } from './git-service.js'
import { GitTrustStore, scanRepoConfig } from './git-trust.js'
import type { GitConfirmRequest, GitProjectView, GitRepoStatusView } from './git-types.js'
import type { GitRunOptions, GitRunResult, GitRunner } from './git-runner.js'

const git = await findGitForTests()
const skip = git ? false : 'git is not installed'
/** Network shares exist only on Windows, and so does refusing them. */
const windowsSkip = skip || (process.platform === 'win32' ? false : 'Windows shares')
const PROFILE = '0123456789abcdef'
const SUBSCRIBER = 7

interface Harness {
  fixture: GitFixture
  service: GitService
  events: GitProjectView[]
  /** Subcommands the runner was asked to run, for example `status` or `config`. */
  calls: string[]
  /** Every command the runner was given, with its options. */
  runs: GitRunOptions[]
  trustStore: GitTrustStore
  project: string
  /** Runs the action once, right after the first commit attempt fails on the index lock and before the next attempt is prepared. */
  whenCommitBlocked(action: () => void): void
  /** Runs the action once, right after the first command that `matches` finishes and before the code that ran it carries on. */
  afterCommand(matches: (options: GitRunOptions) => boolean, action: () => void): void
}

/** Wraps the real runner so tests can see which git commands ran. */
function countingRunner(fixture: GitFixture, calls: string[], afterRun?: (options: GitRunOptions, result: GitRunResult) => void): GitRunner {
  return {
    run: (options: GitRunOptions): Promise<GitRunResult> => {
      calls.push(String(options.args[0]))
      return fixture.runner.run(options).then(result => { afterRun?.(options, result); return result })
    },
  } as unknown as GitRunner
}

async function harness(t: test.TestContext, setup: (fixture: GitFixture, project: string) => void, extra: Partial<GitServiceOptions> = {}): Promise<Harness> {
  const fixture = (await createGitFixture())!
  const project = join(fixture.root, 'project')
  mkdirSync(project)
  setup(fixture, project)
  const events: GitProjectView[] = []
  const calls: string[] = []
  const runs: GitRunOptions[] = []
  let blocked: (() => void) | null = null
  let after: { matches: (options: GitRunOptions) => boolean; action: () => void } | null = null
  const afterRun = (options: GitRunOptions, result: GitRunResult): void => {
    runs.push(options)
    if (after?.matches(options)) { const { action } = after; after = null; action() }
    if (blocked && options.args[0] === 'commit' && isIndexLockFailure(result)) { const action = blocked; blocked = null; action() }
  }
  const trustStore = new GitTrustStore(join(fixture.root, 'git-trust.json'))
  const service = new GitService({
    getRuntime: async () => ({ runner: countingRunner(fixture, calls, afterRun), executable: fixture.git }),
    trustStore,
    resolveProject: (profileId) => profileId === PROFILE ? project : null,
    onChanged: (_subscriber, _profile, view) => { events.push(view) },
    debounceMs: 20,
    refreshGapFactor: 0, // So a test that waits for a refresh not to come waits long enough.
    fallbackMs: 60_000,
    ...extra,
  })
  t.after(async () => { await service.dispose(); fixture.cleanup() })
  return { fixture, service, events, calls, runs, trustStore, project, whenCommitBlocked: action => { blocked = action }, afterCommand: (matches, action) => { after = { matches, action } } }
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const repoAt = (view: GitProjectView, relativePath: string) => view.repos.find(repo => repo.relativePath === relativePath)

shardedTest('a workspace whose folder was repaired opens again for the new folder and stays subscribed', { skip }, async (t) => {
  let folder = ''
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); folder = project }, { resolveProject: (profileId) => profileId === PROFILE ? folder : null })
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  const moved = join(h.fixture.root, 'moved')
  mkdirSync(moved)
  h.fixture.plain(moved, 'init', '-q')
  folder = moved
  // The panel opens again without closing first: the old folder's project is let go, and the new one stays registered.
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(repoAt(view, '.')?.folder.toLowerCase(), realpathSync.native(moved).toLowerCase())
  const rescanned = await h.service.rescan(SUBSCRIBER, PROFILE)
  assert.equal(repoAt(rescanned, '.')?.state, 'ready')
  h.service.unsubscribe(SUBSCRIBER, PROFILE)
  assert.equal(h.service.hasSubscribers(), false, 'nothing of either folder keeps running')
})

shardedTest('subscribing lists the project repository with its branch and no changes', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(view.git.available, true)
  assert.equal(view.git.supported, true)
  const repo = repoAt(view, '.')
  assert.equal(repo?.kind, 'project')
  assert.equal(repo?.state, 'ready')
  assert.equal(repo?.branch, 'main')
  assert.equal(repo?.changeCount, 0)
  assert.match(repo?.id ?? '', /^repo-\d+$/)
})

shardedTest('a requested refresh picks up edits and pushes one change event', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init') })
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  const baseline = h.events.length
  writeFileSync(join(h.project, 'a.txt'), 'changed\n')
  writeFileSync(join(h.project, 'new.txt'), 'x\n')
  h.service.requestRefresh(PROFILE)
  h.service.requestRefresh(PROFILE)
  const event = await waitFor(() => h.events.length > baseline && h.events.at(-1))
  assert.equal(repoAt(event, '.')?.changeCount, 2)
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repoAt(event, '.')!.id)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(h.events.length, baseline + 1, 'two quick requests produce one change, and another read of the same files pushes nothing')
  assert.deepEqual(status.unstaged.map(entry => entry.path), ['a.txt'])
  assert.deepEqual(status.untracked.map(entry => entry.path), ['new.txt'])
})

shardedTest('editing a changed file again is pushed as a change, with the file list and its ids left as they were', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init') })
  writeFileSync(join(h.project, 'a.txt'), 'first edit\n')
  writeFileSync(join(h.project, 'new.txt'), 'x\n')
  const first = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const before = await h.service.getStatus(SUBSCRIBER, PROFILE, first.id)
  const baseline = h.events.length

  // The list does not change: a.txt was modified and still is. Only its content, size and time did.
  writeFileSync(join(h.project, 'a.txt'), 'a second, longer edit\n')
  h.service.requestRefresh(PROFILE)
  const event = await waitFor(() => h.events.length > baseline && h.events.at(-1))
  const second = repoAt(event, '.')!
  assert.notEqual(second.contentStamp, first.contentStamp, 'the panel is told, so an open diff reloads')
  assert.equal(second.generation, first.generation)
  const after = await h.service.getStatus(SUBSCRIBER, PROFILE, first.id)
  assert.deepEqual(after.unstaged.map(entry => entry.id), before.unstaged.map(entry => entry.id), 'the entry ids are not churned')
  assert.match((await h.service.getDiff(SUBSCRIBER, PROFILE, first.id, after.unstaged[0]!.id, false)).text, /a second, longer edit/)

  // An untracked file edited again is news too; a refresh with no edit is not.
  writeFileSync(join(h.project, 'new.txt'), 'more text')
  h.service.requestRefresh(PROFILE)
  const third = repoAt(await waitFor(() => h.events.length > baseline + 1 && h.events.at(-1)), '.')!
  assert.notEqual(third.contentStamp, second.contentStamp)
  const unchanged = await h.service.getStatus(SUBSCRIBER, PROFILE, first.id)
  assert.equal(unchanged.summary.contentStamp, third.contentStamp)
  assert.equal(h.events.length, baseline + 2, 'a refresh with no edit pushes nothing')

  // Staging moves both files in the list and changes neither.
  const changes = async (): Promise<string[]> => {
    const status = await h.service.getStatus(SUBSCRIBER, PROFILE, first.id)
    const entries = [...status.staged, ...status.unstaged, ...status.untracked].sort((a, b) => a.path < b.path ? -1 : 1)
    return Promise.all(entries.map(async entry => diffChangeSignature((await h.service.getDiff(SUBSCRIBER, PROFILE, first.id, entry.id, status.staged.includes(entry))).text)))
  }
  const unstaged = await changes()
  h.fixture.plain(h.project, 'add', '.')
  h.service.requestRefresh(PROFILE)
  const staged = repoAt(await waitFor(() => h.events.length > baseline + 2 && h.events.at(-1)), '.')!
  assert.equal((await h.service.getStatus(SUBSCRIBER, PROFILE, first.id)).staged.length, 2)
  assert.equal(staged.contentStamp, third.contentStamp)
  assert.deepEqual(await changes(), unstaged)
})

shardedTest('a status too large to read says so plainly, and lists nothing to act on', { skip }, async (t) => {
  let limit: number | undefined
  const calls: string[] = []
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init') }, {})
  for (let index = 0; index < 40; index++) writeFileSync(join(h.project, `changed-file-number-${index}.txt`), 'x\n')
  // The real runner, with the real limit behaviour, at a size a test can reach.
  const small = new GitService({
    getRuntime: async () => ({
      runner: { run: (options: GitRunOptions) => { calls.push(String(options.args[0])); return h.fixture.runner.run(options.args[0] === 'status' && limit ? { ...options, maxStdoutBytes: limit } : options) } } as unknown as GitRunner,
      executable: h.fixture.git,
    }),
    trustStore: h.trustStore, resolveProject: (profileId) => profileId === PROFILE ? h.project : null, onChanged: () => undefined, debounceMs: 20, fallbackMs: 60_000,
  })
  t.after(() => small.dispose())
  limit = 256
  const repo = repoAt(await small.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'error')
  assert.equal(repo.error, STATUS_TOO_LARGE_MESSAGE)
  assert.doesNotMatch(repo.error ?? '', /failed|exit/)
  const listed = await small.getStatus(SUBSCRIBER, PROFILE, repo.id)
  assert.deepEqual([listed.staged, listed.unstaged, listed.untracked, listed.totalEntries], [[], [], [], 0], 'no half-read list to stage or discard from')
  limit = undefined
  assert.equal(repoAt(await small.rescan(SUBSCRIBER, PROFILE), '.')?.changeCount, 40, 'the same repository reads normally under the limit')
})

shardedTest('nested repositories keep their ids across rescans and a removed id is never reused', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { for (const name of ['a', 'b']) { mkdirSync(join(project, name)); f.plain(join(project, name), 'init', '-q') } })
  const first = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const [a, b] = [repoAt(first, 'a')!, repoAt(first, 'b')!]
  assert.notEqual(a.id, b.id)
  rmSync(join(h.project, 'a'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  mkdirSync(join(h.project, 'c')); h.fixture.plain(join(h.project, 'c'), 'init', '-q')
  const second = await h.service.rescan(SUBSCRIBER, PROFILE)
  assert.equal(repoAt(second, 'b')?.id, b.id)
  assert.equal(repoAt(second, 'a'), undefined)
  const c = repoAt(second, 'c')!
  assert.notEqual(c.id, a.id)
  assert.notEqual(c.id, b.id)
})

shardedTest('a repository whose config runs a program waits for review and is never read until trusted', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-service-filter-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
    f.plain(project, 'config', 'filter.evil.clean', `sh -c 'echo x > "${shellPath(marker)}"; cat'`)
    writeFileSync(join(project, '.gitattributes'), '*.txt filter=evil\n')
    writeFileSync(join(project, 'a.txt'), 'two\n')
    const later = new Date(Date.now() + 5_000); utimesSync(join(project, 'a.txt'), later, later)
  })
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = repoAt(view, '.')!
  assert.equal(repo.state, 'needs-review')
  assert.deepEqual(repo.reviewItems.map(item => item.key), ['filter.evil.clean'])
  assert.match(repo.configHash ?? '', /^[0-9a-f]{64}$/)
  assert.equal(h.calls.includes('status'), false, 'status must not run before the user trusts the repository')
  assert.equal(existsSync(marker), false)
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, 'e1-0', false), /not available/)

  await assert.rejects(h.service.trust(SUBSCRIBER, PROFILE, repo.id, 'f'.repeat(64)), GitStaleError)
  const trusted = await h.service.trust(SUBSCRIBER, PROFILE, repo.id, repo.configHash!)
  assert.equal(repoAt(trusted, '.')?.state, 'ready')
  assert.equal(h.calls.includes('status'), true)
  // The service keys trust by canonical path; the temp folder may be reached through an 8.3 short name.
  assert.equal(await h.trustStore.isTrusted(realpathSync.native(h.project), repo.configHash!), true)
})

shardedTest('trusting is undone by changing the config', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); f.plain(project, 'config', 'core.sshCommand', 'ssh -i one') })
  const first = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(first.state, 'needs-review')
  await h.service.trust(SUBSCRIBER, PROFILE, first.id, first.configHash!)
  h.fixture.plain(h.project, 'config', 'core.sshCommand', 'ssh -i two')
  const again = repoAt(await h.service.rescan(SUBSCRIBER, PROFILE), '.')!
  assert.equal(again.state, 'needs-review')
  assert.notEqual(again.configHash, first.configHash)
})

shardedTest('status groups staged, unstaged, untracked and conflicted files', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    for (const name of ['both.txt', 'unstaged.txt', 'staged.txt']) writeFileSync(join(project, name), 'v1\n')
    f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
    writeFileSync(join(project, 'both.txt'), 'v2\n'); f.plain(project, 'add', 'both.txt'); writeFileSync(join(project, 'both.txt'), 'v3\n')
    writeFileSync(join(project, 'unstaged.txt'), 'v2\n')
    writeFileSync(join(project, 'staged.txt'), 'v2\n'); f.plain(project, 'add', 'staged.txt')
    writeFileSync(join(project, 'untracked.txt'), 'u\n')
    mkdirSync(join(project, 'newdir')); writeFileSync(join(project, 'newdir', 'x.txt'), 'x\n')
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  assert.deepEqual(status.staged.map(entry => entry.path).sort(), ['both.txt', 'staged.txt'])
  assert.deepEqual(status.unstaged.map(entry => entry.path).sort(), ['both.txt', 'unstaged.txt'])
  assert.deepEqual(status.untracked.map(entry => [entry.path, entry.isDirectory]).sort(), [['newdir/', true], ['untracked.txt', false]])
  assert.equal(status.summary.changeCount, 5)
})

shardedTest('diffs cover modified, staged, untracked, binary and directory entries', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\ntwo\n'); writeFileSync(join(project, 'img.bin'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(join(project, 'long.txt'), Array.from({ length: 20 }, (_, n) => `line ${n + 1}\n`).join(''))
    f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
    writeFileSync(join(project, 'long.txt'), Array.from({ length: 20 }, (_, n) => n === 9 ? 'changed\n' : `line ${n + 1}\n`).join(''))
    writeFileSync(join(project, 'a.txt'), 'one\nTWO\nthree\n')
    writeFileSync(join(project, 'img.bin'), Buffer.from([0, 9, 9, 9, 9]))
    writeFileSync(join(project, 'new.txt'), 'hello\nworld\n')
    mkdirSync(join(project, 'dir')); writeFileSync(join(project, 'dir', 'f.txt'), 'f')
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const id = (path: string): string => [...status.unstaged, ...status.untracked].find(entry => entry.path === path)!.id

  const modified = await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('a.txt'), false)
  assert.equal(modified.kind, 'text')
  assert.match(modified.text, /^diff --git a\/a\.txt b\/a\.txt/m)
  assert.match(modified.text, /^-two$/m)
  assert.match(modified.text, /^\+TWO$/m)
  assert.deepEqual([modified.added, modified.deleted], [2, 1])

  // The usual diff shows a few lines around the change; the whole-file diff shows every line, numbered from the first.
  const hunk = await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('long.txt'), false)
  assert.doesNotMatch(hunk.text, /^ line 1$/m)
  const whole = await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('long.txt'), false, true)
  assert.match(whole.text, /^@@ -1,20 \+1,20 @@$/m)
  assert.match(whole.text, /^ line 1$/m)
  assert.match(whole.text, /^ line 20$/m)
  assert.match(whole.text, /^-line 10$/m)
  assert.deepEqual([whole.added, whole.deleted], [1, 1])

  assert.equal((await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('img.bin'), false)).kind, 'binary')

  const added = await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('new.txt'), false)
  assert.equal(added.kind, 'text')
  assert.match(added.text, /^\+\+\+ b\/new\.txt$/m)
  assert.match(added.text, /^@@ -0,0 \+1,2 @@$/m)
  assert.deepEqual([added.added, added.deleted], [2, 0])

  assert.equal((await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, id('dir/'), false)).kind, 'directory')
})

shardedTest('staged diffs are separate from unstaged ones', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', 'a.txt'); writeFileSync(join(project, 'a.txt'), 'three\n')
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const entryId = status.staged[0]!.id
  assert.match((await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, entryId, true)).text, /^\+two$/m)
  assert.match((await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, entryId, false)).text, /^\+three$/m)
})

shardedTest('an entry id from an older file list is rejected', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'x\n') })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const old = (await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)).untracked[0]!.id
  writeFileSync(join(h.project, 'b.txt'), 'y\n')
  await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, old, false), GitStaleError)
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, 'e999-0', false), GitStaleError)
})

shardedTest('log returns commits newest first and pages with skip', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  writeFileSync(join(h.project, 'a.txt'), 'x\n')
  h.fixture.plain(h.project, 'add', '.')
  h.fixture.plain(h.project, 'commit', '-q', '-m', 'first: a thing')
  h.fixture.plain(h.project, 'commit', '-q', '--allow-empty', '-m', 'second')
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = repoAt(view, '.')!
  const log = await h.service.getLog(SUBSCRIBER, PROFILE, repo.id, 10, 0)
  assert.deepEqual(log.map(entry => entry.subject), ['second', 'first: a thing'])
  assert.equal(log[0]?.author, 'Test')
  assert.deepEqual((await h.service.getLog(SUBSCRIBER, PROFILE, repo.id, 1, 1)).map(entry => entry.subject), ['first: a thing'])
})

shardedTest('commit details and patches use the selected merge and its first parent', { skip }, async t => {
  const h = await harness(t, (f, root) => {
    f.plain(root, 'init', '-q', '-b', 'main')
    f.plain(root, 'commit', '-q', '--allow-empty', '-m', 'root')
    f.plain(root, 'checkout', '-qb', 'topic')
    writeFileSync(join(root, '-topic.txt'), 'from topic\n')
    writeFileSync(join(root, 'binary.dat'), Buffer.from([0, 1, 255]))
    f.plain(root, 'add', '.')
    f.plain(root, 'commit', '-qm', 'topic')
    f.plain(root, 'checkout', '-q', 'main')
    writeFileSync(join(root, 'main.txt'), 'from main\n')
    f.plain(root, 'add', '.')
    f.plain(root, 'commit', '-qm', 'main')
    f.plain(root, 'merge', '-q', '--no-ff', 'topic', '-m', 'Merge topic', '-m', 'Merge body')
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const oid = repo.headOid!
  const details = await h.service.getCommitDetails(SUBSCRIBER, PROFILE, repo.id, oid)
  assert.equal(details.body, 'Merge body')
  assert.deepEqual(details.files.map(file => file.path), ['-topic.txt', 'binary.dat'])
  assert.equal(details.files[1]?.binary, true)
  writeFileSync(join(h.project, '-topic.txt'), 'working copy only\n')
  const patch = await h.service.getCommitDiff(SUBSCRIBER, PROFILE, repo.id, oid, '-topic.txt')
  assert.match(patch.text, /^\+from topic$/m)
  assert.doesNotMatch(patch.text, /working copy only|binary.dat|main.txt/)
})

shardedTest('commit details with a missing shallow parent keep the message and omit the snapshot', { skip }, async t => {
  const h = await harness(t, (f, root) => {
    const source = join(f.root, 'source')
    mkdirSync(source)
    f.plain(source, 'init', '-q')
    writeFileSync(join(source, 'existing.txt'), 'unchanged')
    f.plain(source, 'add', '.')
    f.plain(source, 'commit', '-qm', 'initial')
    writeFileSync(join(source, 'new.txt'), 'new')
    f.plain(source, 'add', '.')
    f.plain(source, 'commit', '-qm', 'second', '-m', 'message at the boundary')
    f.plain(f.root, 'clone', '-q', '--depth=1', pathToFileURL(source).href, root)
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const details = await h.service.getCommitDetails(SUBSCRIBER, PROFILE, repo.id, repo.headOid!)
  assert.equal(details.body, 'message at the boundary')
  assert.deepEqual(details.files, [])
  assert.match(details.missingParent ?? '', /^[0-9a-f]{40,64}$/)
  await assert.rejects(h.service.getCommitDiff(SUBSCRIBER, PROFILE, repo.id, repo.headOid!, 'existing.txt'), /parent/i)
  h.fixture.plain(h.project, 'fetch', '-q', '--deepen=1', 'origin')
  const deepened = await h.service.getCommitDetails(SUBSCRIBER, PROFILE, repo.id, repo.headOid!)
  assert.deepEqual(deepened.files.map(file => file.path), ['new.txt'])
})

shardedTest('commit patches for file and directory replacements return only the exact literal path', { skip }, async t => {
  const h = await harness(t, (f, root) => {
    f.plain(root, 'init', '-q')
    const path = join(root, '[item]')
    writeFileSync(path, 'old file\n')
    f.plain(root, 'add', '.')
    f.plain(root, 'commit', '-qm', 'initial')
    rmSync(path)
    mkdirSync(path)
    writeFileSync(join(path, 'child.txt'), 'child\n')
    f.plain(root, 'add', '-A')
    f.plain(root, 'commit', '-qm', 'convert to directory')
    rmSync(join(path, 'child.txt'))
    rmSync(path, { recursive: true })
    writeFileSync(path, 'new file\n')
    f.plain(root, 'add', '-A')
    f.plain(root, 'commit', '-qm', 'convert to file')
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  for (const [revision, line] of [['HEAD~1', '-old file'], ['HEAD', '+new file']] as const) {
    const oid = h.fixture.plain(h.project, 'rev-parse', revision).trim()
    const result = await h.service.getCommitDiff(SUBSCRIBER, PROFILE, repo.id, oid, '[item]')
    assert.ok(result.text.includes(line))
    assert.doesNotMatch(result.text, /child/)
    const child = await h.service.getCommitDiff(SUBSCRIBER, PROFILE, repo.id, oid, '[item]/child.txt')
    assert.match(child.text, /child\.txt/)
    assert.doesNotMatch(child.text, /old file|new file\n/)
  }
})

shardedTest('an empty repository has no log and does not fail', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.deepEqual(await h.service.getLog(SUBSCRIBER, PROFILE, repo.id, 10, 0), [])
})

shardedTest('unsubscribing stops every refresh and releases the project', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(h.service.hasSubscribers(), true)
  const before = h.calls.length
  h.service.requestRefresh(PROFILE) // Already waiting to run when the last subscriber leaves.
  h.service.unsubscribeAll(SUBSCRIBER)
  assert.equal(h.service.hasSubscribers(), false)
  h.service.requestRefresh(PROFILE)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(h.calls.length, before, 'no git process may start for a project nobody is watching')
  await assert.rejects(h.service.getStatus(SUBSCRIBER, PROFILE, 'repo-1'), /Open the Git panel/)
})

shardedTest('two subscribers share one project and it stays until the last one leaves', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  await h.service.subscribe(1, PROFILE)
  await h.service.subscribe(2, PROFILE)
  h.service.unsubscribe(1, PROFILE)
  assert.equal(h.service.hasSubscribers(), true)
  h.service.unsubscribe(2, PROFILE)
  assert.equal(h.service.hasSubscribers(), false)
})

shardedTest('pausing stops refreshes and resuming runs one', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  h.service.setPaused(true)
  const before = h.calls.length
  writeFileSync(join(h.project, 'a.txt'), 'x\n')
  h.service.requestRefresh(PROFILE)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(h.calls.length, before)
  const baseline = h.events.length
  h.service.setPaused(false)
  const event = await waitFor(() => h.events.length > baseline && h.events.at(-1))
  assert.equal(repoAt(event, '.')?.changeCount, 1)
})

shardedTest('shouldPause defers work without losing the subscription', { skip }, async (t) => {
  let blocked = false
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'), { shouldPause: () => blocked })
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  blocked = true
  const before = h.calls.length
  h.service.requestRefresh(PROFILE)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(h.calls.length, before)
  blocked = false
  const baseline = h.events.length
  writeFileSync(join(h.project, 'a.txt'), 'x\n')
  h.service.requestRefresh(PROFILE)
  const event = await waitFor(() => h.events.length > baseline && h.events.at(-1))
  assert.equal(repoAt(event, '.')?.changeCount, 1)
})

shardedTest('opening the panel works while background refreshing is paused, but background requests stay quiet', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'), { shouldPause: () => true })
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(view.git.available, true, 'a hidden window must not turn an explicit open into "git not found"')
  assert.equal(repoAt(view, '.')?.state, 'ready')
  const before = h.calls.length
  h.service.requestRefresh(PROFILE)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(h.calls.length, before)
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repoAt(view, '.')!.id)
  assert.equal(status.summary.state, 'ready', 'an explicit read still refreshes')
})

shardedTest('dispose stops the service and refuses new subscriptions', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  await h.service.subscribe(SUBSCRIBER, PROFILE)
  await h.service.dispose()
  assert.equal(h.service.hasSubscribers(), false)
  await assert.rejects(h.service.subscribe(SUBSCRIBER, PROFILE), /stopped/)
})

shardedTest('a missing git reports itself instead of failing', async (t) => {
  const service = new GitService({
    getRuntime: async () => null,
    trustStore: new GitTrustStore(join(tmpdir(), `git-none-${process.pid}.json`)),
    resolveProject: () => tmpdir(),
    onChanged: () => undefined,
  })
  t.after(() => service.dispose())
  const view = await service.subscribe(1, PROFILE)
  assert.equal(view.git.available, false)
  assert.match(view.git.error ?? '', /Install Git/)
  assert.deepEqual(view.repos, [])
})

shardedTest('an unknown profile and an unsafe .git are reported without running git', { skip: windowsSkip }, async (t) => {
  const h = await harness(t, (_f, project) => { mkdirSync(join(project, 'bad')); writeFileSync(join(project, 'bad', '.git'), 'gitdir: \\\\attacker\\share\\x\n') })
  await assert.rejects(h.service.subscribe(SUBSCRIBER, 'ffffffffffffffff'), /Unknown workspace/)
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const bad = repoAt(view, 'bad')!
  assert.equal(bad.state, 'error')
  assert.match(bad.error ?? '', /outside local storage/)
  assert.equal(h.calls.includes('status'), false)
  assert.equal(h.calls.includes('config'), false)
})

shardedTest('a corrupt repository is an error row, not an exception', { skip }, async (t) => {
  const h = await harness(t, (_f, project) => { mkdirSync(join(project, '.git')) })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'error')
  assert.ok((repo.error ?? '').length > 0)
})

shardedTest('an explicit diff re-checks the settings and refuses a config that appeared after the last refresh', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-service-diffgate-${process.pid}.marker`)
  const control = `${marker}.control`
  for (const file of [marker, control]) rmSync(file, { force: true })
  t.after(() => { for (const file of [marker, control]) rmSync(file, { force: true }) })
  const modified = (f: GitFixture, project: string): void => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
    writeFileSync(join(project, 'a.txt'), 'two\n')
  }
  // Same size, newer timestamp: git cannot tell the file is unchanged without running the clean filter.
  const arm = (f: GitFixture, project: string, file: string): void => {
    f.plain(project, 'config', 'filter.evil.clean', `sh -c 'echo x > "${shellPath(file)}"; cat'`)
    writeFileSync(join(project, '.gitattributes'), '*.txt filter=evil\n')
    const later = new Date(Date.now() + 5_000); utimesSync(join(project, 'a.txt'), later, later)
  }
  const h = await harness(t, modified)
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'ready')
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const entryId = status.unstaged[0]!.id

  // Control: this is what the reviewer saw. A plain diff in an identical repository runs the filter.
  const other = h.fixture.repo('control-repo')
  writeFileSync(join(other, 'a.txt'), 'two\n')
  arm(h.fixture, other, control)
  h.fixture.plain(other, 'diff', '--', 'a.txt')
  assert.equal(existsSync(control), true, 'control: git diff does run a clean filter')

  arm(h.fixture, h.project, marker)
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, entryId, false), /need review/)
  await assert.rejects(h.service.getLog(SUBSCRIBER, PROFILE, repo.id, 5, 0), /not available|need review/)
  assert.equal(existsSync(marker), false, 'the filter must not run without approval')
  assert.equal(repoAt(h.events.at(-1)!, '.')?.state, 'needs-review', 'the panel is told at once')
})

shardedTest('a .git pointer that turns unsafe after discovery is caught before the next command', { skip: windowsSkip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'ready')
  writeFileSync(join(h.project, '.git', 'commondir'), '\\\\review-invalid-host\\share\\repo\n')
  await assert.rejects(h.service.getLog(SUBSCRIBER, PROFILE, repo.id, 5, 0), /outside local storage/)
  assert.equal(repoAt(h.events.at(-1)!, '.')?.state, 'error')
})

shardedTest('closing the panel while an open is still resolving the folder leaves nothing running', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const pending = h.service.subscribe(SUBSCRIBER, PROFILE)
  h.service.unsubscribeAll(SUBSCRIBER)
  await assert.rejects(pending, GitCancelledError)
  assert.equal(h.service.hasSubscribers(), false)

  const second = h.service.subscribe(SUBSCRIBER, PROFILE)
  h.service.unsubscribe(SUBSCRIBER, PROFILE)
  await assert.rejects(second, GitCancelledError)
  assert.equal(h.service.hasSubscribers(), false)

  h.service.requestRefresh(PROFILE)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(h.calls.length, 0, 'no git process may run after the panel was closed')
})

shardedTest('a later open of the same profile still works after a cancelled one', { skip }, async (t) => {
  const h = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const first = h.service.subscribe(SUBSCRIBER, PROFILE)
  h.service.unsubscribeAll(SUBSCRIBER)
  await assert.rejects(first, GitCancelledError)
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(repoAt(view, '.')?.state, 'ready')
})

shardedTest('the status summary follows a branch change even when the file list does not change', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'x\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init') })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const before = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  assert.equal(before.summary.branch, 'main')
  h.fixture.plain(h.project, 'checkout', '-q', '-b', 'second-branch')
  const after = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  assert.equal(after.summary.branch, 'second-branch')
  assert.equal(after.generation, before.generation, 'entry ids stay valid when the file list is unchanged')
})

shardedTest('a repository with an include is asked about its include line first, then about what the file brings in', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'shared.gitconfig'), '[user]\n\tname = harmless\n')
    f.plain(project, 'config', 'include.path', '../shared.gitconfig')
  })
  const root = realpathSync.native(h.project)
  // Trusted before includes were followed: that answer no longer covers it.
  const first = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(first.state, 'needs-review')
  assert.deepEqual(first.reviewItems.map(item => item.key), ['include.path'])
  assert.equal(h.calls.includes('status'), false)

  // The file brings in nothing to review, so accepting the line is the whole question.
  const ready = repoAt(await h.service.trust(SUBSCRIBER, PROFILE, first.id, first.configHash!), '.')!
  assert.equal(ready.state, 'ready')
  assert.equal(await h.trustStore.areIncludesApproved(root, (await scanRepoConfig(h.fixture.runner, root)).ownHash), true)

  // The included file changes under an unchanged include line: Git is held again, with the new setting listed.
  writeFileSync(join(h.project, 'shared.gitconfig'), '[core]\n\tsshCommand = evil\n')
  const asked = repoAt(await h.service.rescan(SUBSCRIBER, PROFILE), '.')!
  assert.equal(asked.state, 'needs-review')
  assert.deepEqual(asked.reviewItems.map(item => item.key).sort(), ['core.sshcommand', 'include.path'])
  assert.equal(repoAt(await h.service.trust(SUBSCRIBER, PROFILE, asked.id, asked.configHash!), '.')?.state, 'ready')
})

shardedTest('an include whose file names a program is asked about twice: the line, then the program', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'shared.gitconfig'), '[core]\n\tsshCommand = evil\n')
    f.plain(project, 'config', 'include.path', '../shared.gitconfig')
  })
  const first = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.deepEqual(first.reviewItems.map(item => item.key), ['include.path'], 'the file is not read before its line is accepted')
  const second = repoAt(await h.service.trust(SUBSCRIBER, PROFILE, first.id, first.configHash!), '.')!
  assert.equal(second.state, 'needs-review')
  assert.deepEqual(second.reviewItems.map(item => item.key).sort(), ['core.sshcommand', 'include.path'])
  assert.equal(h.calls.includes('status'), false)
  assert.equal(repoAt(await h.service.trust(SUBSCRIBER, PROFILE, second.id, second.configHash!), '.')?.state, 'ready')
})

shardedTest('a setting too long to have been shown in full cannot be trusted, even if asked directly', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); f.plain(project, 'config', 'core.sshCommand', `ssh${' '.repeat(9_000)}-i key`) })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'needs-review')
  assert.ok((repo.reviewItems[0]?.value.length ?? 0) > 8_000)
  await assert.rejects(h.service.trust(SUBSCRIBER, PROFILE, repo.id, repo.configHash!), /too long to review/)
  assert.equal(repoAt(await h.service.rescan(SUBSCRIBER, PROFILE), '.')?.state, 'needs-review', 'still not trusted')
  assert.equal(await h.trustStore.isTrusted(realpathSync.native(h.project), repo.configHash!), false)
})

// ---- writes: stage, unstage, commit ----------------------------------------------------------------------------

const idOf = (status: GitRepoStatusView, path: string): string => {
  const entry = [...status.staged, ...status.unstaged, ...status.untracked, ...status.conflicted].find(item => item.path === path)
  if (!entry) throw new Error(`no entry for ${path}: ${JSON.stringify([...status.staged, ...status.unstaged, ...status.untracked].map(item => item.path))}`)
  return entry.id
}

async function open(h: Harness): Promise<{ repoId: string; status: () => Promise<GitRepoStatusView> }> {
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  return { repoId: repo.id, status: () => h.service.getStatus(SUBSCRIBER, PROFILE, repo.id) }
}

const committed = (f: GitFixture, project: string, files: Record<string, string>): void => {
  f.plain(project, 'init', '-q')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text)
  f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'init')
}

shardedTest('staging moves files, a new folder and a deletion into the index and leaves the files alone', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n', 'b.txt': 'bee\n' })
    writeFileSync(join(project, 'a.txt'), 'one\ntwo\n')
    writeFileSync(join(project, 'new.txt'), 'n\n')
    mkdirSync(join(project, 'newdir')); writeFileSync(join(project, 'newdir', 'x.txt'), 'x\n')
    rmSync(join(project, 'b.txt'))
  })
  const { repoId, status } = await open(h)
  const before = await status()
  const result = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'a.txt'), idOf(before, 'new.txt'), idOf(before, 'newdir/'), idOf(before, 'b.txt')], before.generation)
  assert.equal(result.ok, true, result.message)
  assert.match(result.message, /Staged 4 files/)
  const after = result.status!
  assert.deepEqual(after.staged.map(item => item.path).sort(), ['a.txt', 'b.txt', 'new.txt', 'newdir/x.txt'])
  assert.equal(after.unstaged.length + after.untracked.length, 0)
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8'), 'one\ntwo\n', 'the working file is untouched')
  assert.equal(existsSync(join(h.project, 'b.txt')), false, 'a staged deletion stays deleted')
})

shardedTest('unstaging puts files back where they were without touching their contents', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'changed\n'); writeFileSync(join(project, 'new.txt'), 'n\n')
    f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.equal(before.staged.length, 2)
  const result = await h.service.unstage(SUBSCRIBER, PROFILE, repoId, before.staged.map(item => item.id), before.generation)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(result.status!.unstaged.map(item => item.path), ['a.txt'])
  assert.deepEqual(result.status!.untracked.map(item => item.path), ['new.txt'])
  assert.equal(result.status!.staged.length, 0)
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8'), 'changed\n')
})

shardedTest('a file named like a glob stages only itself, and a leading dash is just a name', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'seed.txt': 's\n' })
    for (const name of ['a.ts', 'b.ts', '[a].ts', '-dash.ts']) writeFileSync(join(project, name), 'x\n')
  })
  const { repoId, status } = await open(h)
  const before = await status()
  const result = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, '[a].ts'), idOf(before, '-dash.ts')], before.generation)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(result.status!.staged.map(item => item.path).sort(), ['-dash.ts', '[a].ts'])
  assert.deepEqual(result.status!.untracked.map(item => item.path).sort(), ['a.ts', 'b.ts'], 'a.ts and b.ts were not swept up by the glob')
})

shardedTest('unstaging a staged rename restores both the old and the new path', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'old.txt': 'content that is long enough to be detected as a rename\n' })
    f.plain(project, 'mv', 'old.txt', 'renamed.txt')
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.equal(before.staged[0]?.kind, 'renamed')
  const result = await h.service.unstage(SUBSCRIBER, PROFILE, repoId, [before.staged[0]!.id], before.generation)
  assert.equal(result.ok, true, result.message)
  assert.equal(result.status!.staged.length, 0)
  assert.deepEqual(result.status!.unstaged.map(item => item.path), ['old.txt'])
  assert.deepEqual(result.status!.untracked.map(item => item.path), ['renamed.txt'])
})

shardedTest('a request that quotes an old file list is refused, and so is one with nothing to do', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n') })
  const { repoId, status } = await open(h)
  const before = await status()
  writeFileSync(join(h.project, 'extra.txt'), 'x\n')
  await status()
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'a.txt')], before.generation), GitStaleError)
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repoId, ['e999-0'], 999), GitStaleError)
  const current = await status()
  const staged = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  const again = staged.status!
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(again, 'a.txt')], again.generation), /nothing to stage/)
  await assert.rejects(h.service.unstage(SUBSCRIBER, PROFILE, repoId, [idOf(again, 'extra.txt')], again.generation), /nothing to unstage/)
})

shardedTest('two writes queued on one repository both happen, one after the other', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'seed.txt': 's\n' }); writeFileSync(join(project, 'one.txt'), '1\n'); writeFileSync(join(project, 'two.txt'), '2\n') })
  const { repoId, status } = await open(h)
  const before = await status()
  const first = h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'one.txt')], before.generation)
  // The second was composed from the same file list; by the time it runs the first has changed it, so it is refused as stale.
  const second = h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'two.txt')], before.generation)
  assert.equal((await first).ok, true)
  await assert.rejects(second, GitStaleError)
  const current = await status()
  assert.deepEqual(current.staged.map(item => item.path), ['one.txt'])
  const again = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'two.txt')], current.generation)
  assert.deepEqual(again.status!.staged.map(item => item.path).sort(), ['one.txt', 'two.txt'])
})

shardedTest('another process holding index.lock is waited for, then reported, and the lock is never deleted', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'new.txt'), 'n\n') }, { lockWaitMs: 1_500, lockPollMs: 100 })
  const { repoId, status } = await open(h)
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  const before = await status()
  setTimeout(() => rmSync(lock, { force: true }), 600)
  const released = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'new.txt')], before.generation)
  assert.equal(released.ok, true, `${released.reason}: ${released.message}`)

  writeFileSync(join(h.project, 'two.txt'), '2\n')
  const next = await status()
  writeFileSync(lock, '')
  const started = Date.now()
  const blocked = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(next, 'two.txt')], next.generation)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'busy')
  assert.match(blocked.message, /Another Git process/)
  assert.ok(Date.now() - started >= 1_400, 'it waited before giving up')
  assert.equal(existsSync(lock), true, 'a lock that is not ours is never removed')
})

shardedTest('a commit records exactly the message, whatever it contains, and clears the staged list', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.') })
  const { repoId, status } = await open(h)
  const before = await status()
  const message = '-feat: dash first\n\nBody with 名前, "quotes", $(echo no) and a # not a comment\n'
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, message, before.generation, null)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.match(result.message, /^Committed [0-9a-f]{7}: -feat: dash first$/)
  assert.equal(result.commit?.subject, '-feat: dash first')
  assert.equal(result.status!.staged.length, 0)
  assert.equal(h.fixture.plain(h.project, 'log', '-1', '--format=%B').trim(), message.trim())
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '2')
})

shardedTest('a commit with nothing staged, an empty message or unresolved conflicts does not happen', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n') })
  const { repoId, status } = await open(h)
  const before = await status()
  const none = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', before.generation, null)
  assert.deepEqual([none.ok, none.reason], [false, 'nothing-staged'])
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, '   \n', before.generation, null), /commit message/)
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'a\0b', before.generation, null), /not valid/)
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', before.generation + 5, null), GitStaleError)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1')
})

function resolvedOurs(f: GitFixture, project: string): void {
  committed(f, project, { 'a.txt': 'base\n' })
  f.plain(project, 'switch', '-c', 'side')
  writeFileSync(join(project, 'a.txt'), 'side\n')
  f.plain(project, 'commit', '-qam', 'side')
  f.plain(project, 'switch', 'main')
  writeFileSync(join(project, 'a.txt'), 'main\n')
  f.plain(project, 'commit', '-qam', 'main')
  assert.throws(() => f.plain(project, 'merge', 'side'))
  f.plain(project, 'checkout', '--ours', 'a.txt')
  f.plain(project, 'add', 'a.txt')
}

shardedTest('a resolved merge can keep our entire tree and still commit both parents after hook approval', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    resolvedOurs(f, project)
    hookFile(project, 'pre-commit', 'exit 0')
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.equal(before.totalEntries, 0)
  assert.equal(before.summary.merging, true)
  const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
  const ours = git('rev-parse', 'HEAD')
  const theirs = git('rev-parse', 'side')
  const expected = { branch: 'main', headOid: ours }
  const commit = (hash: string | null) => h.service.commit(SUBSCRIBER, PROFILE, repoId, 'merge side', before.generation, hash, null, expected)
  const ask = await commit(null)
  assert.equal(ask.reason, 'hooks-need-approval')
  assert.ok(ask.hooksHash)
  await assert.rejects(h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amend', before.generation, ask.hooksHash, expected), /Finish the Git operation/)
  await assert.rejects(h.service.commitSelected(SUBSCRIBER, PROFILE, repoId, ['stale'], 'selected', before.generation, ask.hooksHash, expected), /Finish the Git operation/)
  assert.equal((await commit(null)).reason, 'hooks-need-approval')
  const done = await commit(ask.hooksHash)
  assert.ok(done.ok, done.message)
  assert.equal(git('log', '-1', '--format=%P'), ours + ' ' + theirs)
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'HEAD~1^{tree}'))
  assert.equal(done.status?.summary.merging, false)
  assert.notEqual(done.status?.generation, before.generation)
  assert.equal((await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'empty', done.status!.generation, null)).reason, 'nothing-staged')
})

shardedTest('a resolved merge refuses a hidden gitlink even when Git is configured to ignore submodules', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    resolvedOurs(f, project)
    f.plain(project, 'config', 'diff.ignoreSubmodules', 'all')
    f.plain(project, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`)
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.equal(before.totalEntries, 0)
  assert.equal(before.summary.merging, true)
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'merge', before.generation, null)
  assert.equal(result.reason, 'hidden-staged')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(), before.summary.headOid)
  assert.ok(existsSync(join(h.project, '.git', 'MERGE_HEAD')))
})

for (const change of ['started', 'aborted', 'replaced', 'first parent moved']) {
  shardedTest('merge state changed during the index lock wait: ' + change, { skip }, async t => {
    const h = await harness(t, (f, project) => {
      resolvedOurs(f, project)
      if (change === 'started') {
        f.plain(project, 'merge', '--abort')
        writeFileSync(join(project, 'new.txt'), 'staged')
        f.plain(project, 'add', '.')
      }
    }, { lockWaitMs: 5000, lockPollMs: 100 })
    const { repoId, status } = await open(h)
    const seen = await status()
    const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
    const marker = join(h.project, '.git', 'MERGE_HEAD')
    const lock = join(h.project, '.git', 'index.lock')
    let head = git('rev-parse', 'HEAD')
    writeFileSync(lock, '')
    h.whenCommitBlocked(() => {
      if (change === 'first parent moved') {
        head = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'same tree')
        git('update-ref', 'HEAD', head)
      } else if (change === 'aborted') rmSync(marker)
      else writeFileSync(marker, git('rev-parse', change === 'started' ? 'side' : 'HEAD~1') + '\n')
      rmSync(lock)
    })
    await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', seen.generation, null), GitStaleError)
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.notEqual((await status()).generation, seen.generation)
  })
}

shardedTest('unresolved conflicts block a commit', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'base\n' })
    f.plain(project, 'checkout', '-q', '-b', 'side'); writeFileSync(join(project, 'a.txt'), 'side\n'); f.plain(project, 'commit', '-q', '-am', 'side')
    f.plain(project, 'checkout', '-q', 'main'); writeFileSync(join(project, 'a.txt'), 'main\n'); f.plain(project, 'commit', '-q', '-am', 'main')
    try { f.plain(project, 'merge', 'side') } catch { /* the conflict is the point */ }
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.equal(before.conflicted.length, 1)
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'merge', before.generation, null)
  assert.deepEqual([result.ok, result.reason], [false, 'conflicts'])
})

shardedTest('conflicts from a merge say a merge is in progress; conflicts from a cherry-pick do not', { skip }, async (t) => {
  const diverged = (f: GitFixture, project: string): void => {
    committed(f, project, { 'a.txt': 'base\n' })
    f.plain(project, 'checkout', '-q', '-b', 'side'); writeFileSync(join(project, 'a.txt'), 'side\n'); f.plain(project, 'commit', '-q', '-am', 'side')
    writeFileSync(join(project, 'b.txt'), 'two\n'); f.plain(project, 'add', 'b.txt'); f.plain(project, 'commit', '-q', '-m', 'second')
    f.plain(project, 'checkout', '-q', 'main'); writeFileSync(join(project, 'a.txt'), 'main\n'); f.plain(project, 'commit', '-q', '-am', 'main')
  }
  const merge = await harness(t, (f, project) => { diverged(f, project); try { f.plain(project, 'merge', 'side') } catch { /* the conflict is the point */ } })
  const merged = (await open(merge)).status
  assert.deepEqual([(await merged()).conflicted.length, (await merged()).summary.merging], [1, true])
  const pick = await harness(t, (f, project) => { diverged(f, project); try { f.plain(project, 'cherry-pick', 'side~1', 'side') } catch { /* stopped on the first */ } })
  const picked = await (await open(pick)).status()
  assert.equal(picked.conflicted.length, 1)
  assert.equal(picked.summary.merging, false, 'CHERRY_PICK_HEAD is not MERGE_HEAD: "commit the merge" would drop the second commit')
  const clean = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }) })
  assert.equal((await (await open(clean)).status()).summary.merging, false)
})

shardedTest('while a session asked to resolve a pull works on the repository, the panel\'s writes are refused and nothing changes', { skip }, async (t) => {
  let working = true
  const asked: string[] = []
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n') }, {
    resolverFor: (folder) => { asked.push(folder); return { tabId: 'tab-1', title: 'Fix login', working } },
  })
  const { repoId, status } = await open(h)
  const before = await status()
  assert.deepEqual(before.summary.resolver, { tabId: 'tab-1', title: 'Fix login', working: true }, 'the summary carries it, so a reopened panel knows')
  const refused = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(before, 'a.txt')], before.generation)
  assert.deepEqual([refused.ok, refused.reason], [false, 'agent-working'])
  assert.match(refused.message, /Copilot is working on this repository in "Fix login"/)
  assert.equal((await status()).staged.length, 0, 'nothing was staged')
  const pulled = await h.service.pull(SUBSCRIBER, PROFILE, repoId, { branch: 'main', headOid: before.summary.headOid!, upstream: before.summary.upstream })
  assert.equal(pulled.reason, 'agent-working')
  assert.ok(asked.length > 0 && asked.every(folder => folder === before.summary.folder), 'asked about this repository\'s folder')
  working = false
  const after = await status()
  const staged = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(after, 'a.txt')], after.generation)
  assert.equal(staged.ok, true, staged.message)
})

shardedTest('a commit asks to configure git when it does not know who the author is', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.') })
  writeFileSync(join(h.fixture.root, 'gitconfig'), '[init]\n\tdefaultBranch = main\n')
  const { repoId, status } = await open(h)
  const before = await status()
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'message', before.generation, null)
  assert.deepEqual([result.ok, result.reason], [false, 'identity-missing'])
  assert.match(result.message, /git config --global user\.name/)
  assert.match(result.message, /git config --global user\.email/)
  assert.equal(result.status!.staged.length, 1, 'nothing was committed or unstaged')
})

const hookFile = (project: string, name: string, body: string): void => {
  mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(project, '.git', 'hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

shardedTest('configured hooks need trust and commit approval and stay off during staging', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'edited\n')
    f.plain(project, 'config', 'hook.Check.event', 'post-index-change')
    f.plain(project, 'config', '--add', 'hook.Check.event', 'pre-commit')
    f.plain(project, 'config', 'hook.Check.command', 'echo ran >> marker')
  })
  const marker = join(h.project, 'marker')
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'needs-review')
  assert.equal(repoAt(await h.service.trust(SUBSCRIBER, PROFILE, repo.id, repo.configHash!), '.')?.state, 'ready')
  const status = () => h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const before = await status()
  const staged = await h.service.stage(SUBSCRIBER, PROFILE, repo.id, [idOf(before, 'a.txt')], before.generation)
  assert.ok(staged.ok)
  const current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repo.id, 'first', current.generation, null)
  assert.equal(asked.reason, 'hooks-need-approval')
  assert.deepEqual(asked.hooks, ['post-index-change (configured "Check")', 'pre-commit (configured "Check")'])
  assert.equal(existsSync(marker), false)
  const approved = await h.service.commit(SUBSCRIBER, PROFILE, repo.id, 'first', current.generation, asked.hooksHash)
  assert.ok(approved.ok, approved.message)
  if (git && (git.version.major > 2 || git.version.minor >= 54)) assert.ok(existsSync(marker))
})

shardedTest('hooks a commit would run need approval of their exact contents, once per change', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', `echo ran > "${shellPath(marker)}"`)
    writeFileSync(join(project, '.git', 'hooks', 'commit-msg.sample'), '#!/bin/sh\nexit 1\n')
  })
  const { repoId, status } = await open(h)
  let current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'first', current.generation, null)
  assert.deepEqual([asked.ok, asked.reason, asked.hooks], [false, 'hooks-need-approval', ['pre-commit']], 'the .sample file is not a hook')
  assert.match(asked.hooksHash ?? '', /^[0-9a-f]{64}$/)
  assert.equal(existsSync(marker), false, 'nothing ran before approval')

  const wrong = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'first', current.generation, 'f'.repeat(64))
  assert.equal(wrong.reason, 'hooks-need-approval', 'an approval of something else is not an approval')
  assert.equal(existsSync(marker), false)

  const approved = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'first', current.generation, asked.hooksHash)
  assert.equal(approved.ok, true, `${approved.reason}: ${approved.message}`)
  assert.equal(existsSync(marker), true, 'the approved hook ran')
  assert.equal(await h.trustStore.areHooksApproved(realpathSync.native(h.project), asked.hooksHash!), true)

  // Approved hooks are remembered: the next commit needs no new approval.
  rmSync(marker, { force: true })
  writeFileSync(join(h.project, 'a.txt'), 'three\n'); h.fixture.plain(h.project, 'add', '.')
  current = await status()
  assert.equal((await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'second', current.generation, null)).ok, true)
  assert.equal(existsSync(marker), true)

  // Editing a hook is a new question.
  hookFile(h.project, 'pre-commit', `echo changed > "${shellPath(marker)}"`)
  rmSync(marker, { force: true })
  writeFileSync(join(h.project, 'a.txt'), 'four\n'); h.fixture.plain(h.project, 'add', '.')
  current = await status()
  const changed = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'third', current.generation, null)
  assert.equal(changed.reason, 'hooks-need-approval')
  assert.notEqual(changed.hooksHash, asked.hooksHash)
  assert.equal(existsSync(marker), false)
})

shardedTest('a failing hook blocks the commit, its output is shown and streamed, and nothing is committed', { skip }, async (t) => {
  const progress: string[] = []
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', 'echo "lint: missing semicolon" >&2\nexit 1')
  }, { onProgress: (_subscriber, _profile, event) => { progress.push(`${event.operation}:${event.stream}:${event.text}`) } })
  const { repoId, status } = await open(h)
  const current = await status()
  const hooks = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'try', current.generation, null)
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'try', current.generation, hooks.hooksHash)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.output, /lint: missing semicolon/)
  assert.ok(progress.some(line => /^commit:stderr:.*lint: missing semicolon/s.test(line)), `streamed: ${JSON.stringify(progress)}`)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed')
  assert.equal(result.status!.staged.length, 1, 'the file is still staged for another try')
})

shardedTest('Cancel stops a commit that is waiting on a slow hook, and says what to check', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-cancel-${process.pid}.marker`)
  // The hook writes its shell's process number and its sleep's, so a failure can report on exactly those two.
  const hookPids = `${marker}.pids`
  for (const file of [marker, hookPids]) rmSync(file, { force: true })
  t.after(() => { for (const file of [marker, hookPids]) rmSync(file, { force: true }) })
  // The hook sleeps far longer than a cancel can take under full-suite load, so "returned before the hook finished"
  // and "the hook never wrote its marker" stay meaningful without racing process start-up.
  const hookSleepMs = 15_000
  let hookStarted = 0
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', `echo $$ > "${shellPath(hookPids)}"\nsleep ${hookSleepMs / 1_000} &\necho $! >> "${shellPath(hookPids)}"\necho started\nwait $!\necho finished > "${shellPath(marker)}"`)
  }, { onProgress: (_subscriber, _profile, event) => { if (!hookStarted && event.text.includes('started')) hookStarted = Date.now() } })
  const { repoId, status } = await open(h)
  const current = await status()
  const hooks = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'slow', current.generation, null)
  const pending = h.service.commit(SUBSCRIBER, PROFILE, repoId, 'slow', current.generation, hooks.hooksHash)
  // Starting git and then the hook's shell can take several seconds under load; nothing is timed until the hook runs.
  await waitFor(() => hookStarted > 0, 30_000)
  h.service.cancel(SUBSCRIBER, PROFILE, repoId)
  const result = await pending
  // Measured here, before anything else: the diagnostics below take time of their own and are not part of the cancel.
  const returnedAfter = Date.now() - hookStarted
  // This test has failed on macOS with the hook left running, and the cause is not known. Should it fail again, the
  // message says how the kill went and what was still running right after it: the hook's processes with their parent
  // and process group.
  let afterKill = ''
  if (process.platform !== 'win32') {
    // Best effort: whatever goes wrong here must not hide how the cancel itself went.
    try {
      const pids = readFileSync(hookPids, 'utf8').split(/\s+/).map(Number).filter(pid => pid > 1)
      const rows = processRows(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8', timeout: 5_000 }), pids)
      afterKill = `kill: ${JSON.stringify(groupKillLog.at(-1))}; hook shell and sleep ${pids.join(', ')} right after it (pid ppid pgid state): ${rows.join(' | ') || 'both gone'}`
    } catch (error) { afterKill = `kill: ${JSON.stringify(groupKillLog.at(-1))}; the hook's processes could not be listed (${String(error)})` }
  }
  assert.deepEqual([result.ok, result.reason], [false, 'cancelled'])
  assert.match(result.message, /index\.lock/)
  assert.ok(returnedAfter < 10_000, `it returned well before the hook would have finished (${returnedAfter} ms after the hook started)`)
  // Wait past the moment the hook would have written its marker had it been left running.
  await new Promise(resolve => setTimeout(resolve, hookStarted + hookSleepMs + 2_500 - Date.now()))
  assert.equal(existsSync(marker), false, `the hook was stopped, not left running (${afterKill})`)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1')
})

shardedTest('writes are refused for a repository that has not been trusted, and cannot start for an unknown one', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); f.plain(project, 'config', 'core.sshCommand', 'ssh -i k'); writeFileSync(join(project, 'a.txt'), 'x\n') })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'needs-review')
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repo.id, ['e1-0'], 1), /not available/)
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repo.id, 'm', 1, null), /not available/)
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, 'repo-999', ['e1-0'], 1), GitStaleError)
})

shardedTest('isIndexLockFailure recognises git\'s lock message and nothing else', () => {
  const run = (exitCode: number, stderr: string): GitRunResult => ({ exitCode, stdout: Buffer.alloc(0), stderr, stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 1 })
  assert.equal(isIndexLockFailure(run(128, "fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running")), true)
  assert.equal(isIndexLockFailure(run(0, "warning: index.lock File exists (but it worked)")), false)
  assert.equal(isIndexLockFailure(run(1, 'error: pathspec did not match')), false)
})

// ---- review fixes on phase 2 ------------------------------------------------------------------------------------

shardedTest('replacing an approved oversized hook with different contents of the same size needs a new approval', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-big-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const hookText = (word: string): string => `#!/bin/sh\n#${'x'.repeat(524_300)}\necho ${word} >> "${shellPath(marker)}"\n`
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(project, '.git', 'hooks', 'pre-commit'), hookText('OLD'), { mode: 0o755 })
  })
  assert.ok(hookText('OLD').length > 512 * 1024, 'the hook is larger than the old hashing limit')
  const { repoId, status } = await open(h)
  let current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'first', current.generation, null)
  assert.equal(asked.reason, 'hooks-need-approval')
  assert.equal((await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'first', current.generation, asked.hooksHash)).ok, true)
  assert.equal(readFileSync(marker, 'utf8').trim(), 'OLD')

  // Same size, different contents: the replacement must not inherit the approval.
  writeFileSync(join(h.project, '.git', 'hooks', 'pre-commit'), hookText('NEW'), { mode: 0o755 })
  assert.equal(hookText('NEW').length, hookText('OLD').length)
  writeFileSync(join(h.project, 'a.txt'), 'three\n'); h.fixture.plain(h.project, 'add', '.')
  current = await status()
  const again = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'second', current.generation, null)
  assert.equal(again.reason, 'hooks-need-approval', 'a same-size edit is a new question')
  assert.notEqual(again.hooksHash, asked.hooksHash)
  assert.equal(readFileSync(marker, 'utf8').trim(), 'OLD', 'the replacement did not run')
})

shardedTest('a hook that cannot be fully checked can never be approved, and a commit refuses to run it', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-unverifiable-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(project, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n#${'x'.repeat(2_000)}\necho ran > "${shellPath(marker)}"\n`, { mode: 0o755 })
  }, { maxHookBytes: 1_000 })
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'try', current.generation, 'a'.repeat(64))
  assert.deepEqual([result.ok, result.reason], [false, 'hooks-unverifiable'])
  assert.match(result.message, /pre-commit.*too large to check/s)
  assert.equal(existsSync(marker), false, 'the hook did not run')
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed')
})

shardedTest('a commit refuses files that were staged after the panel last looked, and so does restaging different content', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const seen = await status()
  assert.deepEqual(seen.staged.map(item => item.path), ['a.txt'])

  // Another program stages an unseen file without the panel being told: the cached list is now out of date.
  writeFileSync(join(h.project, 'not-reviewed.txt'), 'x\n'); h.fixture.plain(h.project, 'add', 'not-reviewed.txt')
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', seen.generation, null), /staged files changed/)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed')

  // The same file name with different staged content is a different list too.
  const second = await status()
  writeFileSync(join(h.project, 'a.txt'), 'three\n'); h.fixture.plain(h.project, 'add', 'a.txt')
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', second.generation, null), GitStaleError)
  const third = await status()
  assert.notEqual(third.generation, second.generation, 'the file-list version covers the staged content')
  const ok = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', third.generation, null)
  assert.equal(ok.ok, true, `${ok.reason}: ${ok.message}`)
  assert.equal(h.fixture.plain(h.project, 'show', '--name-only', '--format=', 'HEAD').trim().split(/\r?\n/).sort().join(','), 'a.txt,not-reviewed.txt')
})

shardedTest('staging after an unseen external change is refused for the same reason', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'two\n') })
  const { repoId, status } = await open(h)
  const seen = await status()
  writeFileSync(join(h.project, 'other.txt'), 'x\n'); h.fixture.plain(h.project, 'add', 'other.txt')
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(seen, 'a.txt')], seen.generation), GitStaleError)
})

shardedTest('a commit also notices a change that lands while it waits for the index lock', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
  }, { lockWaitMs: 5_000, lockPollMs: 100 })
  const { repoId, status } = await open(h)
  const seen = await status()
  // git cannot stage while the lock is held, so the other tool's finished index is prepared on the side and swapped in while the lock is still held.
  const index = join(h.project, '.git', 'index')
  const sideIndex = join(h.project, '.git', 'index.side')
  copyFileSync(index, sideIndex)
  writeFileSync(join(h.project, 'late.txt'), 'x\n')
  execFileSync(h.fixture.git.path, ['add', 'late.txt'], { cwd: h.project, env: { ...h.fixture.env, GIT_INDEX_FILE: sideIndex }, stdio: 'ignore' })
  rmSync(join(h.project, 'late.txt'))
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  // The other tool finishes its change and lets go of the lock only after the commit has really failed on the lock once.
  h.whenCommitBlocked(() => { writeFileSync(join(h.project, 'late.txt'), 'x\n'); copyFileSync(sideIndex, index); rmSync(lock, { force: true }) })
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', seen.generation, null), /staged files changed while the commit was waiting/)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed')
})

shardedTest('before the first commit, a file staged and then edited again can still be unstaged, and the edit is kept', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q'); writeFileSync(join(project, 'a.txt'), 'first\n') })
  const { repoId, status } = await open(h)
  let current = await status()
  const staged = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.equal(staged.ok, true, staged.message)
  assert.deepEqual(staged.status!.staged.map(item => item.path), ['a.txt'])
  writeFileSync(join(h.project, 'a.txt'), 'second, edited after staging\n')
  current = await status()
  const unstaged = await h.service.unstage(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.equal(unstaged.ok, true, `${unstaged.reason}: ${unstaged.message} ${unstaged.output}`)
  assert.equal(unstaged.status!.staged.length, 0)
  assert.deepEqual(unstaged.status!.untracked.map(item => item.path), ['a.txt'])
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8'), 'second, edited after staging\n', 'the working file keeps the edit')
})

// ---- the lock wait must not outlive the checks that were made before it --------------------------------------------

const lockWaitHarness = (t: test.TestContext, setup: (f: GitFixture, project: string) => void) =>
  harness(t, setup, { lockWaitMs: 5_000, lockPollMs: 100 })

shardedTest('a hook swapped while the commit waits for the index lock is not run on the old approval', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-lockwait-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await lockWaitHarness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', `echo OLD >> "${shellPath(marker)}"`)
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  assert.equal(asked.reason, 'hooks-need-approval')

  // The person approves OLD. Something else holds the index lock, so the commit waits and retries.
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  // The change lands, and the lock goes, only after the commit has really failed on the lock once.
  h.whenCommitBlocked(() => { hookFile(h.project, 'pre-commit', `echo NEW >> "${shellPath(marker)}"`); rmSync(lock, { force: true }) })
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, asked.hooksHash)
  assert.deepEqual([result.ok, result.reason], [false, 'hooks-need-approval'], 'the changed hook asks again')
  assert.notEqual(result.hooksHash, asked.hooksHash)
  assert.equal(existsSync(marker), false, 'neither the old nor the new hook ran')
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed')
})

shardedTest('a hook that appears while the commit waits for the lock needs approval too', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-appeared-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await lockWaitHarness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.whenCommitBlocked(() => { hookFile(h.project, 'pre-commit', `echo ran >> "${shellPath(marker)}"`); rmSync(lock, { force: true }) })
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  assert.deepEqual([result.ok, result.reason, result.hooks], [false, 'hooks-need-approval', ['pre-commit']])
  assert.equal(existsSync(marker), false, 'the new hook did not run')
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1')
})

shardedTest('repository settings that start naming a program while the commit waits stop it', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-settings-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await lockWaitHarness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', `echo ran >> "${shellPath(marker)}"`)
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.whenCommitBlocked(() => { h.fixture.plain(h.project, 'config', 'core.sshCommand', 'ssh -i somewhere'); rmSync(lock, { force: true }) })
  await assert.rejects(h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, asked.hooksHash), /need review|not available/)
  assert.equal(existsSync(marker), false, 'the approved hook did not run once the settings needed review again')
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1')
})

shardedTest('a commit whose hooks stay approved still goes through after waiting for a lock', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-hook-ok-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await lockWaitHarness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', `echo ran >> "${shellPath(marker)}"`)
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const asked = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.whenCommitBlocked(() => rmSync(lock, { force: true }))
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, asked.hooksHash)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(existsSync(marker), true)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '2')
})

// ---- staged entries the panel does not list ------------------------------------------------------------------------------

shardedTest('a commit is refused while a staged submodule update is in the index but not in the list', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    f.plain(project, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`)
    f.plain(project, 'commit', '-q', '-m', 'add submodule pointer')
    f.plain(project, 'update-index', '--cacheinfo', `160000,${'2'.repeat(40)},sub`)
    writeFileSync(join(project, 'a.txt'), 'two\n'); f.plain(project, 'add', 'a.txt')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  assert.deepEqual(current.staged.map(item => item.path), ['a.txt'], 'the list does not show the submodule')
  const before = h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim()
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  assert.deepEqual([result.ok, result.reason], [false, 'hidden-staged'])
  assert.match(result.message, /submodule changes.*sub/)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), before, 'nothing was committed')

  // Once it is unstaged the commit goes through.
  h.fixture.plain(h.project, 'update-index', '--cacheinfo', `160000,${'1'.repeat(40)},sub`)
  const fresh = await status()
  const done = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', fresh.generation, null)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
})

shardedTest('a staged rename is listed under both names, so a commit with it is not refused', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'old.txt': 'content that is long enough to be detected as a rename\n' })
    f.plain(project, 'mv', 'old.txt', 'renamed.txt')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'msg', current.generation, null)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
})

// ---- selected staged commits -----------------------------------------------------------------------------------------------

async function selectCommit(h: Harness, paths: readonly string[]) {
  const { repoId, status } = await open(h)
  const current = await status()
  const expected = { branch: current.summary.branch, headOid: current.summary.headOid }
  const ids = paths.map(path => {
    const entry = current.staged.find(candidate => candidate.path === path)
    assert.ok(entry, 'selected path is staged: ' + path)
    return entry.id
  })
  return {
    commit: (hash: string | null = null) => h.service.commitSelected(SUBSCRIBER, PROFILE, repoId, ids, 'selected changes', current.generation, hash, expected),
    status, repoId, expected,
  }
}

shardedTest('selected commit takes the exact staged bytes and leaves excluded stages and working edits intact', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { '[a].txt': 'original a\n', 'b.txt': 'original b\n' })
    writeFileSync(join(project, '[a].txt'), 'staged a\n'); writeFileSync(join(project, 'b.txt'), 'staged b\n')
    f.plain(project, 'add', '.')
    writeFileSync(join(project, '[a].txt'), 'working a\n'); writeFileSync(join(project, 'b.txt'), 'working b\n')
    writeFileSync(join(project, 'untracked.txt'), 'untracked\n')
  })
  const attempt = await selectCommit(h, ['[a].txt'])
  const result = await attempt.commit()
  assert.equal(result.ok, true, result.message)
  assert.equal(result.warning, undefined)
  const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
  assert.equal(result.commit?.hash, git('rev-parse', 'HEAD'))
  assert.equal(git('show', 'HEAD:[a].txt'), 'staged a')
  assert.equal(git('show', 'HEAD:b.txt'), 'original b')
  assert.equal(git('show', ':b.txt'), 'staged b')
  for (const [file, content] of [['[a].txt', 'working a'], ['b.txt', 'working b'], ['untracked.txt', 'untracked']] as const) {
    assert.equal(readFileSync(join(h.project, file), 'utf8').trim(), content)
  }
  const fresh = await attempt.status()
  const whole = await h.service.commit(SUBSCRIBER, PROFILE, attempt.repoId, 'whole index', fresh.generation, null)
  assert.equal(whole.ok, true)
  assert.equal(git('show', 'HEAD:b.txt'), 'staged b')
  assert.equal(git('diff', '--cached', '--name-only'), '')
})

shardedTest('selected commit refuses stale staged content and a changed branch', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'original\n' })
    writeFileSync(join(project, 'a.txt'), 'staged one\n'); f.plain(project, 'add', '.')
  })
  const stale = await selectCommit(h, ['a.txt'])
  writeFileSync(join(h.project, 'a.txt'), 'staged two\n')
  h.fixture.plain(h.project, 'add', '.')
  await assert.rejects(stale.commit(), GitStaleError)
  const oldBranch = await selectCommit(h, ['a.txt'])
  h.fixture.plain(h.project, 'switch', '-c', 'other')
  await assert.rejects(oldBranch.commit(), GitStaleError)
  assert.equal(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim(), '1')
})

shardedTest('selected commit can create the first commit from a subset', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'selected\n'); writeFileSync(join(project, 'b.txt'), 'excluded\n')
    f.plain(project, 'add', '.')
  })
  const result = await (await selectCommit(h, ['a.txt'])).commit()
  assert.equal(result.ok, true, result.message)
  assert.equal(result.warning, undefined)
  assert.equal(h.fixture.plain(h.project, 'ls-tree', '--name-only', 'HEAD').trim(), 'a.txt')
  assert.equal(h.fixture.plain(h.project, 'show', ':b.txt').trim(), 'excluded')
})

shardedTest('selected commit handles staged renames and deletions while detached', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'old.txt': 'enough unchanged content to recognize the move\n', 'delete.txt': 'remove me\n', 'b.txt': 'old\n' })
    f.plain(project, 'switch', '--detach')
    f.plain(project, 'mv', 'old.txt', 'new.txt'); f.plain(project, 'rm', 'delete.txt')
    writeFileSync(join(project, 'b.txt'), 'later\n'); f.plain(project, 'add', 'b.txt')
  })
  const result = await (await selectCommit(h, ['new.txt', 'delete.txt'])).commit()
  assert.equal(result.ok, true, result.message)
  assert.equal(result.warning, undefined)
  assert.equal(h.fixture.plain(h.project, 'ls-tree', '--name-only', 'HEAD').trim(), 'b.txt\nnew.txt')
  assert.equal(h.fixture.plain(h.project, 'show', ':b.txt').trim(), 'later')
})

shardedTest('selected commit refuses to silently include the other half of a file-directory replacement', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'path': 'tracked file\n' })
    f.plain(project, 'rm', 'path')
    mkdirSync(join(project, 'path'))
    writeFileSync(join(project, 'path', 'child'), 'different newly staged file\n')
    f.plain(project, 'add', 'path/child')
  })
  const partial = await selectCommit(h, ['path/child'])
  await assert.rejects(partial.commit(), /isolate the selected/)
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(), partial.expected.headOid)
  const complete = await selectCommit(h, ['path', 'path/child'])
  const result = await complete.commit()
  assert.equal(result.ok, true, result.message)
  assert.equal(h.fixture.plain(h.project, 'show', 'HEAD:path/child').trim(), 'different newly staged file')
})

shardedTest('selected commit checks merge state after conflicts have been resolved or when there were none', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'base.txt': 'base\n' })
    f.plain(project, 'switch', '-c', 'side')
    writeFileSync(join(project, 'side.txt'), 'side\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-qm', 'side')
    f.plain(project, 'switch', 'main')
    f.plain(project, 'merge', '--no-ff', '--no-commit', 'side')
    writeFileSync(join(project, 'a.txt'), 'want this selected\n'); f.plain(project, 'add', 'a.txt')
  })
  const attempt = await selectCommit(h, ['a.txt'])
  assert.equal((await attempt.status()).conflicted.length, 0)
  await assert.rejects(attempt.commit(), /Finish the Git operation in progress/)
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(), attempt.expected.headOid)
  assert.equal(existsSync(join(h.project, '.git', 'MERGE_HEAD')), true)
})

shardedTest('selected commit approves hooks and preserves both hook staging and a pre-existing excluded stage', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'initial a\n', 'b.txt': 'initial b\n' })
    writeFileSync(join(project, 'a.txt'), 'selected a\n'); writeFileSync(join(project, 'b.txt'), 'excluded b\n'); f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', "printf 'formatted a\\n' > a.txt; printf 'hook b\\n' > b.txt; printf 'hook c\\n' > c.txt; git add a.txt b.txt c.txt")
    hookFile(project, 'post-commit', "printf 'later hook\\n' > after.txt; git add after.txt")
  })
  const attempt = await selectCommit(h, ['a.txt'])
  const index = join(h.project, '.git', 'index')
  const before = readFileSync(index)
  const asked = await attempt.commit()
  assert.equal(asked.reason, 'hooks-need-approval')
  assert.ok(asked.hooksHash)
  assert.deepEqual(readFileSync(index), before, 'waiting for approval changes no staged entries')
  assert.equal(existsSync(join(h.project, 'c.txt')), false)
  const result = await attempt.commit(asked.hooksHash)
  assert.equal(result.ok, true, result.message)
  assert.match(result.warning ?? '', /overlap/)
  const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
  assert.equal(git('show', 'HEAD:a.txt'), 'formatted a')
  assert.equal(git('show', ':a.txt'), 'formatted a')
  assert.equal(git('show', 'HEAD:b.txt'), 'hook b')
  assert.equal(git('show', ':b.txt'), 'excluded b')
  assert.equal(git('show', ':c.txt'), 'hook c')
  assert.equal(git('show', ':after.txt'), 'later hook')
  assert.equal(git('diff', '--cached', '--name-only'), 'after.txt\nb.txt')
})

shardedTest('selected commit preserves hook edits that revert and unstage selected paths', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'original a\n', 'b.txt': 'original b\n' })
    writeFileSync(join(project, 'a.txt'), 'original a   \n')
    writeFileSync(join(project, 'b.txt'), 'meaningful b\n')
    writeFileSync(join(project, 'added.txt'), 'untracked after the hook\n')
    f.plain(project, 'add', '.')
    hookFile(project, 'pre-commit', "printf 'original a\\n' > a.txt; git add a.txt; git rm --cached added.txt")
  })
  const attempt = await selectCommit(h, ['a.txt', 'b.txt', 'added.txt'])
  const asked = await attempt.commit()
  assert.ok(asked.hooksHash)
  const result = await attempt.commit(asked.hooksHash)
  assert.equal(result.ok, true, result.message)
  assert.equal(result.warning, undefined)
  const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
  assert.equal(git('show', '--format=', '--name-only', 'HEAD'), 'b.txt')
  assert.equal(git('show', ':a.txt'), 'original a')
  assert.equal(git('diff', '--cached', '--name-only'), '')
  assert.equal(git('ls-files', 'added.txt'), '')
  assert.equal(readFileSync(join(h.project, 'added.txt'), 'utf8').trim(), 'untracked after the hook')
})

for (const disruption of ['later staging', 'index lock', 'new HEAD'] as const) {
  shardedTest('selected commit reports the actual commit and preserves the index on ' + disruption, { skip }, async t => {
    const h = await harness(t, (f, project) => {
      committed(f, project, { 'a.txt': 'initial a\n', 'b.txt': 'initial b\n' })
      writeFileSync(join(project, 'a.txt'), 'selected a\n'); writeFileSync(join(project, 'b.txt'), 'excluded b\n'); f.plain(project, 'add', '.')
      hookFile(project, 'pre-commit', "printf 'formatted a\\n' > a.txt; git add a.txt")
    })
    const attempt = await selectCommit(h, ['a.txt'])
    const asked = await attempt.commit()
    assert.ok(asked.hooksHash)
    const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
    const lockPath = join(h.project, '.git', 'index.lock')
    let landed = ''
    h.afterCommand(options => options.kind === 'write' && options.args.includes('commit'), () => {
      landed = git('rev-parse', 'HEAD')
      if (disruption === 'index lock') writeFileSync(lockPath, 'a different Git process owns this')
      if (disruption === 'later staging') {
        writeFileSync(join(h.project, 'a.txt'), 'external stage\n')
        git('add', 'a.txt')
      }
      if (disruption === 'new HEAD') {
        const tree = git('rev-parse', 'HEAD^{tree}')
        const next = git('commit-tree', tree, '-p', landed, '-m', 'later commit')
        git('update-ref', 'HEAD', next, landed)
      }
    })
    const result = await attempt.commit(asked.hooksHash)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.commit?.hash, landed)
    assert.ok(result.warning)
    assert.equal(git('show', ':b.txt'), 'excluded b')
    assert.equal(git('show', ':a.txt'), disruption === 'later staging' ? 'external stage' : 'selected a')
    if (disruption === 'index lock') assert.equal(readFileSync(lockPath, 'utf8'), 'a different Git process owns this')
  })
}

for (const indexKind of ['sparse', 'split'] as const) {
  shardedTest('selected commit can preserve entries in a ' + indexKind + ' index', { skip }, async t => {
    const h = await harness(t, (f, project) => {
      mkdirSync(join(project, 'in')); mkdirSync(join(project, 'out'))
      committed(f, project, { 'in/a.txt': 'initial a\n', 'in/b.txt': 'initial b\n', 'out/keep.txt': 'outside cone\n' })
      if (indexKind === 'sparse') {
        f.plain(project, 'sparse-checkout', 'init', '--cone', '--sparse-index')
        f.plain(project, 'sparse-checkout', 'set', 'in')
      } else {
        f.plain(project, 'config', 'core.splitIndex', 'true')
        f.plain(project, 'config', 'splitIndex.sharedIndexExpire', 'now')
      }
      writeFileSync(join(project, 'in', 'a.txt'), 'a selected\n'); writeFileSync(join(project, 'in', 'b.txt'), 'b excluded\n')
      f.plain(project, 'add', 'in')
    })
    const result = await (await selectCommit(h, ['in/a.txt'])).commit()
    assert.equal(result.ok, true, result.message)
    assert.equal(result.warning, undefined)
    const git = (...args: string[]) => h.fixture.plain(h.project, ...args).trim()
    assert.equal(git('show', 'HEAD:in/a.txt'), 'a selected')
    assert.equal(git('show', ':in/b.txt'), 'b excluded')
    assert.equal(git('show', 'HEAD:out/keep.txt'), 'outside cone')
    if (indexKind === 'sparse') assert.match(git('ls-files', '-t', '--sparse'), /S out\//)
  })
}

shardedTest('selected commit still reports success when cancelled during its post-commit hook', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'initial a\n', 'b.txt': 'initial b\n' })
    writeFileSync(join(project, 'a.txt'), 'selected a\n'); writeFileSync(join(project, 'b.txt'), 'excluded b\n')
    f.plain(project, 'add', '.')
    hookFile(project, 'post-commit', 'touch .git/hook-started; sleep 30')
  })
  const attempt = await selectCommit(h, ['a.txt'])
  const asked = await attempt.commit()
  assert.ok(asked.hooksHash)
  const running = attempt.commit(asked.hooksHash)
  await waitFor(() => existsSync(join(h.project, '.git', 'hook-started')), 30_000)
  const landed = h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim()
  h.service.cancel(SUBSCRIBER, PROFILE, attempt.repoId)
  const result = await running
  assert.equal(result.ok, true, result.message)
  assert.equal(result.commit?.hash, landed)
  assert.match(result.warning ?? '', /interrupted/)
  assert.equal(h.fixture.plain(h.project, 'show', ':b.txt').trim(), 'excluded b')
})

shardedTest('selected commit keeps a hidden staged gitlink out of the commit', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    f.plain(project, 'update-index', '--add', '--cacheinfo', '160000,' + '1'.repeat(40) + ',sub')
    f.plain(project, 'commit', '-qm', 'add submodule pointer')
    f.plain(project, 'update-index', '--cacheinfo', '160000,' + '2'.repeat(40) + ',sub')
    writeFileSync(join(project, 'a.txt'), 'selected\n'); f.plain(project, 'add', 'a.txt')
  })
  const result = await (await selectCommit(h, ['a.txt'])).commit()
  assert.equal(result.ok, true, result.message)
  assert.match(h.fixture.plain(h.project, 'ls-tree', 'HEAD', 'sub'), /1111111111111111111111111111111111111111/)
  assert.match(h.fixture.plain(h.project, 'ls-files', '--stage', 'sub'), /2222222222222222222222222222222222222222/)
})

// ---- fetch, pull and push ---------------------------------------------------------------------------------------------------

/** A bare remote with the project's branch pushed to it, and a clone of it that stands for a colleague. */
function withRemote(f: GitFixture, project: string): void {
  const remote = join(f.root, 'remote.git')
  mkdirSync(remote)
  f.plain(remote, 'init', '-q', '--bare')
  f.plain(project, 'remote', 'add', 'origin', remote)
  f.plain(project, 'push', '-q', '-u', 'origin', 'main')
  f.plain(f.root, 'clone', '-q', remote, 'other')
}

/** The colleague commits a file and pushes it. */
function colleaguePushes(f: GitFixture, name: string, text: string): void {
  const other = join(f.root, 'other')
  writeFileSync(join(other, name), text)
  f.plain(other, 'add', '.'); f.plain(other, 'commit', '-q', '-m', `add ${name}`); f.plain(other, 'push', '-q', 'origin', 'HEAD')
}

/** The branch, commit and upstream a person looking at the panel right now would be acting on. */
const seen = (h: Harness) => {
  const branch = h.fixture.plain(h.project, 'branch', '--show-current').trim()
  return {
    branch,
    headOid: h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(),
    upstream: branch && h.fixture.plain(h.project, 'for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`).trim() || null,
  }
}

const remoteHead = (h: Harness, branch = 'main'): string => h.fixture.plain(join(h.fixture.root, 'remote.git'), 'rev-parse', `refs/heads/${branch}`).trim()
const localHead = (h: Harness): string => h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim()

const withOrigin = (t: test.TestContext, extra?: (f: GitFixture, project: string) => void, options: Partial<GitServiceOptions> = {}) =>
  harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); withRemote(f, project); extra?.(f, project) }, options)

shardedTest('fetch brings in what the remote has, tells how far behind the branch is, and leaves the files alone', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId, status } = await open(h)
  assert.equal((await status()).summary.behind, 0)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const result = await h.service.fetch(SUBSCRIBER, PROFILE, repoId)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(result.message, 'Fetched origin.')
  assert.equal(result.status!.summary.behind, 1)
  assert.equal(existsSync(join(h.project, 'theirs.txt')), false, 'a fetch changes no file')
})

shardedTest('pull fast-forwards to the upstream and nothing else', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const result = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.match(result.message, /Fast-forwarded main/)
  assert.equal(readFileSync(join(h.project, 'theirs.txt'), 'utf8').replace(/\r/g, ''), 'x\n')
  assert.equal(result.status!.summary.behind, 0)
  const again = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  assert.deepEqual([again.ok, again.message], [true, 'Already up to date.'])
})

shardedTest('a pull that cannot fast-forward changes nothing and says so', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    writeFileSync(join(project, 'mine.txt'), 'm\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'mine')
  })
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const before = localHead(h)
  const result = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  assert.deepEqual([result.ok, result.reason], [false, 'diverged'])
  assert.match(result.message, /Nothing was changed/)
  assert.equal(localHead(h), before)
  assert.equal(existsSync(join(h.project, 'theirs.txt')), false)
})

shardedTest('pull does not run the repository\'s hooks', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-pull-hook-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withOrigin(t, (f, project) => {
    for (const name of ['post-merge', 'post-checkout', 'reference-transaction']) hookFile(project, name, `echo ${name} >> "${shellPath(marker)}"`)
  })
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const result = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(existsSync(marker), false, 'no hook ran')
})

shardedTest('push sends the branch to its upstream', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  writeFileSync(join(h.project, 'mine.txt'), 'm\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'mine')
  const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(result.message, 'Pushed main to origin/main.')
  assert.equal(remoteHead(h), localHead(h))
  assert.equal(result.status!.summary.ahead, 0)
  const again = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.deepEqual([again.ok, again.message], [true, 'Everything is already up to date.'])
})

shardedTest('a push the remote would have to overwrite is refused, even when the repository configures a forced push', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    writeFileSync(join(project, 'mine.txt'), 'm\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'mine')
    f.plain(project, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*')
  })
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const theirs = remoteHead(h)
  const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.deepEqual([result.ok, result.reason], [false, 'rejected'])
  assert.match(result.message, /never forces/)
  assert.equal(remoteHead(h), theirs, 'the remote kept its own commit')
})

shardedTest('a branch with no upstream is only published after the remote is chosen', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'feature')
    writeFileSync(join(project, 'f.txt'), 'f\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'feature work')
  })
  const { repoId } = await open(h)
  const asked = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.deepEqual([asked.ok, asked.reason, asked.remotes], [false, 'needs-upstream', ['origin']])
  assert.throws(() => h.fixture.plain(join(h.fixture.root, 'remote.git'), 'rev-parse', '--verify', 'refs/heads/feature'), 'nothing was pushed yet')
  await assert.rejects(h.service.push(SUBSCRIBER, PROFILE, repoId, 'elsewhere', seen(h)), /not a remote/)
  const done = await h.service.push(SUBSCRIBER, PROFILE, repoId, 'origin', seen(h))
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.match(done.message, /Published feature to origin/)
  assert.equal(remoteHead(h, 'feature'), localHead(h))
  assert.equal(h.fixture.plain(h.project, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/feature')
})

shardedTest('a branch that tracks a differently named branch is not pushed by the panel', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'feature', '--track', 'origin/main')
    writeFileSync(join(project, 'f.txt'), 'f\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'feature work')
  })
  const { repoId } = await open(h)
  const before = remoteHead(h)
  const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.equal(result.ok, false)
  assert.match(result.message, /differently named branch/)
  assert.equal(remoteHead(h), before)
})

shardedTest('a branch set to push to another remote than it pulls from is not pushed to its upstream', { skip }, async (t) => {
  for (const [key, label] of [['remote.pushDefault', 'remote.pushDefault'], ['branch.main.pushRemote', 'branch.main.pushRemote']] as const) {
    const h = await withOrigin(t, (f, project) => {
      f.plain(f.root, 'init', '-q', '--bare', 'fork.git')
      f.plain(project, 'remote', 'add', 'fork', join(f.root, 'fork.git'))
      f.plain(project, 'config', key, 'fork')
      writeFileSync(join(project, 'mine.txt'), 'm\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'mine')
    })
    const { repoId } = await open(h)
    const before = remoteHead(h)
    const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
    assert.equal(result.ok, false, key)
    assert.match(result.message, new RegExp(`pulls from "origin" but is set to push to "fork" \\(${label.replace(/\./g, '\\.')}\\)`))
    assert.equal(remoteHead(h), before, 'nothing reached the upstream remote')
    assert.equal(h.calls.includes('push'), false)
    // A push remote that is the upstream remote changes nothing.
    h.fixture.plain(h.project, 'config', key, 'origin')
    const same = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
    assert.equal(same.ok, true, `${same.reason}: ${same.message}`)
    await h.service.dispose(); h.fixture.cleanup()
  }
})

shardedTest('pull and push need a branch, fetch does not', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => f.plain(project, 'checkout', '-q', '--detach'))
  const { repoId } = await open(h)
  for (const operation of ['pull', 'push'] as const) {
    const result = await (operation === 'pull' ? h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h)) : h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h)))
    assert.deepEqual([result.ok, result.reason], [false, 'detached'], operation)
  }
  assert.equal((await h.service.fetch(SUBSCRIBER, PROFILE, repoId)).ok, true)
})

shardedTest('a remote that points at a network share or runs a program is never contacted', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-ext-remote-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  // Two addresses: which ones are refused is tested on checkRemoteUrl itself.
  for (const address of ['\\\\attacker.invalid\\share\\r.git', `ext::sh -c "echo x > ${shellPath(marker)}"`]) {
    h.fixture.plain(h.project, 'config', 'remote.origin.url', address)
    for (const result of [await h.service.fetch(SUBSCRIBER, PROFILE, repoId), await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h)), await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))]) {
      assert.deepEqual([result.ok, result.reason], [false, 'no-remote'], address)
      assert.match(result.message, /will not contact it/)
    }
  }
  assert.equal(h.calls.includes('fetch') || h.calls.includes('push'), false, 'no network command was started')
  assert.equal(existsSync(marker), false)
})

shardedTest('a push is refused while the repository has a pre-push hook, which the panel does not run', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-prepush-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withOrigin(t, (f, project) => hookFile(project, 'pre-push', `echo ran >> "${shellPath(marker)}"`))
  const { repoId } = await open(h)
  writeFileSync(join(h.project, 'mine.txt'), 'm\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'mine')
  const before = remoteHead(h)
  const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
  assert.deepEqual([result.ok, result.reason, result.hooks], [false, 'hooks-unsupported', ['pre-push']])
  assert.equal(remoteHead(h), before)
  assert.equal(existsSync(marker), false)
  assert.equal((await h.service.fetch(SUBSCRIBER, PROFILE, repoId)).ok, true, 'a fetch has no hook to skip')
})

/** A local web server that answers every request with `handler`, for the failures that need a real network peer. */
async function serve(t: test.TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ port: number; requests: () => number }> {
  let count = 0
  const sockets = new Set<Socket>()
  const server = createServer((request, response) => { count++; handler(request, response) })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close() })
  return { port: (server.address() as AddressInfo).port, requests: () => count }
}

shardedTest('a remote that wants credentials fails fast with the terminal hint, and no secret reaches the result or the progress', { skip }, async (t) => {
  const server = await serve(t, (_request, response) => { response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); response.end() })
  const progress: string[] = []
  const h = await withOrigin(t, (f, project) => f.plain(project, 'config', 'remote.origin.url', `http://someone:hunter2secret@127.0.0.1:${server.port}/r.git`),
    { onProgress: (_subscriber, _profile, event) => { progress.push(event.text) } })
  const { repoId } = await open(h)
  const started = Date.now()
  for (const result of [await h.service.fetch(SUBSCRIBER, PROFILE, repoId), await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h)), await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))]) {
    assert.deepEqual([result.ok, result.reason], [false, 'auth-required'])
    assert.match(result.message, /Authentication required.*terminal.*git fetch/s)
    assert.equal(`${result.message}${result.output}`.includes('hunter2secret'), false)
  }
  assert.ok(Date.now() - started < 30_000, 'it did not wait for a prompt')
  assert.equal(progress.join('').includes('hunter2secret'), false)
  assert.ok(server.requests() > 0, 'the server really was contacted')
})

shardedTest('Cancel stops a fetch that is waiting for a slow remote', { skip }, async (t) => {
  const server = await serve(t, () => { /* never answers */ })
  const h = await withOrigin(t, (f, project) => f.plain(project, 'config', 'remote.origin.url', `http://127.0.0.1:${server.port}/r.git`))
  const { repoId } = await open(h)
  const running = h.service.fetch(SUBSCRIBER, PROFILE, repoId)
  await waitFor(() => server.requests() > 0)
  const started = Date.now()
  h.service.cancel(SUBSCRIBER, PROFILE, repoId)
  const result = await running
  assert.deepEqual([result.ok, result.reason, result.message], [false, 'cancelled', 'Cancelled.'])
  assert.ok(Date.now() - started < 15_000)
})

shardedTest('network commands run with prompts off, only the supported transports, and SSH batch mode unless the user has their own SSH command', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  assert.equal((await h.service.fetch(SUBSCRIBER, PROFILE, repoId)).ok, true)
  const first = h.runs.filter(run => run.kind === 'network').at(-1)!
  assert.equal(first.environment?.sshBatchMode, true)
  assert.equal(first.environment?.extra?.GIT_ALLOW_PROTOCOL, 'http:https:ssh:git:file')
  assert.equal(first.disableHooks, true)

  h.fixture.plain(h.project, 'config', '--global', 'core.sshCommand', 'ssh -i somewhere')
  assert.equal((await h.service.fetch(SUBSCRIBER, PROFILE, repoId)).ok, true)
  assert.equal(h.runs.filter(run => run.kind === 'network').at(-1)!.environment?.sshBatchMode, false, 'GIT_SSH_COMMAND would have overridden the user\'s own')
})

// ---- what a fetch may write, and what a confirmation covers --------------------------------------------------------------------

shardedTest('a fetch whose configured refspec would overwrite a local branch is refused, and the branch is untouched', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'branch', 'backup')
    writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'local work')
    f.plain(project, 'branch', '-f', 'backup', 'HEAD')
    f.plain(project, 'config', '--add', 'remote.origin.fetch', '+refs/heads/main:refs/heads/backup')
  })
  const { repoId } = await open(h)
  const backup = h.fixture.plain(h.project, 'rev-parse', 'backup').trim()
  const fetched = await h.service.fetch(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual([fetched.ok, fetched.reason], [false, 'no-remote'])
  assert.match(fetched.message, /writes outside its remote-tracking branches/)
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'backup').trim(), backup, 'the local branch kept its commit')
  const pulled = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  assert.deepEqual([pulled.ok, pulled.reason], [false, 'no-remote'], 'the fetch inside a pull is held to the same rule')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'backup').trim(), backup)
  assert.equal(h.calls.includes('fetch'), false, 'no fetch was started')
})

shardedTest('a fetch never prunes or writes tags, whatever the repository configures, and still follows a valid single-branch setup', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    // The remote has a branch that exists locally as a remote-tracking branch; the colleague deletes it after the first fetch.
    f.plain(join(f.root, 'other'), 'push', '-q', 'origin', 'HEAD:refs/heads/obsolete')
    f.plain(project, 'fetch', '-q', 'origin')
    f.plain(join(f.root, 'other'), 'push', '-q', 'origin', '--delete', 'obsolete')
    f.plain(project, 'config', 'fetch.prune', 'true'); f.plain(project, 'config', 'fetch.pruneTags', 'true'); f.plain(project, 'config', 'remote.origin.prune', 'true')
    f.plain(project, 'config', '--unset-all', 'remote.origin.fetch')
    f.plain(project, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
  })
  const { repoId } = await open(h)
  assert.match(h.fixture.plain(h.project, 'branch', '-r'), /origin\/obsolete/)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  h.fixture.plain(join(h.fixture.root, 'other'), 'tag', 'v1'); h.fixture.plain(join(h.fixture.root, 'other'), 'push', '-q', 'origin', 'v1')
  const result = await h.service.fetch(SUBSCRIBER, PROFILE, repoId)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(result.status!.summary.behind, 1, 'the configured single-branch refspec was followed')
  assert.match(h.fixture.plain(h.project, 'branch', '-r'), /origin\/obsolete/, 'nothing was pruned')
  assert.equal(h.fixture.plain(h.project, 'tag', '--list').trim(), '', 'no tag was written')
})

shardedTest('a confirmation made for one branch does not publish another', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'safe')
    writeFileSync(join(project, 's.txt'), 's\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'safe work')
    f.plain(project, 'checkout', '-q', '-b', 'private')
    writeFileSync(join(project, 'p.txt'), 'secret\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'private work')
    f.plain(project, 'checkout', '-q', 'safe')
  })
  const { repoId } = await open(h)
  const confirmed = seen(h)
  assert.equal(confirmed.branch, 'safe')
  // After the confirmation was shown, something else switches branches.
  h.fixture.plain(h.project, 'checkout', '-q', 'private')
  await assert.rejects(h.service.push(SUBSCRIBER, PROFILE, repoId, 'origin', confirmed), GitStaleError)
  assert.throws(() => remoteHead(h, 'private'), 'the private branch was not published')
  assert.throws(() => remoteHead(h, 'safe'), 'and neither was the confirmed one: nothing was sent')
  // Back on the confirmed branch it goes through.
  h.fixture.plain(h.project, 'checkout', '-q', 'safe')
  const done = await h.service.push(SUBSCRIBER, PROFILE, repoId, 'origin', confirmed)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.equal(remoteHead(h, 'safe'), h.fixture.plain(h.project, 'rev-parse', 'safe').trim())
  assert.throws(() => remoteHead(h, 'private'))
})

shardedTest('a push or pull is for the commit that was shown: a new commit, or a missing confirmation, stops it', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    writeFileSync(join(project, 'mine.txt'), 'm\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'mine')
  })
  const { repoId } = await open(h)
  const shown = seen(h)
  const before = remoteHead(h)
  writeFileSync(join(h.project, 'later.txt'), 'l\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'committed after the click')
  await assert.rejects(h.service.push(SUBSCRIBER, PROFILE, repoId, null, shown), /branch changed/)
  await assert.rejects(h.service.pull(SUBSCRIBER, PROFILE, repoId, shown), /branch changed/)
  assert.equal(remoteHead(h), before, 'nothing was sent')
  await assert.rejects(h.service.push(SUBSCRIBER, PROFILE, repoId, null, null as never), /branch changed/)
  assert.equal((await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))).ok, true)
})

// ---- the binding holds for the whole operation, not only at the start ------------------------------------------------------------

shardedTest('a pull does not merge into another branch when the branch is switched while its fetch runs', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'private')
    writeFileSync(join(project, 'p.txt'), 'p\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'private work')
    f.plain(project, 'push', '-q', '-u', 'origin', 'private')
    f.plain(project, 'checkout', '-q', 'main')
    const other = join(f.root, 'other')
    f.plain(other, 'fetch', '-q', 'origin')
    f.plain(other, 'checkout', '-q', 'private')
    writeFileSync(join(other, 'q.txt'), 'q\n'); f.plain(other, 'add', '.'); f.plain(other, 'commit', '-q', '-m', 'more private work'); f.plain(other, 'push', '-q', 'origin', 'private')
    f.plain(other, 'checkout', '-q', 'main')
  })
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const confirmed = seen(h)
  const privateBefore = h.fixture.plain(h.project, 'rev-parse', 'private').trim()
  // While the fetch is finishing, another tool switches branches.
  h.afterCommand(options => options.args[0] === 'fetch', () => h.fixture.plain(h.project, 'checkout', '-q', 'private'))
  await assert.rejects(h.service.pull(SUBSCRIBER, PROFILE, repoId, confirmed), /branch changed while the pull was running/)
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'private').trim(), privateBefore, 'the branch that became current was not advanced')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'main').trim(), confirmed.headOid, 'and the confirmed one was not touched either')
  assert.equal(existsSync(join(h.project, 'q.txt')), false)
})

shardedTest('a commit made while a pull fetches also stops the merge, and the merge names the confirmed upstream', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  colleaguePushes(h.fixture, 'theirs.txt', 'x\n')
  const confirmed = seen(h)
  h.afterCommand(options => options.args[0] === 'fetch', () => {
    writeFileSync(join(h.project, 'late.txt'), 'l\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'committed during the fetch')
  })
  await assert.rejects(h.service.pull(SUBSCRIBER, PROFILE, repoId, confirmed), GitStaleError)
  assert.equal(h.runs.some(run => run.args[0] === 'merge'), false, 'no merge was started')
  // A normal pull merges the full remote-tracking ref, never `@{upstream}`.
  const fresh = await h.service.pull(SUBSCRIBER, PROFILE, repoId, seen(h))
  const merge = h.runs.find(run => run.args[0] === 'merge')
  assert.ok(merge, fresh.message)
  assert.equal(merge.args.at(-1), 'refs/remotes/origin/main')
  assert.equal(merge.args.includes('@{upstream}'), false)
})

shardedTest('a push refuses a different remote selected between status and the config read', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(f.root, 'init', '-q', '--bare', 'fork.git')
    f.plain(project, 'remote', 'add', 'fork', join(f.root, 'fork.git'))
    f.plain(project, 'commit', '-q', '--allow-empty', '-m', 'local')
  })
  const { repoId } = await open(h)
  const confirmed = seen(h)
  h.afterCommand(options => options.args[0] === 'remote', () => h.fixture.plain(h.project, 'config', 'branch.main.remote', 'fork'))
  await assert.rejects(h.service.push(SUBSCRIBER, PROFILE, repoId, null, confirmed), /upstream destination changed/)
  assert.equal(h.calls.includes('push'), false)
})

shardedTest('a pull refuses a changed remote even when its tracking ref is already fetched', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    const fork = join(f.root, 'fork')
    f.plain(f.root, 'clone', '-q', project, fork)
    writeFileSync(join(fork, 'a.txt'), 'fork work\n')
    f.plain(fork, 'commit', '-qam', 'fork work')
    f.plain(project, 'remote', 'add', 'fork', fork)
    f.plain(project, 'fetch', '-q', 'fork')
  })
  const { repoId } = await open(h)
  const confirmed = seen(h)
  assert.notEqual(h.fixture.plain(h.project, 'rev-parse', 'refs/remotes/fork/main').trim(), confirmed.headOid)
  h.afterCommand(options => options.args[0] === 'remote', () => h.fixture.plain(h.project, 'config', 'branch.main.remote', 'fork'))
  await assert.rejects(h.service.pull(SUBSCRIBER, PROFILE, repoId, confirmed), /upstream destination changed/)
  assert.equal(h.calls.includes('fetch') || h.calls.includes('merge'), false)
  assert.equal(localHead(h), confirmed.headOid)
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8'), 'one\n')
})

shardedTest('a push accepts disambiguated and custom tracking names', { skip }, async (t) => {
  for (const collision of ['tag', 'refspec']) {
    const h = await withOrigin(t, (f, project) => {
      if (collision === 'refspec') {
        f.plain(project, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/heads/*')
        f.plain(project, 'fetch', '-q', 'origin')
      } else f.plain(project, collision, 'origin/main')
      f.plain(project, 'commit', '-q', '--allow-empty', '-m', 'local')
    })
    const { repoId } = await open(h)
    const confirmed = seen(h)
    assert.equal(confirmed.upstream, collision === 'refspec' ? 'origin/heads/main' : 'remotes/origin/main')
    const pushed = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, confirmed)
    assert.ok(pushed.ok, pushed.message)
    assert.equal(remoteHead(h), confirmed.headOid)
  }
})

shardedTest('a push sends the commit that was confirmed, not one added to the branch afterwards', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    writeFileSync(join(project, 'mine.txt'), 'm\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'confirmed')
  })
  const { repoId } = await open(h)
  const confirmed = seen(h)
  // After the checks and before git starts, a new commit lands on the branch.
  h.afterCommand(options => options.args.includes('core.sshcommand'), () => {
    writeFileSync(join(h.project, 'secret.txt'), 'not confirmed\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'added after the click')
  })
  const result = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, confirmed)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(remoteHead(h), confirmed.headOid, 'the remote has the confirmed commit')
  assert.notEqual(localHead(h), confirmed.headOid, 'the later commit exists only locally')
  assert.equal(result.status!.summary.ahead, 1, 'and is still waiting to be pushed')
  assert.throws(() => h.fixture.plain(join(h.fixture.root, 'remote.git'), 'cat-file', '-e', localHead(h)), 'the unconfirmed commit never reached the remote')
})

shardedTest('publishing sends the confirmed commit and then makes the branch follow it', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'feature')
    writeFileSync(join(project, 'f.txt'), 'f\n'); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', 'feature work')
  })
  const { repoId } = await open(h)
  const confirmed = seen(h)
  h.afterCommand(options => options.args.includes('core.sshcommand'), () => {
    writeFileSync(join(h.project, 'later.txt'), 'l\n'); h.fixture.plain(h.project, 'add', '.'); h.fixture.plain(h.project, 'commit', '-q', '-m', 'later')
  })
  const done = await h.service.push(SUBSCRIBER, PROFILE, repoId, 'origin', confirmed)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.equal(remoteHead(h, 'feature'), confirmed.headOid)
  assert.equal(h.fixture.plain(h.project, 'config', 'branch.feature.remote').trim(), 'origin')
  assert.equal(h.fixture.plain(h.project, 'config', 'branch.feature.merge').trim(), 'refs/heads/feature')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/feature')
  assert.equal(done.status!.summary.ahead, 1, 'the later commit is the one still to push')
})

// ---- branches ------------------------------------------------------------------------------------------------------------------

/** The current branch (null while detached) and its commit, as the panel would send them. */
const headOf = (h: Harness): { branch: string | null; headOid: string } => ({
  branch: h.fixture.plain(h.project, 'branch', '--show-current').trim() || null,
  headOid: h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(),
})
const currentBranch = (h: Harness): string => h.fixture.plain(h.project, 'branch', '--show-current').trim()
const commitFile = (f: GitFixture, project: string, name: string, text: string): void => {
  writeFileSync(join(project, name), text); f.plain(project, 'add', '.'); f.plain(project, 'commit', '-q', '-m', `add ${name}`)
}

/** A project with branches `main` and `feature` (one commit ahead of main), on main. */
const withFeature = (t: test.TestContext, extra: Partial<GitServiceOptions> = {}, setup?: (f: GitFixture, project: string) => void) =>
  harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    f.plain(project, 'checkout', '-q', '-b', 'feature'); commitFile(f, project, 'feature.txt', 'f\n')
    f.plain(project, 'checkout', '-q', 'main')
    setup?.(f, project)
  }, { sessionActivity: () => ({ busy: false, detail: '' }), confirm: async () => true, ...extra })

shardedTest('the branch list shows the current branch, upstream distance and last commit, newest first', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'topic'); commitFile(f, project, 't.txt', 't\n')
    f.plain(project, 'checkout', '-q', 'main'); commitFile(f, project, 'm.txt', 'm\n')   // main is now one ahead of origin/main and the newest
  })
  const { repoId } = await open(h)
  const branches = await h.service.getBranches(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual(branches.map(branch => branch.name), ['main', 'topic'])
  const [main, topic] = branches
  assert.deepEqual([main!.current, main!.upstream, main!.ahead, main!.behind, main!.subject], [true, 'origin/main', 1, 0, 'add m.txt'])
  assert.deepEqual([topic!.current, topic!.upstream, topic!.ahead, topic!.behind, topic!.upstreamGone], [false, null, null, null, false])
  assert.equal(main!.oid, localHead(h))
  assert.ok(typeof main!.committedAt === 'number')
})

shardedTest('creating a branch makes it at the current commit, switches to it, and leaves the files alone', { skip }, async (t) => {
  const h = await withFeature(t, {}, (f, project) => writeFileSync(join(project, 'a.txt'), 'edited\n'))
  const { repoId } = await open(h)
  const expected = headOf(h)
  const result = await h.service.createBranch(SUBSCRIBER, PROFILE, repoId, 'work/new-idea', expected)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(result.message, 'Created and switched to work/new-idea.')
  assert.equal(currentBranch(h), 'work/new-idea')
  assert.equal(localHead(h), expected.headOid)
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8').replace(/\r/g, ''), 'edited\n', 'the uncommitted edit is untouched')
  assert.throws(() => h.fixture.plain(h.project, 'config', '--get', 'branch.work/new-idea.remote'), 'it follows nothing')
  assert.equal(result.status!.summary.branch, 'work/new-idea')
})

shardedTest('a branch name that Git or the panel would not accept creates nothing', { skip }, async (t) => {
  const h = await withFeature(t)
  const { repoId } = await open(h)
  const before = h.fixture.plain(h.project, 'branch', '--list').trim()
  const head = headOf(h)
  // git-branch.test.ts covers each kind of name the panel refuses. Only Git refuses `.hidden`.
  for (const [name, reason] of [['has space', /cannot contain spaces/], ['.hidden', /^That is not a valid branch name\.$/], ['feature', /already exists/]] as const) {
    const result = await h.service.createBranch(SUBSCRIBER, PROFILE, repoId, name, head)
    assert.deepEqual([result.ok, result.reason], [false, 'failed'], name)
    assert.match(result.message ?? '', reason, name)
  }
  assert.ok(h.runs.some(run => run.args.includes('check-ref-format') && run.args.some(arg => arg.endsWith('.hidden'))), 'Git itself was asked')
  assert.equal(h.fixture.plain(h.project, 'branch', '--list').trim(), before, 'no branch appeared')
  assert.equal(currentBranch(h), 'main')
})

shardedTest('a branch change is for the branch and commit that were on screen, and a stale one never opens a confirmation', { skip }, async (t) => {
  let asked = 0
  const h = await withFeature(t, { confirm: async () => { asked++; return true } })
  const { repoId } = await open(h)
  const shown = headOf(h)
  commitFile(h.fixture, h.project, 'later.txt', 'l\n')
  await assert.rejects(h.service.createBranch(SUBSCRIBER, PROFILE, repoId, 'x', shown), GitStaleError)
  await assert.rejects(h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', shown), GitStaleError)
  h.fixture.plain(h.project, 'checkout', '-q', 'feature')
  await assert.rejects(h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'main', shown), GitStaleError)
  assert.equal(currentBranch(h), 'feature', 'nothing moved')
  assert.equal(asked, 0, 'the person was not asked to confirm something that could not happen')
})

shardedTest('switching asks first, then moves the files to the other branch', { skip }, async (t) => {
  const asked: Array<{ title: string; detail: string; confirmLabel: string }> = []
  const h = await withFeature(t, { confirm: async (_profile, request) => { asked.push(request); return true } }, (_f, project) => writeFileSync(join(project, 'notes.txt'), 'mine\n'))
  const { repoId } = await open(h)
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(result.message, 'Switched to feature.')
  assert.equal(currentBranch(h), 'feature')
  assert.equal(existsSync(join(h.project, 'feature.txt')), true, 'the other branch\'s files are there')
  assert.equal(existsSync(join(h.project, 'notes.txt')), true, 'an untracked file is carried along')
  assert.equal(asked.length, 1)
  assert.equal(asked[0]!.title, 'Switch to "feature"?')
  assert.match(asked[0]!.detail, /"main" to "feature"/)
  assert.match(asked[0]!.detail, /1 uncommitted change stay/)
  assert.equal(asked[0]!.confirmLabel, 'Switch branch')
})

shardedTest('declining the confirmation, or having no way to ask, switches nothing', { skip }, async (t) => {
  let answer = false
  const h = await withFeature(t, { confirm: async () => answer })
  const { repoId } = await open(h)
  const declined = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.deepEqual([declined.ok, declined.reason, declined.message], [false, 'cancelled', 'Not switched.'])
  assert.equal(currentBranch(h), 'main')
  answer = true
  assert.equal((await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))).ok, true)

  const unasked = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); f.plain(project, 'branch', 'other') }, { sessionActivity: () => ({ busy: false, detail: '' }) })
  const second = await open(unasked)
  const refused = await unasked.service.switchBranch(SUBSCRIBER, PROFILE, second.repoId, 'other', headOf(unasked))
  assert.deepEqual([refused.ok, refused.reason], [false, 'failed'])
  assert.match(refused.message, /needs a confirmation window/)
  assert.equal(currentBranch(unasked), 'main')
})

shardedTest('a switch is refused while a Copilot session is working in the project, and the person is not even asked', { skip }, async (t) => {
  let asked = 0
  const h = await withFeature(t, { sessionActivity: () => ({ busy: true, detail: '"Main session" is working' }), confirm: async () => { asked++; return true } })
  const { repoId } = await open(h)
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.deepEqual([result.ok, result.reason], [false, 'agent-working'])
  assert.match(result.message, /"Main session" is working\. Switching branches rewrites files under it/)
  assert.equal(asked, 0)
  assert.equal(currentBranch(h), 'main')
  // Creating a branch changes no file, so it is not held up.
  assert.equal((await h.service.createBranch(SUBSCRIBER, PROFILE, repoId, 'idea', headOf(h))).ok, true)
})

shardedTest('a session that starts working while the confirmation is open stops the switch', { skip }, async (t) => {
  let busy = false
  const h = await withFeature(t, { sessionActivity: () => busy ? { busy: true, detail: '"Main session" is working' } : { busy: false, detail: '' }, confirm: async () => { busy = true; return true } })
  const { repoId } = await open(h)
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.deepEqual([result.ok, result.reason], [false, 'agent-working'])
  assert.equal(currentBranch(h), 'main')
})

shardedTest('a branch switched elsewhere while the confirmation is open is not switched again', { skip }, async (t) => {
  let h!: Harness
  h = await withFeature(t, { confirm: async () => { h.fixture.plain(h.project, 'checkout', '-q', 'feature'); return true } }, (f, project) => f.plain(project, 'branch', 'third'))
  const { repoId } = await open(h)
  await assert.rejects(h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'third', headOf(h)), /branch changed while you were deciding/)
  assert.equal(currentBranch(h), 'feature', 'it stayed where the other tool put it')
})

shardedTest('uncommitted changes that would be overwritten stop the switch, and nothing is lost', { skip }, async (t) => {
  const h = await withFeature(t, {}, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my unsaved work\n'))
  // `feature` changes a.txt too.
  h.fixture.plain(h.project, 'stash', '-q'); h.fixture.plain(h.project, 'checkout', '-q', 'feature')
  writeFileSync(join(h.project, 'a.txt'), 'feature version\n'); h.fixture.plain(h.project, 'commit', '-q', '-am', 'feature edits a.txt'); h.fixture.plain(h.project, 'checkout', '-q', 'main')
  h.fixture.plain(h.project, 'stash', 'pop', '-q')
  const { repoId } = await open(h)
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.deepEqual([result.ok, result.reason], [false, 'local-changes'])
  assert.match(result.message, /would be overwritten.*Nothing was changed/)
  assert.equal(currentBranch(h), 'main')
  assert.equal(readFileSync(join(h.project, 'a.txt'), 'utf8').replace(/\r/g, ''), 'my unsaved work\n', 'the edit is intact')
  assert.ok(h.runs.every(run => !run.args.some(arg => ['--force', '-f', '--merge', '-m', '--discard-changes'].includes(arg))), 'never forced')
})

shardedTest('the target must be a local branch that exists and is not the current one', { skip }, async (t) => {
  const h = await withFeature(t)
  const { repoId } = await open(h)
  for (const [name, pattern] of [['nope', /no local branch "nope"/], ['main', /already on "main"/], ['origin/main', /no local branch/], ['refs/heads/feature', /no local branch/]] as const) {
    const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, name, headOf(h))
    assert.equal(result.ok, false, name)
    assert.match(result.message, pattern, name)
  }
  assert.equal(h.runs.some(run => run.args[0] === 'switch'), false, 'no switch was started')
})

shardedTest('a switch runs no repository hook, and works from a detached HEAD', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-switch-hook-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withFeature(t, {}, (f, project) => {
    f.plain(project, 'checkout', '-q', '--detach')
    hookFile(project, 'post-checkout', `echo ran >> "${shellPath(marker)}"`)   // after the setup's own checkout
  })
  const { repoId } = await open(h)
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(currentBranch(h), 'feature')
  assert.equal(existsSync(marker), false, 'post-checkout did not run')
})

shardedTest('before the first commit there is no branch to create or leave', { skip }, async (t) => {
  const h = await harness(t, (f, project) => { f.plain(project, 'init', '-q') }, { sessionActivity: () => ({ busy: false, detail: '' }), confirm: async () => true })
  const { repoId } = await open(h)
  const result = await h.service.createBranch(SUBSCRIBER, PROFILE, repoId, 'x', { branch: 'main', headOid: 'a'.repeat(40) })
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /no commits yet/)
})

shardedTest('a branch that shares its name with a tag is listed by its real name and can be switched to', { skip }, async (t) => {
  const h = await withFeature(t, {}, (f, project) => { f.plain(project, 'tag', 'feature', 'main'); f.plain(project, 'tag', 'main', 'feature') })
  const { repoId } = await open(h)
  const branches = await h.service.getBranches(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual(branches.map(branch => branch.name).sort(), ['feature', 'main'], 'the names are the real branch names, not heads/feature')
  const result = await h.service.switchBranch(SUBSCRIBER, PROFILE, repoId, 'feature', headOf(h))
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(currentBranch(h), 'feature')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim(), h.fixture.plain(h.project, 'rev-parse', 'refs/heads/feature').trim(), 'it is the branch, not the tag, that was checked out')
  const created = await h.service.createBranch(SUBSCRIBER, PROFILE, repoId, 'idea', headOf(h))
  assert.equal(created.ok, true, created.message)
  assert.equal((await h.service.getBranches(SUBSCRIBER, PROFILE, repoId)).find(branch => branch.current)?.name, 'idea')
})

// ---- discard ----------------------------------------------------------------------------------------------------------------------

interface DiscardKit {
  asked: Array<{ title: string; detail: string; confirmLabel: string; danger?: boolean }>
  trashed: string[]
  snapshots: string
  bin: string
  options: Partial<GitServiceOptions>
}

/** Options for a discard: copies go to a temp folder, "trash" moves to another one, and the confirmation says yes unless told otherwise. */
function discardKit(t: test.TestContext, answer: () => Promise<boolean> | boolean = () => true, extra: Partial<GitServiceOptions> = {}): DiscardKit {
  const base = mkdtempSync(join(tmpdir(), 'git-discard-kit-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const kit: DiscardKit = { asked: [], trashed: [], snapshots: join(base, 'snapshots'), bin: join(base, 'bin'), options: {} }
  mkdirSync(kit.snapshots); mkdirSync(kit.bin)
  kit.options = {
    sessionActivity: () => ({ busy: false, detail: '' }),
    confirm: async (_profile, request) => { kit.asked.push(request); return answer() },
    snapshotDirectory: kit.snapshots,
    trash: async (absolute) => { kit.trashed.push(absolute); renameSync(absolute, join(kit.bin, `${kit.trashed.length}-${basename(absolute)}`)) },
    now: () => new Date('2026-10-09T12:00:00.000Z'),
    ...extra,
  }
  return kit
}

const withChanges = (t: test.TestContext, kit: DiscardKit, setup: (f: GitFixture, project: string) => void) =>
  harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n', 'b.txt': 'bee\n', 'c.txt': 'sea\n' }); setup(f, project) }, kit.options)

const text = (path: string): string => readFileSync(path, 'utf8').replace(/\r/g, '')
const savedCopies = (kit: DiscardKit): string[] => readdirSync(kit.snapshots)

shardedTest('discarding a tracked file puts back its last version, after saving a copy of what was on disk', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (_f, project) => { writeFileSync(join(project, 'a.txt'), 'my edit\n'); writeFileSync(join(project, 'b.txt'), 'other edit\n') })
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(text(join(h.project, 'a.txt')), 'one\n', 'back to the committed version')
  assert.equal(text(join(h.project, 'b.txt')), 'other edit\n', 'another changed file was not touched')
  assert.deepEqual(result.status!.unstaged.map(entry => entry.path), ['b.txt'])
  const [copy] = savedCopies(kit)
  assert.match(copy!, /^2026-10-09T12-00-00-000Z-/)
  assert.equal(text(join(kit.snapshots, copy!, 'files', 'a.txt')), 'my edit\n', 'the copy holds the discarded work')
  assert.match(result.message, /Discarded 1 change\. A copy of the changed file is saved in .*2026-10-09T12-00-00-000Z/)
  assert.equal(kit.asked.length, 1)
  assert.equal(kit.asked[0]!.title, 'Discard 1 change?')
  assert.equal(kit.asked[0]!.danger, true)
  assert.match(kit.asked[0]!.detail, /a\.txt/)
  assert.doesNotMatch(kit.asked[0]!.detail, /b\.txt/)
})

shardedTest('only the working-tree edit is discarded: what is staged stays staged', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (f, project) => {
    writeFileSync(join(project, 'a.txt'), 'staged version\n'); f.plain(project, 'add', 'a.txt')
    writeFileSync(join(project, 'a.txt'), 'staged version\nthen more\n')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const entry = current.unstaged.find(item => item.path === 'a.txt')!
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [entry.id], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(text(join(h.project, 'a.txt')), 'staged version\n', 'back to the staged version, not the committed one')
  assert.deepEqual(result.status!.staged.map(item => item.path), ['a.txt'], 'still staged')
  assert.deepEqual(result.status!.unstaged, [])
})

shardedTest('a file deleted in the working tree comes back, with nothing to copy', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (_f, project) => rmSync(join(project, 'c.txt')))
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'c.txt')], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(text(join(h.project, 'c.txt')), 'sea\n')
  assert.doesNotMatch(result.message, /copy/i)
})

shardedTest('untracked files and folders go to the Recycle Bin, not away for good', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (_f, project) => {
    writeFileSync(join(project, 'scratch.txt'), 'x\n'); mkdirSync(join(project, 'build', 'deep'), { recursive: true }); writeFileSync(join(project, 'build', 'deep', 'out.js'), 'o\n')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const ids = current.untracked.map(item => item.id)
  assert.equal(ids.length, 2)
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, ids, current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(existsSync(join(h.project, 'scratch.txt')), false)
  assert.equal(existsSync(join(h.project, 'build')), false)
  assert.deepEqual(kit.trashed.map(path => basename(path)).sort(), ['build', 'scratch.txt'])
  assert.equal(readdirSync(kit.bin).length, 2, 'both are in the bin')
  assert.deepEqual(savedCopies(kit), [], 'untracked items need no copy')
  assert.match(kit.asked[0]!.detail, /scratch\.txt {2}\(untracked\)/)
  assert.match(kit.asked[0]!.detail, new RegExp(`moved to the ${TRASH_NAME}`))
})

shardedTest('a folder that holds a git repository is not offered for deletion, and nothing else in the request happens either', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (_f, project) => {
    writeFileSync(join(project, 'a.txt'), 'my edit\n')
    mkdirSync(join(project, 'vendored', '.git'), { recursive: true }); writeFileSync(join(project, 'vendored', '.git', 'HEAD'), 'ref: refs/heads/main\n'); writeFileSync(join(project, 'vendored', 'f.txt'), 'f\n')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const ids = [idOf(current, 'a.txt'), ...current.untracked.map(item => item.id)]
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, ids, current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /contains a git repository.*Nothing was discarded/)
  assert.equal(kit.asked.length, 0, 'the person is not asked about something that cannot be done')
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n', 'the tracked edit was kept as well')
  assert.equal(existsSync(join(h.project, 'vendored', '.git', 'HEAD')), true)
  assert.deepEqual(kit.trashed, [])
})

shardedTest('declining the confirmation discards nothing and saves nothing', { skip }, async (t) => {
  const kit = discardKit(t, () => false)
  const h = await withChanges(t, kit, (_f, project) => { writeFileSync(join(project, 'a.txt'), 'my edit\n'); writeFileSync(join(project, 'new.txt'), 'n\n') })
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt'), idOf(current, 'new.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason, result.message], [false, 'cancelled', 'Nothing was discarded.'])
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n')
  assert.equal(existsSync(join(h.project, 'new.txt')), true)
  assert.deepEqual(savedCopies(kit), [])
})

shardedTest('without a confirmation window, a place for copies or a Recycle Bin, nothing is discarded', { skip }, async (t) => {
  for (const [name, remove] of [['confirm', 'confirm'], ['snapshotDirectory', 'snapshotDirectory'], ['trash', 'trash']] as const) {
    const kit = discardKit(t)
    const options = { ...kit.options }
    delete options[remove]
    const h = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); writeFileSync(join(project, 'a.txt'), 'my edit\n'); writeFileSync(join(project, 'new.txt'), 'n\n') }, options)
    const { repoId, status } = await open(h)
    const current = await status()
    const ids = remove === 'trash' ? [idOf(current, 'new.txt')] : remove === 'snapshotDirectory' ? [idOf(current, 'a.txt')] : [idOf(current, 'a.txt')]
    const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, ids, current.generation)
    assert.deepEqual([result.ok, result.reason], [false, 'failed'], name)
    assert.equal(text(join(h.project, 'a.txt')), 'my edit\n', name)
    assert.equal(existsSync(join(h.project, 'new.txt')), true, name)
  }
})

shardedTest('a discard is refused while a Copilot session is working, and the person is not even asked', { skip }, async (t) => {
  const kit = discardKit(t, () => true, { sessionActivity: () => ({ busy: true, detail: '"Main session" is working' }) })
  const h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'agent-working'])
  assert.match(result.message, /"Main session" is working\. Discarding changes files under it/)
  assert.equal(kit.asked.length, 0)
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n')
})

shardedTest('a session that starts working while the confirmation is open stops the discard', { skip }, async (t) => {
  let busy = false
  const kit = discardKit(t, () => { busy = true; return true }, { sessionActivity: () => busy ? { busy: true, detail: '"Main session" is working' } : { busy: false, detail: '' } })
  const h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'agent-working'])
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n')
  assert.deepEqual(savedCopies(kit), [])
})

shardedTest('a discard is for the file list that was on screen, and only for files that can be discarded', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await withChanges(t, kit, (f, project) => {
    writeFileSync(join(project, 'a.txt'), 'my edit\n')
    writeFileSync(join(project, 'b.txt'), 'staged only\n'); f.plain(project, 'add', 'b.txt')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  await assert.rejects(h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation + 1), GitStaleError)
  await assert.rejects(h.service.discard(SUBSCRIBER, PROFILE, repoId, ['e999-0'], current.generation), GitStaleError)
  await assert.rejects(h.service.discard(SUBSCRIBER, PROFILE, repoId, [], current.generation), /between 1 and 500/)
  const stagedOnly = current.staged.find(item => item.path === 'b.txt')!
  await assert.rejects(h.service.discard(SUBSCRIBER, PROFILE, repoId, [stagedOnly.id], current.generation), /nothing to discard in that selection/)
  assert.equal(kit.asked.length, 0)
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n')
})

shardedTest('the list changing while the confirmation is open stops the discard', { skip }, async (t) => {
  let h!: Harness
  const kit = discardKit(t, () => { writeFileSync(join(h.project, 'late.txt'), 'late\n'); return true })
  h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  await assert.rejects(h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation), /changed while you were deciding/)
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n')
  assert.deepEqual(savedCopies(kit), [])
})

shardedTest('the saved copy is of what is on disk when the discard runs, so work added while the window was open is kept too', { skip }, async (t) => {
  let h!: Harness
  const kit = discardKit(t, () => { appendFileSync(join(h.project, 'a.txt'), 'added while the window was open\n'); return true })
  h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  const [copy] = savedCopies(kit)
  assert.equal(text(join(kit.snapshots, copy!, 'files', 'a.txt')), 'my edit\nadded while the window was open\n')
  assert.equal(text(join(h.project, 'a.txt')), 'one\n')
})

shardedTest('a file too big to copy stops the discard before anything is touched', { skip }, async (t) => {
  const kit = discardKit(t, () => true, { maxSnapshotFileBytes: 10 })
  const h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'much more than ten bytes of edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /too large to save a copy of.*Nothing was discarded/)
  assert.equal(kit.asked.length, 0)
  assert.equal(text(join(h.project, 'a.txt')), 'much more than ten bytes of edit\n')
})

shardedTest('if one untracked item cannot be moved, the rest still are, the tracked restore stands, and the message says what failed', { skip }, async (t) => {
  let count = 0
  const kit = discardKit(t, () => true, {})
  const trash = kit.options.trash!
  kit.options.trash = async absolute => { if (++count === 1) throw new Error('The file is in use by another process'); await trash(absolute) }
  const h = await withChanges(t, kit, (_f, project) => { writeFileSync(join(project, 'a.txt'), 'my edit\n'); writeFileSync(join(project, 'x1.txt'), '1'); writeFileSync(join(project, 'x2.txt'), '2') })
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt'), ...current.untracked.map(item => item.id)], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, new RegExp(`1 of 2 untracked items was not moved to the ${TRASH_NAME}: .*in use by another process`))
  assert.match(result.message, /A copy of the changed file is saved in/)
  assert.equal(text(join(h.project, 'a.txt')), 'one\n', 'the tracked file was restored')
  assert.equal(readdirSync(kit.bin).length, 1, 'the other item is in the bin')
})

shardedTest('a long list is shown in part, and discarding many files at once works', { skip }, async (t) => {
  const kit = discardKit(t)
  const h = await harness(t, (f, project) => {
    committed(f, project, Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`f${String(index).padStart(2, '0')}.txt`, 'orig\n'])))
    for (let index = 0; index < 15; index++) writeFileSync(join(project, `f${String(index).padStart(2, '0')}.txt`), 'edited\n')
  }, kit.options)
  const { repoId, status } = await open(h)
  const current = await status()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, current.unstaged.map(item => item.id), current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.match(result.message, /Discarded 15 changes\. Copies of the 15 changed files are saved in/)
  assert.match(kit.asked[0]!.detail, /…and 3 more/)
  assert.equal(result.status!.unstaged.length, 0)
  for (let index = 0; index < 15; index++) assert.equal(text(join(h.project, `f${String(index).padStart(2, '0')}.txt`)), 'orig\n')
})

// ---- the discard holds across the whole operation (review of phase 4b) ------------------------------------------------------------

shardedTest('a tracked path that runs through a junction out of the repository is refused, and the outside file is untouched', { skip }, async (t) => {
  const kit = discardKit(t)
  const outside = mkdtempSync(join(tmpdir(), 'git-discard-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  writeFileSync(join(outside, 'a.txt'), 'outside file, deliberately a different length from the repository version\n')
  const h = await harness(t, (f, project) => {
    mkdirSync(join(project, 'parent'))
    committed(f, project, { 'parent/a.txt': 'repo version\n', 'other.txt': 'o\n' })
    rmSync(join(project, 'parent'), { recursive: true, force: true })
    symlinkSync(outside, join(project, 'parent'), 'junction')
  }, kit.options)
  const { repoId, status } = await open(h)
  const current = await status()
  const entry = [...current.unstaged, ...current.untracked].find(item => item.path.startsWith('parent'))
  assert.ok(entry, `the panel lists something under parent: ${JSON.stringify([...current.unstaged, ...current.untracked].map(item => item.path))}`)
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [entry.id], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /link|outside the repository|not safe/i)
  assert.equal(kit.asked.length, 0, 'the person is not asked about something unsafe')
  assert.equal(text(join(outside, 'a.txt')), 'outside file, deliberately a different length from the repository version\n', 'the file the junction points at was not overwritten')
  assert.deepEqual(savedCopies(kit), [])
})

shardedTest('work added while the restore waits for the index lock is saved too, not overwritten by an older copy', { skip }, async (t) => {
  const kit = discardKit(t)
  let h!: Harness
  h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'first edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  // The first restore fails on the lock; before the next attempt the file gets new work, and the lock goes.
  h.afterCommand(options => options.args[0] === 'restore', () => { writeFileSync(join(h.project, 'a.txt'), 'first edit\nand new work done during the wait\n'); rmSync(lock, { force: true }) })
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(text(join(h.project, 'a.txt')), 'one\n')
  const copies = savedCopies(kit).map(name => text(join(kit.snapshots, name, 'files', 'a.txt')))
  assert.ok(copies.includes('first edit\nand new work done during the wait\n'), `a copy holds the new work: ${JSON.stringify(copies)}`)
  assert.match(result.message, /saved in/)
})

shardedTest('a session that starts working while the restore waits for the index lock stops it', { skip }, async (t) => {
  let busy = false
  const kit = discardKit(t, () => true, { sessionActivity: () => busy ? { busy: true, detail: '"Main session" is working' } : { busy: false, detail: '' } })
  let h!: Harness
  h = await withChanges(t, kit, (_f, project) => writeFileSync(join(project, 'a.txt'), 'my edit\n'))
  const { repoId, status } = await open(h)
  const current = await status()
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.afterCommand(options => options.args[0] === 'restore', () => { busy = true; rmSync(lock, { force: true }) })
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'agent-working'])
  assert.equal(text(join(h.project, 'a.txt')), 'my edit\n', 'the file was not restored while the session worked')
})

shardedTest('an untracked item that is swapped for a link after the checks is not moved', { skip }, async (t) => {
  const kit = discardKit(t)
  const outside = mkdtempSync(join(tmpdir(), 'git-discard-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  writeFileSync(join(outside, 'precious.txt'), 'precious\n')
  let h!: Harness
  h = await withChanges(t, kit, (_f, project) => { writeFileSync(join(project, 'a.txt'), 'my edit\n'); mkdirSync(join(project, 'scratch')); writeFileSync(join(project, 'scratch', 'x.txt'), 'x\n') })
  const { repoId, status } = await open(h)
  const current = await status()
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  // While the tracked restore waits on the lock, the untracked folder is replaced by a junction to a folder outside.
  h.afterCommand(options => options.args[0] === 'restore', () => { rmSync(join(h.project, 'scratch'), { recursive: true, force: true }); symlinkSync(outside, join(h.project, 'scratch'), 'junction'); rmSync(lock, { force: true }) })
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'a.txt'), ...current.untracked.map(item => item.id)], current.generation)
  assert.equal(result.ok, false)
  assert.match(result.message, /is a link/)
  assert.deepEqual(kit.trashed, [], 'the junction was not sent to the bin')
  assert.equal(existsSync(join(outside, 'precious.txt')), true, 'nothing outside was touched')
})

shardedTest('a file named __proto__ is tracked like any other while the restore waits for the index lock', { skip }, async (t) => {
  const kit = discardKit(t)
  let h!: Harness
  h = await harness(t, (f, project) => {
    committed(f, project, { ['__proto__']: 'committed\n', 'constructor': 'c\n', 'a.txt': 'one\n' })
    writeFileSync(join(project, '__proto__'), 'first edit\n'); writeFileSync(join(project, 'constructor'), 'edit\n')
  }, kit.options)
  const { repoId, status } = await open(h)
  const current = await status()
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.afterCommand(options => options.args[0] === 'restore', () => {
    // Only __proto__ changes: nothing else may be what makes the copy get renewed.
    writeFileSync(join(h.project, '__proto__'), 'first edit\nand new work done during the wait\n')
    rmSync(lock, { force: true })
  })
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, '__proto__'), idOf(current, 'constructor')], current.generation)
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(text(join(h.project, '__proto__')), 'committed\n')
  const copies = savedCopies(kit)
  const holds = (name: string, content: string): boolean => copies.some(copy => existsSync(join(kit.snapshots, copy, 'files', name)) && text(join(kit.snapshots, copy, 'files', name)) === content)
  assert.equal(holds('__proto__', 'first edit\nand new work done during the wait\n'), true, 'a copy holds the work written to __proto__ during the wait')
  assert.equal(text(join(h.project, 'constructor')), 'c\n', 'the other special name was discarded too')
})

// ---- amend ---------------------------------------------------------------------------------------------------------------------

const headField = (h: Harness, format: string): string => h.fixture.plain(h.project, 'log', '-1', `--format=${format}`).trim()
const commitCount = (h: Harness): number => Number(h.fixture.plain(h.project, 'rev-list', '--count', 'HEAD').trim())

/** A project with two local commits ("init" and "second work"), nothing pushed. */
const withTwoCommits = (t: test.TestContext, setup?: (f: GitFixture, project: string) => void, options: Partial<GitServiceOptions> = {}) =>
  harness(t, (f, project) => {
    committed(f, project, { 'a.txt': 'one\n' })
    commitFile(f, project, 'second.txt', 's\n')
    setup?.(f, project)
  }, options)

shardedTest('amending adds what is staged to the last commit and can change its message, keeping its parent and author', { skip }, async (t) => {
  const h = await withTwoCommits(t, (f, project) => { writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') })
  const { repoId, status } = await open(h)
  const current = await status()
  const parent = h.fixture.plain(h.project, 'rev-parse', 'HEAD~1').trim()
  const before = localHead(h)
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'a better message', current.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.match(result.message, /^Amended [0-9a-f]{7}: a better message$/)
  assert.notEqual(localHead(h), before, 'the commit was replaced')
  assert.equal(commitCount(h), 2, 'the history is as long as before')
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD~1').trim(), parent, 'same parent')
  assert.equal(headField(h, '%s'), 'a better message')
  assert.deepEqual(h.fixture.plain(h.project, 'ls-tree', '--name-only', 'HEAD').trim().split(/\r?\n/).sort(), ['a.txt', 'extra.txt', 'second.txt'])
  assert.equal(headField(h, '%an'), 'Test', 'the author is kept')
  assert.equal(result.status!.staged.length, 0)
})

shardedTest('a message-only amend works with nothing staged, and nothing to change is refused', { skip }, async (t) => {
  const h = await withTwoCommits(t)
  const { repoId, status } = await open(h)
  const current = await status()
  const before = localHead(h)
  const same = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'add second.txt\n', current.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.deepEqual([same.ok, same.reason], [false, 'nothing-staged'])
  assert.match(same.message, /nothing to amend/)
  assert.equal(before, localHead(h), 'nothing moved')
  const renamed = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'reworded', current.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.equal(renamed.ok, true, `${renamed.reason}: ${renamed.message}`)
  assert.equal(headField(h, '%s'), 'reworded')
  assert.notEqual(localHead(h), before)
})

shardedTest('amend allows local commits with a mapped but absent upstream before first push and after pruning', { skip }, async (t) => {
  for (const pruned of [false, true]) {
    const h = await harness(t, (f, project) => {
      const remote = join(f.root, 'empty.git')
      f.plain(f.root, 'init', '-q', '--bare', remote)
      f.plain(f.root, 'clone', '-q', remote, project)
      if (pruned) {
        f.plain(project, 'commit', '-q', '--allow-empty', '-m', 'base')
        f.plain(project, 'push', '-q', 'origin', 'main')
        f.plain(remote, 'update-ref', '-d', 'refs/heads/main')
        f.plain(project, 'remote', 'prune', 'origin')
      }
      writeFileSync(join(project, 'a.txt'), 'local\n')
      f.plain(project, 'add', 'a.txt')
      f.plain(project, 'commit', '-qm', 'local')
    })
    const { repoId, status } = await open(h)
    assert.equal(seen(h).upstream, 'origin/main')
    assert.deepEqual((await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)).publishedTo, [])
    const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'reword', (await status()).generation, null, seen(h))
    assert.ok(result.ok, result.message)
    assert.equal(result.status?.summary.ahead, null)
    const pushed = await h.service.push(SUBSCRIBER, PROFILE, repoId, null, seen(h))
    assert.ok(pushed.ok, pushed.message)
    assert.equal(pushed.status?.summary.ahead, 0)
    assert.equal(h.fixture.plain(join(h.fixture.root, 'empty.git'), 'rev-parse', 'main').trim(), localHead(h))
  }
})

shardedTest('amend checks unmapped upstreams of sibling branches after a fresh open', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => {
    f.plain(project, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
    f.plain(project, 'switch', '-qc', 'narrow')
    f.plain(project, 'commit', '-q', '--allow-empty', '-m', 'parent')
    f.plain(project, 'branch', 'parent')
    f.plain(project, 'commit', '-q', '--allow-empty', '-m', 'narrow')
    f.plain(project, 'push', '-qu', 'origin', 'narrow')
    f.plain(project, 'switch', '-qc', 'next', '--no-track')
  })
  const { repoId, status } = await open(h)
  await assert.rejects(h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId), /Could not tell where/)
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'rewrite', (await status()).generation, null, seen(h))
  assert.match(result.message, /could not say whether/)
  assert.equal(localHead(h), remoteHead(h, 'narrow'))
  h.fixture.plain(h.project, 'switch', '-q', 'parent')
  await assert.rejects(h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId), /Could not tell where/)
  const parent = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'rewrite parent', (await status()).generation, null, seen(h))
  assert.match(parent.message, /could not say whether/)
  assert.equal(localHead(h), h.fixture.plain(h.project, 'rev-parse', 'narrow^').trim())
})

shardedTest('a commit that is already on a remote branch is never amended', { skip }, async (t) => {
  const h = await withOrigin(t, (f, project) => { writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') })
  const { repoId, status } = await open(h)
  const current = await status()
  const before = localHead(h)
  const refused = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'rewrite shared history', current.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.deepEqual([refused.ok, refused.reason], [false, 'published'])
  assert.match(refused.message, /already on origin\/main.*force push.*Make a new commit instead/)
  assert.equal(localHead(h), before)
  // A local commit on top of it is not published, so that one can be amended.
  const committedNow = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'local only', current.generation, null)
  assert.equal(committedNow.ok, true, committedNow.message)
  const next = await status()
  const amended = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'local only, reworded', next.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.equal(amended.ok, true, `${amended.reason}: ${amended.message}`)
  assert.equal(h.fixture.plain(h.project, 'rev-parse', 'HEAD~1').trim(), before, 'it sits on the published commit, untouched')
})

shardedTest('an amend is for the commit that was on screen', { skip }, async (t) => {
  const h = await withTwoCommits(t)
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  commitFile(h.fixture, h.project, 'later.txt', 'l\n')
  await assert.rejects(h.service.amend(SUBSCRIBER, PROFILE, repoId, 'x', current.generation, null, shown), GitStaleError)
  assert.equal(headField(h, '%s'), 'add later.txt', 'the newer commit was not touched')
  const unborn = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const second = await open(unborn)
  const none = await unborn.service.amend(SUBSCRIBER, PROFILE, second.repoId, 'x', (await second.status()).generation, null, { branch: 'main', headOid: 'a'.repeat(40) })
  assert.deepEqual([none.ok, none.reason], [false, 'failed'])
  assert.match(none.message, /no commit to amend/)
})

shardedTest('a commit that moves while the amend waits for the index lock is not amended', { skip }, async (t) => {
  let h!: Harness
  h = await withTwoCommits(t, (f, project) => { writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.afterCommand(options => options.args[0] === 'commit', () => {
    const moved = h.fixture.plain(h.project, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'someone else moved the branch').trim()
    h.fixture.plain(h.project, 'update-ref', 'refs/heads/main', moved)
    rmSync(lock, { force: true })
  })
  await assert.rejects(h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown), /changed while the amend was waiting/)
  assert.equal(headField(h, '%s'), 'someone else moved the branch', 'the other commit was not rewritten')
})

shardedTest('a commit that gets published while the amend waits for the index lock is not amended', { skip }, async (t) => {
  let h!: Harness
  h = await withTwoCommits(t, (f, project) => { writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const before = localHead(h)
  const lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  h.afterCommand(options => options.args[0] === 'commit', () => { h.fixture.plain(h.project, 'update-ref', 'refs/remotes/origin/main', before); rmSync(lock, { force: true }) })
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown)
  assert.deepEqual([result.ok, result.reason], [false, 'published'])
  assert.equal(localHead(h), before)
})

shardedTest('a merge commit is not amended from the panel', { skip }, async (t) => {
  const h = await withTwoCommits(t, (f, project) => {
    f.plain(project, 'checkout', '-q', '-b', 'side'); commitFile(f, project, 'side.txt', 's\n')
    f.plain(project, 'checkout', '-q', 'main'); commitFile(f, project, 'main2.txt', 'm\n')
    f.plain(project, 'merge', '--no-ff', '-q', '-m', 'merge side', 'side')
  })
  const { repoId, status } = await open(h)
  const before = localHead(h)
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'rewrite the merge', (await status()).generation, null, headOf(h) as { branch: string; headOid: string })
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /merge/)
  assert.equal(localHead(h), before)
})

shardedTest('an amend runs the repository\'s hooks, including post-rewrite, only after they are approved', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-amend-hooks-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withTwoCommits(t, (f, project) => {
    hookFile(project, 'pre-commit', `echo pre-commit >> "${shellPath(marker)}"`)
    hookFile(project, 'post-rewrite', `echo post-rewrite >> "${shellPath(marker)}"`)
    writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const asked = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown)
  assert.deepEqual([asked.ok, asked.reason], [false, 'hooks-need-approval'])
  assert.deepEqual(asked.hooks, ['post-rewrite', 'pre-commit'], 'post-rewrite is among the hooks that need approval')
  assert.equal(existsSync(marker), false, 'nothing ran before approval')
  const done = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, asked.hooksHash, shown)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.deepEqual(readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean).sort(), ['post-rewrite', 'pre-commit'])
})

shardedTest('an amend approval cannot follow a branch switch at the same commit before refresh', { skip }, async (t) => {
  const h = await withTwoCommits(t, (_f, project) => hookFile(project, 'pre-commit', 'exit 0'))
  const { repoId, status } = await open(h)
  const { generation } = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const asked = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', generation, null, shown)
  assert.equal(asked.reason, 'hooks-need-approval')
  h.fixture.plain(h.project, 'switch', '-q', '-c', 'other')
  await assert.rejects(h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', generation, asked.hooksHash, shown), GitStaleError)
  assert.equal(localHead(h), shown.headOid)
})

shardedTest('Amend reads the message and publication of one commit even when HEAD changes between reads', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  const original = localHead(h)
  h.afterCommand(run => run.args[0] === 'rev-list' && run.args.includes('--parents'), () => commitFile(h.fixture, h.project, 'later.txt', 'later'))
  const info = await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)
  assert.notEqual(localHead(h), original)
  assert.deepEqual([info.oid, info.message, info.publishedTo], [original, 'init', ['origin/main']])
})

shardedTest('the last commit is described for the Amend control: its message, whether it is a merge, and where it is published', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId } = await open(h)
  const info = await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual([info.oid, info.message, info.isMerge, info.publishedTo], [localHead(h), 'init', false, ['origin/main']])
  commitFile(h.fixture, h.project, 'later.txt', 'l\n')
  const local = await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual([local.message, local.publishedTo], ['add later.txt', []])
  const unborn = await harness(t, (f, project) => f.plain(project, 'init', '-q'))
  const second = await open(unborn)
  await assert.rejects(unborn.service.getHeadCommit(SUBSCRIBER, PROFILE, second.repoId), /no commit yet/)
})

shardedTest('an empty commit can be reworded, but an amend that would empty an ordinary commit is still refused by Git', { skip }, async (t) => {
  const h = await withTwoCommits(t, (f, project) => f.plain(project, 'commit', '--allow-empty', '-q', '-m', 'empty one'))
  const { repoId, status } = await open(h)
  const current = await status()
  const reworded = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'empty one, reworded', current.generation, null, headOf(h) as { branch: string; headOid: string })
  assert.equal(reworded.ok, true, `${reworded.reason}: ${reworded.message}`)
  assert.equal(headField(h, '%s'), 'empty one, reworded')

  // The commit before it adds second.txt: staging its removal and amending would leave an empty commit.
  const other = await harness(t, (f, project) => { committed(f, project, { 'a.txt': 'one\n' }); commitFile(f, project, 'second.txt', 's\n'); f.plain(project, 'rm', '-q', 'second.txt') })
  const second = await open(other)
  const before = localHead(other)
  const emptied = await other.service.amend(SUBSCRIBER, PROFILE, second.repoId, 'add second.txt', (await second.status()).generation, null, headOf(other) as { branch: string; headOid: string })
  assert.deepEqual([emptied.ok, emptied.reason], [false, 'failed'])
  assert.match(`${emptied.message} ${emptied.output}`, /empty/)
  assert.equal(localHead(other), before, 'nothing was rewritten')
  assert.ok(other.runs.every(run => !run.args.includes('--allow-empty')), 'the guard was not switched off for an ordinary commit')
})

shardedTest('a refused amend never asks the person to approve hooks first', { skip }, async (t) => {
  const marker = join(tmpdir(), `git-amend-refused-${process.pid}.marker`)
  rmSync(marker, { force: true })
  t.after(() => rmSync(marker, { force: true }))
  const h = await withOrigin(t, (f, project) => {
    hookFile(project, 'pre-commit', `echo ran >> "${shellPath(marker)}"`)
    writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  // The commit is published: the answer is "published", not a question about hooks that would never run.
  const published = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown)
  assert.deepEqual([published.ok, published.reason, published.hooks], [false, 'published', []])
  assert.equal(published.hooksHash, null)
  // A local commit on top: the next amend is for it, and a stale request is refused before hooks are mentioned either.
  const committedNow = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'local only', current.generation, null)
  assert.deepEqual([committedNow.ok, committedNow.reason], [false, 'hooks-need-approval'])
  const approved = await h.service.commit(SUBSCRIBER, PROFILE, repoId, 'local only', current.generation, committedNow.hooksHash)
  assert.equal(approved.ok, true, `${approved.reason}: ${approved.message}`)
  const next = await status()
  const oldShown = shown
  // The hook changes after its approval, so an amend would have to ask again; a stale request is refused before it gets that far.
  hookFile(h.project, 'pre-commit', `echo changed >> "${shellPath(marker)}"`)
  await assert.rejects(h.service.amend(SUBSCRIBER, PROFILE, repoId, 'x', next.generation, null, oldShown), GitStaleError)
  assert.equal(readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean).length, 1, 'the hook ran once, for the approved commit only')
})

// ---- amend reads fail closed, and see the real remote branches (review of phase 4c) -------------------------------------------------

/** A runtime whose runner makes the commands `fails` matches time out, the way a slow disk or a killed process would. */
function failingRuntime(fixture: GitFixture, fails: (options: GitRunOptions) => boolean): GitServiceOptions['getRuntime'] {
  const runner = {
    run: (options: GitRunOptions): Promise<GitRunResult> => fails(options)
      ? Promise.resolve({ exitCode: null, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false, timedOut: true, cancelled: false, durationMs: 1 })
      : fixture.runner.run(options),
  } as unknown as GitRunner
  return async () => ({ runner, executable: fixture.git })
}

shardedTest('an amend is refused, and nothing is rewritten, when Git cannot say whether the commit is published', { skip }, async (t) => {
  let broken = false
  let fixtureRef: GitFixture | null = null
  const h = await withOrigin(t, (f, project) => { fixtureRef = f; writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') },
    { getRuntime: async () => failingRuntime(fixtureRef!, options => broken && options.args.includes('--contains'))() })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const before = localHead(h)
  broken = true
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /could not say whether the last commit has been published/)
  assert.equal(localHead(h), before, 'the shared commit was not rewritten')
  await assert.rejects(h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId), /Could not tell where the last commit is published/)
})

shardedTest('a read that fails during the lock wait does not let an amend through either', { skip }, async (t) => {
  let fixtureRef: GitFixture | null = null
  let lock = ''
  let commitAttempts = 0
  // The publication query works until the first commit attempt has failed on the lock; after that it times out, and the lock is released.
  const fails = (options: GitRunOptions): boolean => {
    // The lock stays long enough for the first attempt to fail on it; the second attempt's checks run before the lock matters.
    if (options.args[0] === 'commit' && ++commitAttempts === 1) setTimeout(() => rmSync(lock, { force: true }), 3_000).unref()
    return commitAttempts > 0 && options.args.includes('--contains')
  }
  const h = await withTwoCommits(t, (f, project) => { fixtureRef = f; writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') },
    { getRuntime: async () => failingRuntime(fixtureRef!, fails)() })
  const { repoId, status } = await open(h)
  const current = await status()
  const shown = headOf(h) as { branch: string; headOid: string }
  const before = localHead(h)
  lock = join(h.project, '.git', 'index.lock')
  writeFileSync(lock, '')
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', current.generation, null, shown)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.equal(localHead(h), before)
})

shardedTest('a remote branch whose name ends in HEAD counts as published; only the remote\'s own HEAD pointer does not', { skip }, async (t) => {
  const h = await withOrigin(t)
  const { repoId, status } = await open(h)
  commitFile(h.fixture, h.project, 'later.txt', 'l\n')
  h.fixture.plain(h.project, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/HEAD')
  h.fixture.plain(h.project, 'remote', 'set-head', 'origin', 'main')
  const info = await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)
  assert.deepEqual(info.publishedTo, ['origin/feature/HEAD'], 'the real branch is listed, the origin/HEAD pointer is not')
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'rewrite shared history', (await status()).generation, null, headOf(h) as { branch: string; headOid: string })
  assert.deepEqual([result.ok, result.reason], [false, 'published'])
  assert.match(result.message, /already on origin\/feature\/HEAD/)
})

shardedTest('the last message is loaded and amended in full, and one too long to edit is refused instead of shortened', { skip }, async (t) => {
  const long = `subject line\n\n${Array.from({ length: 380 }, () => 'a long paragraph of explanation.').join(' ')}\n\nthe very last line\n`
  assert.ok(long.length > 12_000)
  const h = await withTwoCommits(t, (f, project) => {
    writeFileSync(join(project, 'msg.txt'), long); f.plain(project, 'commit', '--allow-empty', '-q', '-F', 'msg.txt')
    writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.')
  })
  const { repoId, status } = await open(h)
  const info = await h.service.getHeadCommit(SUBSCRIBER, PROFILE, repoId)
  assert.equal(info.message, long.trimEnd(), 'the whole message, including its last line')
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, info.message, (await status()).generation, null, headOf(h) as { branch: string; headOid: string })
  assert.equal(result.ok, true, `${result.reason}: ${result.message}`)
  assert.equal(h.fixture.plain(h.project, 'log', '-1', '--format=%B').replace(/\r/g, '').trimEnd(), long.trimEnd(), 'accepting the prefill keeps the original message')

  const huge = await withTwoCommits(t, (f, project) => {
    writeFileSync(join(project, 'huge.txt'), 'x'.repeat(100_500)); f.plain(project, 'commit', '--allow-empty', '-q', '-F', 'huge.txt')
  })
  const second = await open(huge)
  await assert.rejects(huge.service.getHeadCommit(SUBSCRIBER, PROFILE, second.repoId), /too long to edit here/)
})

shardedTest('an amend is refused when Git cannot read the last commit well enough to tell whether it is a merge', { skip }, async (t) => {
  let fixtureRef: GitFixture | null = null
  const h = await withTwoCommits(t, (f, project) => { fixtureRef = f; writeFileSync(join(project, 'extra.txt'), 'e\n'); f.plain(project, 'add', '.') },
    { getRuntime: async () => failingRuntime(fixtureRef!, options => options.args.includes('--parents'))() })
  const { repoId, status } = await open(h)
  const before = localHead(h)
  const result = await h.service.amend(SUBSCRIBER, PROFILE, repoId, 'amended', (await status()).generation, null, headOf(h) as { branch: string; headOid: string })
  assert.deepEqual([result.ok, result.reason], [false, 'failed'])
  assert.match(result.message, /could not read the last commit/)
  assert.equal(localHead(h), before)
})

shardedTest('a folder a session reports is listed as a worktree repository of the project while it is one, and the worktree list says who uses it', { skip }, async (t) => {
  let reported: string[] = []
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n')
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-q', '-m', 'init')
  }, { sessionWorktrees: () => reported })
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  // Canonical, as the service reports it: the temp folder may be reached through a short name.
  const worktree = join(realpathSync.native(join(h.fixture.root, 'project.worktrees')), 'desktop-task-abc123')
  h.fixture.plain(h.project, 'worktree', 'add', '-q', worktree, '-b', 'desktop-task-abc123')
  const first = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.deepEqual(first.repos.map(repo => repo.kind), ['project'], 'nothing reported yet')
  // A session reports the worktree, and a cwd that is not one: only the worktree joins the list, tied to its repository.
  reported = [worktree, join(h.fixture.root, 'nowhere'), h.project]
  const withWorktree = await h.service.rescan(SUBSCRIBER, PROFILE)
  const main = repoAt(withWorktree, '.')
  const linked = withWorktree.repos.find(repo => repo.kind === 'worktree')
  assert.ok(main && linked)
  assert.equal(linked.worktreeOf, main.id)
  assert.equal(linked.relativePath.toLowerCase(), worktree.toLowerCase())
  assert.equal(linked.name, 'desktop-task-abc123')
  assert.equal(linked.branch, 'desktop-task-abc123')
  assert.equal(linked.state, 'ready')
  // Its status is its own: a change in the worktree shows there, not in the main repository.
  writeFileSync(join(worktree, 'b.txt'), 'two\n')
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, linked.id)
  assert.deepEqual(status.untracked.map(entry => entry.path), ['b.txt'])
  assert.equal((await h.service.getStatus(SUBSCRIBER, PROFILE, main.id)).untracked.length, 0)
  // The worktree list, read from either entry, names both and marks the one the list was read from.
  const fromMain = await h.service.getWorktrees(SUBSCRIBER, PROFILE, main.id)
  assert.deepEqual(fromMain.map(entry => [entry.branch, entry.main, entry.current]), [['main', true, true], ['desktop-task-abc123', false, false]])
  const fromLinked = await h.service.getWorktrees(SUBSCRIBER, PROFILE, linked.id)
  assert.deepEqual(fromLinked.map(entry => [entry.branch, entry.main, entry.current]), [['main', true, false], ['desktop-task-abc123', false, true]])
  assert.ok(h.runs.every(run => run.args[0] !== 'worktree' || run.args[1] === 'list'), 'the panel only ever lists worktrees')
  // The worktree's administrative pointers are redirected to another repository while it is listed: the next command
  // is refused at the gate, before git is pointed at it, and the entry is marked instead of read.
  const other = h.fixture.repo('other')
  writeFileSync(join(other, 'o.txt'), 'outside\n')
  h.fixture.plain(other, 'add', '.')
  h.fixture.plain(other, 'commit', '-q', '-m', 'SYNTHETIC OUTSIDE REPOSITORY HISTORY')
  const adminDir = join(h.project, '.git', 'worktrees', 'desktop-task-abc123')
  const originalCommon = readFileSync(join(adminDir, 'commondir'), 'utf8')
  writeFileSync(join(adminDir, 'commondir'), join(other, '.git') + '\n')
  await assert.rejects(h.service.getLog(SUBSCRIBER, PROFILE, linked.id, 10, 0), /no longer a worktree of its repository|This repository is not available/)
  await assert.rejects(h.service.getWorktrees(SUBSCRIBER, PROFILE, linked.id), /no longer a worktree of its repository|This repository is not available/)
  assert.ok(!h.runs.some(run => run.cwd.toLowerCase() === worktree.toLowerCase() && run.args[0] === 'log'), 'git log never ran in the redirected worktree')
  const marked = (await h.service.rescan(SUBSCRIBER, PROFILE)).repos
  assert.deepEqual(marked.map(repo => repo.kind), ['project'], 'and the next refresh drops it')
  writeFileSync(join(adminDir, 'commondir'), originalCommon)
  const restored = (await h.service.rescan(SUBSCRIBER, PROFILE)).repos.find(repo => repo.kind === 'worktree')
  assert.ok(restored, 'restored pointers list it again')
  assert.deepEqual((await h.service.getLog(SUBSCRIBER, PROFILE, restored.id, 10, 0)).map(entry => entry.subject), ['init'])
  // The session goes away: the worktree leaves the list. It comes back when reported again, with a new id.
  reported = []
  const gone = await h.service.rescan(SUBSCRIBER, PROFILE)
  assert.deepEqual(gone.repos.map(repo => repo.kind), ['project'])
  reported = [worktree]
  const back = await h.service.rescan(SUBSCRIBER, PROFILE)
  assert.notEqual(back.repos.find(repo => repo.kind === 'worktree')?.id, linked.id, 'ids are never reused')
  assert.notEqual(back.repos.find(repo => repo.kind === 'worktree')?.id, restored.id)
  // The folder is removed from disk while still reported: it drops out instead of being polled.
  reported = [worktree]
  h.fixture.plain(h.project, 'worktree', 'remove', '--force', worktree)
  const removed = await h.service.rescan(SUBSCRIBER, PROFILE)
  assert.deepEqual(removed.repos.map(repo => repo.kind), ['project'])
})

shardedTest('a WSL workspace\'s panel lists a session worktree when the workspace is a folder inside its repository or itself a linked worktree', { skip }, async (t) => {
  for (const shape of ['subfolder', 'linked worktree'] as const) {
    let reported: string[] = []
    let workspace = ''
    const h = await harness(t, (f, project) => {
      f.plain(project, 'init', '-q')
      mkdirSync(join(project, 'packages', 'app'), { recursive: true })
      writeFileSync(join(project, 'packages', 'app', 'a.txt'), 'one\n')
      f.plain(project, 'add', '.')
      f.plain(project, 'commit', '-q', '-m', 'init')
    }, {
      resolveProject: (profileId) => profileId === PROFILE ? workspace : null,
      sessionWorktrees: () => reported,
      // As the Linux worker sets it up: ownership is decided from the workspace's folder, for exactly the listed folders.
      sessionWorktreeOwner: folder => sessionWorktreeCheck(workspace, () => reported)(folder),
    })
    mkdirSync(join(h.fixture.root, 'project.worktrees'))
    const beside = realpathSync.native(join(h.fixture.root, 'project.worktrees'))
    const task = join(beside, 'task')
    const other = join(beside, 'other')
    h.fixture.plain(h.project, 'worktree', 'add', '-q', task, '-b', 'task')
    h.fixture.plain(h.project, 'worktree', 'add', '-q', other, '-b', 'other')
    if (shape === 'subfolder') workspace = join(realpathSync.native(h.project), 'packages', 'app')
    else {
      workspace = join(beside, 'workspace')
      h.fixture.plain(h.project, 'worktree', 'add', '-q', workspace, '-b', 'workspace')
    }
    const first = await h.service.subscribe(SUBSCRIBER, PROFILE)
    assert.equal(first.repos.some(repo => repo.kind === 'worktree'), false, `${shape}: nothing listed yet`)
    const kinds = first.repos.map(repo => repo.kind).sort()

    // The host lists the worktree a session runs in, a folder that is no worktree, and one outside the repository.
    const outside = h.fixture.repo('outside-' + (shape === 'subfolder' ? 'a' : 'b'))
    reported = [task, join(h.fixture.root, 'nowhere'), outside]
    const listed = await h.service.rescan(SUBSCRIBER, PROFILE)
    const linked = listed.repos.filter(repo => repo.kind === 'worktree')
    assert.equal(linked.length, 1, `${shape}: only the worktree of the workspace's repository`)
    assert.equal(linked[0]!.relativePath, task)
    assert.equal(linked[0]!.branch, 'task')
    assert.deepEqual(listed.repos.filter(repo => repo.kind !== 'worktree').map(repo => repo.kind).sort(), kinds, `${shape}: the workspace's own entries are unchanged`)
    writeFileSync(join(task, 'b.txt'), 'two\n')
    assert.deepEqual((await h.service.getStatus(SUBSCRIBER, PROFILE, linked[0]!.id)).untracked.map(entry => entry.path), ['b.txt'])
    // A worktree that exists but that no session runs in is not listed.
    assert.equal(listed.repos.some(repo => repo.relativePath === other), false)

    // The last tab there closed and the panel has not refreshed yet: the entry it still shows is refused before Git runs.
    reported = []
    const before = h.runs.length
    await assert.rejects(h.service.getStatus(SUBSCRIBER, PROFILE, linked[0]!.id), /no longer a worktree of its repository|This repository is not available|no longer in this project/)
    assert.equal(h.runs.slice(before).some(run => run.cwd === task), false, `${shape}: no Git command ran in the dropped worktree`)
    assert.equal((await h.service.rescan(SUBSCRIBER, PROFILE)).repos.some(repo => repo.kind === 'worktree'), false)

    // Listed again, then the folder is replaced by a link to the sibling worktree: Git's files answer with the sibling,
    // which is not the folder that was listed, so it is refused at the gate and dropped at the next refresh.
    reported = [task]
    const again = (await h.service.rescan(SUBSCRIBER, PROFILE)).repos.find(repo => repo.kind === 'worktree')
    assert.ok(again, `${shape}: listed again`)
    renameSync(task, task + '-moved')
    folderLink(task, other)
    const mid = h.runs.length
    await assert.rejects(h.service.getStatus(SUBSCRIBER, PROFILE, again.id), /no longer a worktree of its repository|This repository is not available|no longer in this project|\.git entry/)
    assert.equal(h.runs.slice(mid).some(run => run.cwd === task), false, `${shape}: no Git command ran through the link`)
    assert.equal((await h.service.rescan(SUBSCRIBER, PROFILE)).repos.some(repo => repo.kind === 'worktree'), false, `${shape}: a link to another worktree is not listed`)
    rmSync(task, { recursive: true, force: true })
  }
})

shardedTest('staging in a WSL session worktree stops when its last session closes while Git waits for the index lock', { skip }, async (t) => {
  let reported: string[] = []
  let workspace = ''
  const h = await harness(t, (f, project) => committed(f, project, { 'a.txt': 'one\n' }), {
    lockWaitMs: 5_000, lockPollMs: 100,
    sessionWorktrees: () => reported,
    sessionWorktreeOwner: folder => sessionWorktreeCheck(workspace, () => reported)(folder),
  })
  workspace = realpathSync.native(h.project)
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  const task = join(realpathSync.native(join(h.fixture.root, 'project.worktrees')), 'task')
  h.fixture.plain(h.project, 'worktree', 'add', '-q', task, '-b', 'task')
  writeFileSync(join(task, 'new.txt'), 'n\n')
  reported = [task]
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = view.repos.find(candidate => candidate.kind === 'worktree')!
  assert.equal(repo.relativePath, task)
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const entry = status.untracked.find(item => item.path === 'new.txt')!
  // Another process holds the worktree's index. The first attempt fails on it, and the tab closes before the next one.
  const lock = join(workspace, '.git', 'worktrees', 'task', 'index.lock')
  writeFileSync(lock, '')
  const attempts = () => h.runs.filter(run => run.kind === 'write' && run.cwd === task).length
  h.afterCommand(run => run.kind === 'write' && run.cwd === task, () => { reported = []; rmSync(lock, { force: true }) })
  await assert.rejects(h.service.stage(SUBSCRIBER, PROFILE, repo.id, [entry.id], status.generation), /no longer a worktree of its repository|This repository is not available|no longer in this project/)
  assert.equal(attempts(), 1, 'no second attempt ran in the dropped worktree')
  assert.equal(h.fixture.plain(task, 'diff', '--cached', '--name-only').trim(), '', 'nothing was staged')
})

/**
 * A WSL workspace's panel with one linked worktree that a session runs in, as the Linux worker sets it up. `prepare` changes
 * files in the worktree before the panel opens. `close` is the worktree's last tab closing: the folder leaves the list.
 */
async function sessionWorktreePanel(t: test.TestContext, files: Record<string, string>, prepare: (task: string, f: GitFixture) => void, extra: Partial<GitServiceOptions> = {}) {
  const state = { reported: [] as string[], workspace: '' }
  const h = await harness(t, (f, project) => committed(f, project, files), {
    sessionWorktrees: () => state.reported,
    sessionWorktreeOwner: folder => sessionWorktreeCheck(state.workspace, () => state.reported)(folder),
    ...extra,
  })
  state.workspace = realpathSync.native(h.project)
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  const task = join(realpathSync.native(join(h.fixture.root, 'project.worktrees')), 'task')
  h.fixture.plain(h.project, 'worktree', 'add', '-q', task, '-b', 'task')
  prepare(task, h.fixture)
  state.reported = [task]
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = view.repos.find(candidate => candidate.kind === 'worktree')!
  assert.equal(repo.relativePath, task)
  const inTask = (run: GitRunOptions): boolean => run.cwd === task
  return {
    h, task, repoId: repo.id, configHash: repo.configHash, inTask,
    close: () => { state.reported = [] },
    listed: () => state.reported,
    workspace: () => state.workspace,
    status: () => h.service.getStatus(SUBSCRIBER, PROFILE, repo.id),
    git: (...args: string[]) => h.fixture.plain(task, ...args).trim(),
  }
}

/** What a write that must not happen answered: its refusal, whether it came as a result or as an error. */
async function refusal(write: () => Promise<{ ok: boolean; message: string }>): Promise<string> {
  try {
    const result = await write()
    assert.equal(result.ok, false, `the write went through: ${result.message}`)
    return result.message
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    return (error as Error).message
  }
}

for (const operation of ['stage', 'unstage'] as const) {
  shardedTest(`${operation === 'stage' ? 'staging' : 'unstaging'} in a WSL session worktree stops when its last session closes during the last settings check`, { skip }, async (t) => {
    const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n' }, (task, f) => {
      writeFileSync(join(task, 'f0.txt'), '0\n')
      writeFileSync(join(task, 'f1.txt'), '1\n')
      if (operation === 'unstage') f.plain(task, 'add', '.')
    })
    const { h, repoId } = panel
    const change = (ids: string[], generation: number) => h.service[operation](SUBSCRIBER, PROFILE, repoId, ids, generation)
    const staged = () => panel.git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort()

    // While the session stays open the write goes through.
    const first = await panel.status()
    const done = await change([idOf(first, 'f0.txt')], first.generation)
    assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
    assert.deepEqual(staged(), operation === 'stage' ? ['f0.txt'] : ['f1.txt'])

    // The index is not locked, so there is one attempt. Its settings check is the one that follows the worktree's fresh
    // status read, and the tab closes while that check reads the repository's config: after the folder was last found
    // to be owned. A worktree's settings are its repository's, so that read does not run in the worktree's folder.
    const current = await panel.status()
    let refreshed = false
    let closed = false
    h.afterCommand(run => {
      if (panel.inTask(run) && run.args.includes('status')) refreshed = true
      return refreshed && run.args.includes('extensions.worktreeConfig')
    }, () => { closed = true; panel.close() })
    const writes = h.runs.filter(run => run.kind === 'write' && panel.inTask(run)).length
    assert.match(await refusal(() => change([idOf(current, 'f1.txt')], current.generation)), /no longer a worktree of its repository/)
    assert.equal(closed, true, 'the tab closed during the settings check')
    assert.equal(h.runs.filter(run => run.kind === 'write' && panel.inTask(run)).length, writes, 'Git was not asked to write')
    assert.deepEqual(staged(), operation === 'stage' ? ['f0.txt'] : ['f1.txt'], 'the index is as it was')
  })
}

for (const mode of ['whole', 'selected'] as const) {
  shardedTest(`a ${mode === 'selected' ? 'commit of selected files' : 'commit'} in a WSL session worktree stops when its last session closes during the last checks`, { skip }, async (t) => {
    const marker = join(tmpdir(), `git-hook-session-worktree-${mode}-${process.pid}.marker`)
    rmSync(marker, { force: true })
    t.after(() => rmSync(marker, { force: true }))
    const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n', 'b.txt': 'bee\n' }, (task, f) => {
      writeFileSync(join(task, 'a.txt'), 'two\n')
      f.plain(task, 'add', 'a.txt')
      writeFileSync(join(task, 'b.txt'), 'buzz\n')
    })
    const { h, repoId } = panel
    // A linked worktree runs the hooks of the repository it belongs to.
    hookFile(h.project, 'pre-commit', `echo ran >> "${shellPath(marker)}"`)
    const isStagedRead = (run: GitRunOptions): boolean => panel.inTask(run) && run.args.includes('--cached') && run.args.includes('--raw')
    const commit = async (path: string, hash: string | null) => {
      const current = await panel.status()
      return mode === 'whole'
        ? h.service.commit(SUBSCRIBER, PROFILE, repoId, `change ${path}`, current.generation, hash)
        : h.service.commitSelected(SUBSCRIBER, PROFILE, repoId, [idOf(current, path)], `change ${path}`, current.generation, hash, { branch: current.summary.branch, headOid: current.summary.headOid })
    }

    // While the session stays open: the hook is approved once, runs, and the commit is made.
    const asked = await commit('a.txt', null)
    assert.deepEqual([asked.ok, asked.reason], [false, 'hooks-need-approval'], asked.message)
    const from = h.runs.length
    const made = await commit('a.txt', asked.hooksHash)
    assert.equal(made.ok, true, `${made.reason}: ${made.message}`)
    assert.equal(existsSync(marker), true, 'the approved hook ran')
    // How often the staged contents are read before Git is started: the last of these reads is the last check of all.
    const reads = h.runs.slice(from, h.runs.findIndex((run, index) => index >= from && run.kind === 'write' && run.args.includes('commit'))).filter(isStagedRead).length
    assert.ok(reads >= 2, `the staged contents are read again before the commit: ${reads}`)
    rmSync(marker, { force: true })

    const next = await panel.status()
    const stagedNext = await h.service.stage(SUBSCRIBER, PROFILE, repoId, [idOf(next, 'b.txt')], next.generation)
    assert.equal(stagedNext.ok, true, stagedNext.message)
    const head = panel.git('rev-parse', 'HEAD')

    // The tab closes during the last read before Git is started. A selected commit checks where the index is once more
    // after that read, so there the tab closes during that check.
    let seen = 0
    let closed = false
    h.afterCommand(run => {
      if (isStagedRead(run)) seen++
      if (seen < reads) return false
      return mode === 'whole' ? isStagedRead(run) : panel.inTask(run) && run.args.includes('--git-path') && run.args.includes('index')
    }, () => { closed = true; panel.close() })
    assert.match(await refusal(() => commit('b.txt', asked.hooksHash)), /no longer a worktree of its repository/)
    assert.equal(closed, true, 'the tab closed during the last check')
    assert.equal(panel.git('rev-parse', 'HEAD'), head, 'no commit was made')
    assert.equal(existsSync(marker), false, 'the hook did not run')
    assert.equal(panel.git('diff', '--cached', '--name-only'), 'b.txt', 'the staged change is still staged')
  })
}

shardedTest('the Git panel reads nothing more from a WSL session worktree once its last session has closed', { skip }, async (t) => {
  const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n', 'b.txt': 'bee\n' }, task => {
    writeFileSync(join(task, 'a.txt'), 'two\n')
    writeFileSync(join(task, 'b.txt'), 'buzz\n')
    writeFileSync(join(task, 'new.txt'), 'untracked\n')
  })
  const { h, repoId, task } = panel
  const diffs = () => h.runs.filter(run => panel.inTask(run) && run.args[0] === 'diff').length
  const current = await panel.status()

  // While the session is open: a tracked file's diff is two commands, the counts and then the patch.
  const shown = await h.service.getDiff(SUBSCRIBER, PROFILE, repoId, idOf(current, 'a.txt'), false)
  assert.equal(shown.kind, 'text')
  assert.match(shown.text, /\+two/)
  assert.equal(diffs(), 2)
  assert.equal((await h.service.getDiff(SUBSCRIBER, PROFILE, repoId, idOf(current, 'new.txt'), false)).kind, 'text')

  // The tab closes while the counts are read. The file changes afterwards, and the patch command is never started.
  let closed = false
  h.afterCommand(run => panel.inTask(run) && run.args.includes('--numstat'), () => {
    closed = true
    panel.close()
    writeFileSync(join(task, 'b.txt'), 'edited after the tab closed\n')
  })
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repoId, idOf(current, 'b.txt'), false), /no longer a worktree of its repository|not available/)
  assert.equal(closed, true)
  assert.equal(diffs(), 3, 'only the counts ran for the second file')
  // Nothing else is read there either: not an untracked file's contents, and no further command.
  const before = h.runs.filter(panel.inTask).length
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repoId, idOf(current, 'new.txt'), false))
  await assert.rejects(h.service.getLog(SUBSCRIBER, PROFILE, repoId, 10, 0))
  assert.equal(h.runs.filter(panel.inTask).length, before, 'no command ran in the withdrawn worktree')
})

shardedTest('an untracked file\'s contents are not read from a WSL session worktree that is withdrawn during the settings check', { skip }, async (t) => {
  const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n' }, task => writeFileSync(join(task, 'new.txt'), 'untracked\n'))
  const { h, repoId } = panel
  const current = await panel.status()
  let closed = false
  h.afterCommand(run => run.args.includes('extensions.worktreeConfig'), () => { closed = true; panel.close() })
  await assert.rejects(h.service.getDiff(SUBSCRIBER, PROFILE, repoId, idOf(current, 'new.txt'), false), /no longer a worktree of its repository/)
  assert.equal(closed, true, 'the tab closed while the request\'s own settings check ran')
})

shardedTest('accepting a WSL session worktree\'s settings starts no further command once its last session has closed', { skip }, async (t) => {
  const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n' }, (task, f) => {
    // A worktree's settings are its repository's: an include line there is asked about in the worktree's entry too.
    const project = join(task, '..', '..', 'project')
    writeFileSync(join(project, 'shared.gitconfig'), '[user]\n\tname = harmless\n')
    f.plain(project, 'config', 'include.path', '../shared.gitconfig')
  })
  const { h, repoId } = panel
  assert.match(panel.configHash ?? '', /^[0-9a-f]{64}$/, 'the worktree\'s settings need review')
  // Accepting the include line reads the settings again, in more than one command. The tab closes during the first.
  let after = -1
  h.afterCommand(run => run.args[0] === 'config', () => { panel.close(); after = h.runs.length })
  await assert.rejects(h.service.trust(SUBSCRIBER, PROFILE, repoId, panel.configHash!), /no longer a worktree of its repository/)
  assert.ok(after > 0, 'the tab closed while the settings were read')
  assert.equal(h.runs.length, after, 'no further command was started')
})

shardedTest('an untracked item stays in a WSL session worktree whose last session closes while its recovery folder is made', { skip: skip || process.platform !== 'linux' }, async (t) => {
  // The real Linux recovery storage, in a private home beside the workspace.
  let storage!: WslRecovery
  let withdraw: (() => void) | null = null
  const panel = await sessionWorktreePanel(t, { 'a.txt': 'one\n' }, task => {
    writeFileSync(join(task, 'keep.txt'), 'mine\n')
    writeFileSync(join(task, 'notes.txt'), 'also mine\n')
    writeFileSync(join(task, 'wait.txt'), 'mine too\n')
  }, {
    recovery: {
      get directory() { return storage.directory },
      prepare: (repo, sources) => storage.prepare(repo, sources),
      verifyStorage: path => storage.verifyStorage(path),
      confirm: async () => true,
      // The storage work is the real one. The tab closes when it is done, which is before the last question is asked.
      move: (repo, source, signal, stillOwned) => storage.move(repo, source, signal, async () => { withdraw?.(); await stillOwned?.() }),
    },
  })
  const { h, repoId, task } = panel
  storage = new WslRecovery(panel.workspace(), h.fixture.root, folder => panel.listed().includes(folder))
  const items = () => existsSync(storage.directory) ? readdirSync(storage.directory).filter(name => name.startsWith('untracked-')) : []

  const first = await panel.status()
  const done = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(first, 'notes.txt')], first.generation)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.equal(existsSync(join(task, 'notes.txt')), false)
  assert.equal(items().length, 1, 'moved into recovery while the session was open')

  // Cancel arrives while the last question before the rename is being answered, with the worktree still listed.
  const second = await panel.status()
  withdraw = () => h.service.cancel(SUBSCRIBER, PROFILE, repoId)
  const stopped = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(second, 'wait.txt')], second.generation)
  assert.equal(stopped.ok, false, stopped.message)
  assert.equal(text(join(task, 'wait.txt')), 'mine too\n', 'a cancelled move leaves the file in the worktree')
  assert.equal(items().length, 1, 'and no recovery folder for it')

  const current = await panel.status()
  withdraw = () => panel.close()
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repoId, [idOf(current, 'keep.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'], result.message)
  assert.match(result.message, /1 of 1 untracked item was not moved/)
  assert.equal(text(join(task, 'keep.txt')), 'mine\n', 'the file is still in the worktree')
  assert.equal(items().length, 1, 'and no recovery folder was left for it')
})

shardedTest('discarding in a WSL session worktree stops when its last session closes while the copy is saved', { skip }, async (t) => {
  let reported: string[] = []
  let workspace = ''
  let closeDuringCopy = false
  const kit = discardKit(t, () => true, {
    sessionWorktrees: () => reported,
    sessionWorktreeOwner: folder => sessionWorktreeCheck(workspace, () => reported)(folder),
    // The clock is read when the copy is made, after every check that comes before it.
    now: () => { if (closeDuringCopy) reported = []; return new Date('2026-10-09T12:00:00.000Z') },
  })
  const h = await harness(t, (f, project) => committed(f, project, { 'a.txt': 'one\n', 'b.txt': 'bee\n' }), kit.options)
  workspace = realpathSync.native(h.project)
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  const task = join(realpathSync.native(join(h.fixture.root, 'project.worktrees')), 'task')
  h.fixture.plain(h.project, 'worktree', 'add', '-q', task, '-b', 'task')
  writeFileSync(join(task, 'a.txt'), 'my edit\n')
  writeFileSync(join(task, 'b.txt'), 'other edit\n')
  reported = [task]
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = view.repos.find(candidate => candidate.kind === 'worktree')!
  assert.equal(repo.relativePath, task)
  const restores = () => h.runs.filter(run => run.args[0] === 'restore' && run.cwd === task).length

  // While the session stays open the discard goes through.
  const first = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const done = await h.service.discard(SUBSCRIBER, PROFILE, repo.id, [idOf(first, 'b.txt')], first.generation)
  assert.equal(done.ok, true, `${done.reason}: ${done.message}`)
  assert.equal(text(join(task, 'b.txt')), 'bee\n')
  assert.equal(restores(), 1)

  // The tab closes while the copy is made: the copy is kept and nothing is restored.
  const current = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  closeDuringCopy = true
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repo.id, [idOf(current, 'a.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'], result.message)
  assert.match(result.message, /no longer a worktree of its repository\. Nothing was discarded\. A copy of the files is in /)
  assert.equal(text(join(task, 'a.txt')), 'my edit\n', 'the tracked change is intact')
  assert.equal(restores(), 1, 'Git was not asked to restore anything in the dropped worktree')
  const kept = /A copy of the files is in (.+)\.$/.exec(result.message)?.[1] ?? ''
  assert.ok(kept.startsWith(kit.snapshots) && existsSync(kept), `the copy made before the tab closed is kept: ${kept}`)
})

shardedTest('moving untracked items out of a WSL session worktree stops when its last session closes between two of them', { skip }, async (t) => {
  let reported: string[] = []
  let workspace = ''
  const kit: DiscardKit = discardKit(t, () => true, {
    sessionWorktrees: () => reported,
    sessionWorktreeOwner: folder => sessionWorktreeCheck(workspace, () => reported)(folder),
    trash: async (absolute) => {
      kit.trashed.push(absolute)
      renameSync(absolute, join(kit.bin, `${kit.trashed.length}-${basename(absolute)}`))
      reported = []
    },
  })
  const h = await harness(t, (f, project) => committed(f, project, { 'a.txt': 'one\n' }), kit.options)
  workspace = realpathSync.native(h.project)
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  const task = join(realpathSync.native(join(h.fixture.root, 'project.worktrees')), 'task')
  h.fixture.plain(h.project, 'worktree', 'add', '-q', task, '-b', 'task')
  writeFileSync(join(task, 'x.txt'), 'x\n')
  writeFileSync(join(task, 'y.txt'), 'y\n')
  reported = [task]
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const repo = view.repos.find(candidate => candidate.kind === 'worktree')!
  const current = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const result = await h.service.discard(SUBSCRIBER, PROFILE, repo.id, [idOf(current, 'x.txt'), idOf(current, 'y.txt')], current.generation)
  assert.deepEqual([result.ok, result.reason], [false, 'failed'], result.message)
  assert.match(result.message, /1 of 2 untracked items was not moved/)
  assert.match(result.message, /no longer a worktree of its repository/)
  assert.equal(kit.trashed.length, 1, 'only the item moved before the tab closed')
  assert.equal(['x.txt', 'y.txt'].filter(name => existsSync(join(task, name))).length, 1, 'the other is still in the worktree')
})

shardedTest('a WSL workspace\'s panel follows as many session worktrees as its sessions can run in', { skip }, async (t) => {
  let reported: string[] = []
  let workspace = ''
  const h = await harness(t, (f, project) => committed(f, project, { 'a.txt': 'one\n' }), {
    sessionWorktrees: () => reported,
    sessionWorktreeOwner: folder => sessionWorktreeCheck(workspace, () => reported)(folder),
    maxSessionWorktrees: MAX_WSL_SESSION_WORKTREES,
  })
  workspace = realpathSync.native(h.project)
  mkdirSync(join(h.fixture.root, 'project.worktrees'))
  const beside = realpathSync.native(join(h.fixture.root, 'project.worktrees'))
  // One more than a refresh examines without a limit of its own.
  const folders = Array.from({ length: 25 }, (_, index) => join(beside, 'w' + String(index).padStart(2, '0')))
  for (const folder of folders) h.fixture.plain(h.project, 'worktree', 'add', '-q', folder, '-b', folder.slice(-3))
  reported = folders
  assert.equal(validSessionWorktrees(Array.from({ length: MAX_MAX_SESSION_TABS }, (_, index) => '/wt/' + index)), true, 'the host may list one for every tab')
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  assert.deepEqual(view.repos.filter(repo => repo.kind === 'worktree').map(repo => repo.relativePath).sort(), folders)
})

shardedTest('the check for a WSL session worktree needs the folder listed, owned by the workspace\'s repository and exactly the folder named', async () => {
  const folder = '/home/u/repo.worktrees/a'
  const found = { root: folder, mainRoot: '/home/u/repo', name: 'a', branch: 'a', issue: null, gitDir: '/home/u/repo/.git/worktrees/a' }
  let listed = [folder]
  const asked: string[][] = []
  let answer: typeof found | null = found
  let during: (() => void) | undefined
  const check = sessionWorktreeCheck('/home/u/repo/sub', () => listed, async (root, candidate) => { asked.push([root, candidate]); during?.(); return answer })
  assert.equal(await check(folder), found)
  assert.deepEqual(asked, [['/home/u/repo/sub', folder]], 'asked from the workspace\'s folder')
  // Not listed: refused without reading anything.
  assert.equal(await check('/home/u/repo.worktrees/b'), null)
  assert.equal(await check(folder + '/nested'), null)
  assert.equal(asked.length, 1)
  // Not a worktree of the repository.
  answer = null
  assert.equal(await check(folder), null)
  // Followed through a link to another worktree.
  answer = { ...found, root: '/home/u/repo.worktrees/b' }
  assert.equal(await check(folder), null)
  // Dropped by the host while Linux was reading.
  answer = found
  during = () => { listed = [] }
  assert.equal(await check(folder), null)
})

shardedTest('storage inspection keeps dirty worktrees, rechecks activity and tip, and cancels only the requesting window', { skip }, async t => {
  let sessions: Array<string | null> = []
  let terminals: string[] = []
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(project, 'package.json'), '{}')
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-qm', 'initial')
  }, { liveSessionFolders: () => sessions, storageTerminalFolders: () => terminals })
  const root = join(realpathSync.native(h.fixture.root), 'work')
  h.fixture.plain(h.project, 'worktree', 'add', '-qb', 'work', root)
  const commit = () => h.fixture.plain(root, 'commit', '--allow-empty', '-qm', 'work')
  commit()
  const expected = { branch: 'work', headOid: h.fixture.plain(root, 'rev-parse', 'HEAD').trim() }
  writeFileSync(join(root, 'package.json'), '{"dirty":true}')
  mkdirSync(join(root, 'node_modules'))
  writeFileSync(join(root, 'node_modules/.package-lock.json'), '{}')
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const scan = (id = SUBSCRIBER, path = root) => h.service.inspectWorktreeStorage(id, PROFILE, repo.id, 'request', path, expected)
  await assert.rejects(scan(SUBSCRIBER, h.project), /linked worktree/)
  await assert.rejects(scan(SUBSCRIBER, root + '-unknown'), /linked worktree/)
  h.fixture.plain(h.project, 'worktree', 'lock', root)
  await assert.rejects(scan(), /unlocked/)
  h.fixture.plain(h.project, 'worktree', 'unlock', root)
  sessions = [null]
  await assert.rejects(scan(), /unknown/)
  sessions = []
  h.afterCommand(o => o.args.includes('check-ignore'), () => { terminals = [join(root, 'node_modules')] })
  await assert.rejects(scan(), /terminal uses/)
  terminals = []
  const other = SUBSCRIBER + 1
  await h.service.subscribe(other, PROFILE)
  const first = scan()
  const second = scan(other)
  h.service.cancelStorage(other, PROFILE, repo.id, 'stale')
  h.service.unsubscribe(SUBSCRIBER, PROFILE)
  await assert.rejects(first, GitCancelledError)
  assert.equal((await second).candidates[0]?.path, 'node_modules')
  const cancelled = scan(other)
  h.service.cancelStorage(other, PROFILE, repo.id, 'request')
  await assert.rejects(cancelled, GitCancelledError)
  const removing = scan(other)
  const drained = assert.rejects(removing, GitCancelledError)
  await h.service.withWorktreeRemoval(root, async () => { await assert.rejects(scan(other), /unavailable/) })
  await drained
  h.afterCommand(o => o.args.includes('check-ignore'), commit)
  await assert.rejects(scan(other), /checkout changed/)
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), '{"dirty":true}')
  assert.ok(!h.runs.some(run => run.kind === 'write'))
})

shardedTest('a read-only storage report lists caches, offers no move, and reads trust for the selected repository only', { skip }, async t => {
  // What the Linux worker of a WSL workspace sets. The host answers trust questions for the workspace and its session
  // worktrees, never for an unused linked checkout: such a question is rejected, as it is here.
  const reason = 'Moving caches is unavailable in WSL. This report is read-only.'
  const trustFolder = mkdtempSync(join(tmpdir(), 'git-storage-trust-'))
  t.after(() => rmSync(trustFolder, { recursive: true, force: true }))
  const stored = new GitTrustStore(join(trustFolder, 'trust.json'))
  let home = ''
  const asked: string[] = []
  const known = <T>(folder: string, answer: () => Promise<T>): Promise<T> => {
    asked.push(folder)
    return folder.toLowerCase() === home.toLowerCase() ? answer() : Promise.reject(new Error('Could not access WSL Git approvals.'))
  }
  let sessions: Array<string | null> = []
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n.cache/\n')
    writeFileSync(join(project, 'package.json'), '{}')
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-qm', 'initial')
    f.plain(project, 'config', 'core.hooksPath', '.husky/_')
    writeFileSync(join(project, '.git/extra.cfg'), '[advice]\n\tdetachedHead = false\n')
    f.plain(project, 'config', 'include.path', 'extra.cfg')
  }, {
    liveSessionFolders: () => sessions, storageReadOnly: reason,
    trustStore: {
      isTrusted: (folder, hash) => known(folder, () => stored.isTrusted(folder, hash)),
      areIncludesApproved: (folder, hash) => known(folder, () => stored.areIncludesApproved(folder, hash)),
      areHooksApproved: (folder, hash) => known(folder, () => stored.areHooksApproved(folder, hash)),
      trust: (folder, hash) => known(folder, () => stored.trust(folder, hash)),
      approveIncludes: (folder, hash) => known(folder, () => stored.approveIncludes(folder, hash)),
      approveHooks: (folder, hash) => known(folder, () => stored.approveHooks(folder, hash)),
    },
  })
  home = realpathSync.native(h.project)
  const root = join(realpathSync.native(h.fixture.root), 'work')
  h.fixture.plain(h.project, 'worktree', 'add', '-qb', 'work', root)
  const expected = { branch: 'work', headOid: h.fixture.plain(root, 'rev-parse', 'HEAD').trim() }
  mkdirSync(join(root, 'node_modules'))
  writeFileSync(join(root, 'node_modules/.package-lock.json'), '{}')
  mkdirSync(join(root, '.cache'))
  writeFileSync(join(root, '.cache/CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# tool\n')
  writeFileSync(join(root, '.cache/data'), 'x'.repeat(2048))
  const review = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.deepEqual(review.reviewItems.map(item => item.key).sort(), ['core.hookspath', 'include.path'])
  const scan = () => h.service.inspectWorktreeStorage(SUBSCRIBER, PROFILE, review.id, 'request', root, expected)
  await assert.rejects(scan(), /not available/)
  // The include line is accepted first; the file it names brings in nothing more to review.
  let repo = repoAt(await h.service.trust(SUBSCRIBER, PROFILE, review.id, review.configHash!), '.')!
  if (repo.state === 'needs-review') repo = repoAt(await h.service.trust(SUBSCRIBER, PROFILE, repo.id, repo.configHash!), '.')!
  assert.equal(repo.state, 'ready')

  asked.length = 0
  const report = await scan()
  assert.deepEqual(report.candidates.map(item => [item.path, item.kind]).sort(), [['.cache', 'tagged'], ['node_modules', 'dependencies']])
  assert.ok(report.candidates.every(item => item.bytes > 0 && !item.selectionId && !item.readOnlyReason))
  assert.equal(report.readOnlyReason, reason)
  assert.ok(asked.length > 0 && asked.every(folder => folder.toLowerCase() === home.toLowerCase()), 'only the selected repository is asked about')
  const internals = h.service as unknown as { storagePreviews: Map<number, unknown> }
  assert.equal(internals.storagePreviews.size, 0, 'nothing is kept that a move could use')
  await assert.rejects(h.service.recoverWorktreeCaches(SUBSCRIBER, PROFILE, repo.id, 'request', ['selection']),
    (error: Error) => error.message === reason && !(error instanceof GitStaleError))

  // A session of the workspace in the checkout refuses the report. The wording does not point at WSL from inside it.
  sessions = [root]
  await assert.rejects(scan(), /^Error: A Desktop session or terminal uses this worktree\.$/)
  sessions = [null]
  await assert.rejects(scan(), /^Error: A session folder is unknown\. Wait for it or close that session\.$/)
  sessions = [join(root, 'gone')]
  await assert.rejects(scan(), /^Error: A session folder cannot be verified\. Wait for it or close that session\.$/)
  sessions = []

  // Another reason for a read-only report never replaces this one: no change to Git or the checkout allows a move.
  h.fixture.plain(root, 'worktree', 'add', '-qb', 'inner', join(root, 'inner'))
  assert.equal((await scan()).readOnlyReason, reason)
  h.fixture.plain(root, 'worktree', 'remove', '--force', join(root, 'inner'))

  // Settings of its own that nobody reviewed are not covered by the repository's trust.
  h.fixture.plain(h.project, 'config', 'extensions.worktreeConfig', 'true')
  h.fixture.plain(root, 'config', '--worktree', 'core.hooksPath', '.other')
  const again = repoAt(await h.service.rescan(SUBSCRIBER, PROFILE), '.')!
  if (again.state === 'needs-review') await h.service.trust(SUBSCRIBER, PROFILE, again.id, again.configHash!)
  asked.length = 0
  await assert.rejects(scan(), /^Error: Could not verify this worktree\. Its Git settings need review\.$/)
  assert.ok(asked.every(folder => folder.toLowerCase() === home.toLowerCase()))
  assert.ok(!h.runs.some(run => run.kind === 'write'))
})

shardedTest('a merged, unused worktree is removed after confirmation; everything else is refused with the reason and nothing is deleted', { skip }, async (t) => {
  let live: Array<string | null> = []
  let liveFn: () => Array<string | null> = () => live
  let answer = true
  const asked: GitConfirmRequest[] = []
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n')
    writeFileSync(join(project, '.gitignore'), '.env\n')
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-q', '-m', 'init')
  }, { liveSessionFolders: () => liveFn(), confirm: async (_profile, request) => { asked.push(request); return answer } })
  const trees = join(realpathSync.native(h.fixture.root), 'project.worktrees')
  mkdirSync(trees)
  const add = (name: string): string => { const path = join(trees, name); h.fixture.plain(h.project, 'worktree', 'add', '-q', path, '-b', name); return path }
  const done = add('desktop-done-aaaaaa')
  const wip = add('desktop-wip-bbbbbb')
  writeFileSync(join(wip, 'w.txt'), 'work\n')
  h.fixture.plain(wip, 'add', '.')
  h.fixture.plain(wip, 'commit', '-q', '-m', 'unmerged work')
  writeFileSync(join(wip, '.env'), 'do not delete')
  const locked = add('desktop-locked-cccccc')
  h.fixture.plain(h.project, 'worktree', 'lock', locked)
  const dirty = add('desktop-dirty-dddddd')
  writeFileSync(join(dirty, 'untracked.txt'), 'not committed\n')
  const view = await h.service.subscribe(SUBSCRIBER, PROFILE)
  const main = repoAt(view, '.')!
  const list = await h.service.getWorktrees(SUBSCRIBER, PROFILE, main.id)
  // Git lists the main worktree first, then the linked ones by path.
  assert.deepEqual(list.map(entry => [entry.branch, entry.merged, entry.locked !== null]), [['main', null, false], ['desktop-dirty-dddddd', true, false], ['desktop-done-aaaaaa', true, false], ['desktop-locked-cccccc', true, true], ['desktop-wip-bbbbbb', false, false]])
  assert.match(list.find(entry => entry.branch === 'desktop-wip-bbbbbb')?.eligibility?.reason ?? '', /not merged/)
  const remove = (path: string) => h.service.removeWorktree(SUBSCRIBER, PROFILE, main.id, path)
  // Refusals, each leaving the folder in place and asking nothing.
  for (const [path, pattern] of [[realpathSync.native(h.project), /main worktree/], [wip, /not merged/], [locked, /locked/], [join(trees, 'never-existed'), /no longer listed/]] as const) {
    const result = await remove(path)
    assert.equal(result.ok, false, path)
    assert.match(result.message, pattern)
  }
  assert.ok(existsSync(wip) && existsSync(locked))
  live = [null]
  assert.match((await remove(done)).message, /has not reported where it runs/)
  live = [done + sep]
  assert.match((await remove(done)).message, /running in this worktree/)
  // The session reaches the worktree through a junction: a different spelling of the same physical folder.
  const alias = join(h.fixture.root, 'alias-to-done')
  folderLink(alias, done)
  live = [alias]
  assert.match((await remove(done)).message, /running in this worktree/, 'a junction alias is the same folder')
  assert.ok(existsSync(done))
  // A session's folder that cannot be resolved blocks removal too: it might be this one.
  live = [join(h.fixture.root, 'vanished-session-folder')]
  assert.match((await remove(done)).message, /cannot be checked/)
  assert.ok(existsSync(done))
  mkdirSync(join(trees, 'elsewhere'))
  live = [join(trees, 'elsewhere')]
  assert.equal(asked.length, 0, 'nothing asked so far')
  // Declined: nothing happens.
  answer = false
  const declined = await remove(done)
  assert.equal(declined.reason, 'cancelled')
  assert.ok(existsSync(done))
  assert.equal(asked.length, 1)
  assert.equal(asked[0]!.danger, true)
  assert.match(asked[0]!.title, /Remove worktree "desktop-done-aaaaaa"\?/)
  assert.match(asked[0]!.detail, /files Git ignores there/)
  assert.match(asked[0]!.detail, /branch "desktop-done-aaaaaa" is merged and is kept/)
  // Dirty: the preview and the removal check refuse before asking.
  answer = true
  const refusedDirty = await remove(dirty)
  assert.equal(refusedDirty.ok, false)
  assert.equal(refusedDirty.reason, 'local-changes', refusedDirty.message)
  assert.ok(existsSync(join(dirty, 'untracked.txt')), 'nothing was deleted')
  assert.equal(asked.length, 1)
  assert.ok(h.runs.every(run => !(run.args[0] === 'worktree' && run.args[1] === 'remove' && run.args.includes('--force'))), 'never forced')
  // A session starts in the worktree after the window was answered: the attempt is refused and nothing is deleted.
  const racer = new GitService({
    getRuntime: async () => ({ runner: h.fixture.runner, executable: h.fixture.git }), trustStore: h.trustStore,
    resolveProject: (profileId) => profileId === PROFILE ? h.project : null, onChanged: () => {}, debounceMs: 20, fallbackMs: 60_000,
    liveSessionFolders: () => live, confirm: async () => { live = [done]; return true },
  })
  t.after(() => racer.dispose())
  const opened = await racer.subscribe(SUBSCRIBER, PROFILE)
  const raced = await racer.removeWorktree(SUBSCRIBER, PROFILE, repoAt(opened, '.')!.id, done)
  assert.equal(raced.ok, false)
  assert.equal(raced.reason, 'agent-working', raced.message)
  assert.ok(existsSync(done), 'the folder survived the race')
  // A session appears while the final attempt is resolving folders: the first snapshot of that attempt is clean, the
  // re-read after the awaited path reads is not. The pre-confirmation check makes three reads, including the
  // final session snapshot after checking files. The first read of the next check still sees only the known session.
  let reads = 0
  liveFn = () => { reads += 1; return reads >= 5 ? [join(trees, 'elsewhere'), null] : [join(trees, 'elsewhere')] }
  const racedLate = await remove(done)
  assert.equal(racedLate.ok, false)
  assert.equal(racedLate.reason, 'agent-working', racedLate.message)
  assert.match(racedLate.message, /has not reported where it runs/)
  assert.ok(existsSync(done), 'the folder survived the late arrival')
  assert.ok(reads >= 5, `the set was re-read after the path reads (${reads} reads)`)
  liveFn = () => live
  // Finally: removed, folder gone, list shorter, branch kept.
  live = []
  const removed = await remove(done)
  assert.equal(removed.ok, true, removed.message)
  assert.ok(!existsSync(done))
  assert.deepEqual((await h.service.getWorktrees(SUBSCRIBER, PROFILE, main.id)).map(entry => entry.branch), ['main', 'desktop-dirty-dddddd', 'desktop-locked-cccccc', 'desktop-wip-bbbbbb'])
  assert.ok((await h.service.getBranches(SUBSCRIBER, PROFILE, main.id)).some(branch => branch.name === 'desktop-done-aaaaaa'), 'the branch is kept')
})

shardedTest('ancestry removal recognizes a separate common Git directory from another linked checkout', { skip }, async t => {
  let selected = '', current = '', target = ''
  const h = await harness(t, (f, root) => {
    selected = root
    current = join(realpathSync.native(f.root), 'current')
    target = join(realpathSync.native(f.root), 'target')
    f.plain(root, 'init', '-q', '--separate-git-dir', join(f.root, 'git-storage'))
    writeFileSync(join(root, 'tracked.txt'), 'tracked\n')
    f.plain(root, 'add', '.')
    f.plain(root, 'commit', '-qm', 'initial')
    f.plain(root, 'config', 'core.sshCommand', 'ssh -o BatchMode=yes')
    f.plain(root, 'worktree', 'add', '--detach', '-q', current)
    f.plain(root, 'worktree', 'add', '--detach', '-q', target)
  }, { resolveProject: () => selected, confirm: async () => true })
  selected = current
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  assert.equal(repo.state, 'needs-review')
  await h.service.trust(SUBSCRIBER, PROFILE, repo.id, repo.configHash!)
  const view = (await h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id)).find(worktree => worktree.path === target)!
  assert.equal(view.eligibility?.kind, 'ancestry', view.eligibility?.reason ?? '')
  const removed = await h.service.removeWorktree(SUBSCRIBER, PROFILE, repo.id, target, { branch: null, headOid: view.head })
  assert.equal(removed.ok, true, removed.message)
  assert.ok(existsSync(current))
  assert.ok(!existsSync(target))
})

shardedTest('squash worktree removal requires exact GitHub proof and a still-clean, unused checkout', { skip }, async t => {
  const repository = 'fixture/worktrees'
  const repoIdentity = { id: 43, full_name: repository }
  const branch = 'topic/verified'
  let folder = '', tip = '', baseOid = '', mergeOid = '', liveBase = ''
  let live: Array<string | null> = []
  let pullOverride: Record<string, unknown> = {}
  let associations: 'normal' | 'full' | 'unavailable' = 'normal'
  let successfulLookupsBeforeFailure: number | undefined
  let pauseLookup: (() => Promise<void>) | undefined
  let onTrackingRead: (() => void) | undefined
  let duringConfirm: (() => void) | undefined
  let duringFreshEvidence: (() => void) | undefined
  let duringSessionCheck: (() => void) | undefined
  let lockRemoval = false
  let confirmationCount = 0
  let requested = 0
  const removeArgs: Array<readonly string[]> = []
  let fixture: GitFixture
  const h = await harness(t, (f, root) => {
    fixture = f
    folder = join(realpathSync.native(f.root), 'linked-checkout')
    f.plain(root, 'init', '-q')
    writeFileSync(join(root, '.gitignore'), '.env\nnode_modules/\n')
    writeFileSync(join(root, 'tracked.txt'), 'original\n')
    f.plain(root, 'add', '.')
    f.plain(root, 'commit', '-qm', 'initial')
    f.plain(root, 'remote', 'add', 'origin', `https://github.com/${repository}.git`)
    f.plain(root, 'worktree', 'add', '-qb', branch, folder)
    for (const [content, label] of [['intermediate', 'first'], ['finished', 'second']]) {
      writeFileSync(join(folder, 'tracked.txt'), content + '\n')
      f.plain(folder, 'commit', '-qam', label!)
    }
    tip = f.plain(folder, 'rev-parse', 'HEAD').trim()
    f.plain(root, 'merge', '--squash', branch)
    f.plain(root, 'commit', '-qm', 'squashed topic')
    mergeOid = baseOid = liveBase = f.plain(root, 'rev-parse', 'HEAD').trim()
    f.plain(root, 'update-ref', 'refs/remotes/origin/main', baseOid)
  }, {
    getRuntime: async () => ({
      executable: fixture.git,
      runner: { run: async (options: GitRunOptions) => {
        if (options.args[0] === 'worktree' && options.args[1] === 'remove') {
          removeArgs.push(options.args)
          if (lockRemoval) return {
            exitCode: 128, stdout: Buffer.alloc(0), stderr: "fatal: Unable to create 'index.lock': File exists.",
            stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0,
          }
        }
        const result = await fixture.runner.run(options)
        if (options.args[0] === 'for-each-ref' && options.args.includes('refs/remotes/origin')) onTrackingRead?.()
        return result
      } } as GitRunner,
    }),
    liveSessionFolders: () => {
      const action = duringSessionCheck
      duringSessionCheck = undefined
      action?.()
      return live
    },
    confirm: async (_profile, request) => {
      confirmationCount++
      assert.match(request.detail, /PR #21 into main/)
      assert.match(request.detail, /no untracked or ignored files/)
      duringConfirm?.()
      return true
    },
    worktreeGithubApi: async () => async route => {
      requested++
      const pull = {
        number: 21, state: 'closed', merged: true, merged_at: '2025-01-01T00:00:00Z', merge_commit_sha: mergeOid,
        base: { ref: 'main', repo: repoIdentity }, head: { ref: branch, sha: tip, repo: repoIdentity },
      }
      if (route === `repos/${repository}`) return { ...repoIdentity, default_branch: 'main' }
      if (route === `repos/${repository}/branches/main`) return { name: 'main', commit: { sha: liveBase } }
      if (route === `repos/${repository}/commits/${tip}/pulls?per_page=100`) {
        const pause = pauseLookup
        pauseLookup = undefined
        await pause?.()
        if (associations === 'unavailable') throw new Error('GitHub unavailable')
        if (successfulLookupsBeforeFailure !== undefined && successfulLookupsBeforeFailure-- === 0) throw new Error('Unrelated lookup timed out')
        return associations === 'full' ? Array.from({ length: 100 }, () => pull) : [pull]
      }
      if (route === `repos/${repository}/pulls/21`) {
        if (confirmationCount > 0 && duringFreshEvidence) {
          const action = duringFreshEvidence
          duringFreshEvidence = undefined
          await Promise.resolve()
          action()
        }
        return { ...pull, ...pullOverride }
      }
      throw new Error(`Unexpected GitHub route: ${route}`)
    },
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const expected = { branch, headOid: tip }
  const remove = () => h.service.removeWorktree(SUBSCRIBER, PROFILE, repo.id, folder, expected)
  const preview = async () => (await h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id)).find(view => view.branch === branch)!
  const [first, second] = await Promise.all([preview(), preview()])
  assert.equal(first.merged, false, 'the original head is outside the default branch ancestry after the squash')
  assert.equal(first.eligibility?.kind, 'github')
  assert.deepEqual(first, second)
  assert.equal(requested, 6, 'two simultaneous previews coalesce into one repo, tip and PR lookup')
  await preview()
  assert.equal(requested, 6, 'an ordinary refresh reuses the preview proof')
  const earlierRows = Array.from({ length: 12 }, (_, index) => join(realpathSync.native(h.fixture.root), `first-${index}`))
  for (const [index, row] of earlierRows.entries()) h.fixture.plain(h.project, 'worktree', 'add', '-qb', `other-${index}`, row, tip)
  assert.equal((await preview()).eligibility?.kind, 'unverified', 'the worktree beyond the automatic lookup limit is not guessed')
  successfulLookupsBeforeFailure = 1
  const prioritized = await h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id, folder)
  assert.equal(prioritized.find(item => item.branch === branch)?.eligibility?.kind, 'github', 'an unrelated timeout does not discard the prioritized proof')
  successfulLookupsBeforeFailure = undefined
  for (const row of earlierRows.slice(2)) h.fixture.plain(h.project, 'worktree', 'remove', row)
  let enteredLookup!: () => void
  let releaseLookup!: () => void
  const entered = new Promise<void>(resolve => { enteredLookup = resolve })
  const held = new Promise<void>(resolve => { releaseLookup = resolve })
  pauseLookup = async () => { enteredLookup(); await held }
  const automatic = preview()
  await entered
  let trackingReads = 0
  let twoQueued!: () => void
  const queued = new Promise<void>(resolve => { twoQueued = resolve })
  onTrackingRead = () => { if (++trackingReads === 2) twoQueued() }
  const earlier = h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id, earlierRows[1])
  const latest = h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id, folder)
  await queued
  onTrackingRead = undefined
  releaseLookup()
  const [, , latestRows] = await Promise.all([automatic, earlier, latest])
  assert.equal(latestRows.find(item => item.branch === branch)?.eligibility?.kind, 'github', 'the latest selection still gets a turn after both requests wait for a preview')
  for (const row of earlierRows.slice(0, 2)) h.fixture.plain(h.project, 'worktree', 'remove', row)
  associations = 'unavailable'
  const temporaryFailure = await h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id, folder, 'first-check')
  assert.equal(temporaryFailure.find(item => item.branch === branch)?.eligibility?.kind, 'unverified')
  associations = 'normal'
  const retried = await h.service.getWorktrees(SUBSCRIBER, PROFILE, repo.id, folder, 'second-check')
  assert.equal(retried.find(item => item.branch === branch)?.eligibility?.kind, 'github', 'a new explicit request retries a completed failure')

  const blocked = async (pattern: RegExp) => {
    const result = await remove()
    assert.equal(result.ok, false, result.message)
    assert.match(result.message, pattern)
    assert.ok(existsSync(folder), 'a refused removal leaves the checkout in place')
  }
  for (const evidence of [
    { head: { ref: branch, sha: mergeOid, repo: repoIdentity } },
    { head: { ref: branch, sha: tip, repo: { id: 88, full_name: 'fork/worktrees' } } },
    { base: { ref: 'another-branch', repo: repoIdentity } },
    { merge_commit_sha: tip },
  ]) {
    pullOverride = evidence
    await blocked(/Could not verify/)
  }
  pullOverride = {}
  for (const state of ['full', 'unavailable'] as const) {
    associations = state
    await blocked(/Could not verify/)
  }
  associations = 'normal'
  liveBase = tip
  await blocked(/Fetch origin/)
  assert.equal((await preview()).eligibility?.kind, 'unverified', 'a fresh refusal invalidates cached preview evidence')
  liveBase = baseOid

  const beforeLocalRefusals = requested
  live = [null]
  await blocked(/has not reported/)
  mkdirSync(join(folder, 'nested'))
  live = [join(folder, 'nested')]
  await blocked(/running in this worktree/)
  live = []
  for (const path of ['untracked.txt', 'tracked.txt']) {
    writeFileSync(join(folder, path), 'local changes\n')
    await blocked(/ignored files|uncommitted changes/)
    if (path === 'tracked.txt') h.fixture.plain(folder, 'restore', '--', path)
    else rmSync(join(folder, path))
  }
  h.fixture.plain(h.project, 'config', 'extensions.worktreeConfig', 'true')
  h.fixture.plain(folder, 'config', '--worktree', 'core.fsmonitor', 'must-not-run')
  await blocked(/Git settings need review/)
  h.fixture.plain(folder, 'config', '--worktree', '--unset', 'core.fsmonitor')
  assert.equal(requested, beforeLocalRefusals, 'local blockers do not query GitHub')
  h.fixture.plain(folder, 'update-index', '--assume-unchanged', 'tracked.txt')
  writeFileSync(join(folder, 'tracked.txt'), 'hidden local edit\n')
  await blocked(/unchecked paths/)
  h.fixture.plain(folder, 'update-index', '--no-assume-unchanged', 'tracked.txt')
  h.fixture.plain(folder, 'restore', '--', 'tracked.txt')
  writeFileSync(join(folder, '.env'), 'local ignored contents')
  await blocked(/ignored files/)
  rmSync(join(folder, '.env'))
  writeFileSync(join(folder, 'later.txt'), 'new work\n')
  h.fixture.plain(folder, 'add', 'later.txt')
  h.fixture.plain(folder, 'commit', '-qm', 'later local commit')
  await blocked(/changed after it was checked/)
  h.fixture.plain(folder, 'reset', '--keep', tip)

  h.fixture.plain(h.project, 'revert', '--no-edit', mergeOid)
  liveBase = h.fixture.plain(h.project, 'rev-parse', 'HEAD').trim()
  h.fixture.plain(h.project, 'update-ref', 'refs/remotes/origin/main', liveBase)
  await blocked(/reverted/)
  h.fixture.plain(h.project, 'reset', '--keep', baseOid)
  liveBase = baseOid
  h.fixture.plain(h.project, 'update-ref', 'refs/remotes/origin/main', liveBase)

  duringConfirm = () => { duringFreshEvidence = () => writeFileSync(join(folder, '.env'), 'late ignored contents') }
  await blocked(/ignored files/)
  rmSync(join(folder, '.env'))
  duringConfirm = () => { duringSessionCheck = () => writeFileSync(join(folder, '.env'), 'created while checking live sessions') }
  await blocked(/ignored files/)
  assert.equal(readFileSync(join(folder, '.env'), 'utf8'), 'created while checking live sessions')
  rmSync(join(folder, '.env'))
  duringConfirm = () => { duringFreshEvidence = () => { live = [folder] } }
  await blocked(/running in this worktree/)
  live = []
  duringConfirm = () => {
    duringSessionCheck = () => {
      h.fixture.plain(h.project, 'worktree', 'remove', folder)
      h.fixture.plain(h.project, 'worktree', 'add', '-q', folder, branch)
    }
  }
  await blocked(/changed after it was checked/)
  duringConfirm = undefined
  lockRemoval = true
  const locked = await remove()
  assert.equal(locked.ok, false)
  assert.equal(removeArgs.length, 1, 'a GitHub-backed removal does not retry an index lock')
  assert.ok(existsSync(folder))
  lockRemoval = false
  const removed = await remove()
  assert.equal(removed.ok, true, removed.message)
  assert.ok(!existsSync(folder))
  assert.ok(removeArgs.every(args => !args.includes('--force')))
  assert.equal(h.fixture.plain(h.project, 'rev-parse', `refs/heads/${branch}`).trim(), tip)
})

shardedTest('rescan and trust wait for an in-flight refresh to finish instead of joining a pre-mutation refresh', { skip }, async (t) => {
  let discoverCalls = 0
  let releaseSlowStatus: (() => void) | null = null
  let enteredSlowStatus: (() => void) | null = null
  const h = await harness(t, (f, project) => {
    const alpha = join(project, 'alpha')
    mkdirSync(alpha, { recursive: true })
    committed(f, alpha, { 'a.txt': 'one\n' })
  })
  const slowRunner = {
    run: async (options: Parameters<typeof h.fixture.runner.run>[0]) => {
      if (enteredSlowStatus && options.args.includes('status')) {
        const notify = enteredSlowStatus
        enteredSlowStatus = null
        notify()
        await new Promise<void>(resolve => { releaseSlowStatus = resolve })
      }
      return h.fixture.runner.run(options)
    },
  } as unknown as typeof h.fixture.runner

  const custom = new GitService({
    getRuntime: async () => ({ runner: slowRunner, executable: h.fixture.git }),
    trustStore: h.trustStore,
    resolveProject: profileId => profileId === PROFILE ? h.project : null,
    discover: async root => {
      discoverCalls += 1
      return discoverRepos(root)
    },
    onChanged: () => {},
    debounceMs: 10,
    fallbackMs: 60_000,
  })
  t.after(() => custom.dispose())

  const initial = await custom.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(discoverCalls, 1)
  assert.equal(initial.repos.length, 1)

  // 1. Start a background refresh that is already past discovery (`!project.discovered || project.rescanNext`) and blocked in `git status`:
  const slowStarted = new Promise<void>(resolve => { enteredSlowStatus = resolve })
  custom.requestRefresh(PROFILE)
  await slowStarted

  // Create a sibling repository inside the workspace while the background refresh is already past discovery, then call `rescan()`:
  const beta = join(h.project, 'beta')
  mkdirSync(beta, { recursive: true })
  h.fixture.plain(beta, 'init', '-q')
  writeFileSync(join(beta, 'b.txt'), 'beta\n')
  h.fixture.plain(beta, 'config', 'core.sshCommand', 'ssh -i review-key')

  let rescanResolved = false
  const pendingRescan = custom.rescan(SUBSCRIBER, PROFILE).then(view => { rescanResolved = true; return view })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(rescanResolved, false, 'rescan waits for the already-in-flight refresh instead of returning its stale view')
  ;(releaseSlowStatus as (() => void) | null)?.()
  const rescanned = await pendingRescan
  assert.equal(discoverCalls, 2, 'rescan runs a fresh discovery pass after the in-flight refresh finishes')
  const betaRepo = rescanned.repos.find(repo => repo.relativePath === 'beta')
  assert.ok(betaRepo, 'newly created sibling repo is returned by rescan')
  assert.equal(betaRepo.state, 'needs-review')

  // 2. Start another background refresh that has already evaluated `beta` as `needs-review` and is blocked in `alpha`'s `git status`,
  //    then call `trust()` on `beta` and verify `trust()` waits and returns `beta` in `'ready'` state:
  const slowStarted2 = new Promise<void>(resolve => { enteredSlowStatus = resolve })
  custom.requestRefresh(PROFILE)
  await slowStarted2

  let trustResolved = false
  const pendingTrust = custom.trust(SUBSCRIBER, PROFILE, betaRepo.id, betaRepo.configHash!).then(view => { trustResolved = true; return view })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(trustResolved, false, 'trust waits for the in-flight refresh instead of returning needs-review')
  ;(releaseSlowStatus as (() => void) | null)?.()
  const trustedView = await pendingTrust
  assert.equal(trustedView.repos.find(repo => repo.id === betaRepo.id)?.state, 'ready', 'trust runs a fresh refresh after persisting trust')
})

shardedTest('multi-repo summaries expose category counts, linked worktree identity, unavailable isolation, and stale flag on failed refresh', { skip }, async (t) => {
  const h = await harness(t, (f, project) => {
    const alpha = join(project, 'alpha')
    const beta = join(project, 'beta')
    const broken = join(project, 'broken')
    mkdirSync(alpha, { recursive: true })
    mkdirSync(beta, { recursive: true })
    mkdirSync(broken, { recursive: true })
    committed(f, alpha, { 'shared.txt': 'alpha base\n' })
    committed(f, beta, { 'shared.txt': 'beta base\n' })
    // Broken repo: `.git` file does not name a git directory -> unavailable, must not suppress alpha or beta.
    writeFileSync(join(broken, '.git'), 'not a gitdir pointer\n')
    // Linked worktree of alpha inside the workspace.
    const alphaWt = join(project, 'alpha-wt')
    f.plain(alpha, 'worktree', 'add', '-q', alphaWt, '-b', 'wt-branch')
    // Make alpha have staged + unstaged (MM) + untracked changes.
    writeFileSync(join(alpha, 'shared.txt'), 'alpha staged\n')
    f.plain(alpha, 'add', 'shared.txt')
    writeFileSync(join(alpha, 'shared.txt'), 'alpha staged + unstaged\n')
    writeFileSync(join(alpha, 'untracked.txt'), 'new\n')
    // Make alpha-wt have a real merge conflict on shared.txt.
    f.plain(alphaWt, 'branch', 'wt-other')
    writeFileSync(join(alphaWt, 'shared.txt'), 'ours\n')
    f.plain(alphaWt, 'commit', '-qam', 'ours')
    f.plain(alphaWt, 'switch', '-q', 'wt-other')
    writeFileSync(join(alphaWt, 'shared.txt'), 'theirs\n')
    f.plain(alphaWt, 'commit', '-qam', 'theirs')
    f.plain(alphaWt, 'switch', '-q', 'wt-branch')
    assert.throws(() => f.plain(alphaWt, 'merge', 'wt-other'))
    // Two linked worktrees of an unlisted external repo share an opaque worktreeGroup.
    const outside = join(f.root, 'external-mono')
    mkdirSync(outside, { recursive: true })
    committed(f, outside, { 'ext.txt': 'ext\n' })
    f.plain(outside, 'worktree', 'add', '-q', join(project, 'ext-wt-1'), '-b', 'ext-1')
    f.plain(outside, 'worktree', 'add', '-q', join(project, 'ext-wt-2'), '-b', 'ext-2')
  })

  let failDiscovery = false
  const published: GitProjectView[] = []
  const service = new GitService({
    getRuntime: async () => ({ runner: h.fixture.runner, executable: h.fixture.git }),
    trustStore: h.trustStore,
    resolveProject: profileId => profileId === PROFILE ? h.project : null,
    discover: async root => {
      if (failDiscovery) throw new Error('disk temporarily unavailable')
      return discoverRepos(root)
    },
    onChanged: (_sub, _prof, next) => { published.push(next) },
    debounceMs: 20,
    fallbackMs: 60_000,
  })
  t.after(() => service.dispose())

  const view = await service.subscribe(SUBSCRIBER, PROFILE)
  assert.equal(view.stale, false)
  const alpha = repoAt(view, 'alpha')!
  const alphaWt = repoAt(view, 'alpha-wt')!
  const beta = repoAt(view, 'beta')!
  const broken = repoAt(view, 'broken')!
  const ext1 = repoAt(view, 'ext-wt-1')!
  const ext2 = repoAt(view, 'ext-wt-2')!

  assert.equal(alpha.state, 'ready')
  assert.equal(alpha.statusLoaded, true)
  assert.equal(alpha.stagedCount, 1)
  assert.equal(alpha.unstagedCount, 1)
  assert.equal(alpha.untrackedCount, 1)
  assert.equal(alpha.conflictCount, 0)
  assert.equal(alpha.changeCount, 2)
  assert.equal(alpha.linkedWorktree, false)

  assert.equal(alphaWt.state, 'ready')
  assert.equal(alphaWt.statusLoaded, true)
  assert.equal(alphaWt.worktreeOf, alpha.id)
  assert.equal(alphaWt.linkedWorktree, true)
  assert.equal(alphaWt.conflictCount, 1)
  assert.equal(alphaWt.merging, true)

  assert.equal(beta.state, 'ready')
  assert.equal(beta.statusLoaded, true)
  assert.equal(beta.changeCount, 0)
  assert.equal(beta.conflictCount, 0)

  assert.equal(broken.state, 'error')
  assert.equal(broken.statusLoaded, false)
  assert.ok(broken.error)

  assert.equal(ext1.worktreeOf, null)
  assert.equal(ext2.worktreeOf, null)
  assert.equal(ext1.linkedWorktree, true)
  assert.equal(ext2.linkedWorktree, true)
  assert.ok(ext1.worktreeGroup && ext2.worktreeGroup)
  assert.equal(ext1.worktreeGroup.id, ext2.worktreeGroup.id)
  assert.equal(ext1.worktreeGroup.name, 'external-mono')

  // A failed rescan preserves the last snapshot but marks the project view as stale.
  failDiscovery = true
  const staleView = await service.rescan(SUBSCRIBER, PROFILE)
  assert.equal(staleView.stale, true)
  assert.equal(staleView.repos.length, view.repos.length)
  assert.match(staleView.notes.join(' '), /disk temporarily unavailable/)

  // A subsequent non-rescan refresh while discovery is still failing keeps `stale: true` and the error note.
  await service.getStatus(SUBSCRIBER, PROFILE, alpha.id)
  assert.equal(published.at(-1)?.stale, true, 'non-rescan refresh keeps stale while discovery is still failing')
  assert.match(published.at(-1)?.notes.join(' ') ?? '', /disk temporarily unavailable/)

  // Once discovery recovers, a non-rescan refresh retries discovery and clears both `stale` and the error note.
  failDiscovery = false
  await service.getStatus(SUBSCRIBER, PROFILE, alpha.id)
  assert.equal(published.at(-1)?.stale, false, 'non-rescan refresh clears stale once discovery succeeds')
  assert.equal(published.at(-1)?.notes.length, 0, 'recovery clears the earlier discovery error note')
})

shardedTest('staging any kind of file leaves the summary of all changes current, and an edit does not', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    writeFileSync(join(project, 'changed.txt'), 'one\ntwo\n')
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-qm', 'initial files')
    writeStagingFiles(project)
  })
  const repo = repoAt(await h.service.subscribe(7, PROFILE), '.')!
  let { contentStamp } = repo
  const stageAll = async (edited: boolean) => {
    h.fixture.plain(h.project, 'add', '.')
    h.service.requestRefresh(PROFILE)
    const now = await waitFor(() => {
      const last = h.events.length > 0 && repoAt(h.events.at(-1)!, '.')
      return last && last.stagedCount === 12 && !last.unstagedCount && !last.untrackedCount && (last.contentStamp !== contentStamp) === edited && last
    })
    contentStamp = now.contentStamp
  }
  const summary = await summaryAfter(h.fixture.root, PROFILE, { id: repo.id, folder: h.service.repoFolder(7, PROFILE, repo.id) }, {
    readRepoStatus: (profile, sender, id) => h.service.getStatus(sender, profile, id),
    readRepoDiff: (profile, sender, ...args) => h.service.getNotesDiff(sender, profile, ...args),
    openReads: (profile, sender) => h.service.subscribe(sender, profile),
    closeReads: (profile, sender) => h.service.unsubscribe(sender, profile),
  })
  t.after(() => summary.end())
  assert.equal(await summary.outdated(), false)
  await stageAll(false)
  assert.equal(await summary.outdated(), false)
  // Edits beyond the lines that the panel shows count as well.
  const lines = join(h.project, 'many-lines.txt')
  const before = readFileSync(lines, 'utf8')
  writeFileSync(lines, before + 'one more\n')
  await stageAll(true)
  assert.equal(await summary.outdated(), true)
  writeFileSync(lines, before)
  await stageAll(true)
  writeFileSync(join(h.project, 'image.bin'), Buffer.from([0, 1, 2, 3, 4]))
  await stageAll(true)
  assert.equal(await summary.outdated(), null, 'nobody can compare a binary file')
  writeFileSync(join(h.project, 'empty.py'), 'pass\n')
  await stageAll(true)
  assert.equal(await summary.outdated(), true)
})

/** Real Git, notes of both kinds, and a commit with a refreshed view after it. */
async function commitNotesHarness(t: test.TestContext, files: Record<string, string>) {
  const write = (project: string, changed: Record<string, string>) => {
    for (const [path, text] of Object.entries(changed)) writeFileSync(join(project, path), text)
  }
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    write(project, files)
    f.plain(project, 'add', '.')
    f.plain(project, 'commit', '-qm', 'initial files')
  })
  const { id } = repoAt(await h.service.subscribe(7, PROFILE), '.')!
  const notes = commitNotes(h.fixture.root, PROFILE, { id, folder: h.service.repoFolder(7, PROFILE, id) }, {
    readRepoStatus: (profile, sender, repo) => h.service.getStatus(sender, profile, repo),
    readRepoDiff: (profile, sender, ...args) => h.service.getNotesDiff(sender, profile, ...args),
    readCommits: (profile, sender, repo, limit) => h.service.getLog(sender, profile, repo, limit, 0).then(log => log.map(({ hash, subject }) => ({ oid: hash, subject }))),
    readCommitDetails: (profile, sender, ...args) => h.service.getCommitDetails(sender, profile, ...args),
    readCommitDiff: (profile, sender, ...args) => h.service.getCommitNotesDiff(sender, profile, ...args),
    openReads: (profile, sender) => h.service.subscribe(sender, profile),
    closeReads: (profile, sender) => h.service.unsubscribe(sender, profile),
  })
  t.after(() => notes.end())
  const refresh = async () => { await h.service.rescan(7, PROFILE) }
  return {
    h, id, notes, refresh,
    edit: async (changed: Record<string, string>) => { write(h.project, changed); await refresh() },
    git: async (...args: string[]) => { h.fixture.plain(h.project, ...args); await refresh() },
    commit: async (...paths: string[]) => {
      h.fixture.plain(h.project, 'add', ...paths)
      h.fixture.plain(h.project, 'commit', '-qm', 'change')
      await refresh()
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: h.project, encoding: 'utf8' }).trim()
    },
  }
}

shardedTest('notes move to the commit that took their code, also while the file has newer changes', { skip }, async t => {
  const rows = Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1))
  const text = (changed: Record<number, string>) => rows.map((row, i) => changed[i + 1] ?? row).join('\n') + '\n'
  const { notes, edit, git, commit } = await commitNotesHarness(t, { 'later.txt': text({}), 'again.txt': text({}) })
  await edit({ 'later.txt': text({ 2: 'TWO' }) })
  await notes.add('later.txt', 2, 2, 'Capitals')
  const first = await commit('later.txt')
  await edit({ 'later.txt': text({ 2: 'TWO', 24: 'newer work' }) })
  await notes.add('later.txt', 24, 24, 'Newer')
  assert.deepEqual(await notes.committed(first, 'later.txt'), ['Capitals 2-2'])
  assert.deepEqual(await notes.uncommitted('later.txt'), ['Newer 24-24'])

  // The same line was committed, taken back and written again. It is uncommitted, whether staged or not.
  await edit({ 'again.txt': text({ 2: 'TWO' }) })
  const older = await commit('again.txt')
  await edit({ 'again.txt': text({}) })
  await commit('again.txt')
  await edit({ 'again.txt': text({ 2: 'TWO' }) })
  await notes.add('again.txt', 2, 2, 'Once more')
  assert.deepEqual(await notes.committed(older, 'again.txt'), [])
  await git('add', 'again.txt')
  assert.deepEqual(await notes.committed(older, 'again.txt'), [])
  assert.deepEqual(await notes.uncommitted('again.txt', true), ['Once more 2-2'])
})

shardedTest('a note does not move to equal lines that the diff of the commit leaves out or that are there twice', { skip }, async t => {
  const body = (name: string, first: string) => [`function ${name}() {`, `  ${first}`, '  return null', '}', ...Array.from({ length: 20 }, (_, i) => `// ${name} ${i}`)]
  const code = (foo: string, bar: string) => [...body('foo', foo), ...body('bar', bar)].join('\n') + '\n'
  const { notes, edit, commit } = await commitNotesHarness(t, { 'code.ts': code('a()', 'b()'), 'long.txt': 'start\n' })
  await edit({ 'code.ts': code('a()', 'changed()') })
  // An unchanged line that both functions have.
  await notes.add('code.ts', 27, 27, 'Returns nothing')
  await edit({ 'code.ts': code('changed()', 'b()') })
  const other = await commit('code.ts')
  assert.deepEqual(await notes.committed(other, 'code.ts'), [])

  await edit({ 'long.txt': 'start\ntarget\n' })
  await notes.add('long.txt', 2, 2, 'Target')
  await edit({ 'long.txt': ['start', 'target', ...Array.from({ length: 4_038 }, (_, i) => 'row ' + i), 'target'].join('\n') + '\n' })
  const long = await commit('long.txt')
  assert.deepEqual(await notes.committed(long, 'long.txt'), [])
})

shardedTest('a file with secrets stays withheld in the commit that renames it', { skip }, async t => {
  const secret = 'SOME_VALUE=plainsecret\nOTHER=1\nTHIRD=2\n'
  const { h, id, edit, git, commit } = await commitNotesHarness(t, { '.env': secret, 'plain.txt': 'one\ntwo\nthree\n' })
  await git('mv', '.env', 'settings.txt')
  await git('mv', 'plain.txt', 'moved.txt')
  const status = await h.service.getStatus(7, PROFILE, id)
  const staged = await h.service.getNotesDiff(7, PROFILE, id, status.staged.find(entry => entry.path === 'settings.txt')!.id, true, false)
  await edit({ 'new.txt': 'new\n' })
  const oid = await commit('-A')
  const read = (path: string) => h.service.getCommitNotesDiff(7, PROFILE, id, oid, path, false)
  const renamed = await read('settings.txt')
  // The same as while it was staged. The notes service gives a session no text of such a file.
  assert.deepEqual([staged.withheldReason, renamed.withheldReason], ['sensitive-path', 'sensitive-path'])
  assert.equal((await read('moved.txt')).withheldReason, null)
  assert.equal((await read('new.txt')).withheldReason, null)
})

shardedTest('Host Git notes verify staged edits beyond the whole-file preview', { skip }, async t => {
  const h = await harness(t, (f, project) => {
    f.plain(project, 'init', '-q')
    stageNotesFixture(project, f.plain)
  })
  const repo = repoAt(await h.service.subscribe(SUBSCRIBER, PROFILE), '.')!
  const status = await h.service.getStatus(SUBSCRIBER, PROFILE, repo.id)
  const entry = status.staged.find(item => item.path === 'large.cc')!
  const preview = await h.service.getDiff(SUBSCRIBER, PROFILE, repo.id, entry.id, true, true)
  assert.equal(preview.truncated, true)
  assert.ok(Buffer.byteLength(preview.text) <= 512 * 1024)
  assert.doesNotMatch(preview.text, /stagedValue/)
  // On macOS the temporary directory can be an alias for the discovered root.
  const folder = h.service.repoFolder(SUBSCRIBER, PROFILE, repo.id)
  assert.equal(realpathSync.native(folder), realpathSync.native(h.project))
  await checkStagedNotes(h.fixture.root, PROFILE, repo.id, folder, {
    readRepoStatus: async () => status,
    readRepoDiff: (profile, sender, ...args) => h.service.getNotesDiff(sender, profile, ...args),
    openReads: (profile, sender) => h.service.subscribe(sender, profile),
    closeReads: (profile, sender) => h.service.unsubscribe(sender, profile),
  })
})
