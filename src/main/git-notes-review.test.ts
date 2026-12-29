import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { numberDiffLines } from './git-diff-lines.js'
import { GitDiffNotesService, gitDiffNotesStorePath, parseGitNotesRequest, type GitDiffNotesChangedEvent, type GitDiffNotesDeps } from './git-diff-notes.js'
import { gitNotesInstructions, GIT_NOTES_HELPER_PS, GIT_NOTES_HELPER_SH, WSL_GIT_NOTES_GUIDE } from './git-notes-helper.js'
import { composeExplainAllPrompt, PROMPT_BUDGET } from './git-prompt.js'
import { changeRuns, coverChanges, defaultRepo } from './git-notes-review.js'
import type { GitDiffKind, GitEntryView, GitNotesDiff, GitNotesWithheldReason, GitProjectView, GitRepoStatusView, GitRepoSummary } from './git-types.js'

const PROFILE = 'a1b2c3d4e5f60718'
const HUNK = ['@@ -1,6 +1,7 @@', ' one', '-two', '+TWO', '+two and a half', ' three', '-four', ' five', '+six', ' seven'].join('\n')

interface TestFile { path: string; staged?: boolean; text?: string; kind?: GitDiffKind; withheld?: GitNotesWithheldReason; directory?: boolean }

