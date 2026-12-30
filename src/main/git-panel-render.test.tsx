import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { fixBlocker } from './session-task.js'
import type { GitDiffNote } from './git-diff-notes.js'
import { GitNotesBar, GitNotesLimit, mergeNoteThreads } from '../renderer/components/GitNotesBar.js'
import { GitNotesOverviewView } from '../renderer/components/GitNotesOverview.js'
import type { GitNotesOverview as GitNotesOverviewData } from './git-notes-review.js'
import { CommentRecovery, GitDiffView, createCommentDraft, createNoteDrafts, diffChangeSignature, diffCommentKey, diffLineKind, noteRows, numberDiffLines, selectedDiffRows } from '../renderer/components/GitDiffView.js'
import { GitMarkedBar, GitNotesNotice, GitPanel, RepoRow, acquireGitProjectSubscription, applyGitNoteAskOutcome, applyGitNotesRequestOutcome, canDiscard, draftOf, gitNotesAccess, pastedResolve, pickRepo, sessionWorktreeRepo, wslResolveOffered } from '../renderer/components/GitPanel.js'
import { GitRepoOverview, groupOverviewRepos, overviewBranchLabel, overviewStatus } from '../renderer/components/GitRepoOverview.js'
import { UnsentText } from '../renderer/components/UnsentInput.js'
import type { GitMarkedBarProps, GitPanelIpcClient } from '../renderer/components/GitPanel.js'
import { deliverBrowserPrompt, screenshotNotice, screenshotTitle } from '../renderer/components/BrowserPanel.js'
import { markedEntries, nextMarks } from '../renderer/git-marks.js'
import { GitCommitBox, commitBlocker } from '../renderer/components/GitCommitBox.js'
import type { AmendState } from '../renderer/components/GitCommitBox.js'
import { GitReviewCard } from '../renderer/components/GitReviewCard.js'
import { GitResolveBar, folderWithin, resolveBlocker } from '../renderer/components/GitResolveBar.js'
import type { GitResolveBarProps } from '../renderer/components/GitResolveBar.js'
import { GitSyncBar, pullBlocker, pushBlocker } from '../renderer/components/GitSyncBar.js'
import type { GitSyncBarProps } from '../renderer/components/GitSyncBar.js'
import { GitBranchList, upstreamLabel } from '../renderer/components/GitBranchList.js'
import { CacheRecoveryResult, GitWorktreeList, StorageReport, canInspect, removeBlocker, worktreeFlags } from '../renderer/components/GitWorktreeList.js'
import type { GitBranchListProps } from '../renderer/components/GitBranchList.js'
import { GIT_PANEL_MIN_WIDTH, ProjectDock, SESSION_MIN_WIDTH, dockLayout } from '../renderer/components/ProjectDock.js'
import type { GitBranchView, GitDiffView as GitDiff, GitProjectView, GitRepoSummary, GitWorktreeView } from './git-types.js'
import { GIT_OPEN_CANCELLED, GIT_SUBSCRIPTION_MISSING } from './git-types.js'

const diff = (text: string, extra: Partial<GitDiff> = {}): GitDiff => ({ entryId: 'e1-0', path: 'a.ts', kind: 'text', text, truncated: false, added: 1, deleted: 1, ...extra })

test('the notes notice distinguishes a clipped preview, inspection failure, changed snapshots and a sensitive file', () => {
  const notice = (reason: Parameters<typeof GitNotesNotice>[0]['reason'], wholeFile = false) =>
    renderToStaticMarkup(<GitNotesNotice reason={reason} wholeFile={wholeFile} />)
  assert.match(notice('whole-file-truncated', true), /role="status".*Turn off Whole file/)
  assert.match(notice('whole-file-truncated'), /too large to verify/)
  assert.doesNotMatch(notice('whole-file-truncated'), /secret|sensitive|Turn off/)
  assert.match(notice('snapshot-mismatch'), /did not match.*Rescan repositories/)
  assert.match(notice('ambiguous-lines'), /Multiple files.*share line numbers/)
  assert.doesNotMatch(notice('ambiguous-lines'), /Rescan|Refresh/)
  assert.match(notice('diff-truncated', true), /staging a smaller change/)
  assert.doesNotMatch(notice('diff-truncated', true), /Turn off Whole file|Rescan/)
  assert.match(notice('unavailable'), /could not verify.*Rescan repositories/)
  assert.match(notice('sensitive-path'), /original path may contain secrets/)
  assert.match(notice('combined-diff'), /combined conflict diff/)
})

test('the worktree a session runs in is found by its folder in a WSL workspace, wherever the panel lists it', () => {
  const repo = (relativePath: string, folder: string, extra: Partial<GitRepoSummary> = {}): GitRepoSummary => ({ relativePath, folder, changeCount: 1, state: 'ready', id: relativePath, kind: 'nested', ...extra } as GitRepoSummary)
  // The workspace is a folder inside the repository. An unrelated repository with changes sorts first, and the
  // session's worktree is listed beside it under its relative path, as any repository found there is.
  const other = repo('a-other', '/home/u/repo/projects/a-other')
  const nested = repo('z-task', '/home/u/repo/projects/z-task', { linkedWorktree: true })
  assert.equal(pickRepo({ repos: [other, nested] } as Parameters<typeof pickRepo>[0], null), other, 'what is shown before the session\'s worktree is looked for')
  assert.equal(sessionWorktreeRepo([other, nested], '/home/u/repo/projects/z-task', true), nested)
  // Beside the repository it is listed under its absolute folder.
  const beside = repo('/home/u/repo.worktrees/task', '/home/u/repo.worktrees/task', { kind: 'worktree' })
  assert.equal(sessionWorktreeRepo([other, beside], beside.folder, true), beside)
  // Linux tells names apart by case, and a repository that is no linked worktree is not the session's.
  assert.equal(sessionWorktreeRepo([other, nested], '/home/u/repo/projects/Z-task', true), undefined)
  assert.equal(sessionWorktreeRepo([other, nested], other.folder, true), undefined)
  // On Windows it is the session worktree listed under that path, in any case, as before.
  const host = repo('D:\\repo.worktrees\\Task', 'D:\\repo.worktrees\\Task', { kind: 'worktree' })
  assert.equal(sessionWorktreeRepo([other, host], 'd:\\repo.worktrees\\task', false), host)
  assert.equal(sessionWorktreeRepo([other, nested], nested.folder, false), undefined)
})

test('the panel keeps showing the repository it showed, until that one goes or the person chooses another', () => {
  const repo = (relativePath: string, changeCount: number): GitRepoSummary => ({ relativePath, changeCount, state: 'ready', id: relativePath } as GitRepoSummary)
  const view = (...repos: GitRepoSummary[]): Parameters<typeof pickRepo>[0] => ({ repos } as Parameters<typeof pickRepo>[0])
  const both = view(repo('a', 1), repo('b', 3))
  assert.equal(pickRepo(both, null)?.relativePath, 'a', 'with no choice and nothing shown yet: the first with changes')
  // The last change in "a" is committed. It is still the one shown, so Commit and Discard do not move onto "b".
  const committed = view(repo('a', 0), repo('b', 3))
  assert.equal(pickRepo(committed, null, 'a')?.relativePath, 'a')
  assert.equal(pickRepo(committed, null)?.relativePath, 'b', 'what it did before, and still does with nothing shown')
  // Changes appearing in another repository do not pull the panel away from a clean one either.
  assert.equal(pickRepo(view(repo('a', 2), repo('b', 0)), null, 'b')?.relativePath, 'b')
  assert.equal(pickRepo(committed, 'b', 'a')?.relativePath, 'b', 'the person\'s own choice comes first')
  assert.equal(pickRepo(view(repo('b', 3)), null, 'a')?.relativePath, 'b', 'a repository that is gone is not kept')
  assert.equal(pickRepo(view(), null, 'a'), null)
})

test('the panel never squeezes the session area below its minimum', () => {
  assert.deepEqual(dockLayout(1400, 420), { panelWidth: 420, takeover: false })
  assert.deepEqual(dockLayout(1400, 100), { panelWidth: GIT_PANEL_MIN_WIDTH, takeover: false }, 'a stored width below the minimum is raised')
  const wide = dockLayout(1000, 900)
  assert.equal(wide.takeover, false)
  assert.equal(wide.panelWidth, 1000 - SESSION_MIN_WIDTH - 6, 'a stored width that is too large is cut back')
  assert.equal(dockLayout(0, 420).takeover, false, 'unmeasured: do not take over')
})

test('a window too narrow for both lets the panel replace the session area', () => {
  const narrowest = GIT_PANEL_MIN_WIDTH + SESSION_MIN_WIDTH + 6
  assert.equal(dockLayout(narrowest, 420).takeover, false)
  assert.deepEqual(dockLayout(narrowest - 1, 420), { panelWidth: null, takeover: true })
  assert.equal(dockLayout(600, 420).takeover, true)
})

test('diff lines are classified for colouring', () => {
  assert.equal(diffLineKind('@@ -1,2 +1,2 @@'), 'hunk')
  assert.equal(diffLineKind('+added'), 'add')
  assert.equal(diffLineKind('-removed'), 'del')
  assert.equal(diffLineKind('+++ b/a.ts'), 'meta')
  assert.equal(diffLineKind('--- a/a.ts'), 'meta')
  assert.equal(diffLineKind('diff --git a/a b/a'), 'meta')
  assert.equal(diffLineKind('index 123..456 100644'), 'meta')
  assert.equal(diffLineKind(' context'), 'context')
  assert.equal(diffLineKind(''), 'context')
})

test('diff content is shown as text and never parsed as markup', () => {
  const hostile = '+<img src=x onerror="alert(1)"><script>alert(2)</script>\n-<b>bold</b> &amp; "quotes"'
  const html = renderToStaticMarkup(<GitDiffView diff={diff(hostile)} />)
  assert.doesNotMatch(html, /<img|<script|<b>/)
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/)
  assert.match(html, /&amp;amp;/)
  assert.match(html, /git-diff-add/)
  assert.match(html, /git-diff-del/)
})

test('non-text diffs show a plain notice', () => {
  for (const [kind, text] of [['binary', /Binary file/], ['directory', /Untracked folder/], ['too-large', /too large/], ['empty', /No textual change/]] as const) {
    assert.match(renderToStaticMarkup(<GitDiffView diff={diff('', { kind })} />), text, kind)
  }
})

test('a long diff renders a bounded number of lines and says so', () => {
  const lines = Array.from({ length: 5_000 }, (_item, index) => `+line ${index}`).join('\n')
  const html = renderToStaticMarkup(<GitDiffView diff={diff(lines)} />)
  assert.equal(html.match(/git-diff-line /g)?.length, 4_000)
  assert.match(html, /Showing the first 4,000 of 5,000 lines/)
  assert.match(renderToStaticMarkup(<GitDiffView diff={diff('+a', { truncated: true })} />), /larger than the panel reads/)
})