async function fixture(t: TestContext) {
  const userData = await mkdtemp(join(tmpdir(), 'git-notes-review-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  const state = {
    files: [{ path: 'a.ts', text: HUNK }, { path: 'b.ts', text: HUNK, staged: true }] as TestFile[],
    sessionFolder: null as string | null, access: true, repoState: 'ready' as GitRepoSummary['state'], reads: 0, fail: false,
    stamp: 'stamp-1', opened: 0, beforeStatus: async (): Promise<void> => {},
  }
  const repos = [
    { id: 'repo-1', name: 'demo', folder: '/work/demo', kind: 'project', branch: 'main' },
    { id: 'repo-2', name: 'demo-fix', folder: '/work/demo-fix', kind: 'worktree', branch: 'fix' },
  ] as GitRepoSummary[]
  const held = new Set<number>()
  const changed: GitDiffNotesChangedEvent[] = []
  const deps: GitDiffNotesDeps = {
    userData,
    resolveTab: () => null, tabOwner: () => null,
    canAccessSharedTab: () => state.access, sessionExists: () => true, sessionFolder: () => state.sessionFolder,
    openReads: async (_profile, subscriber) => { state.opened++; held.add(subscriber); return { repos } as GitProjectView },
    closeReads: (_profile, subscriber) => { held.delete(subscriber) },
    resolveRepoFolder: async (_profile, _sender, id) => repos.find(repo => repo.id === id) ?? null,
    readRepoStatus: async (_profile, _sender, id) => {
      await state.beforeStatus()
      const repo = repos.find(candidate => candidate.id === id)!
      const entries = state.files.map((file, index) => ({ id: 'e1-' + index, path: file.path, originalPath: null, kind: 'changed',
        index: 'M', worktree: 'M', isDirectory: file.directory === true, submodule: false }) as GitEntryView)
      return { repoId: id, generation: 1, summary: { ...repo, state: state.repoState, contentStamp: state.stamp }, truncated: false, totalEntries: entries.length,
        staged: entries.filter((_, i) => state.files[i]!.staged), unstaged: entries.filter((_, i) => !state.files[i]!.staged),
        untracked: [], conflicted: [] } as unknown as GitRepoStatusView
    },
    readRepoDiff: async (_profile, _sender, _id, entryId) => {
      state.reads++
      if (state.fail) throw new Error('Git failed')
      const file = state.files[Number(entryId.slice(3))]!
      return { entryId, path: file.path, kind: file.kind ?? 'text', text: file.text ?? '', truncated: false, added: 1, deleted: 1,
        withheldReason: file.withheld ?? null, redactedKeys: [] } as GitNotesDiff
    },
    onChanged: event => changed.push(event),
  }
  const service = new GitDiffNotesService(deps)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ask = (request: unknown, session = 'session-a', owner = 'owner-a'): Promise<any> => service.handleCliRequest(session, PROFILE, owner, request)
  const open = async () => {
    const { targets } = await ask({ action: 'targets' })
    return ask({ action: 'open', targetId: targets[0].targetId })
  }
  return { service, deps, state, held, changed, ask, open, userData }
}

const note = (side: 'new' | 'old', startLine: number, endLine = startLine) => ({ side, startLine, endLine, title: 'Title', body: 'What it does' })

test('one change is one contiguous run of added and deleted lines', () => {
  const lines = numberDiffLines(HUNK.split('\n'))
  assert.deepEqual(changeRuns(lines), [{ old: { from: 2, to: 2 }, new: { from: 2, to: 3 } }, { old: { from: 4, to: 4 } }, { new: { from: 6, to: 6 } }])
  assert.deepEqual(coverChanges(lines, []), { changes: 3, explained: 0,
    missing: [{ side: 'new', startLine: 2, endLine: 3 }, { side: 'old', startLine: 4, endLine: 4 }, { side: 'new', startLine: 6, endLine: 6 }] })
  assert.equal(coverChanges(lines, [note('old', 2)]).explained, 1, 'either side of a change')
  assert.equal(coverChanges(lines, [note('new', 3, 6)]).explained, 2, 'one note over two changes')
  assert.equal(coverChanges(lines, [note('new', 4)]).explained, 0, 'a deletion is not on the new side')
  const noNewline = numberDiffLines(['@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file'])
  assert.equal(changeRuns(noNewline).length, 1)
})

test('the repository of the session comes first, the deepest one when they are nested', () => {
  const repo = (folder: string, kind = 'nested') => ({ folder, kind }) as GitRepoSummary
  const repos = [repo('/w/a/inner'), repo('/w/a', 'project'), repo('/w/a-fix', 'worktree')]
  assert.equal(defaultRepo(repos, '/w/a-fix')?.folder, '/w/a-fix')
  assert.equal(defaultRepo(repos, '/w/a/inner/src')?.folder, '/w/a/inner')
  assert.equal(defaultRepo(repos, '/elsewhere')?.folder, '/w/a')
  assert.equal(defaultRepo(repos, null)?.folder, '/w/a')
  assert.equal(defaultRepo([repo('C:\\Work\\App')], 'c:/work/app/src')?.folder, 'C:\\Work\\App')
  assert.equal(defaultRepo([], null), undefined)
})

test('a chat request explains all changes without an open diff: targets, open, list, add, summary', async t => {
  const fx = await fixture(t)
  fx.state.sessionFolder = '/work/demo-fix'
  const { targets } = await fx.ask({ action: 'targets' })
  assert.deepEqual(targets.map((target: { repoFolder: string; default: boolean; changedFiles: string }) => [target.repoFolder, target.default, target.changedFiles]),
    [['/work/demo-fix', true, '2'], ['/work/demo', false, '2']])
  const review = await fx.ask({ action: 'open', targetId: targets[0].targetId })
  assert.equal(review.repoFolder, '/work/demo-fix')
  assert.equal(review.unexplainedChanges, 6)
  const [staged, working] = review.files
  assert.deepEqual([staged.path, staged.staged, working.path, working.staged], ['b.ts', true, 'a.ts', false])
  await assert.rejects(fx.ask({ action: 'add', contextId: working.contextId, notes: [note('new', 2)] }), /Read the diff with list review-/)
  await assert.rejects(fx.ask({ action: 'add', contextId: review.reviewId, notes: [note('new', 2)] }), /one file at a time/)
  assert.match((await fx.ask({ action: 'list', contextId: working.contextId })).diff, /new:2 \+TWO/)
  const { added } = await fx.ask({ action: 'add', contextId: working.contextId, notes: [note('new', 2, 3), note('old', 4)] })
  assert.equal(added.length, 2)
  const saved = await fx.ask({ action: 'summary', contextId: review.reviewId, text: 'Names are in capitals. token ghp_123456789012345678901234567890123456' })
  assert.equal(saved.unexplainedChanges, 4)
  assert.deepEqual(saved.files.find((file: { path: string }) => file.path === 'a.ts').unexplained, [{ side: 'new', startLine: 6, endLine: 6 }])
  const overview = await fx.service.overview(PROFILE, 10, 'repo-2')
  assert.match(overview.summary!.text, /^Names are in capitals/)
  assert.doesNotMatch(overview.summary!.text, /ghp_/)
  assert.equal(overview.summary!.outdated, false)
  assert.equal((await fx.service.overview(PROFILE, 10, 'repo-1')).summary, null, 'another repository has its own')
  // The panel can show it after a restart, and says when the code moved on.
  const later = new GitDiffNotesService(fx.deps)
  assert.equal((await later.overview(PROFILE, 10, 'repo-2')).summary?.outdated, false)
  fx.state.files[1]!.text = HUNK.replace('+six', '+SIX')
  assert.equal((await later.overview(PROFILE, 10, 'repo-2')).summary?.outdated, true)
  await later.clearSummary(PROFILE, 10, 'repo-2')
  assert.equal((await later.overview(PROFILE, 10, 'repo-2')).summary, null)
  assert.ok(fx.changed.some(event => event.repoFolder === '/work/demo-fix' && event.path === undefined))
})

test('files that no note can explain are listed with the reason and never counted as explained', async t => {
  const fx = await fixture(t)
  fx.state.files = [{ path: 'a.ts', text: HUNK }, { path: 'logo.png', kind: 'binary' }, { path: '.env', text: HUNK, withheld: 'sensitive-path' },
    { path: 'big.json', kind: 'too-large' }, { path: 'nested/', directory: true }, { path: 'merge.ts', text: HUNK, withheld: 'combined-diff' }]
  const review = await fx.open()
  assert.deepEqual(review.files.map((file: { path: string; reason?: string }) => [file.path, file.reason]), [['a.ts', undefined], ['logo.png', 'binary'],
    ['.env', 'sensitive-path'], ['big.json', 'too-large'], ['nested/', 'directory'], ['merge.ts', 'combined-diff']])
  assert.deepEqual(review.files.map((file: { contextId?: string }) => !!file.contextId), [true, false, false, false, false, false])
  assert.equal(review.unexplainedChanges, 3)
  assert.doesNotMatch(JSON.stringify(review), /TWO/, 'the list carries no code')
})

test('a file that could not be read leaves open whether the summary is outdated', async t => {
  const fx = await fixture(t)
  const review = await fx.open()
  await fx.ask({ action: 'summary', contextId: review.reviewId, text: 'Done' })
  fx.state.fail = true
  const overview = await fx.service.overview(PROFILE, 10, 'repo-1')
  assert.equal(overview.summary?.outdated, null)
  assert.ok(overview.files.every(file => file.reason === 'unavailable'))
  fx.state.fail = false
  assert.equal((await fx.service.overview(PROFILE, 10, 'repo-1')).summary?.outdated, false)
  fx.state.fail = true
  await fx.ask({ action: 'summary', contextId: review.reviewId, text: 'Written while Git failed' })
  assert.equal((await fx.service.overview(PROFILE, 10, 'repo-1')).summary?.outdated, false, 'a file that can never be read is no difference')
  fx.state.fail = false
  const later = new GitDiffNotesService(fx.deps)
  assert.deepEqual({ ...(await later.overview(PROFILE, 10, 'repo-1')).summary, savedAt: '' }, { text: 'Written while Git failed', savedAt: '', outdated: null })
})

test('staging does not make a summary outdated, also for a new file, but an edit does', async t => {
  const fx = await fixture(t)
  const added = ['@@ -0,0 +1,2 @@', '+one', '+two']
  fx.state.files = [{ path: 'a.ts', text: HUNK }, { path: 'new.ts', text: ['diff --git a/new.ts b/new.ts', '--- /dev/null', '+++ b/new.ts', ...added].join('\r\n') }]
  const review = await fx.open()
  await fx.ask({ action: 'summary', contextId: review.reviewId, text: 'Done' })
  const outdated = async () => (await fx.service.overview(PROFILE, 10, 'repo-1')).summary?.outdated
  fx.state.stamp = 'stamp-2'
  fx.state.files = [{ path: 'new.ts', staged: true, text: ['diff --git a/new.ts b/new.ts', 'new file mode 100644', 'index 0000000..814f4a4', '--- /dev/null', '+++ b/new.ts', ...added].join('\n') },
    { path: 'a.ts', staged: true, text: HUNK }]
  assert.equal(await outdated(), false)
  fx.state.files[1]!.text = HUNK.replace('+six', '+SIX')
  assert.equal(await outdated(), true)
  fx.state.files = [{ path: 'a.ts', text: HUNK }]
  assert.equal(await outdated(), true, 'a file less')
})

test('a changed binary file or one beyond the limit leaves open whether the summary is outdated', async t => {
  const fx = await fixture(t)
  for (const files of [[{ path: 'logo.png', kind: 'binary' as const }], Array.from({ length: 305 }, (_, i) => ({ path: `f${i}.ts`, text: HUNK }))]) {
    fx.state.files = files
    const review = await fx.open()
    await fx.ask({ action: 'summary', contextId: review.reviewId, text: 'Done' })
    const outdated = async () => (await new GitDiffNotesService(fx.deps).overview(PROFILE, 10, 'repo-1')).summary?.outdated
    assert.equal(await outdated(), false)
    fx.state.stamp += '-edited'
    assert.equal(await outdated(), null)
  }
})

test('looking for targets opens the reads once, and nothing stays from a call that failed or ended', async t => {
  const fx = await fixture(t)
  const { targets } = await fx.ask({ action: 'targets' })
  assert.equal(fx.state.opened, 1)
  fx.state.repoState = 'needs-review'
  await assert.rejects(fx.ask({ action: 'open', targetId: targets[0].targetId }), /settings need a review/)
  assert.equal(fx.held.size, 0, 'a request whose ID nobody got is gone')
  fx.state.repoState = 'ready'
  for (const end of [() => fx.service.endSession('session-a'), () => fx.service.invalidateWorkspace(PROFILE)]) {
    fx.state.beforeStatus = async () => { fx.state.beforeStatus = async () => {}; end() }
    const late = await fx.ask({ action: 'targets' })
    await assert.rejects(fx.ask({ action: 'open', targetId: late.targets[0].targetId }), /no longer valid/)
  }
})

test('files keep their number while others come and go, and more than the limit is reported', async t => {
  const fx = await fixture(t)
  const first = await fx.open()
  const contextOf = (review: typeof first, path: string) => review.files.find((file: { path: string }) => file.path === path)?.contextId
  fx.state.files = [{ path: 'new.ts', text: HUNK }, { path: 'a.ts', text: HUNK }]
  const second = await fx.ask({ action: 'list', contextId: first.reviewId })
  assert.equal(contextOf(second, 'a.ts'), contextOf(first, 'a.ts'))
  assert.equal(contextOf(second, 'new.ts'), first.reviewId + '.3')
  await assert.rejects(fx.ask({ action: 'list', contextId: first.reviewId + '.9' }), /no such file/)
  await assert.rejects(fx.ask({ action: 'list', contextId: contextOf(first, 'b.ts') }), /no longer in this Git view/)
  fx.state.files = Array.from({ length: 305 }, (_, i) => ({ path: `f${i}.ts`, text: HUNK }))
  const many = await fx.ask({ action: 'list', contextId: first.reviewId })
  assert.equal(many.files.length, 300)
  assert.equal(many.moreFiles, 5)
})

test('a target and a review belong to one session, end with it, and need access to the panel', async t => {
  const fx = await fixture(t)
  const { targets } = await fx.ask({ action: 'targets' })
  assert.equal(fx.held.size, 0, 'looking for targets keeps no reads open')
  const targetId = targets[0].targetId
  await assert.rejects(fx.ask({ action: 'open', targetId }, 'session-b'), /no longer valid/)
  const review = await fx.ask({ action: 'open', targetId })
  const file = review.files[0].contextId
  await assert.rejects(fx.ask({ action: 'list', contextId: file }, 'session-b'), /expired or ended/)
  await assert.rejects(fx.ask({ action: 'summary', contextId: review.reviewId, text: 'x' }, 'session-b'), /expired or ended/)
  await assert.rejects(fx.ask({ action: 'list', contextId: file }, 'session-a', 'owner-b'), /expired or ended/)
  const again = await fx.open()
  assert.equal(fx.held.size, 1)
  fx.service.endSession('session-a')
  assert.equal(fx.held.size, 0)
  await assert.rejects(fx.ask({ action: 'list', contextId: again.reviewId }), /expired or ended/)
  await assert.rejects(fx.ask({ action: 'open', targetId }), /no longer valid/)
  fx.state.access = false
  await assert.rejects(fx.ask({ action: 'targets' }), /cannot read the Git panel/)
})

test('a repository whose settings wait for review is named but cannot be opened', async t => {
  const fx = await fixture(t)
  fx.state.repoState = 'needs-review'
  const { targets } = await fx.ask({ action: 'targets' })
  assert.ok(targets.every((target: { targetId?: string; unavailable?: string }) => !target.targetId && /review the settings/.test(target.unavailable!)))
  await assert.rejects(fx.service.overview(PROFILE, 10, 'repo-1'), /settings need a review/)
})

test('counting saves nothing, and saved notes from before summaries still load', async t => {
  const fx = await fixture(t)
  await fx.service.overview(PROFILE, 10, 'repo-1')
  await assert.rejects(readFile(gitDiffNotesStorePath(fx.userData, PROFILE)), { code: 'ENOENT' })
  assert.deepEqual(fx.changed, [])
})

test('the request, the guides and every helper teach the same steps, and a summary survives the trip through the shell', async () => {
  const id = 'review-' + 'a'.repeat(32)
  for (const [platform, wsl] of [['win32', false], ['linux', false], ['win32', true]] as const) {
    const prompt = composeExplainAllPrompt({ reviewId: id, repoName: 'n'.repeat(5_000), folder: 'f'.repeat(20_000), platform, wsl })
    assert.ok(prompt.length <= PROMPT_BUDGET)
    assert.match(prompt, /^[\n\x20-\x7e]+$/)
    assert.ok(prompt.includes('list ' + id) && prompt.includes('summary ' + id))
    assert.equal(prompt.includes('powershell.exe'), platform === 'win32' && !wsl)
    assert.match(prompt, /Not tested/)
    assert.match(prompt, /Do NOT edit source files/)
  }
  for (const guide of [gitNotesInstructions('win32'), gitNotesInstructions('linux'), WSL_GIT_NOTES_GUIDE]) {
    assert.match(guide, /run targets, which needs no open diff.*open TARGET_ID.*summary REVIEW_ID TEXT_FILE/)
  }
  for (const helper of [GIT_NOTES_HELPER_PS, GIT_NOTES_HELPER_SH]) for (const word of ['targets', 'open', 'summary']) assert.ok(helper.includes(word))
})

test('requests for all changes accept only IDs that Desktop issued', () => {
  const id = 'review-' + 'a'.repeat(32)
  assert.deepEqual(parseGitNotesRequest({ action: 'targets' }), { action: 'targets' })
  assert.equal(parseGitNotesRequest({ action: 'list', contextId: id + '.12', page: 2 }).action, 'list')
  assert.equal(parseGitNotesRequest({ action: 'summary', contextId: id, text: 'Done' }).action, 'summary')
  for (const invalid of [{ action: 'targets', path: '/x' }, { action: 'open' }, { action: 'open', targetId: '/work/demo' },
    { action: 'open', targetId: 'target-' + 'a'.repeat(32), path: 'x' }, { action: 'list', contextId: id + '.0' }, { action: 'list', contextId: id + '.1/../x' },
    { action: 'summary', contextId: id + '.1', text: 'x' }, { action: 'summary', contextId: id, text: ' ' },
    { action: 'delete', noteId: 'n-12345678', contextId: id }]) assert.throws(() => parseGitNotesRequest(invalid), JSON.stringify(invalid))
})