test('the dock keeps both hosts mounted when collapsed and leaves the session visible', () => {
  const render = (open: boolean): string => renderToStaticMarkup(
    <ProjectDock open={open} width={420} onWidthChange={() => undefined} panel={() => <aside id="panel">panel</aside>}><div id="session">session</div></ProjectDock>)
  assert.match(render(false), /id="session"/)
  assert.match(render(false), /id="panel"/)
  assert.match(render(false), /class="project-dock-panel" style="display:none/)
  assert.doesNotMatch(render(false), /class="project-dock-main" style="display:none/)
  assert.match(render(true), /id="session"/)
  assert.match(render(true), /id="panel"/)
})

test('the panel starts in a loading state with its controls labelled', () => {
  const html = renderToStaticMarkup(<GitPanel profileId="0123456789abcdef" promptTarget={null} onClose={() => undefined} />)
  assert.match(html, /aria-label="Git"/)
  assert.match(html, /Looking for repositories/)
  assert.match(html, /aria-label="Rescan repositories"/)
  assert.match(html, /aria-label="Close Git panel"/)
  const narrow = renderToStaticMarkup(<GitPanel profileId="0123456789abcdef" promptTarget={null} takeover onClose={() => undefined} />)
  assert.match(narrow, /Close Git panel and return to the session/)
})

test('the review card shows every setting in full, with hidden padding spelled out', () => {
  const hidden = `cat${' '.repeat(220)}; echo HIDDEN-COMMAND > review-marker.txt`
  const html = renderToStaticMarkup(<GitReviewCard items={[{ key: 'filter.review.clean', value: hidden }]} working={false} onTrust={() => undefined} />)
  assert.match(html, /HIDDEN-COMMAND &gt; review-marker\.txt/, 'the command after the padding is on screen')
  assert.match(html, /⟦220 spaces⟧/)
  assert.match(html, /223 characters|2\d\d characters, shown in full/)
  assert.doesNotMatch(html, /cat …|cat…/, 'nothing is cut short')
  assert.doesNotMatch(html, /<button[^>]*disabled/, 'a reviewable setting can be trusted')
})

test('review card values are text, with line breaks and invisible characters named', () => {
  const html = renderToStaticMarkup(<GitReviewCard items={[{ key: 'core.sshcommand', value: `ssh\n<script>alert(1)</script>${String.fromCharCode(0x200b)}` }]} working={false} onTrust={() => undefined} />)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /ssh⟦newline⟧&lt;script&gt;alert\(1\)&lt;\/script&gt;⟦U\+200B⟧/)
})

test('a setting too long to review cannot be trusted from the card', () => {
  const html = renderToStaticMarkup(<GitReviewCard items={[{ key: 'filter.big.clean', value: 'x'.repeat(8_001) }]} working={false} onTrust={() => undefined} />)
  assert.match(html, /too long to review properly/)
  assert.match(html, /<button[^>]*disabled[^>]*>Trust this repository/)
  assert.match(renderToStaticMarkup(<GitReviewCard items={[{ key: 'a.b', value: 'c' }]} working onTrust={() => undefined} />), /<button[^>]*disabled/, 'also disabled while a request is in flight')
})

const commitBox = (overrides: Partial<Parameters<typeof GitCommitBox>[0]> = {}): string => renderToStaticMarkup(
  <GitCommitBox stagedCount={2} conflictCount={0} message="feat: a thing" onMessageChange={() => undefined} busy={null} progress="" canDraft draftTitle="draft"
    onDraft={() => undefined} onCommit={() => undefined} onCancel={() => undefined} hooks={null} onApproveHooks={() => undefined} onDismissHooks={() => undefined} amend={null} onToggleAmend={() => undefined} {...overrides} />)

test('Commit says exactly what it is waiting for', () => {
  assert.equal(commitBlocker(2, 0, 'msg'), null)
  assert.match(commitBlocker(0, 0, 'msg') ?? '', /Stage the files/)
  assert.match(commitBlocker(2, 0, '   ') ?? '', /Write a commit message/)
  assert.match(commitBlocker(2, 1, 'msg') ?? '', /Resolve the conflicts/)
  assert.match(commitBlocker(0, 1, '') ?? '', /Resolve the conflicts/, 'conflicts come first')
})

test('the commit box offers Commit with the file count, and disables it with a reason when it cannot', () => {
  const ready = commitBox()
  assert.match(ready, /Commit 2 files/)
  assert.doesNotMatch(ready, /<button[^>]*disabled[^>]*>Commit 2 files/)
  assert.match(commitBox({ stagedCount: 1 }), /Commit 1 file</)
  const empty = commitBox({ message: '' })
  assert.match(empty, /<button[^>]*disabled[^>]*>Commit 2 files/)
  assert.match(empty, /Write a commit message\./)
  assert.match(commitBox({ stagedCount: 0 }), /Stage the files you want to commit\./)
  assert.match(commitBox({ conflictCount: 2 }), /Resolve the conflicts/)
})

test('selected staged commit has a separate action and confirms the exact paths', () => {
  const selected = { paths: ['one.txt', 'old.txt → new.txt'], confirming: false,
    onRequest: () => {}, onConfirm: () => {}, onCancel: () => {} }
  assert.doesNotMatch(commitBox(), /Commit selected staged files/)
  const ready = commitBox({ selected })
  assert.match(ready, />Commit selected staged files…</)
  assert.match(ready, />Commit 2 files</)
  const confirmation = commitBox({ selected: { ...selected, confirming: true } })
  assert.match(confirmation, /role="alertdialog" aria-label="Commit selected staged files"/)
  assert.match(confirmation, /<li>one\.txt<\/li><li>old\.txt → new\.txt<\/li>/)
  assert.match(confirmation, />Commit selected</)
  assert.match(confirmation, />Cancel</)
  assert.match(commitBox({ selected, amend: { on: true, loading: false, lastMessage: 'base', publishedTo: [], isMerge: false } }), /<button[^>]*disabled[^>]*>Commit selected staged files…/)
})

test('while Git works the box shows its output, offers Cancel and locks the message', () => {
  const working = commitBox({ busy: 'commit', progress: 'lint: checking 12 files\n' })
  assert.match(working, /Committing…/)
  assert.match(working, />Cancel</)
  assert.match(working, /lint: checking 12 files/)
  assert.match(working, /<textarea[^>]*disabled/)
  assert.doesNotMatch(commitBox(), />Cancel</, 'nothing to cancel when idle')
  assert.doesNotMatch(commitBox({ busy: 'stage', progress: '' }), /git-progress/, 'no empty output box')
})

test('an unapproved hook is named in full and must be allowed before the commit goes ahead', () => {
  const html = commitBox({ hooks: ['pre-commit', `evil${String.fromCharCode(0x200b)}-hook`] })
  assert.match(html, /role="alertdialog"/)
  assert.match(html, /pre-commit, evil⟦U\+200B⟧-hook/, 'an invisible character in a hook name is spelled out')
  assert.match(html, />Allow these hooks and commit</)
  assert.match(html, /Don&#x27;t commit|Don&rsquo;t commit|Don’t commit/)
  assert.match(html, /<button[^>]*disabled[^>]*>Commit 2 files/, 'Commit itself waits for the approval')
})

const summary = (overrides: Partial<GitRepoSummary> = {}): GitRepoSummary => ({
  id: 'repo-2', name: 'beta', relativePath: 'beta', folder: 'D:\\one\\beta', merging: false, resolver: null, kind: 'nested', state: 'ready', branch: 'main', detached: false, upstream: null, ahead: null, behind: null,
  changeCount: 0, generation: 1, headOid: null, error: null, reviewItems: [], worktreeOf: null, configHash: null, ...overrides,
})

test('a resolved merge is visible and needs a message even when the index matches HEAD', () => {
  const repo = summary({ merging: true, statusLoaded: true })
  assert.equal(pickRepo({ repos: [summary({ id: 'first' }), repo] } as Parameters<typeof pickRepo>[0], null), repo)
  const row = renderToStaticMarkup(<RepoRow repo={repo} selected={false} onSelect={() => undefined} />)
  assert.match(row, /Merge in progress/)
  assert.match(row, /git-repo-dirty/)
  assert.equal(overviewStatus(repo).label, 'Merge in progress')
  assert.match(overviewStatus(repo, { stale: true }).detail!, /merge in progress/)
  assert.match(overviewStatus({ ...repo, changeCount: 1, stagedCount: 1 }).detail!, /merge in progress.*1 staged/)
  const empty = commitBox({ merging: true, stagedCount: 0, message: '' })
  assert.match(empty, /disabled[^>]*>Finish merge/)
  assert.match(empty, /Write a commit message/)
  assert.match(commitBox({ merging: true, conflictCount: 1 }), /Resolve the conflicts/)
  const ready = commitBox({ merging: true, stagedCount: 0, amend: amendOn(), selected: {
    paths: ['a'], confirming: true, onRequest() {}, onConfirm() {}, onCancel() {},
  } })
  assert.match(ready, />Finish merge</)
  assert.doesNotMatch(ready, /disabled[^>]*>Finish merge|Commit 0 files|Amend the last commit|Commit selected/)
})

test('a repository row is disabled, with the reason, while a write runs elsewhere', () => {
  const idle = renderToStaticMarkup(<RepoRow repo={summary()} selected={false} onSelect={() => undefined} />)
  assert.doesNotMatch(idle, /<button[^>]*disabled/)
  const locked = renderToStaticMarkup(<RepoRow repo={summary()} selected={false} disabled onSelect={() => undefined} />)
  assert.match(locked, /<button[^>]*disabled/)
  assert.match(locked, /Wait for the running Git operation to finish, or cancel it/)
})

const syncBar = (extra: Partial<GitSyncBarProps> = {}): string => renderToStaticMarkup(
  <GitSyncBar upstream="origin/main" ahead={2} behind={3} noBranch={false} locked={false} running={null} progress="" publish={null}
    onSync={() => undefined} onChooseRemote={() => undefined} onPublish={() => undefined} onDismissPublish={() => undefined} onCancel={() => undefined} {...extra} />)

test('the sync bar offers Fetch, Pull and Push with the commit counts, and says why one is unavailable', () => {
  const ready = syncBar()
  assert.match(ready, />Fetch</)
  assert.match(ready, />Pull ↓3</)
  assert.match(ready, />Push ↑2</)
  assert.doesNotMatch(ready, /<button[^>]*disabled/)
  assert.doesNotMatch(ready, />Cancel</, 'nothing to cancel when idle')
  assert.doesNotMatch(syncBar({ behind: 0 }), /<button[^>]*disabled[^>]*>Pull</, 'a pull fetches first, so ↓0 may be out of date')
  assert.match(syncBar({ behind: 0 }), />Pull</)
  assert.match(syncBar({ ahead: 0 }), /<button[^>]*disabled[^>]*>Push</)
  assert.equal(pullBlocker('origin/main', false), null)
  assert.equal(pullBlocker(null, false), 'This branch has no upstream to pull from.')
  assert.equal(pushBlocker('origin/main', 0, false), 'Nothing to push.')
  const firstPush = syncBar({ ahead: null, behind: 0 })
  assert.equal(pushBlocker('origin/main', null, false), null)
  assert.match(firstPush, /Push this branch to origin\/main.*>Push</)
  assert.doesNotMatch(firstPush, /<button[^>]*disabled[^>]*>Push<|null new commit|Nothing to push/)
  assert.match(pullBlocker('origin/main', true) ?? '', /no current branch/)
  assert.match(pushBlocker(null, 0, true) ?? '', /no current branch/)
})

test('a plain click picks one file, Ctrl adds or removes one, and Shift picks a range in the same list', () => {
  const list = ['a', 'b', 'c', 'd']
  const one = nextMarks(null, 'working', 'b', list, 'only')
  assert.deepEqual(one, { side: 'working', paths: ['b'], anchor: 'b' })
  const two = nextMarks(one, 'working', 'd', list, 'toggle')
  assert.deepEqual(two.paths, ['b', 'd'])
  assert.deepEqual(nextMarks(two, 'working', 'b', list, 'toggle').paths, ['d'], 'Ctrl+click on a selected file removes it')
  assert.deepEqual(nextMarks(one, 'working', 'd', list, 'range').paths, ['b', 'c', 'd'])
  assert.deepEqual(nextMarks(nextMarks(null, 'working', 'c', list, 'only'), 'working', 'a', list, 'range').paths, ['a', 'b', 'c'], 'a range runs upwards too')
  assert.deepEqual(nextMarks(two, 'working', 'a', list, 'only').paths, ['a'], 'a plain click starts again')
  assert.deepEqual(nextMarks(two, 'staged', 'a', list, 'toggle'), { side: 'staged', paths: ['a'], anchor: 'a' }, 'staged and unstaged files are never selected together')
  assert.deepEqual(nextMarks(one, 'working', 'x', ['x', 'y'], 'range').paths, ['x'], 'no range across two lists')
})

test('the selection names only the files still on its side, in list order', () => {
  const entries = [{ path: 'a' }, { path: 'b' }, { path: 'c' }]
  assert.deepEqual(markedEntries({ side: 'working', paths: ['c', 'gone', 'a'], anchor: 'a' }, 'working', entries).map(entry => entry.path), ['a', 'c'])
  assert.deepEqual(markedEntries({ side: 'working', paths: ['a'], anchor: 'a' }, 'staged', entries), [])
  assert.deepEqual(markedEntries(null, 'working', entries), [])
})

const markedBar = (extra: Partial<GitMarkedBarProps> = {}): string => renderToStaticMarkup(
  <GitMarkedBar count={3} side="working" discardable={3} disabled={false} onChangeIndex={() => undefined} onDiscard={() => undefined} onClear={() => undefined} {...extra} />)

test('several selected files can be staged, unstaged or discarded together', () => {
  const working = markedBar()
  assert.match(working, /3 selected/)
  assert.match(working, />Stage</)
  assert.match(working, />Discard</)
  assert.match(working, />Clear</)
  assert.match(markedBar({ discardable: 2 }), />Discard 2</, 'says how many when Discard does not apply to them all')
  assert.doesNotMatch(markedBar({ discardable: 0 }), /Discard/)
  const staged = markedBar({ side: 'staged', discardable: 0 })
  assert.match(staged, />Unstage</)
  assert.doesNotMatch(staged, /Discard/)
  assert.equal((markedBar({ disabled: true }).match(/<button[^>]*disabled/g) ?? []).length, 2, 'Stage and Discard wait for the running write; Clear does not')
})

test('a branch with no upstream offers Publish instead of Push, even with nothing ahead', () => {
  const bar = syncBar({ upstream: null, ahead: 0, behind: 0 })
  assert.match(bar, />Publish…</)
  assert.doesNotMatch(bar, /<button[^>]*disabled[^>]*>Publish/)
  assert.match(bar, /<button[^>]*disabled[^>]*>Pull</)
})

test('while a network command runs everything is locked except Cancel, which comes with the output', () => {
  const running = syncBar({ locked: true, running: 'fetch', progress: 'Receiving objects: 40%\n' })
  assert.match(running, />Fetching…</)
  assert.match(running, />Cancel</)
  assert.match(running, /Receiving objects: 40%/)
  assert.equal((running.match(/<button[^>]*disabled/g) ?? []).length, 3, 'Fetch, Pull and Push are all locked')
  assert.match(syncBar({ locked: true, running: 'push' }), />Pushing…</)
  assert.doesNotMatch(syncBar({ locked: true, running: null }), />Cancel</, 'a stage or commit has its own Cancel')
})

test('publishing a branch names the branch and the remote, and is a separate confirmation', () => {
  const asking = syncBar({ upstream: null, publish: { branch: 'feature/x', remotes: ['origin', 'fork'], remote: 'fork' } })
  assert.match(asking, /Publish “feature\/x”\?/)
  assert.match(asking, /cannot determine the upstream/)
  assert.doesNotMatch(asking, /not on any remote yet/)
  assert.match(asking, /<option value="fork" selected="">fork<\/option>/)
  assert.match(asking, /Publish to fork</)
  assert.match(asking, />Not now</)
  assert.doesNotMatch(syncBar(), /alertdialog/, 'no prompt unless a push asked for one')
})

const branch = (extra: Partial<GitBranchView> = {}): GitBranchView => ({ name: 'main', current: false, oid: 'a'.repeat(40), upstream: 'origin/main', ahead: 0, behind: 0, upstreamGone: false, subject: 'work', committedAt: 1, ...extra })
const branchList = (extra: Partial<GitBranchListProps> = {}): string => renderToStaticMarkup(
  <GitBranchList branches={[branch({ name: 'main', current: true }), branch({ name: 'feature/x', upstream: null, ahead: null, behind: null, subject: 'in progress' })]} error={null}
    locked={false} lockedReason={null} newName="" commitDraft="" taskTitle={null} onTaskTitleChange={() => undefined}
    onNewNameChange={() => undefined} onCreate={() => undefined} onSwitch={() => undefined} {...extra} />)

test('the branch list marks the current branch, offers Switch for the others, and shows how far each is from its upstream', () => {
  const list = branchList()
  assert.match(list, /git-branch-current[^>]*>.*main.*current/s)
  assert.equal((list.match(/>Switch</g) ?? []).length, 1, 'no Switch for the current branch')
  assert.match(list, /aria-label="Switch to feature\/x"/)
  assert.match(list, /no upstream/)
  assert.match(list, /origin\/main · in sync/)
  assert.equal(upstreamLabel(branch({ ahead: 2, behind: 1 })), 'origin/main ↑2 ↓1')
  assert.equal(upstreamLabel(branch({ ahead: 0, behind: 3 })), 'origin/main ↓3')
  assert.equal(upstreamLabel(branch({ upstreamGone: true })), 'upstream gone')
  assert.equal(upstreamLabel(branch({ upstream: null, ahead: null, behind: null })), 'no upstream')
})

test('branch names from a repository are shown as text, never as markup', () => {
  const list = branchList({ branches: [branch({ name: '<img src=x onerror=alert(1)>', subject: '<script>boom</script>' })] })
  assert.doesNotMatch(list, /<img|<script/)
  assert.match(list, /&lt;img/)
})

test('creating a branch needs a valid name, and everything is locked while a write runs', () => {
  assert.match(branchList({ newName: '' }), /<button[^>]*disabled[^>]*>Create and switch/)
  assert.doesNotMatch(branchList({ newName: 'idea' }), /<button[^>]*disabled[^>]*>Create and switch/)
  const bad = branchList({ newName: 'has space' })
  assert.match(bad, /<button[^>]*disabled[^>]*>Create and switch/)
  assert.match(bad, /cannot contain spaces/)
  const locked = branchList({ newName: 'idea', locked: true })
  assert.match(locked, /<button[^>]*disabled[^>]*>Create and switch/)
  assert.match(locked, /<button[^>]*disabled[^>]*>Switch</)
  assert.match(locked, /<button[^>]*disabled[^>]*>Suggest name</)
  assert.match(branchList({ locked: true, lockedReason: 'There are no commits yet.' }), /There are no commits yet\./)
})

test('branch suggestions wait for the local branch list while manual creation is available', () => {
  const loading = branchList({ branches: null, newName: 'idea' })
  assert.match(loading, /<button[^>]*disabled[^>]*>Suggest name</)
  assert.doesNotMatch(loading, /<button[^>]*disabled[^>]*>Create and switch/)
  assert.match(branchList(), /<button type="button">Suggest name</)
})

test('the branch list says when it is loading, empty, or failed', () => {
  assert.match(branchList({ branches: null }), /Loading branches…/)
  assert.match(branchList({ branches: [] }), /No branches yet\./)
  assert.match(branchList({ branches: null, error: 'git failed' }), /git failed/)
  assert.doesNotMatch(branchList({ branches: null, error: 'git failed' }), /Loading branches/)
})

test('Discard applies to working-tree changes and untracked items, not to conflicts, submodules or added-only files', () => {
  const entry = (kind: GitRepoSummary['kind'] extends never ? never : 'changed' | 'renamed' | 'unmerged' | 'untracked' | 'ignored', worktree: string, submodule = false) =>
    ({ kind, worktree: worktree as never, submodule })
  for (const yes of [entry('changed', 'M'), entry('changed', 'T'), entry('changed', 'D'), entry('renamed', 'M'), entry('untracked', '?')]) assert.equal(canDiscard(yes), true, JSON.stringify(yes))
  for (const no of [entry('changed', 'A'), entry('changed', '.'), entry('renamed', 'D'), entry('unmerged', 'U'), entry('ignored', '!'), entry('changed', 'M', true)]) assert.equal(canDiscard(no), false, JSON.stringify(no))
})

test('a draft message is only ever the one kept for that repository, whatever the folder is called', () => {
  assert.equal(draftOf({}, 'app'), '')
  assert.equal(draftOf({ app: 'feat: x' }, 'app'), 'feat: x')
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(draftOf({}, name), '', `nothing is kept for ${name}`)
    assert.equal(draftOf({ ['__proto__']: 'kept for the folder named __proto__', [name]: 'draft' }, name), 'draft', name)
  }
  assert.equal(draftOf({ ['__proto__']: 'kept for the folder named __proto__' }, '__proto__'), 'kept for the folder named __proto__')
})

const amendOn = (extra: Partial<AmendState> = {}): AmendState => ({ on: true, loading: false, lastMessage: 'fix: the old message', publishedTo: [], isMerge: false, ...extra })

test('Amend is offered only when there is a commit, and says what it will do', () => {
  assert.doesNotMatch(commitBox(), /Amend the last commit/, 'no checkbox without a commit to amend')
  const off = commitBox({ amend: amendOn({ on: false, lastMessage: null }) })
  assert.match(off, /Amend the last commit/)
  assert.doesNotMatch(off, /<input[^>]*checked/)
  assert.match(off, />Commit 2 files</)
  const on = commitBox({ amend: amendOn(), message: 'fix: better message' })
  assert.match(on, /<input[^>]*checked/)
  assert.match(on, />Amend commit \(\+2 files\)</)
  assert.match(on, /aria-label="Message for the amended commit"/)
  assert.match(commitBox({ amend: amendOn(), stagedCount: 0, message: 'reworded' }), />Amend commit</, 'a message-only amend has no file count')
})

test('Amend says why it is unavailable: loading, a merge, a published commit, or nothing to change', () => {
  const blocker = (amend: AmendState, staged = 1, message = 'new message'): string | null => commitBlocker(staged, 0, message, amend)
  assert.equal(blocker(amendOn()), null)
  assert.equal(blocker(amendOn(), 0, 'reworded'), null, 'a changed message is enough')
  assert.match(blocker(amendOn({ loading: true })) ?? '', /Loading the last commit/)
  assert.match(blocker(amendOn({ lastMessage: null })) ?? '', /Loading the last commit/)
  assert.match(blocker(amendOn({ isMerge: true })) ?? '', /is a merge/)
  assert.match(blocker(amendOn({ publishedTo: ['origin/main', 'origin/dev'] })) ?? '', /already on origin\/main, origin\/dev.*force push/)
  assert.match(blocker(amendOn(), 0, 'fix: the old message') ?? '', /Stage files, or change the message/)
  assert.match(blocker(amendOn(), 1, '   ') ?? '', /Write a commit message/)
  assert.match(commitBlocker(1, 2, 'm', amendOn()) ?? '', /Resolve the conflicts/)
  // The button is disabled with the reason shown.
  const published = commitBox({ amend: amendOn({ publishedTo: ['origin/main'] }) })
  assert.match(published, /<button[^>]*disabled[^>]*>Amend commit/)
  assert.match(published, /already on origin\/main/)
  // Ordinary commits are unchanged.
  assert.equal(commitBlocker(0, 0, 'msg', amendOn({ on: false })), 'Stage the files you want to commit.')
})

test('an amend that needs hook approval says so', () => {
  const html = commitBox({ amend: amendOn(), hooks: ['post-rewrite', 'pre-commit'] })
  assert.match(html, /hooks that an amend would run/)
  assert.match(html, />Allow these hooks and amend</)
  assert.match(html, />Don.t amend</)
})

test('diff lines get their file line numbers from the hunk headers; headers, metadata and no-newline markers get none', () => {
  const numbered = numberDiffLines([
    'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -10,3 +10,4 @@ function f() {', ' context', '-removed', '+added one', '+added two', ' tail', '\\ No newline at end of file',
    '@@ -0,0 +1 @@', '+brand new',
  ])
  assert.deepEqual(numbered.map(line => [line.kind, line.oldLine, line.newLine]), [
    ['meta', null, null], ['meta', null, null], ['meta', null, null], ['hunk', null, null],
    ['context', 10, 10], ['del', 11, null], ['add', null, 11], ['add', null, 12], ['context', 12, 13], ['context', null, null],
    ['hunk', null, null], ['add', null, 1],
  ])
  assert.deepEqual(numberDiffLines(['+before any hunk header']).map(line => [line.oldLine, line.newLine]), [[null, null]])
  assert.deepEqual(numbered.map(diffCommentKey), [null, null, null, null, 'new:10', 'old:11', 'new:11', 'new:12', 'new:13', null, null, 'new:1'])
})

test('a line position and the change signature do not depend on how much context the diff carries', () => {
  const hunks = ['--- a/a.ts', '+++ b/a.ts', '@@ -3,3 +3,3 @@', ' c', '-d', '+D', ' e']
  const whole = ['--- a/a.ts', '+++ b/a.ts', '@@ -1,6 +1,6 @@', ' a', ' b', ' c', '-d', '+D', ' e', ' f']
  const at = (lines: string[], kind: string) => numberDiffLines(lines).find(line => line.kind === kind)?.position
  assert.equal(at(hunks, 'del'), 3.5, 'a deleted line sits just before the new line that follows it')
  assert.equal(at(hunks, 'add'), 4)
  assert.equal(at(whole, 'del'), at(hunks, 'del'))
  assert.equal(at(whole, 'add'), at(hunks, 'add'))
  assert.equal(diffChangeSignature(whole.join('\n')), diffChangeSignature(hunks.join('\n')))
  assert.notEqual(diffChangeSignature(whole.join('\n').replace('+D', '+X')), diffChangeSignature(hunks.join('\n')))
})

test('with comments enabled, numbered lines get a gutter button and existing comments are shown as text under their line', () => {
  const text = '@@ -1,2 +1,3 @@\n context\n-gone\n+<b>new</b>\n\\ No newline at end of file'
  const items = new Map([['new:2', '<img src=x onerror="alert(1)"> make this `safe`'], ['old:2', 'why remove?']])
  const html = renderToStaticMarkup(<GitDiffView diff={diff(text)} comments={{ items, onChange: () => undefined }} />)
  assert.equal(html.match(/git-diff-gutter/g)?.length, 3, 'context, deleted and added lines can be commented; the header and marker cannot')
  assert.equal(html.match(/git-diff-row-commented/g)?.length, 2)
  assert.match(html, /aria-label="Comment on line 1"/)
  assert.match(html, /aria-label="Comment on old line 2"/)
  assert.match(html, /aria-label="Comment on line 2"/)
  assert.doesNotMatch(html, /<img|<b>/)
  assert.match(html, /git-diff-comment-text">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; make this `safe`</)
  assert.match(html, /git-diff-comment-text">why remove\?</)
  assert.match(html, /title="Edit the comment on this line">✎</)
  assert.equal(html.match(/>\+<\/button>/g)?.length, 1, 'the uncommented line offers a plus')
  const refreshing = renderToStaticMarkup(<GitDiffView diff={diff(text)} comments={{ items, refreshing: true, onChange: () => false }} />)
  assert.equal(refreshing.match(/class="git-diff-gutter" disabled/g)?.length, 3)
  assert.equal(refreshing.match(/class="git-diff-comment-edit" disabled/g)?.length, 2)
  const plain = renderToStaticMarkup(<GitDiffView diff={diff(text)} />)
  assert.doesNotMatch(plain, /git-diff-gutter|git-diff-comment/, 'without the comments prop the diff is read-only')
  const cut = renderToStaticMarkup(<GitDiffView diff={diff('+a', { truncated: true })} comments={{ items: new Map(), onChange: () => undefined }} />)
  assert.match(cut, /Lines past this point cannot be commented on/)
})

test('inside a hunk, content starting with +++ or --- is an added or deleted line, not a file header, and counts advance', () => {
  const numbered = numberDiffLines(['--- a/x.c', '+++ b/x.c', '@@ -1,2 +1,2 @@', '---i;', '-old();', '+++i;', '+new();', '--- a/next-file', '+++ b/next-file'])
  assert.deepEqual(numbered.map(line => [line.kind, line.oldLine, line.newLine]), [
    ['meta', null, null], ['meta', null, null], ['hunk', null, null],
    ['del', 1, null], ['del', 2, null], ['add', null, 1], ['add', null, 2],
    ['meta', null, null], ['meta', null, null],
  ])
  assert.deepEqual(numberDiffLines(['@@ -5 +5 @@', '-a', '+b', 'diff --git a/y b/y']).map(line => [line.kind, line.oldLine, line.newLine]),
    [['hunk', null, null], ['del', 5, null], ['add', null, 5], ['meta', null, null]], 'a header without counts is one line each side')
  const html = renderToStaticMarkup(<GitDiffView diff={diff('@@ -1,1 +1,1 @@\n---i;\n+++i;')} comments={{ items: new Map(), onChange: () => undefined }} />)
  assert.equal(html.match(/git-diff-gutter/g)?.length, 2, 'both content lines can be commented')
  assert.match(html, /git-diff-del[^>]*>.*aria-label="Comment on old line 1"/)
  assert.match(html, /git-diff-add[^>]*>.*aria-label="Comment on line 1"/)
})

test('a worktree repository row says so, and the worktree list names branch, folder, flags and the session using it', () => {
  const summary: GitRepoSummary = {
    id: 'repo-2', name: 'desktop-fix-login-abc123', relativePath: 'D:\\one.worktrees\\desktop-fix-login-abc123', folder: 'D:\\one.worktrees\\desktop-fix-login-abc123', merging: false, resolver: null, kind: 'worktree', worktreeOf: 'repo-1', state: 'ready',
    branch: 'desktop-fix-login-abc123', detached: false, upstream: null, ahead: null, behind: null, changeCount: 1, generation: 1, headOid: 'a'.repeat(40),
    error: null, reviewItems: [], configHash: null,
  }
  const row = renderToStaticMarkup(<RepoRow repo={summary} selected onSelect={() => undefined} />)
  assert.match(row, /git-repo-name">desktop-fix-login-abc123<em> \(worktree\)<\/em>/)
  assert.match(row, /title="D:\\one\.worktrees\\desktop-fix-login-abc123"/)
  const worktrees: GitWorktreeView[] = [
    { path: 'D:\\one', head: 'a'.repeat(40), branch: 'main', detached: false, bare: false, locked: null, prunable: null, main: true, current: false, merged: null },
    { path: 'D:\\one.worktrees\\desktop-fix-login-abc123', head: 'b'.repeat(40), branch: 'desktop-fix-login-abc123', detached: false, bare: false, locked: 'reason <b>here</b>', prunable: null, main: false, current: true, merged: true },
    { path: 'D:\\one.worktrees\\old', head: 'c'.repeat(40), branch: null, detached: true, bare: false, locked: null, prunable: 'gitdir file points to non-existent location', main: false, current: false, merged: true },
  ]
  const sessions = [{ path: 'd:\\one.worktrees\\desktop-fix-login-abc123\\', title: 'Fix login' }]
  assert.deepEqual(worktreeFlags(worktrees[0]!, sessions), ['main worktree'])
  assert.deepEqual(worktreeFlags(worktrees[1]!, sessions), ['locked: reason <b>here</b>', 'used by Fix login'])
  assert.deepEqual(worktreeFlags(worktrees[2]!, sessions), ['detached', 'prunable: gitdir file points to non-existent location'])
  const html = renderToStaticMarkup(<GitWorktreeList worktrees={worktrees} error={null} sessions={sessions} />)
  assert.match(html, /git-worktree-row git-worktree-current/)
  assert.match(html, /git-branch-badge">shown</)
  assert.match(html, /used by Fix login/)
  assert.match(html, /detached at ccccccc/)
  assert.doesNotMatch(html, /<b>here<\/b>/, 'a lock reason from git is text, never markup')
  assert.match(html, /&lt;b&gt;here&lt;\/b&gt;/)
  assert.match(renderToStaticMarkup(<GitWorktreeList worktrees={[worktrees[0]!]} error={null} sessions={[]} />), /No linked worktrees/)
  assert.match(renderToStaticMarkup(<GitWorktreeList worktrees={null} error={null} sessions={[]} />), /Loading worktrees/)
  assert.match(renderToStaticMarkup(<GitWorktreeList worktrees={null} error="git failed" sessions={[]} />), /git failed/)
})

test('WSL worktrees show Linux paths, ownership and saved users, including a lone interrupted attempt', () => {
  const linux = { origin: 'desktop' as const, distribution: 'Ubuntu', sessions: [], blocked: null }
  const row: GitWorktreeView = { path: '/home/A/Desktop', branch: 'desktop-fix-abcdef', head: 'a'.repeat(40),
    bare: false, detached: false, locked: null, prunable: null, main: false, current: false, merged: null, linux }
  const sessions = [{ title: 'Other case', path: '/home/a/Desktop' }]
  assert.equal(removeBlocker(row, sessions), null)
  assert.match(removeBlocker(row, [{ title: 'Current', path: row.path }])!, /session/)
  const render = (items: GitWorktreeView[]) => renderToStaticMarkup(<GitWorktreeList sessions={sessions} worktrees={items}
    error={null} onRemove={() => assert.fail()} onRefresh={() => assert.fail()} />)
  const html = render([row, { ...row, path: '/home/A/other', branch: null, detached: true,
    linux: { ...linux, origin: 'existing', sessions: ['Saved', 'Idle'] } }])
  assert.match(html, /Ubuntu · Created by Desktop/)
  assert.match(html, /Existing checkout · used by Saved, Idle/)
  assert.match(html, /detached at aaaaaaa/)
  assert.equal(html.match(/aria-label="Preview cleanup/g)?.length, 1)
  assert.doesNotMatch(html, /Other case|Inspect storage|Check GitHub|git worktree prune/)
  const recovery = render([{ ...row, head: null, linux: { ...linux, origin: 'interrupted', recovery: 'Check the <folder> and lock.' } }])
  assert.match(recovery, /Interrupted creation/)
  assert.match(recovery, /Check the &lt;folder&gt; and lock/)
  assert.match(recovery, /Check again/)
  assert.doesNotMatch(recovery, /Preview cleanup|No linked worktrees/)
})

test('Remove is offered only for a merged, unlocked, unused worktree that is not the main one or the one shown, with the reason otherwise', () => {
  const base: GitWorktreeView = { path: 'D:\\one.worktrees\\done', head: 'b'.repeat(40), branch: 'desktop-done-abc123', detached: false, bare: false, locked: null, prunable: null, main: false, current: false, merged: true }
  const sessions = [{ path: 'D:\\one.worktrees\\busy', title: 'Busy one' }]
  assert.equal(removeBlocker(base, sessions), null)
  assert.match(removeBlocker({ ...base, main: true }, sessions) ?? '', /main worktree/)
  assert.match(removeBlocker({ ...base, current: true }, sessions) ?? '', /shown in the panel/)
  assert.match(removeBlocker({ ...base, locked: 'locked' }, sessions) ?? '', /locked/)
  assert.match(removeBlocker({ ...base, prunable: 'gone' }, sessions) ?? '', /prunable/)
  assert.match(removeBlocker({ ...base, merged: null }, sessions) ?? '', /no default branch/)
  assert.match(removeBlocker({ ...base, merged: false }, sessions) ?? '', /not merged/)
  assert.match(removeBlocker({ ...base, path: 'd:\\one.worktrees\\busy\\' }, sessions) ?? '', /used by Busy one/)
  const main: GitWorktreeView = { ...base, path: 'D:\\one', branch: 'main', main: true, merged: null }
  const html = renderToStaticMarkup(<GitWorktreeList worktrees={[main, base, { ...base, path: 'D:\\one.worktrees\\wip', branch: 'wip', merged: false }]} error={null} sessions={sessions} onRemove={() => undefined} />)
  assert.equal(html.match(/git-worktree-remove/g)?.length, 2, 'the main worktree has no button at all')
  assert.match(html, /aria-label="Remove worktree desktop-done-abc123" title="Delete this worktree/)
  assert.doesNotMatch(html, /aria-label="Remove worktree desktop-done-abc123" disabled/)
  assert.match(html, /disabled="" aria-label="Remove worktree wip" title="Its branch is not merged/)
  const busy = renderToStaticMarkup(<GitWorktreeList worktrees={[main, base]} error={null} sessions={sessions} onRemove={() => undefined} locked />)
  assert.match(busy, /disabled="" aria-label="Remove worktree desktop-done-abc123"/, 'everything is locked while a write runs')
  assert.doesNotMatch(renderToStaticMarkup(<GitWorktreeList worktrees={[main, base]} error={null} sessions={sessions} />), /git-worktree-remove/, 'without a handler nothing is offered')
})

test('a Linux worktree nobody uses offers a read-only storage report, by exact path and the host’s list of users', () => {
  const linux = { origin: 'existing' as const, distribution: 'Ubuntu', sessions: [] as string[], blocked: null }
  const row: GitWorktreeView = { path: '/home/A/wt', branch: 'wt', head: 'a'.repeat(40), bare: false, detached: false,
    locked: null, prunable: null, main: false, current: false, merged: null, linux }
  const offered = (item: GitWorktreeView, sessions: Array<{ title: string; path: string }> = []) => {
    const html = renderToStaticMarkup(<GitWorktreeList storage={{ profileId: 'profile', repoId: 'repo-1' }} worktrees={[item]}
      error={null} sessions={sessions} onRefresh={() => assert.fail()} />)
    assert.equal(/Inspect storage/.test(html), canInspect(item, sessions))
    return canInspect(item, sessions)
  }
  assert.equal(offered(row), true)
  // Linux names differ by case, so a session in another folder hides nothing.
  assert.equal(offered(row, [{ title: 'Other case', path: '/home/a/wt' }]), true)
  assert.equal(offered(row, [{ title: 'Here', path: row.path }]), false)
  // A session of another workspace or a saved tab, which only the host knows.
  assert.equal(offered({ ...row, linux: { ...linux, sessions: ['Saved'] } }), false)
  for (const change of [{ main: true }, { current: true }, { head: null }, { locked: 'locked' }, { prunable: 'gone' }, { bare: true }]) {
    assert.equal(offered({ ...row, ...change }), false)
  }
  // On this computer a folder name matches in any case, as before.
  const { linux: _linux, ...local } = { ...row, path: 'D:\\One\\wt' }
  assert.equal(offered(local), true)
  assert.equal(offered(local, [{ title: 'Busy', path: 'd:\\one\\WT' }]), false)
  // Without a selected repository nothing is offered, in WSL either.
  assert.doesNotMatch(renderToStaticMarkup(<GitWorktreeList worktrees={[row]} error={null} sessions={[]} />), /Inspect storage/)

  const report = renderToStaticMarkup(<StorageReport report={{ incomplete: false, excluded: [],
    readOnlyReason: 'Moving caches is unavailable in WSL. This report is read-only.',
    candidates: [{ path: 'node_modules', kind: 'dependencies', bytes: 42, hardLinkedBytes: 0, skippedLinks: 0 }] }} />)
  assert.match(report, /Moving caches is unavailable in WSL\. This report is read-only\./)
  assert.match(report, /node_modules.*42 B/)
  assert.doesNotMatch(report, /checkbox|Move selected/)
})

test('storage preview is independent of removal eligibility and distinguishes incomplete and shared data', () => {
  const row: GitWorktreeView = { path: '/wip', head: 'b'.repeat(40), branch: 'wip', detached: false, bare: false,
    locked: null, prunable: null, main: false, current: false, merged: false, eligibility: { kind: 'blocked', reason: 'Local changes' } }
  const worktrees = [{ ...row, main: true, path: '/main' }, row, { ...row, path: '/busy' }, { ...row, path: '/lock', locked: 'locked' }]
  const html = renderToStaticMarkup(<GitWorktreeList storage={{ profileId: 'profile', repoId: 'repo-1' }} worktrees={worktrees}
    error={null} sessions={[{ path: '/busy', title: 'Busy' }]} />)
  assert.equal(html.match(/Inspect storage/g)?.length, 1)
  assert.doesNotMatch(html, /Inspecting|Remove worktree/)
  const report = renderToStaticMarkup(<StorageReport report={{ incomplete: true,
    candidates: [{ path: 'node_modules', kind: 'dependencies', bytes: 42, hardLinkedBytes: 31, skippedLinks: 2 }],
    excluded: [{ path: 'build', reason: 'No valid CACHEDIR.TAG.' }] }} />)
  assert.match(report, /Inspection incomplete/)
  assert.match(report, /42 B/)
  assert.match(report, /31 B in hard-linked/)
  assert.match(report, /Links skipped: 2/)
  assert.match(report, /No valid CACHEDIR.TAG/)
})

test('only eligible caches are selectable, with nothing selected, and recovery explains partial outcomes', () => {
  const cache = { path: 'cache', kind: 'tagged' as const, bytes: 100, hardLinkedBytes: 0, skippedLinks: 0 }
  const report = { candidates: [{ ...cache, selectionId: 'private-id' },
    { ...cache, path: 'linked', readOnlyReason: 'Contains links.' }], incomplete: false, excluded: [] }
  const show = (value: typeof report & { readOnlyReason?: string }) =>
    renderToStaticMarkup(<StorageReport report={value} onRecover={() => assert.fail()} />)
  const html = show(report)
  assert.equal(html.match(/type="checkbox"/g)?.length, 1)
  assert.doesNotMatch(html, /checked|private-id/)
  assert.match(html, /disabled="">Move selected to recovery/)
  assert.match(html, /Contains links/)
  assert.doesNotMatch(show({ ...report, incomplete: true }), /checkbox|Move selected/)
  const unsupported = show({ ...report, readOnlyReason: 'Read-only on this platform.' })
  assert.doesNotMatch(unsupported, /checkbox|Move selected/)
  assert.match(unsupported, /Read-only on this platform/)
  const partial = renderToStaticMarkup(<CacheRecoveryResult result={{ folder: 'recovery-path', bytes: 100, moved: ['one'], failed: 'two', remaining: ['two', 'three'] }} />)
  assert.match(partial, /100 bytes/)
  assert.match(partial, /Not moved — two/)
  assert.match(partial, /Not attempted — three/)
  assert.match(partial, /recovery-path/)
  assert.match(partial, /Copy path/)
})

test('worktree rows show GitHub merge evidence and refuse unverified removal', () => {
  const checkout: GitWorktreeView = {
    path: 'D:\\one.worktrees\\topic', head: 'b'.repeat(40), branch: 'topic', detached: false, bare: false,
    locked: null, prunable: null, main: false, current: false, merged: false,
    eligibility: { kind: 'github', reason: 'Eligible. The exact checkout is verified by a merged PR.',
      pull: { number: 21, url: 'https://github.com/fixture/worktrees/pull/21', baseBranch: 'main', mergeOid: 'c'.repeat(40) } },
  }
  const unknown: GitWorktreeView = { ...checkout, path: 'D:\\one.worktrees\\other', branch: 'other',
    eligibility: { kind: 'unverified', reason: 'Could not verify the current default branch. Fetch origin, then check again.', canCheckGithub: true } }
  assert.equal(removeBlocker(checkout, []), null)
  assert.match(removeBlocker(unknown, []) ?? '', /Fetch origin/)
  const html = renderToStaticMarkup(<GitWorktreeList worktrees={[checkout, unknown]} error={null} sessions={[]} onRemove={() => undefined} onCheckGithub={() => undefined} />)
  assert.match(html, /verified by a merged PR/)
  assert.match(html, /PR #21 into main/)
  assert.match(html, /disabled="" aria-label="Remove worktree other"/)
  assert.match(html, /Check GitHub/)
})

const resolveBar = (overrides: Partial<GitResolveBarProps> = {}): string => renderToStaticMarkup(
  <GitResolveBar situation="diverged" branch="main" upstream="origin/main" folder="D:\one" target={{ title: 'Fix login' }} outside={false} blocker={null} onResolve={() => undefined} {...overrides} />)

test('Resolve with Copilot says what Copilot will do, and where', () => {
  const ready = resolveBar()
  assert.match(resolveBar({ manual: true }), /Add resolution request to prompt/)
  assert.equal(folderWithin('/app/repo', '/App', true), false)
  assert.equal(folderWithin('/app/repo', '/', true), true)
  assert.equal(folderWithin('/app/repo', '/app/', true), true)
  assert.equal(folderWithin('/app-other', '/app', true), false)
  assert.match(branchList({ taskTitle: 'Keep this draft' }), /Keep this draft/)
  assert.match(ready, /merge origin\/main into main and resolve any conflicts/)
  assert.doesNotMatch(ready, /<button[^>]*disabled[^>]*>Resolve with Copilot/)
  assert.match(ready, /title="Ask “Fix login” to do it in D:\\one\. It merges and commits, but never pushes/)
  assert.match(resolveBar({ situation: 'local-changes' }), /ask you what to do with them/)
  assert.match(resolveBar({ situation: 'conflicts' }), /resolve these conflicts and finish the merge/)
  const outside = resolveBar({ outside: true })
  assert.match(outside, /outside the session&#x27;s folder|outside the session’s folder/)
  assert.match(outside, /may ask for permission/)
})

test('Resolve with Copilot is disabled, with the reason, when no session here can do it', () => {
  assert.equal(resolveBlocker({ title: 'A' }, false), null)
  assert.match(resolveBlocker(null, false) ?? '', /Open a session in this window/)
  assert.match(resolveBlocker({ title: 'A', taskBlocker: 'This session is read-only, so it cannot edit files or run Git.' }, false) ?? '', /read-only/)
  assert.match(resolveBlocker({ title: 'A' }, true) ?? '', /running Git operation/)
  assert.match(resolveBlocker({ title: 'A' }, false, true) ?? '', /Handing the task to “A”/, 'a second click waits for the first request')
  const blocked = resolveBar({ blocker: 'This session is read-only, so it cannot edit files or run Git.' })
  assert.match(blocked, /<button[^>]*disabled[^>]*>Resolve with Copilot/)
  assert.match(blocked, /git-note">This session is read-only/)
})

test('a repository inside the session\'s folder is told apart from one outside it, as Windows compares paths', () => {
  assert.equal(folderWithin('D:\\one', 'd:/one/'), true)
  assert.equal(folderWithin('D:\\one\\beta', 'D:\\one'), true)
  assert.equal(folderWithin('D:\\one', 'D:\\one.worktrees\\desktop-x'), false, 'the main worktree is outside a worktree session')
  assert.equal(folderWithin('D:\\one-two', 'D:\\one'), false)
  assert.equal(folderWithin('D:\\one', ''), false)
})

test('Commit waits, and says why, while Copilot works on the repository', () => {
  const locked = commitBox({ lockedReason: 'Copilot is working on this repository in “Fix login”. Wait for it to finish.' })
  assert.match(locked, /<button[^>]*disabled[^>]*>Commit 2 files/)
  assert.match(locked, /Copilot is working on this repository/)
})

test('opening the workspace during a disconnected Git probe follows up once without launch intent', async () => {
  const view = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
  let reject!: (reason: Error) => void
  let push!: Parameters<GitPanelIpcClient['onGitChanged']>[0]
  const opens: boolean[] = []
  let shown = false
  const sub = acquireGitProjectSubscription('wsl', {
    gitOpen: (_id, rescan) => {
      opens.push(rescan === true)
      return opens.length === 1 ? new Promise((_resolve, fail) => { reject = fail }) : Promise.resolve(view)
    },
    gitRescan: async () => assert.fail('no subscription'),
    gitClose: async () => {},
    onGitChanged: listener => { push = listener; return () => {} },
  }, state => { shown = state.view === view }, new Map())
  push({ profileId: 'wsl', connection: 'opened' })
  reject(new Error('WSL disconnected'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(shown, true)
  assert.deepEqual(opens, [false, false])
  sub.dispose()
})

test('Git invalidates a late open on WSL loss and only an explicit rescan requests a launch', async () => {
  const view = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
  const opens: boolean[] = []
  let settle!: (next: typeof view) => void
  let push!: Parameters<GitPanelIpcClient['onGitChanged']>[0]
  let current: Parameters<typeof pickRepo>[0] | null = null
  let error: string | null = null
  const sub = acquireGitProjectSubscription('wsl', {
    gitOpen: (_id, rescan) => {
      opens.push(rescan === true)
      return new Promise(resolve => { settle = resolve })
    },
    gitRescan: async () => assert.fail('no subscription'),
    gitClose: async () => {},
    onGitChanged: listener => { push = listener; return () => {} },
  }, state => { current = state.view; error = state.error }, new Map())
  const loss = { profileId: 'wsl', connection: 'disconnected' as const, error: 'WSL disconnected.' }
  push(loss)
  settle(view)
  await Promise.resolve()
  assert.equal(current, null)
  assert.match(error ?? '', /Rescan/)
  const retry = sub.rescan()
  settle(view)
  await retry
  assert.equal(current, view)
  push(loss)
  push({ profileId: 'wsl', view })
  assert.equal(current, null)
  assert.deepEqual(opens, [false, true])
  push({ profileId: 'wsl', connection: 'opened' })
  settle(view)
  await Promise.resolve()
  assert.equal(current, view)
  assert.deepEqual(opens, [false, true, false], 'workspace selection only reuses the new channel')
  sub.dispose()
})

test('acquireGitProjectSubscription retries failed gitOpen via single-flight rescan, switches to gitRescan once subscribed, and clears stale errors on push/replace', async () => {
  let openCalls = 0
  let rescanCalls = 0
  let closeCalls = 0
  let changeListener: ((payload: { profileId: string; view: Parameters<typeof pickRepo>[0] }) => void) | null = null
  let resolveRetryOpen!: (value: Parameters<typeof pickRepo>[0]) => void
  const okView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
  const rescannedView = { ...okView, notes: ['rescanned'] }

  const ipc: GitPanelIpcClient = {
    gitOpen: () => {
      openCalls += 1
      if (openCalls === 1) return Promise.reject(new Error('Workspace temporarily unavailable'))
      return new Promise(resolve => { resolveRetryOpen = resolve })
    },
    gitRescan: async () => {
      rescanCalls += 1
      return rescannedView
    },
    gitClose: async () => { closeCalls += 1 },
    onGitChanged: listener => {
      changeListener = listener
      return () => { changeListener = null }
    },
  }

  let currentView: Parameters<typeof pickRepo>[0] | null = null
  let currentError: string | null = null
  let generation = 0
  const store = new Map()
  const sub = acquireGitProjectSubscription('prof-1', ipc, update => {
    currentError = update.error
    currentView = update.view
    generation = update.generation
  }, store)

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(openCalls, 1)
  assert.match(currentError ?? '', /Workspace temporarily unavailable/)
  assert.equal(currentView, null)

  // Clicking Rescan twice while unsubscribed shares a single-flight `gitOpen` retry and never calls `gitRescan`:
  const retry1 = sub.rescan()
  const retry2 = sub.rescan()
  assert.equal(openCalls, 2, 'concurrent rescans share one in-flight gitOpen')
  assert.equal(rescanCalls, 0, 'gitRescan is not called before gitOpen succeeds')
  resolveRetryOpen(okView)
  await Promise.all([retry1, retry2])
  assert.equal(currentError, null)
  assert.equal(currentView, okView)

  // Once subscribed, Rescan calls `gitRescan` and clears any transient error on `onGitChanged` / `replace`:
  await sub.rescan()
  assert.equal(rescanCalls, 1)
  assert.equal(currentView, rescannedView)

  const pushedView = { ...okView, notes: ['pushed'] }
  ;(changeListener as ((payload: { profileId: string; view: Parameters<typeof pickRepo>[0] }) => void) | null)?.({ profileId: 'prof-1', view: pushedView })
  assert.equal(currentError, null)
  assert.equal(currentView, pushedView)

  const replacedView = { ...okView, notes: ['replaced'] }
  sub.replace(replacedView, generation)
  assert.equal(currentError, null)
  assert.equal(currentView, replacedView)

  sub.dispose()
  assert.equal(closeCalls, 1)
})

test('panels share recovery, discard old results, and allow Rescan after a failed open', async () => {
  const originalView: GitProjectView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
  const freshView = { ...originalView, notes: ['fresh'] }
  const lateView = { ...originalView, notes: ['late'] }
  let rejectReopen!: (cause: Error) => void
  const reopen = new Promise<GitProjectView>((_resolve, reject) => { rejectReopen = reject })
  let resolveRescan!: (view: GitProjectView) => void
  const oldRescan = new Promise<GitProjectView>(resolve => { resolveRescan = resolve })
  let openCalls = 0
  let closeCalls = 0
  let push: (payload: { profileId: string; view: typeof originalView }) => void = () => assert.fail('listener was not registered')
  const ipc: GitPanelIpcClient = {
    gitOpen: () => {
      openCalls++
      if (openCalls === 1) return Promise.resolve(originalView)
      if (openCalls === 2) return reopen
      return Promise.resolve(freshView)
    },
    gitRescan: () => oldRescan,
    gitClose: async () => { closeCalls++ },
    onGitChanged: listener => { push = listener; return () => undefined },
  }
  const store = new Map()
  const panel = { generation: 0, view: null as typeof originalView | null, error: null as string | null, reconnecting: false }
  const otherPanel = { ...panel }
  const first = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(panel, state), store)
  const second = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(otherPanel, state), store)
  await Promise.resolve()
  assert.equal(openCalls, 1)
  assert.equal(panel.view, originalView)
  assert.deepEqual(panel, otherPanel)
  const oldGeneration = panel.generation
  const rescan = first.rescan()
  assert.equal(first.reportError(new Error('Invalid repository'), oldGeneration), false)
  const missing = new Error("Error invoking remote method 'desktop:git-turns': Error: " + GIT_SUBSCRIPTION_MISSING)
  assert.equal(first.reportError(missing, oldGeneration), true)
  assert.equal(second.reportError(missing, oldGeneration), true)
  assert.equal(openCalls, 2)
  assert.equal(panel.reconnecting, true)
  assert.equal(panel.view, null)
  assert.deepEqual(panel, otherPanel)

  const sharedReopen = second.rescan()
  push({ profileId: 'workspace', view: lateView })
  first.replace(lateView, oldGeneration)
  resolveRescan(lateView)
  await rescan
  assert.equal(panel.view, null)
  first.dispose()
  assert.equal(closeCalls, 0, 'the second panel still owns the subscription')
  rejectReopen(new Error('Workspace unavailable'))
  await sharedReopen
  assert.equal(otherPanel.reconnecting, false)
  assert.match(otherPanel.error ?? '', /Use Rescan repositories to reconnect/)

  await second.rescan()
  second.replace(lateView, oldGeneration)
  assert.equal(second.reportError(missing, oldGeneration), true)
  assert.equal(otherPanel.view, freshView)
  assert.equal(otherPanel.error, null)
  assert.equal(openCalls, 3, 'a late failure from the prior subscription does not reopen')
  assert.equal(second.reportError(missing, otherPanel.generation), true)
  assert.equal(openCalls, 3, 'a second loss before a successful read requires Rescan')
  await second.rescan()
  second.readSucceeded(otherPanel.generation)
  assert.equal(second.reportError(missing, otherPanel.generation), true)
  assert.equal(openCalls, 5, 'a successful read restores automatic recovery')
  await Promise.resolve()
  second.dispose()
  assert.equal(closeCalls, 1)
})

test('a WSL connection that drops under the panel reopens once and never repeats the failed change', async () => {
  // Rescan and a write both reach a replacement WSL client without a subscription. Either may report it first.
  for (const order of ['write-first', 'rescan-first'] as const) {
    const view: GitProjectView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
    const freshView = { ...view, notes: ['fresh'] }
    const missing = () => new Error("Error invoking remote method 'desktop:git-stage': Error: " + GIT_SUBSCRIPTION_MISSING)
    let openCalls = 0
    let rescanCalls = 0
    let writes = 0
    const ipc: GitPanelIpcClient = {
      gitOpen: async () => (++openCalls === 1 ? view : freshView),
      gitRescan: async () => { rescanCalls++; if (openCalls < 2) throw missing(); return freshView },
      gitClose: async () => undefined,
      onGitChanged: () => () => undefined,
    }
    const panel = { generation: 0, view: null as GitProjectView | null, error: null as string | null, reconnecting: false }
    const sub = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(panel, state), new Map())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(panel.view, view)
    const generation = panel.generation
    const write = async () => { writes++; throw missing() }
    const failedWrite = () => write().catch((cause: unknown) => sub.reportError(cause, generation))
    if (order === 'write-first') {
      assert.equal(await failedWrite(), true)
      await sub.rescan()
    } else {
      await Promise.all([sub.rescan(), failedWrite()])
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(openCalls, 2, order)
    assert.equal(rescanCalls, 1, order)
    assert.equal(writes, 1, order)
    assert.equal(panel.view, freshView, order)
    assert.equal(panel.error, null, order)
    assert.equal(panel.reconnecting, false, order)
    sub.dispose()
  }
})

test('an active cancelled Git open is retried once', async () => {
  let attempts = 0
  let error: string | null = null
  let reconnecting = false
  const sub = acquireGitProjectSubscription('workspace', {
    gitOpen: async () => { attempts++; throw new Error('GitCancelledError: ' + GIT_OPEN_CANCELLED) },
    gitRescan: async () => assert.fail('no subscription to rescan'),
    gitClose: async () => undefined,
    onGitChanged: () => () => undefined,
  }, state => { error = state.error; reconnecting = state.reconnecting }, new Map())
  await sub.rescan()
  assert.equal(attempts, 2)
  assert.equal(reconnecting, false)
  assert.match(error ?? '', /Use Rescan repositories to reconnect/)
  sub.dispose()
})

test('opening another Git panel retries a failed open for the same workspace', async () => {
  const view: GitProjectView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: [] }
  let opens = 0
  const ipc: GitPanelIpcClient = {
    gitOpen: async () => {
      if (++opens === 1) throw new Error('Workspace temporarily unavailable')
      return view
    },
    gitRescan: async () => assert.fail('no Rescan was requested'),
    gitClose: async () => undefined,
    onGitChanged: () => () => undefined,
  }
  const store = new Map()
  const firstView = { view: null as GitProjectView | null, error: null as string | null }
  const secondView = { ...firstView }
  const first = acquireGitProjectSubscription('workspace', ipc, ({ view, error }) => Object.assign(firstView, { view, error }), store)
  await Promise.resolve()
  assert.match(firstView.error ?? '', /Workspace temporarily unavailable/)
  const second = acquireGitProjectSubscription('workspace', ipc, ({ view, error }) => Object.assign(secondView, { view, error }), store)
  await Promise.resolve()
  assert.equal(opens, 2)
  assert.deepEqual(firstView, { view, error: null })
  assert.deepEqual(secondView, firstView)
  first.dispose()
  second.dispose()
})

test('overview groups listed linked worktrees under their main repo and unlisted sibling worktrees by repository group', () => {
  const mainA = summary({ id: 'repo-1', name: 'app', relativePath: 'services/app', folder: 'D:\\ws\\services\\app', kind: 'nested' })
  const wtA1 = summary({ id: 'repo-2', name: 'app-wt', relativePath: 'worktrees/app-wt', folder: 'D:\\ws\\worktrees\\app-wt', kind: 'nested', worktreeOf: 'repo-1', linkedWorktree: true })
  const wtA2 = summary({ id: 'repo-3', name: 'desktop-fix-123456', relativePath: 'D:\\ws.worktrees\\desktop-fix-123456', folder: 'D:\\ws.worktrees\\desktop-fix-123456', kind: 'worktree', worktreeOf: 'repo-1', linkedWorktree: true })
  const repoB = summary({ id: 'repo-4', name: 'app', relativePath: 'packages/app', folder: 'D:\\ws\\packages\\app', kind: 'nested' })
  const ext1 = summary({ id: 'repo-5', name: 'ext-1', relativePath: 'ext-1', folder: 'D:\\ws\\ext-1', kind: 'nested', linkedWorktree: true, worktreeGroup: { id: 'grp-ext', name: 'shared-mono' } })
  const ext2 = summary({ id: 'repo-6', name: 'ext-2', relativePath: 'ext-2', folder: 'D:\\ws\\ext-2', kind: 'nested', linkedWorktree: true, worktreeGroup: { id: 'grp-ext', name: 'shared-mono' } })
  const lone = summary({ id: 'repo-7', name: 'solo-wt', relativePath: 'solo-wt', folder: 'D:\\ws\\solo-wt', kind: 'nested', linkedWorktree: true, worktreeGroup: { id: 'grp-solo', name: 'other-mono' } })

  const groups = groupOverviewRepos([mainA, wtA2, wtA1, repoB, ext2, ext1, lone])
  assert.equal(groups.length, 4)
  assert.equal(groups[0]?.primary?.id, 'repo-1')
  assert.deepEqual(groups[0]?.worktrees.map(item => item.id), ['repo-3', 'repo-2'])
  assert.equal(groups[1]?.primary?.id, 'repo-4')
  assert.deepEqual(groups[1]?.worktrees, [])
  assert.equal(groups[2]?.primary, null)
  assert.equal(groups[2]?.unlistedName, 'shared-mono')
  assert.deepEqual(groups[2]?.worktrees.map(item => item.id), ['repo-5', 'repo-6'])
  assert.equal(groups[3]?.primary?.id, 'repo-7', 'a single unlisted worktree renders standalone without a synthetic group header')
  assert.deepEqual(groups[3]?.worktrees, [])
})

test('overviewStatus enforces precedence and never labels loading, stale, refreshing, needs-review, or unavailable as clean', () => {
  const errRepo = summary({ state: 'error', statusLoaded: false, error: 'dubious ownership', branch: null, headOid: null })
  const reviewRepo = summary({ state: 'needs-review', statusLoaded: false, branch: null, headOid: null })
  const loadingRepo = summary({ state: 'ready', statusLoaded: false, branch: null, headOid: null })
  const cleanRepo = summary({ state: 'ready', statusLoaded: true, headOid: 'a'.repeat(40), changeCount: 0 })
  const parentRepo = summary({ kind: 'parent', state: 'ready', statusLoaded: true, headOid: 'a'.repeat(40), changeCount: 0 })
  const conflictRepo = summary({ state: 'ready', statusLoaded: true, headOid: 'a'.repeat(40), changeCount: 2, conflictCount: 1, stagedCount: 1, merging: true })
  const dirtyRepo = summary({ state: 'ready', statusLoaded: true, headOid: 'a'.repeat(40), changeCount: 2, stagedCount: 1, unstagedCount: 1, untrackedCount: 1, statusTruncated: true })

  // Unavailable and needs-review are never masked by stale or refreshing.
  assert.equal(overviewStatus(errRepo, { stale: true, refreshing: true }).kind, 'unavailable')
  assert.equal(overviewStatus(reviewRepo, { stale: true, refreshing: true }).kind, 'needs-review')
  assert.equal(overviewStatus(loadingRepo, { stale: true, refreshing: true }).kind, 'loading')
  assert.equal(overviewStatus(cleanRepo, { stale: true, refreshing: true }).kind, 'stale')
  assert.equal(overviewStatus(cleanRepo, { refreshing: true }).kind, 'refreshing')
  assert.equal(overviewStatus(conflictRepo).kind, 'conflicts')
  assert.match(overviewStatus(conflictRepo).label, /1 conflict/)
  assert.match(overviewStatus(conflictRepo).detail ?? '', /merge in progress/)
  assert.equal(overviewStatus(dirtyRepo).kind, 'changes')
  assert.match(overviewStatus(dirtyRepo).detail ?? '', /1 staged · 1 changed · 1 untracked · list truncated/)
  assert.equal(overviewStatus(cleanRepo).kind, 'clean')
  assert.equal(overviewStatus(cleanRepo).label, 'Clean')
  assert.equal(overviewStatus(parentRepo).label, 'Clean (tracked)')
  assert.match(overviewStatus(parentRepo).detail ?? '', /Untracked files are not scanned/)
})

test('overviewBranchLabel distinguishes unborn repositories from unread or unavailable ones', () => {
  assert.equal(overviewBranchLabel(summary({ state: 'error', statusLoaded: false, branch: null, headOid: null })), null)
  assert.equal(overviewBranchLabel(summary({ state: 'needs-review', statusLoaded: false, branch: null, headOid: null })), null)
  assert.equal(overviewBranchLabel(summary({ state: 'ready', statusLoaded: false, branch: null, headOid: null })), null)
  assert.equal(overviewBranchLabel(summary({ state: 'ready', statusLoaded: true, branch: 'main', headOid: null, detached: false })), 'main (no commits yet)')
  assert.equal(overviewBranchLabel(summary({ state: 'ready', statusLoaded: true, branch: null, headOid: null, detached: false })), 'No commits yet')
  assert.equal(overviewBranchLabel(summary({ state: 'ready', statusLoaded: true, branch: null, headOid: 'a'.repeat(40), detached: true })), 'Detached HEAD')
  assert.equal(overviewBranchLabel(summary({ state: 'ready', statusLoaded: true, branch: 'feat/x', headOid: 'a'.repeat(40), detached: false })), 'feat/x')
})

test('GitRepoOverview renders read-only grouped checkouts with distinct relative paths and zero write controls', () => {
  const repos: GitRepoSummary[] = [
    summary({ id: 'repo-1', name: 'service', relativePath: 'apps/service', branch: 'main', headOid: 'a'.repeat(40), statusLoaded: true, changeCount: 2, stagedCount: 1, unstagedCount: 1 }),
    summary({ id: 'repo-2', name: 'service-wt', relativePath: 'worktrees/service-wt', branch: 'feat/wt', headOid: 'b'.repeat(40), statusLoaded: true, worktreeOf: 'repo-1', linkedWorktree: true, changeCount: 1, conflictCount: 1, merging: true }),
    summary({ id: 'repo-3', name: 'service', relativePath: 'libs/service', branch: 'main', headOid: 'c'.repeat(40), statusLoaded: true, changeCount: 0 }),
    summary({ id: 'repo-4', name: 'broken', relativePath: 'libs/broken', state: 'error', statusLoaded: false, branch: null, headOid: null, error: 'git status timed out' }),
  ]
  const html = renderToStaticMarkup(<GitRepoOverview repos={repos} selectedRepoId="repo-1" onSelect={() => undefined} />)
  assert.match(html, /aria-label="Repositories overview"/)
  assert.match(html, /apps\/service/)
  assert.match(html, /libs\/service/)
  assert.match(html, /worktrees\/service-wt/)
  assert.match(html, /aria-label="Linked worktrees of service"/)
  assert.match(html, /1 conflict/)
  assert.match(html, /Unavailable/)
  assert.match(html, /git status timed out/)
  assert.doesNotMatch(html, /No commits yet/, 'errored repo is never mislabelled as unborn')
  // Strictly read-only: only checkout selection buttons, never any write controls.
  assert.equal((html.match(/<button /g) ?? []).length, 4)
  assert.doesNotMatch(html, /\b(Stage|Unstage|Commit|Discard|Fetch|Pull|Push|Switch)\b/)

  const staleHtml = renderToStaticMarkup(<GitRepoOverview repos={repos} selectedRepoId="repo-1" stale onSelect={() => undefined} />)
  assert.match(staleHtml, /Showing the last known status/)
  assert.doesNotMatch(staleHtml, />Clean</)
})

test('deliverBrowserPrompt reports failure when no terminal accepts the prompt insert instead of falsely claiming success', () => {
  const rejectedText = deliverBrowserPrompt({
    independent: false,
    currentTarget: null,
    tabId: 'tab-1',
    detail: { text: '[Browser element] <button#save>' },
    done: 'Elements added to the prompt box.',
    insertText: () => false,
  })
  assert.deepEqual(rejectedText, {
    ok: false,
    error: 'Open or focus the session terminal in this window to attach browser context.',
  })

  const rejectedImage = deliverBrowserPrompt({
    independent: true,
    currentTarget: 'tab-popped-out',
    tabId: 'tool:browser',
    detail: { image: true },
    done: 'Screenshot attached.',
    attachImage: () => false,
  })
  assert.deepEqual(rejectedImage, {
    ok: false,
    error: 'Open or focus the session terminal in this window to attach browser context.',
  })

  // A Linux CLI reads the Windows clipboard itself, so a WSL session takes the same Alt+V as a host session.
  const wslImages: string[] = []
  assert.deepEqual(deliverBrowserPrompt({ independent: true, requestedTarget: 'tab-wsl', currentTarget: 'tab-wsl', tabId: 'tool:browser',
    detail: { image: true }, done: 'Sent.', attachImage: dest => wslImages.push(dest) > 0,
    insertText: () => assert.fail('an image is never pasted as text') }), { ok: true, notice: 'Sent.' })
  assert.deepEqual(wslImages, ['tab-wsl'])
  assert.deepEqual(deliverBrowserPrompt({ independent: true, currentTarget: 'tab-wsl', tabId: 'tool:browser',
    detail: { text: 'ok' }, done: 'Added.', insertText: dest => dest === 'tab-wsl' }), { ok: true, notice: 'Added.' })
  assert.match(JSON.stringify(deliverBrowserPrompt({ independent: true, requestedTarget: 'tab-wsl', currentTarget: 'tab-windows', tabId: 'tool:browser',
    detail: { image: true }, done: '', attachImage: () => assert.fail('another session got the WSL screenshot') })), /session in front changed/)

  const host = { wsl: false, antigravity: false }, linux = { wsl: true, antigravity: false }, agy = { wsl: true, antigravity: true }
  assert.equal(screenshotNotice(host, false), 'Screenshot placed on the clipboard and attached with Alt+V. Review the prompt, then press Enter.')
  assert.match(screenshotNotice(host, true), /attached with Alt\+V \(form fields, .* are masked\)\. Review/)
  // Desktop cannot see the Linux prompt: it reports what it sent, and asks the person to wait for the image.
  assert.equal(screenshotNotice(linux, false), 'Screenshot placed on the Windows clipboard and Alt+V sent. Wait until the image appears in the prompt, then press Enter.')
  assert.match(screenshotNotice(linux, true), /Alt\+V sent \(form fields, .* are masked\)\. Wait until/)
  assert.doesNotMatch(screenshotNotice(linux, true) + screenshotTitle(linux), /attached|wl-clipboard/)
  assert.match(screenshotNotice(agy, false), /press Enter\. Antigravity asks for wl-clipboard in the distribution/)
  assert.match(screenshotTitle(agy), /reads it from the Windows clipboard\. Antigravity asks for wl-clipboard/)
  assert.doesNotMatch(screenshotTitle(host) + screenshotNotice({ wsl: false, antigravity: true }, false), /Windows clipboard|wl-clipboard/)

  const late = (currentTarget: string | null) => deliverBrowserPrompt({ independent: true, requestedTarget: 'tab-windows', currentTarget,
    tabId: 'tool:browser', detail: { image: true }, done: 'Attached.', attachImage: dest => dest === 'tab-windows' || assert.fail('another session got the image') })
  assert.match(JSON.stringify(late('tab-wsl')), /session in front changed/)
  assert.deepEqual(late('tab-windows'), { ok: true, notice: 'Attached.' })
  const latePick = (currentTarget: string) => deliverBrowserPrompt({ independent: true, requestedTarget: 'tab-windows', currentTarget,
    tabId: 'tool:browser', detail: { text: '[Browser element]' }, done: 'Added.',
    insertText: dest => dest === 'tab-windows' || assert.fail('another session got the element') })
  assert.match(JSON.stringify(latePick('tab-wsl')), /session in front changed/)
  assert.deepEqual(latePick('tab-windows'), { ok: true, notice: 'Added.' })

  const accepted = deliverBrowserPrompt({
    independent: true,
    currentTarget: 'tab-1',
    tabId: 'tool:browser',
    detail: { text: 'ok' },
    done: 'Elements added to the prompt box.',
    insertText: (dest, text) => dest === 'tab-1' && text === 'ok',
  })
  assert.deepEqual(accepted, { ok: true, notice: 'Elements added to the prompt box.' })
})

test('panels open the workspace again once its folder is repaired, sharing one reopen', async () => {
  const oldView: GitProjectView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: ['old folder'] }
  const newView = { ...oldView, notes: ['new folder'] }
  let openCalls = 0
  let closeCalls = 0
  const ipc: GitPanelIpcClient = {
    gitOpen: async () => (++openCalls === 1 ? oldView : newView),
    gitRescan: async () => oldView,
    gitClose: async () => { closeCalls++ },
    onGitChanged: () => () => undefined,
  }
  const store = new Map()
  const panel = { view: null as GitProjectView | null }
  const other = { view: null as GitProjectView | null }
  const first = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(panel, state), store, 'D:/old')
  const second = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(other, state), store, 'D:/old')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(openCalls, 1)
  assert.equal(panel.view, oldView)
  // Each panel re-acquires for the repaired folder; the first one to do so opens it again, once.
  first.dispose()
  const firstAgain = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(panel, state), store, 'D:/new')
  second.dispose()
  const secondAgain = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(other, state), store, 'D:/new')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(openCalls, 2)
  assert.equal(closeCalls, 0, 'the subscription is never closed under a panel that still shows it')
  assert.equal(panel.view, newView)
  assert.equal(other.view, newView)
  firstAgain.dispose()
  secondAgain.dispose()
  assert.equal(closeCalls, 1)
})

test('a folder repaired while the panel is still opening the old one is opened once that open settles', async () => {
  const oldView: GitProjectView = { git: { available: true, version: '2.45.0', supported: true, error: null }, repos: [summary()], truncated: false, notes: ['old folder'] }
  const newView = { ...oldView, notes: ['new folder'] }
  let resolveFirst!: (view: GitProjectView) => void
  let openCalls = 0
  const ipc: GitPanelIpcClient = {
    gitOpen: () => (++openCalls === 1 ? new Promise<GitProjectView>(resolve => { resolveFirst = resolve }) : Promise.resolve(newView)),
    gitRescan: async () => oldView,
    gitClose: async () => undefined,
    onGitChanged: () => () => undefined,
  }
  const store = new Map()
  const panel = { view: null as GitProjectView | null }
  const other = { view: null as GitProjectView | null }
  const first = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(panel, state), store, 'D:/old')
  // A second panel already sees the repaired folder while the first open is under way.
  const second = acquireGitProjectSubscription('workspace', ipc, state => Object.assign(other, state), store, 'D:/new')
  resolveFirst(oldView)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(openCalls, 2, 'the new folder is opened after the old open settles')
  assert.equal(panel.view, newView)
  assert.equal(other.view, newView)
  first.dispose()
  second.dispose()
})

test('Git selection maps rendered rows to both file sides and ignores metadata-only ranges', () => {
  const rows = numberDiffLines(['@@ -5,2 +7,2 @@', '-old', '+new', ' shared', '@@ -19 +35 @@', '-gone', '+added'])
  assert.equal(selectedDiffRows(rows, 0, 0), null)
  assert.equal(selectedDiffRows(rows, -1, 2), null)
  assert.equal(selectedDiffRows(rows, 2, rows.length), null)
  assert.deepEqual(selectedDiffRows(rows, 0, 4), { order: 1, side: 'old', line: 5,
    block: { end: 3, label: 'old lines 5–6, new lines 7–8' } })
  assert.equal(selectedDiffRows(rows, 2, 6)?.block?.label, 'old lines 6–19, new lines 7–35')
  assert.equal(selectedDiffRows(rows, 5, 5)?.block?.label, 'old line 19')
})

test('line submissions keep one pending draft across remounts and never move an edit to changed content', async () => {
  const draft = createCommentDraft()
  const value = diff('@@ -1 +1 @@\n-before\n+after')
  const comments = { items: new Map(), draft, scope: 'one', onChange: () => true, onSend: async () => true }
  draft.open('one', value, 'new:1', 'My question')
  let release!: (sent: boolean) => void
  const pending = draft.submit(() => new Promise<boolean>(resolve => { release = resolve }))
  draft.cancel()
  draft.open('two', value, 'old:1', 'other')
  await draft.submit(async () => assert.fail('duplicate send'))
  assert.equal(draft.sending(), true)
  assert.match(renderToStaticMarkup(<GitDiffView diff={{ ...value }} comments={comments} />), /Sending…/)
  release(false)
  await pending
  const changed = diff(value.text.replace('after', 'new text'))
  assert.doesNotMatch(renderToStaticMarkup(<GitDiffView diff={changed} comments={comments} />), /<textarea/)
  assert.match(renderToStaticMarkup(<CommentRecovery draft={draft} scope="one" diff={changed} />), /My question/)
  assert.match(renderToStaticMarkup(<CommentRecovery draft={draft} scope="two" diff={value} />), /My question/)
  assert.match(renderToStaticMarkup(<GitDiffView diff={value} comments={comments} />), /Enter to send it and read the reply in the CLI/)
  await draft.submit(async () => true)
  assert.equal(draft.read(), null)
})

test('note submissions survive card replacement and only clear the version sent', async () => {
  const drafts = createNoteDrafts()
  drafts.toggle('one')
  drafts.edit('one', 'first')
  let finish!: (ok: boolean) => void
  const sent = drafts.submit('one', () => new Promise(resolve => { finish = resolve }))
  assert.equal(drafts.question('one')?.sending, true)
  await drafts.submit('one', async () => assert.fail('duplicate send'))
  drafts.edit('one', 'new text')
  finish(true)
  await sent
  assert.deepEqual(drafts.question('one'), { text: 'new text', sending: false })
  assert.deepEqual(drafts.asking(), { id: 'one', fix: false })
  drafts.toggle('one', true)
  assert.deepEqual(drafts.asking(), { id: 'one', fix: true }, 'the text stays when the question becomes a request for a fix')
  assert.equal(drafts.question('one')?.text, 'new text')
  await drafts.submit('one', async () => false)
  assert.deepEqual(drafts.question('one'), { text: 'new text', sending: false, retry: true })
  await drafts.submit('one', async () => true)
  assert.equal(drafts.question('one'), undefined)
  assert.equal(drafts.asking(), null)
})

test('This is wrong is offered on a current note, and a session that only reads files says why not', () => {
  const note = { id: 'n-11111111', side: 'new' as const, startLine: 1, endLine: 1, quote: '+const b = 2', redacted: false, body: 'Note',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', thread: [{ id: 'q-22222222', role: 'user' as const, text: 'Should be 3',
      createdAt: '2026-01-01T00:00:00Z', status: 'answered' as const, fix: true as const }] }
  const render = (props: object): string => renderToStaticMarkup(<GitDiffView diff={diff(['@@ -0,0 +1 @@', '+const b = 2'].join('\n'))} notes={{ items: [note], canAsk: true,
    onAsk: async () => true, onDeleteNote: () => {}, onDeleteQuestion: () => {}, ...props }} />)
  const button = (html: string): string => /<button[^>]*git-diff-note-wrong[^>]*>/.exec(html)![0]
  assert.doesNotMatch(button(render({})), /disabled/)
  assert.match(render({}), /You asked for a fix/)
  const blocked = fixBlocker({ sessionPermissionPreset: 'read-only' })
  assert.match(button(render({ fixUnavailable: blocked })), /disabled.*can only read files/)
  assert.equal(fixBlocker({ sessionPermissionPreset: 'default' }), undefined)
  assert.ok(fixBlocker({ cli: 'codex', otherCliConfig: { sandbox: 'read-only', approval: 'never' } }))
  assert.equal(fixBlocker({ cli: 'codex', otherCliConfig: { sandbox: 'read-only', approval: 'allow-all' } }), undefined, 'that setting turns the sandbox off')
  assert.ok(fixBlocker({ sideChat: true, sessionPermissionPreset: 'default' }))
})

test('Notes only shows the notes in the order of the code, folds the code away and keeps unexplained changes visible', () => {
  const at = { quote: '', redacted: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', thread: [] }
  const later = { ...at, id: 'n-11111111', side: 'new' as const, startLine: 21, endLine: 21, body: 'Second note' }
  const first = { ...at, id: 'n-22222222', side: 'new' as const, startLine: 2, endLine: 2, body: 'First note' }
  const question = { ...at, id: 'n-33333333', kind: 'question' as const, side: 'new' as const, startLine: 41, endLine: 41, body: '' }
  const outside = { ...at, id: 'n-44444444', side: 'new' as const, startLine: 90, endLine: 90, body: 'Elsewhere', location: 'outside' as const }
  const text = ['@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three', '@@ -20,2 +20,3 @@', ' x', '+secretless', ' y', '@@ -39,2 +40,3 @@', ' z', '+asked', ' end'].join('\n')
  const render = (items: GitDiffNote[], props: object = {}): string => renderToStaticMarkup(<GitDiffView notesOnly diff={diff(text)} notes={{ items, canAsk: true,
    onAsk: async () => true, onDeleteNote: () => {}, onDeleteQuestion: () => {}, ...props }} />)
  const html = render([later, first, question, outside])
  assert.match(html, /First note.*Second note.*Question.*Not explained: Line 41.*Outside this view \(1\)/s)
  assert.doesNotMatch(html, /git-diff-code|\+TWO|\+secretless/, 'no code before it is unfolded')
  assert.match(html, /git-diff-note-wrong/, 'the notes keep their actions')
  assert.doesNotMatch(html, /No note explains/)
  const none = render([])
  assert.match(none, /No note explains this file yet/)
  assert.equal(none.match(/Not explained: /g)!.length, 3)
  assert.doesNotMatch(render([], { refreshing: true }), /Not explained|No note explains/, 'nothing is claimed before the notes are loaded')
  assert.match(render([first], { refreshing: true, held: true }), /First note.*Not explained: /s, 'what was read before stays in view')
  const renamed = renderToStaticMarkup(<GitDiffView notesOnly diff={diff('similarity index 100%\nrename from a.ts\nrename to b.ts')} notes={{ items: [], canAsk: true,
    onAsk: async () => true, onDeleteNote: () => {}, onDeleteQuestion: () => {} }} />)
  assert.match(renamed, /No changed lines to explain/)
  assert.match(renderToStaticMarkup(<GitDiffView notesOnly diff={diff(text)} />), /git-diff-code/, 'without notes the code stays')
})

test('the code under a note includes the lines that it replaced, but not the rest of a large change', () => {
  const rows = numberDiffLines(['@@ -1,4 +1,5 @@', ' one', '-two', '-three', '\\ No newline at end of file', '+TWO', '+THREE', '+FOUR', ' five'])
  const code = (side: 'new' | 'old', startLine: number, endLine: number): string[] => noteRows(rows, { side, startLine, endLine }).map(row => row.text)
  assert.deepEqual(code('new', 2, 3), ['-two', '-three', '\\ No newline at end of file', '+TWO', '+THREE'])
  assert.deepEqual(code('new', 3, 4), ['+THREE', '+FOUR'])
  assert.deepEqual(code('new', 1, 1), [' one'])
  assert.deepEqual(code('old', 2, 2), ['-two'])
  assert.deepEqual(code('old', 3, 3), ['-three', '\\ No newline at end of file', '+TWO', '+THREE', '+FOUR'])
  assert.deepEqual(code('new', 40, 41), [])
})

test('a question to a closed session and a full workspace say what the person can do', () => {
  const note = { id: 'n-11111111', side: 'new' as const, startLine: 1, endLine: 1, quote: '+const b = 2', redacted: false, body: 'Note',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', thread: [{ id: 'q-22222222', role: 'user' as const, text: 'Why?',
      createdAt: '2026-01-01T00:00:00Z', status: 'pending' as const, deliveryState: 'prepared' as const, diffHash: 'a'.repeat(64), sessionClosed: true as const }] }
  const html = renderToStaticMarkup(<GitDiffView diff={diff(['@@ -0,0 +1 @@', '+const b = 2'].join('\n'))} notes={{ items: [note], canAsk: true,
    onAsk: async () => true, onRetry: () => {}, onDeleteNote: () => {}, onDeleteQuestion: () => {} }} />)
  assert.match(html, /session that got this question is closed/)
  assert.doesNotMatch(html, /git-diff-note-retry/)
  assert.match(renderToStaticMarkup(<GitNotesLimit profileId="p" full="workspace" onCleared={() => {}} onError={() => {}} />), /never removed for you.*Review conversations/)
  assert.doesNotMatch(renderToStaticMarkup(<GitNotesLimit profileId="p" full="file" onCleared={() => {}} onError={() => {}} />), /Review conversations/)
})

test('the overview shows the summary, what is not explained and why, and opens nothing by itself', () => {
  const file = { path: 'src/a.ts', staged: false, changes: 3, explained: 1, missing: [{ side: 'new' as const, startLine: 2, endLine: 3 }, { side: 'old' as const, startLine: 9, endLine: 9 }] }
  const view = (overview: Partial<GitNotesOverviewData>) => renderToStaticMarkup(<GitNotesOverviewView onOpen={() => {}} onClearSummary={() => {}}
    overview={{ repoFolder: '/w', files: [], moreFiles: 0, summary: null, ...overview }} />)
  const html = view({ files: [file, { path: 'logo.png', staged: true, changes: 0, explained: 0, missing: [], reason: 'binary' },
    { path: 'done.ts', staged: false, changes: 2, explained: 2, missing: [] }], moreFiles: 4,
    summary: { text: '<b>Orders</b> are checked twice.', savedAt: '', outdated: true } })
  assert.match(html, /&lt;b&gt;Orders&lt;\/b&gt; are checked twice\./)
  assert.match(html, /files changed after this summary/)
  assert.match(html, /Notes explain 3 of 5 changes/)
  assert.match(html, /Not explained: 2 changes/)
  assert.match(html, /src\/a\.ts<\/button> 2 of 3 not explained/)
  assert.match(html, /logo\.png \(staged\).*Binary file/)
  assert.match(html, /4 more changed files were not looked at/)
  assert.doesNotMatch(html, /done\.ts/)
  const complete = view({ files: [{ ...file, explained: 3, missing: [] }] })
  assert.match(complete, /Notes explain all 3 changes that could be read/)
  assert.doesNotMatch(complete, /details|summary was written/)
  assert.equal(view({}), '')
  const summary = (outdated: boolean | null) => view({ summary: { text: 'Done', savedAt: '', outdated } })
  assert.match(summary(null), /may have changed after this summary/)
  assert.doesNotMatch(summary(false), /changed after/)
})

test('GitDiffView renders AI Notes as plain text with threads, pending states, unanchored fallback, and drag-selection exclusion', () => {
  const sample = ['@@ -1,2 +1,3 @@', ' const a = 1', '+const b = 2', '+const c = 3'].join('\n')
  const html = renderToStaticMarkup(<GitDiffView
    diff={diff(sample)}
    notes={{
      items: [
        {
          id: 'n-11111111',
          side: 'new',
          startLine: 2,
          endLine: 3,
          quote: '+const b = 2\n+const c = 3',
          redacted: false,
          title: '<b>Why two constants</b>',
          body: '<script>alert(1)</script>Explains separation.',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          stale: true,
          thread: [
            { id: 'q-11111111', role: 'user', text: 'Can we inline?', createdAt: '2026-01-01T00:01:00Z', status: 'answered' },
            { id: 'r-11111111', role: 'assistant', text: 'Kept separate for readability.', createdAt: '2026-01-01T00:02:00Z', replyToId: 'q-11111111' },
            { id: 'q-22222222', role: 'user', text: 'What about performance?', createdAt: '2026-01-01T00:03:00Z', status: 'pending', deliveryState: 'prepared' },
            { id: 'q-33333333', role: 'user', text: 'Any memory impact?', createdAt: '2026-01-01T00:04:00Z', status: 'pending', deliveryState: 'submitted' },
          ],
        },
        {
          id: 'n-22222222',
          side: 'new',
          startLine: 99,
          endLine: 99,
          quote: '+gone',
          redacted: false,
          body: 'Moved note stays readable.',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          unanchored: true,
          thread: [],
        },
        {
          id: 'n-33333333', kind: 'question', side: 'new', startLine: 1, endLine: 1, quote: ' const a = 1',
          redacted: false, body: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
          thread: [{ id: 'q-33333333', role: 'user', text: 'Why keep this?', createdAt: '2026-01-01T00:00:00Z', status: 'pending', deliveryState: 'prepared', diffHash: '0'.repeat(64) }],
        },
      ],
      canAsk: false,
      askUnavailable: 'Bridge unavailable',
      onRetry: () => undefined,
      onAsk: async () => true,
      onDeleteNote: () => undefined,
      onDeleteQuestion: () => undefined,
    }} />)
  assert.doesNotMatch(html, /<script>|<b>Why/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;Explains separation\./)
  assert.match(html, /Lines 2–3/)
  assert.match(html, /Diff changed/)
  assert.match(html, /Kept separate for readability\./)
  assert.match(html, /Submission unconfirmed/)
  assert.match(html, /class="git-diff-note-retry" disabled=""/)
  assert.doesNotMatch(html, /press Enter in CLI/)
  assert.match(html, /Sent — waiting for CLI reply…/)
  assert.match(html, /Unanchored notes and questions/)
  assert.match(html, /Moved note stays readable\./)
  assert.match(html, /title="Bridge unavailable"/)
  assert.match(html, /aria-label="Question on Line 1"/)
  assert.match(html, /Ask follow-up/)
  assert.match(html, /Select a current line/)
  assert.doesNotMatch(html, /git-diff-note-body"><\/span>/)
  assert.match(html, /class="git-diff-note git-diff-note-stale"/)
})

test('a line Ask retains a failed draft, blocks duplicates and closes only when accepted', async () => {
  const draft = createCommentDraft()
  const original = diff('@@ -1 +1 @@\n-old\n+new')
  draft.open('one', original, 'old:1', ' Why remove this? ')
  let resolve!: (ok: boolean) => void
  const sending = draft.submit(question => {
    assert.equal(question, 'Why remove this?')
    return new Promise(done => { resolve = done })
  }, 'ask')
  await draft.submit(() => assert.fail('sent twice'), 'ask')
  draft.cancel()
  assert.equal(draft.read()?.pending, 'ask')
  resolve(false)
  await sending
  assert.equal(draft.read()?.text, ' Why remove this? ')
  assert.equal(draft.read()?.retry, true)
  const comments = { draft, scope: 'one', items: new Map<string, string>(), onChange: () => assert.fail('Ask must not save') }
  const html = renderToStaticMarkup(<GitDiffView diff={original} comments={comments} />)
  assert.match(html, /Save<\/button>.*git-diff-ask" disabled="".*Retry<\/button>.*Add to prompt/)
  assert.match(html, /Open a docked session first/)
  const ready = renderToStaticMarkup(<GitDiffView diff={original} comments={{ ...comments, onAskLine: async () => true }} />)
  assert.match(ready, /Enter to ask inline/)
  const changed = diff('@@ -1 +1 @@\n-other\n+new')
  assert.doesNotMatch(renderToStaticMarkup(<GitDiffView diff={changed} comments={comments} />), /git-diff-comment-editor/)
  assert.match(renderToStaticMarkup(<CommentRecovery draft={draft} scope="one" diff={changed} />), /Why remove this/)
  await draft.submit(async () => true, 'ask')
  assert.equal(draft.read(), null)
})

test('Ask never falls back to pasting and only the manual action needs paste rollback', async () => {
  const calls: string[] = []
  const notices: string[] = []
  const errors: string[] = []
  const actions = {
    isSame: () => true,
    paste: async (prompt: string) => { calls.push(`paste:${prompt}`); return true },
    deleteQuestion: async (qid: string) => { calls.push(`delete:${qid}`) },
    clearCursor: () => { calls.push('clear-cursor') },
    setNotice: (m: string) => { notices.push(m) },
    setError: (m: string) => { errors.push(m) },
    reportError: (e: unknown) => { errors.push(String(e)) },
  }

  assert.equal(await applyGitNoteAskOutcome({ result: 'refused', message: 'Busy' }, 'WSL Copilot', actions), false)
  assert.equal(calls.length, 0)
  assert.equal(await applyGitNoteAskOutcome({ result: 'unconfirmed', questionId: 'q-11111111', typed: true }, 'WSL Copilot', actions), true)
  assert.deepEqual(calls, ['clear-cursor'])
  assert.match(errors[1]!, /unconfirmed.*above the terminal/)
  assert.equal(await applyGitNoteAskOutcome({ result: 'sent', questionId: 'q-22222222' }, 'WSL Copilot', {
    ...actions, isSame: () => false,
  }), true)
  assert.deepEqual(calls, ['clear-cursor'], 'a late response cannot clear a newer cursor or show success')
  assert.deepEqual(notices, [])
  calls.length = 0
  assert.equal(await applyGitNoteAskOutcome({ result: 'sent', questionId: 'q-22222222' }, 'WSL Copilot', actions), true)
  assert.deepEqual(calls, ['clear-cursor'])

  // 'paste' returning false rolls back the pending question.
  calls.length = 0
  assert.equal(await applyGitNoteAskOutcome({ result: 'paste', questionId: 'q-33333333', prompt: 'hi' }, 'WSL Copilot', {
    ...actions,
    paste: async () => { calls.push('paste:false'); return false },
  }), false)
  assert.deepEqual(calls, ['paste:false', 'delete:q-33333333'])
})

test('Add notes pastes only when nothing was typed and the panel still shows the same file and session', async () => {
  const run = async (outcome: Parameters<typeof applyGitNotesRequestOutcome>[0], same = true, pasted = true) => {
    const log: string[] = []
    await applyGitNotesRequestOutcome(outcome, 'Claude', 'src/a.ts', {
      isSame: () => same,
      paste: async prompt => { log.push('paste:' + prompt); return pasted },
      clearCursor: () => { log.push('clear') },
      setNotice: message => { log.push('notice:' + message) },
      setError: message => { log.push('error:' + message) },
    })
    return log
  }
  const sent = await run({ result: 'sent' })
  assert.equal(sent[0], 'clear')
  assert.match(sent[1]!, /^notice:Asked “Claude”.*will appear on its diff/)
  const landed = await run({ result: 'pasted' })
  assert.equal(landed.length, 2)
  assert.match(landed[1]!, /^notice:.*Check the terminal and press Enter to send it\.$/)
  const long = 'x'.repeat(5_000) + ' my words'
  for (const result of ['pasted', 'changed'] as const) {
    assert.match((await run({ result, typed: true })).at(-1)!, /not sent\. It is shown above the terminal\.$/)
  }
  assert.ok(renderToStaticMarkup(<UnsentText text={long} dismiss={() => undefined} />).includes(long + '</textarea>'), 'all of it can be copied')
  const changed = await run({ result: 'changed' })
  assert.equal(changed.length, 1)
  assert.match(changed[0]!, /^error:.*not submitted/)
  assert.doesNotMatch(changed[0]!, /press Enter/)
  const busy = await run({ result: 'paste', prompt: 'P', reason: 'busy' })
  assert.equal(busy[0], 'paste:P')
  assert.match(busy[1]!, /^notice:.*because it is busy\. Press Enter/)
  assert.deepEqual(await run({ result: 'paste', prompt: 'P', reason: 'busy' }, true, false), ['paste:P'])
  const moved = await run({ result: 'paste', prompt: 'P', reason: 'draft' }, false)
  assert.equal(moved.length, 1)
  assert.match(moved[0]!, /^error:.*nothing was sent/)
  assert.deepEqual(await run({ result: 'refused', message: 'No' }), ['error:No'])
})

function panelNote(id: string, extra: Partial<GitDiffNote> = {}): GitDiffNote {
  return { id, side: 'new', startLine: 1, endLine: 1, quote: '+<b>old</b>', redacted: false,
    body: 'Explanation', createdAt: '2026-01-01', updatedAt: '2026-01-02', thread: [], ...extra }
}

test('unmatched notes are counted, collapsed and separated from reachable, missing and leftover threads', () => {
  const items = [
    ...Array.from({ length: 37 }, (_, i) => panelNote('changed-' + i, { location: 'changed' })),
    panelNote('outside', { location: 'outside' }),
    panelNote('archive', { location: 'missing' }),
    panelNote('leftover', { location: 'unavailable', sourceStaged: false }),
    panelNote('current', { previous: [{ body: '<script>old</script>', savedAt: '2026-01-01' }] }),
  ]
  const html = renderToStaticMarkup(<GitDiffView diff={diff('@@ -0,0 +1 @@\n+new')} notes={{
    items, canAsk: true, onAsk: async () => true, onDeleteQuestion() {}, onDeleteNote() {},
    onReveal() {}, onRegenerate() {}, onReattach: async () => true,
  }} />)
  assert.equal(html.match(/<details><summary>/g)?.length, 4)
  assert.match(html, /Check location \(37\)/)
  assert.match(html, /Outside this view \(1\)/)
  assert.match(html, /Archive · missing code \(1\)/)
  assert.match(html, /From the working tree \(1\)/)
  assert.equal(html.match(/Show in Whole file/g)?.length, 1)
  assert.equal(html.match(/>Reattach</g)?.length, 39)
  assert.equal(html.match(/>Regenerate</g)?.length, 1)
  assert.match(html, /Previous explanations \(1\)/)
  assert.doesNotMatch(html, /script>|<b>old|<details open/)
  assert.match(html, /&lt;b&gt;old&lt;\/b&gt;/)
  const bar = renderToStaticMarkup(<GitNotesBar items={items} disabled={false} onRefresh={() => {}} onClear={() => {}} />)
  assert.match(bar, /Refresh notes/)
  assert.match(bar, /Clear notes and questions/)
  assert.match(bar, /Clear working tree notes \(1\)/)
})

test('withheld non-text diffs still offer existing conversations without disclosing quotes or enabling reattachment', () => {
  const html = renderToStaticMarkup(<GitDiffView diff={diff('', { kind: 'binary' })} notes={{
    items: [panelNote('old', { sourceStaged: true, quote: 'hidden code' })],
    canAsk: false, onAsk: async () => false, onDeleteQuestion() {}, onDeleteNote() {},
    verifyUnavailable: 'Require text', onReattach: async () => true,
  }} />)
  assert.match(html, /Binary file/)
  assert.match(html, /From staged changes \(1\)/)
  assert.match(html, /disabled="" title="Require text"[^>]*>Reattach/)
  assert.doesNotMatch(html, /hidden code/)
})

test('reply-only reads preserve current view labels and the other bucket, without carrying old labels across reattachment', () => {
  const old = panelNote('same', { location: 'outside', anchorRevision: 1 })
  const other = panelNote('other', { sourceStaged: false })
  const next = panelNote('same', { anchorRevision: 1, revision: 5 })
  assert.deepEqual(mergeNoteThreads([old, other], [next]), [{ ...next, location: 'outside' }, other])
  const moved = { ...next, anchorRevision: 2 }
  assert.deepEqual(mergeNoteThreads([old], [moved]), [moved])
})

test('a redacted conversation stays inline with follow-up and retry while code actions stay disabled', () => {
  const note = panelNote('private', { redacted: true, quote: '', thread: [{
    id: 'q-11111111', role: 'user', text: 'Why?', createdAt: '2026-01-01', status: 'pending',
    deliveryState: 'prepared', diffHash: '1'.repeat(64),
  }] })
  const html = renderToStaticMarkup(<GitDiffView diff={diff('@@ -0,0 +1 @@\n+shown locally')} notes={{
    items: [note], canAsk: true, onAsk: async () => true, onDeleteQuestion() {}, onDeleteNote() {},
    onRetry() {}, onRegenerate() {}, verifyUnavailable: 'Code withheld',
  }} />)
  assert.doesNotMatch(html, /git-diff-notes-unanchored|git-note-quote/)
  assert.match(html, /<button type="button" title="Ask a follow-up question about this line">Ask follow-up/)
  assert.match(html, /class="git-diff-note-retry" title="Retry this question/)
  assert.match(html, /disabled="" title="Code withheld">Regenerate/)
})

test('a Git tab asks a session for notes by the same rule docked and in its own window, on this computer and in WSL', () => {
  // What a popped-out Git tab of a WSL workspace gets from main: a Linux session that can write notes.
  assert.deepEqual(gitNotesAccess({ gitNotesReady: true }, 'Open a session in this workspace first'), { ready: true, unavailable: undefined })
  assert.deepEqual(gitNotesAccess(null, 'Open a session in this workspace first'), { ready: false, unavailable: 'Open a session in this workspace first' })
  assert.deepEqual(gitNotesAccess(null), { ready: false, unavailable: 'Open or resume a session in this workspace first.' })
  assert.match(gitNotesAccess({ gitNotesReady: false })!.unavailable!, /cannot write Git notes/)
  const codex = gitNotesAccess({ gitNotesReady: false, gitNotesRefused: true })
  assert.equal(codex.ready, false)
  assert.match(codex.unavailable!, /Codex did not accept/)
  for (const answer of [gitNotesAccess(null), gitNotesAccess({ gitNotesReady: false }), codex]) assert.doesNotMatch(answer.unavailable!, /Return this tab/)
})

test('a WSL workspace offers the resolve request to Linux Copilot only, as a paste, and a cancelled confirmation is no error', () => {
  assert.equal(wslResolveOffered(true, { taskBlocker: null }), true)
  assert.equal(wslResolveOffered(true, { taskBlocker: null, manualOnly: false }), true)
  assert.equal(wslResolveOffered(true, { taskBlocker: null, manualOnly: true }), false, 'Claude Code, Codex and Antigravity')
  assert.equal(wslResolveOffered(true, { taskBlocker: 'This session is read-only.' }), false)
  assert.equal(wslResolveOffered(false, { taskBlocker: null }), false)
  assert.equal(wslResolveOffered(true, null), false)

  assert.deepEqual(pastedResolve(true, true), { result: 'pasted', message: 'Review the request before sending.' })
  assert.deepEqual(pastedResolve(undefined, false), { result: 'pasted', message: 'Review the request before sending.' })
  // The tab's own window asks first. Cancel there is the person's choice.
  assert.deepEqual(pastedResolve(false, true), { result: 'cancelled' })
  assert.deepEqual(pastedResolve(false, false), { result: 'refused', message: 'The session could not receive the prompt.' })
})
