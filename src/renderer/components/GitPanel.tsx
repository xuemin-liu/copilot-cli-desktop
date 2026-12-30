import { GitHistory, type HistoryNavigation } from './GitHistory.js'
import { GitTurns } from './GitTurns.js'
import { GitOutput } from './GitOutput.js'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JSX, KeyboardEvent } from 'react'
import type { GitBranchView, GitDiffView as GitDiff, GitHeadCommitView, GitEntryView, GitOperationResult, GitProjectChange, GitProjectView, GitRepoStatusView, GitRepoSummary, GitWorktreeView } from '../../main/git-types.js'
import { GIT_OPEN_CANCELLED, GIT_SUBSCRIPTION_MISSING, WSL_WRITE_UNKNOWN } from '../../main/git-types.js'
import { composeCommitMessagePrompt, composeDiffPrompt, composeGitCursorContext, composeResolvePullPrompt, composeReviewCommentsPrompt, gitNotesWithheldMessage } from '../../main/git-prompt.js'
import type { GitNotesWithheldReason } from '../../main/git-types.js'
import type { DiffNoteSide, GitDiffNote, GitDiffNotesChangedEvent, GitNoteAskOutcome, GitNoteClearSelection, GitNoteQuestionTarget, GitNotesRequestOutcome } from '../../main/git-diff-notes.js'
import type { GitNoteRefresh } from '../../main/git-note-refresh.js'
import { GitNotesBar, GitNotesLimit, mergeNoteThreads } from './GitNotesBar.js'
import { GitNotesOverview } from './GitNotesOverview.js'
import { commitNotesRepo, displayedDiffHash, NotesOnlyButton, useNotesOnly, type AskPlace } from './GitCommitNotes.js'
import { diffFingerprintText } from '../../main/git-diff-lines.js'
import type { ResolvePullSituation } from '../../main/git-prompt.js'
import { filesInTheWay } from '../../main/git-sync.js'
import { appendOutput, readableOutput } from '../../main/git-output.js'
import { GitResolveBar, folderWithin, resolveBlocker } from './GitResolveBar.js'
import type { ResolveTarget } from './GitResolveBar.js'
import { errorMessage } from '../errors.js'
import { insertIntoPrompt } from '../prompt-insert.js'
import { registerGitDraftFlusher } from '../git-drafts.js'
import { GitCommitBox } from './GitCommitBox.js'
import type { AmendState } from './GitCommitBox.js'
import { GitSyncBar } from './GitSyncBar.js'
import { GitBranchList } from './GitBranchList.js'
import type { GitSyncKind } from './GitSyncBar.js'
import { CommentRecovery, GitDiffView, createCommentDraft, createNoteDrafts, diffChangeSignature } from './GitDiffView.js'
import { CacheRecoveryResult, GitWorktreeList } from './GitWorktreeList.js'
import type { WorktreeSession } from './GitWorktreeList.js'
import type { DiffCommentAnchor, DiffCursor, DiffScroll } from './GitDiffView.js'
import { anchorMovedComments, bucketKey, moveCommentBucket, orderedComments, pruneCommentBuckets, removeCommentBucket, updateCommentBucket } from '../diff-comments.js'
import type { DiffCommentBuckets } from '../diff-comments.js'
import { GIT_HANDOFF_LIMITS } from '../../main/tool-tabs.js'
import type { GitHandoff, GitHandoffBucket } from '../../main/tool-tabs.js'
import { GitReviewCard } from './GitReviewCard.js'
import { GitRepoOverview } from './GitRepoOverview.js'
import { Splitter } from './Splitter.js'
import { WSL_RECOVERY } from '../../main/wsl-location.js'
import { TRASH_LABEL, isMac, isShortcutModifier, isWindows } from '../platform.js'
import { markedEntries, nextMarks } from '../git-marks.js'
import type { MarkMode, MarkSide, Marks } from '../git-marks.js'
import { GIT_CURSOR_CONTEXT_EVENT } from '../git-cursor-context.js'
import type { GitCursorContextRequest } from '../git-cursor-context.js'
import { GitRequestContext } from '../git-request.js'

export function GitNotesNotice({ reason, wholeFile }: { reason: GitNotesWithheldReason; wholeFile: boolean }): JSX.Element {
  // Keep actions for the person out of the explanations shared with CLI prompts.
  return <p className="git-message" role="status">
    {wholeFile && reason === 'whole-file-truncated'
      ? 'The whole-file view is truncated. Turn off Whole file to request AI notes on just the changes.'
      : 'AI notes withheld the code. ' + gitNotesWithheldMessage(reason)}
    {(reason === 'snapshot-mismatch' || reason === 'unavailable') && ' Use Rescan repositories (↻) to try again.'}
    {reason === 'diff-truncated' && ' Try staging a smaller change.'}
  </p>
}

export interface GitPanelProps {
  profileId: string
  wsl?: boolean
  /** The workspace's folder: when a repair moves it, the panel opens the new folder. */
  folder?: string | undefined
  selectionKey?: string | undefined
  /** The session whose prompt box receives text, or null when there is none or it lives in another window. `cwd` is the folder it
   * works in; `taskBlocker` says why it cannot take a task that edits files and runs Git. */
  promptTarget: ({ id: string; cwd?: string | null; manualOnly?: boolean; canSendLine?: boolean; gitNotesReady?: boolean; gitNotesPaste?: boolean; gitNotesRefused?: boolean; questionUnavailable?: string | undefined; fixUnavailable?: string | undefined } & ResolveTarget) | null
  /** The active session's worktree folder, when it runs in one: the panel shows that worktree's repository entry. */
  sessionWorktreePath?: string | null | undefined
  /** Every session that runs in a worktree, so the worktree list can say who uses which. */
  worktreeSessions?: readonly WorktreeSession[]
  /** True when the panel is replacing the session area because the window is narrow. */
  takeover?: boolean
  /** A retained hidden panel cannot supply a cursor selection to the CLI. */
  active?: boolean
  /** The shared dock owns close/back navigation. */
  embedded?: boolean
  onClose(): void
  /** How text reaches a prompt box. Defaults to the app's own prompt insertion. */
  insert?: (tabId: string, text: string, repoId?: string) => void | boolean | Promise<void | boolean>
  /** How a resolve task reaches a session and claims the repository: sent when it is safe to, otherwise pasted. Defaults to
   * main's `gitResolve`, then `insert`. */
  sendTask?: (repoId: string, tabId: string, text: string) => Promise<TaskDelivery>
  /** The workspace Git tab this panel shows: its commit message drafts are kept in main, so they move with the tab between windows. */
  toolTabId?: string | undefined
  /** Why nothing can be sent to a session from here, shown on the controls that would (a tab in its own window). */
  promptUnavailable?: string | undefined
  detached?: boolean
}

/** What became of a task for a session. */
export type TaskDelivery = { result: 'sent' } | { result: 'cancelled' } | { result: 'pasted'; message: string } | { result: 'refused'; message: string }

type PromptTarget = NonNullable<GitPanelProps['promptTarget']>

/** Whether the target session can be asked for Git notes, and what to tell the person when it cannot. The same docked and in the tab's own window, on this computer and in WSL. */
export function gitNotesAccess(promptTarget: Pick<PromptTarget, 'gitNotesReady' | 'gitNotesRefused'> | null, promptUnavailable?: string): { ready: boolean; unavailable: string | undefined } {
  return { ready: Boolean(promptTarget?.gitNotesReady), unavailable: !promptTarget
    ? (promptUnavailable ?? 'Open or resume a session in this workspace first.')
    : promptTarget.gitNotesRefused
      ? 'This Codex did not accept Desktop’s session tools, which its notes need. Update Codex or check its MCP support, then restart the session.'
      : !promptTarget.gitNotesReady
      ? 'This session cannot write Git notes. Use a running session that can edit files, or restart this one.'
      : undefined }
}

/** A WSL workspace offers the resolve request only to Linux Copilot with nothing in its way, and only as a paste the person sends. */
export function wslResolveOffered(active: boolean, promptTarget: Pick<PromptTarget, 'taskBlocker' | 'manualOnly'> | null): boolean {
  return active && !!promptTarget && !promptTarget.taskBlocker && !promptTarget.manualOnly
}

/** What a pasted resolve request came to. A Git tab in its own window asks first, and answers false when the person cancels there. */
export function pastedResolve(inserted: boolean | void, detached: boolean): TaskDelivery {
  if (inserted !== false) return { result: 'pasted', message: 'Review the request before sending.' }
  return detached ? { result: 'cancelled' } : { result: 'refused', message: 'The session could not receive the prompt.' }
}

/** Main claims the repository, then types the task and presses Enter only at a safe moment; otherwise it is pasted for the person to send. */
async function sendOrPaste(profileId: string, repoId: string, tabId: string, text: string, insert: NonNullable<GitPanelProps['insert']>, currentTarget: () => string | undefined): Promise<TaskDelivery> {
  const outcome = await window.copilotDesktop.gitResolve(profileId, repoId, tabId, text)
  if (outcome.result !== 'busy') return outcome
  if (currentTarget() !== tabId) return { result: 'refused', message: 'The current session changed. Try the task again in the current session.' }
  if (await insert(tabId, text, repoId) === false) return { result: 'refused', message: 'The session could not receive the prompt.' }
  return { result: 'pasted', message: outcome.message }
}

/** A pull that failed in a way Copilot can finish, for the repository, branch and commit it was asked for. */
interface PullFailure {
  profileId: string; relativePath: string
  branch: string; headOid: string; reason: 'diverged' | 'local-changes'; output: string
}

type Tab = 'changes' | 'turns' | 'history' | 'branches'
interface Selection { repoId: string; path: string; staged: boolean }
interface RepoError { repoId: string; message: string }
type FeedbackArea = 'sync' | 'files' | 'commit' | 'branch' | 'worktree' | 'diff' | 'history' | 'trust'
interface RepoFeedback { area: FeedbackArea; amendLost?: AmendLost; notice?: string; error?: string; warning?: string | undefined; output?: string; recovery?: GitOperationResult['cacheRecovery'] }
type WriteKind = 'stage' | 'unstage' | 'commit' | 'branch' | 'discard' | 'worktree' | GitSyncKind
interface CommitAttempt {
  repoId: string
  generation: number
  message: string
  branch: string | null
  headOid: string | null
  amend: boolean
  entryIds?: readonly string[]
}
interface HookApproval { attempt: CommitAttempt; names: string[]; hash: string }

function sameCommitAttempt(a: CommitAttempt | null | undefined, b: CommitAttempt | null): boolean {
  return Boolean(a && b && a.repoId === b.repoId && a.generation === b.generation && a.message === b.message
    && a.amend === b.amend && a.branch === b.branch && a.headOid === b.headOid
    && a.entryIds?.length === b.entryIds?.length && (!a.entryIds || a.entryIds.every((id, index) => id === b.entryIds?.[index])))
}

const writeArea: Record<WriteKind, FeedbackArea> = {
  fetch: 'sync', pull: 'sync', push: 'sync', stage: 'files', unstage: 'files', discard: 'files',
  commit: 'commit', branch: 'branch', worktree: 'worktree',
}

function GitFeedback({ feedback }: { feedback: RepoFeedback }): JSX.Element {
  return <div className="git-feedback" data-area={feedback.area}>
    {feedback.error && <p className="git-message git-message-error" role="alert">{feedback.error}</p>}
    {feedback.notice && <p className="git-message git-message-info" role="status">{feedback.notice}</p>}
    {feedback.warning && <p className="git-message git-message-warning" role="alert">{feedback.warning}</p>}
    {feedback.recovery && <CacheRecoveryResult result={feedback.recovery} />}
    {feedback.output && <GitOutput text={feedback.output} />}
  </div>
}

function groupsOnSide(status: GitRepoStatusView, staged: boolean): readonly GitEntryView[][] {
  return staged ? [status.staged] : [status.unstaged, status.untracked, status.conflicted]
}

function entryOnSide(status: GitRepoStatusView, path: string, staged: boolean): GitEntryView | undefined {
  return groupsOnSide(status, staged).flat().find(entry => entry.path === path)
}

function reconcileSelection(selection: Selection | null, stateKey: string, status: GitRepoStatusView, previous: GitRepoStatusView | null): Selection | null {
  if (!selection || selection.repoId !== stateKey || entryOnSide(status, selection.path, selection.staged)) return selection
  if (status.truncated) return selection
  if (entryOnSide(status, selection.path, !selection.staged)) return { ...selection, staged: !selection.staged }
  if (previous?.repoId !== status.repoId) return null
  const before = groupsOnSide(previous, selection.staged)
  const groupIndex = before.findIndex(entries => entries.some(entry => entry.path === selection.path))
  const group = before[groupIndex]
  if (!group) return null
  const index = group.findIndex(entry => entry.path === selection.path)
  const remaining = new Set(groupsOnSide(status, selection.staged)[groupIndex]?.map(entry => entry.path))
  const ordered = [...group.slice(index + 1), ...group.slice(0, index).reverse()]
  const neighbor = ordered.find(entry => remaining.has(entry.path))
  return neighbor ? { ...selection, path: neighbor.path } : null
}

const repoStorageKey = (profileId: string): string => `git-repo:${profileId}`
const MAX_DRAFT_FILES = 30

function readStoredRepo(profileId: string): string | null {
  try { return localStorage.getItem(repoStorageKey(profileId)) } catch { return null }
}

/** Whether the diff shows the whole file rather than the changes with a few lines around them: one choice for every repository. */
const WHOLE_FILE_KEY = 'git-diff-whole-file'
function readWholeFile(): boolean {
  try { return localStorage.getItem(WHOLE_FILE_KEY) === '1' } catch { return false }
}

/** How much of the Changes tab's height (in percent) the file list takes while a diff is shown below it: one choice for every repository. */
const LIST_SHARE_KEY = 'git-changes-list-share'
const LIST_SHARE_MIN = 15
const LIST_SHARE_MAX = 80
function readListShare(): number {
  try {
    const stored = Number(localStorage.getItem(LIST_SHARE_KEY))
    if (stored >= LIST_SHARE_MIN && stored <= LIST_SHARE_MAX) return stored
  } catch { /* Use the default. */ }
  return 40
}

export interface GitPanelIpcClient {
  gitOpen(profileId: string, rescan?: boolean): Promise<GitProjectView>
  gitRescan(profileId: string): Promise<GitProjectView>
  gitClose(profileId: string): Promise<void>
  onGitChanged(listener: (payload: GitProjectChange) => void): () => void
}

interface GitProjectState {
  generation: number
  view: GitProjectView | null
  error: string | null
  reconnecting: boolean
}

const initialGitProject: GitProjectState = { generation: 0, view: null, error: null, reconnecting: false }
let nextGitProjectGeneration = 0

interface SharedGitView {
  count: number
  subscribed: boolean
  inFlight: Promise<void> | null
  state: GitProjectState
  seq: number
  canRecover: boolean
  recovering: boolean
  off: (() => void) | null
  listeners: Set<(state: GitProjectState) => void>
  /** The workspace folder the subscription was opened for; a repaired workspace keeps its id but moves. */
  folder?: string | undefined
}

const gitViews = new Map<string, SharedGitView>()
const matchesGitError = (cause: unknown, message: string): boolean => {
  const text = errorMessage(cause)
  return text === message || text.endsWith(': ' + message)
}
const retryGitMessage = 'The Git panel lost its connection. Use Rescan repositories to reconnect.'

const NOTES_PASTE_REASON: Record<Extract<GitNotesRequestOutcome, { result: 'paste' }>['reason'], string> = {
  busy: 'it is busy',
  draft: 'its prompt box already has text',
  unverified: 'Desktop could not confirm an empty prompt',
  detached: 'this Git tab is in its own window',
}

/** Report what became of **Add notes**, pasting the prompt when main typed nothing. `isSame` tells whether the panel still shows
 * the file and session the request was for. */
/** `path` names what was asked about, and `action` the button for it. */
export async function applyGitNotesRequestOutcome(
  outcome: GitNotesRequestOutcome,
  targetTitle: string,
  path: string,
  actions: {
    isSame(): boolean
    paste(prompt: string): Promise<boolean>
    clearCursor(): void
    setNotice(message: string): void
    setError(message: string): void
  },
  action = 'Add notes',
): Promise<void> {
  if (outcome.result === 'refused') { actions.setError(outcome.message); return }
  const unsent = outcome.result !== 'paste' && outcome.typed ? ' What you typed meanwhile was not sent. It is shown above the terminal.' : ''
  if (outcome.result === 'changed') {
    actions.setError(`The session changed, so the request for ${path} was not submitted. Check the prompt box of “${targetTitle}” for leftover text.${unsent}`)
    return
  }
  if (outcome.result === 'paste') {
    if (!actions.isSame()) { actions.setError(`The session or the open file changed, so nothing was sent for ${path}. Choose ${action} again.`); return }
    if (await actions.paste(outcome.prompt)) {
      actions.setNotice(`Added the request for ${path} to the prompt box of “${targetTitle}”, because ${NOTES_PASTE_REASON[outcome.reason]}. Press Enter to send it.`)
    }
    return
  }
  actions.clearCursor()
  if (outcome.result === 'sent') actions.setNotice(`Asked “${targetTitle}” to add AI notes for ${path}. They will appear ${action === 'Add notes' ? 'on its diff' : 'here and on each diff'}. You can look at something else meanwhile.${unsent}`)
  else actions.setNotice(`Added the request for ${path} to the prompt box of “${targetTitle}”, but could not confirm it there. Check the terminal and press Enter to send it.${unsent}`)
}

/** True when the editor can close. Unconfirmed submissions keep a retryable copy in the thread. */
export async function applyGitNoteAskOutcome(
  outcome: GitNoteAskOutcome,
  targetTitle: string,
  actions: {
    isSame(): boolean
    paste(prompt: string): Promise<boolean>
    deleteQuestion(questionId: string): Promise<void>
    clearCursor(): void
    setNotice(message: string): void
    setError(message: string): void
    reportError(cause: unknown): void
  },
): Promise<boolean> {
  if (outcome.result === 'refused') {
    if (actions.isSame()) actions.setError(outcome.message)
    return false
  }
  if (outcome.result !== 'paste') {
    if (!actions.isSame()) return true
    actions.clearCursor()
    if (outcome.result === 'unconfirmed') {
      const keys = outcome.typed ? ' Your unsent keys are shown above the terminal.' : ''
      actions.setError(`Submission unconfirmed. Check “${targetTitle}” for leftover text. Retry in the thread only after clearing the prompt.${keys}`)
    } else if (outcome.warning) actions.setError(outcome.warning)
    else actions.setNotice(`Sent your question to “${targetTitle}”. The reply will appear in the thread.`)
    return true
  }
  if (!actions.isSame()) {
    await actions.deleteQuestion(outcome.questionId)
    return false
  }
  let pasted = false
  try {
    pasted = await actions.paste(outcome.prompt)
  } catch (cause) {
    await actions.deleteQuestion(outcome.questionId).catch(() => undefined)
    actions.reportError(cause)
    return false
  }
  if (!pasted) {
    await actions.deleteQuestion(outcome.questionId).catch(() => undefined)
    return false
  }
  if (!actions.isSame()) return true
  actions.clearCursor()
  actions.setNotice(`Question added to the prompt box of “${targetTitle}”. Press Enter to send. The reply will appear on this note.`)
  return true
}

/** Shared subscription lifecycle for `useGitProject`, exported for deterministic unit testing. */
export function acquireGitProjectSubscription(
  profileId: string,
  ipc: GitPanelIpcClient,
  onUpdate: (state: GitProjectState) => void,
  store: Map<string, SharedGitView> = gitViews,
  folder?: string,
): {
  rescan(): Promise<void>
  replace(next: GitProjectView, generation: number): void
  reportError(cause: unknown, generation: number): boolean
  readSucceeded(generation: number): boolean
  isCurrent(generation: number): boolean
  dispose(): void
} {
  let disposed = false
  const entry = store.get(profileId) ?? {
    count: 0, subscribed: false, inFlight: null,
    state: { ...initialGitProject, generation: ++nextGitProjectGeneration },
    seq: 0, canRecover: true, recovering: false, off: null, listeners: new Set<(state: GitProjectState) => void>(),
  }
  store.set(profileId, entry)
  entry.count++
  const publish = (update: Partial<GitProjectState>): void => {
    entry.state = { ...entry.state, ...update }
    for (const listener of entry.listeners) listener(entry.state)
  }
  const isCurrent = (generation: number): boolean => !disposed && entry.state.generation === generation

  function recover(rescan = false): Promise<void> {
    const retry = entry.canRecover
    entry.canRecover = false
    entry.recovering = true
    entry.subscribed = false
    entry.seq++
    publish({ generation: ++nextGitProjectGeneration, view: null, error: retry ? null : retryGitMessage, reconnecting: retry })
    return retry ? open(rescan) : Promise.resolve()
  }

  function open(rescan = false): Promise<void> {
    if (entry.inFlight) return entry.inFlight
    // An open started for a folder the workspace has since moved away from is followed by one for the new folder.
    const folderAtOpen = entry.folder
    const movedSince = (): boolean => entry.count > 0 && entry.folder !== folderAtOpen
    const seq = entry.seq
    entry.inFlight = ipc.gitOpen(profileId, rescan).then(
      next => {
        if (seq !== entry.seq) return
        entry.inFlight = null
        if (entry.count === 0) return
        if (movedSince()) return open()
        entry.subscribed = true
        entry.recovering = false
        publish({ view: next, error: null, reconnecting: false })
      },
      (cause: unknown) => {
        if (seq !== entry.seq) return
        entry.inFlight = null
        if (entry.count === 0) return
        if (movedSince()) return open()
        if (matchesGitError(cause, GIT_OPEN_CANCELLED)) return recover()
        publish({ error: entry.recovering ? retryGitMessage + ' ' + errorMessage(cause) : errorMessage(cause), reconnecting: false })
      },
    )
    return entry.inFlight
  }

  // The shared cache accepts pushes only after gitOpen has returned a view for the new subscription.
  const listener = (next: GitProjectState): void => { if (!disposed) onUpdate(next) }
  entry.listeners.add(listener)
  entry.off ??= ipc.onGitChanged(payload => {
    if (entry.count === 0 || payload.profileId !== profileId) return
    if ('connection' in payload && payload.connection === 'opened') {
      // Explicit workspace selection has connected the worker. Retry only a disconnected view, without launch intent.
      const seq = entry.seq
      const refresh = (): void => {
        if (entry.count && seq === entry.seq && !entry.subscribed && !entry.inFlight) void open()
      }
      // A host listing started before selection may still be about to report the old disconnected state.
      if (entry.inFlight) void entry.inFlight.then(refresh)
      else refresh()
      return
    }
    // Worker loss can arrive before the open reply. Invalidate that reply and every read on the old channel.
    if ('connection' in payload) {
      entry.seq++
      entry.inFlight = null
      entry.subscribed = false
      entry.recovering = false
      publish({ generation: ++nextGitProjectGeneration, view: null, error: payload.error + ' Use Rescan repositories to reconnect.', reconnecting: false })
      return
    }
    if (!entry.subscribed) return
    entry.seq++
    publish({ view: payload.view, error: null })
  })
  // The workspace's folder was repaired while its subscription was open: open it again, for the new folder. An open still
  // under way for the old folder is followed by one for the new folder when it settles.
  const moved = folder !== undefined && entry.folder !== undefined && entry.folder !== folder
  if (folder !== undefined) entry.folder = folder
  if (moved && entry.subscribed) {
    entry.subscribed = false
    entry.seq++
    publish({ generation: ++nextGitProjectGeneration, view: null, error: null, reconnecting: true })
    void open()
  } else if (!entry.subscribed && !entry.inFlight) {
    publish({ error: null, reconnecting: entry.recovering })
    void open()
  } else {
    listener(entry.state)
  }

  return {
    rescan: async () => {
      if (disposed) return
      if (!entry.subscribed) {
        publish({ error: null, reconnecting: entry.recovering })
        await open(true)
        return
      }
      publish({ error: null })
      const generation = entry.state.generation
      const seq = ++entry.seq
      try {
        const next = await ipc.gitRescan(profileId)
        if (entry.count === 0 || generation !== entry.state.generation) return
        entry.canRecover = true
        if (entry.seq === seq) {
          publish({ view: next, error: null })
        }
      } catch (cause) {
        if (entry.count === 0 || generation !== entry.state.generation) return
        if (matchesGitError(cause, GIT_SUBSCRIPTION_MISSING)) await recover(true)
        else if (entry.seq === seq) publish({ error: errorMessage(cause) })
      }
    },
    replace: (next, generation) => {
      if (!isCurrent(generation) || !entry.subscribed) return
      entry.seq++
      publish({ view: next, error: null })
    },
    reportError: (cause, generation) => {
      if (!isCurrent(generation)) return true
      if (!matchesGitError(cause, GIT_SUBSCRIPTION_MISSING)) return false
      if (entry.subscribed) void recover()
      return true
    },
    readSucceeded: generation => {
      if (!isCurrent(generation) || !entry.subscribed) return false
      entry.canRecover = true
      return true
    },
    isCurrent,
    dispose: () => {
      if (disposed) return
      disposed = true
      entry.listeners.delete(listener)
      if (--entry.count === 0) {
        entry.off?.()
        store.delete(profileId)
        void ipc.gitClose(profileId).catch(() => undefined)
      }
    },
  }
}

/** GitService can assign new ids after the last WSL panel hides. Keep UI state by workspace and
 * relative path. Only the draft handoff uses these substituted ids, never Git requests. */
export function gitPanelStateKeys(profileId: string, repos: readonly GitRepoSummary[]) {
  const keys = new Map<string, string>()
  const drafts = repos.map(repo => {
    const id = JSON.stringify([profileId, repo.relativePath])
    keys.set(repo.id, id)
    return { ...repo, id }
  })
  return { drafts, key: (id: string) => keys.get(id) ?? id }
}

interface GitHandoffState {
  repos: readonly GitRepoSummary[] | null
  messages: Record<string, string>
  setMessages(update: (current: Record<string, string>) => Record<string, string>): void
  untouched: Map<string, string>
  amendRepoId: string | null
  /** The commit Amend was turned on for (or brought with the tab): a move carries this one, not whatever HEAD is now. */
  amendTarget: { current: AmendTarget | null }
  restoreAmend(repoId: string, target: AmendTarget): void
  comments: DiffCommentBuckets
  setComments(update: (current: DiffCommentBuckets) => DiffCommentBuckets): void
}
const handoffBucketKey = (bucket: { repo: string; staged: boolean; path: string }): string => `${bucket.repo}\0${bucket.staged ? 's' : 'w'}\0${bucket.path}`

/** This panel's Git state as a handoff: everything keyed by repository path, since the next panel has its own repo ids. */
/** The commit and branch (null: detached HEAD) Amend was turned on for. */
export interface AmendTarget { headOid: string; branch: string | null }
type AmendLost = 'commit' | 'branch' | 'merge'
const branchOf = (repo: GitRepoSummary): string | null => repo.detached ? null : repo.branch
/** What changed under Amend: its commit first, then its branch (a switch to another branch at the same commit). */
export const amendLostBy = (repo: GitRepoSummary, target: AmendTarget): AmendLost | null =>
  repo.merging ? 'merge' : repo.headOid !== target.headOid ? 'commit' : branchOf(repo) !== target.branch ? 'branch' : null
const amendLostMessage = (what: AmendLost): string =>
  what === 'merge' ? 'Amend was turned off because a merge started.' :
  `Amend was turned off: ${what === 'branch' ? 'the branch' : 'the last commit'} changed.`

/** A merge can start without moving HEAD. Keep typed drafts, but never repurpose an automatic Amend message. */
export function withoutMergingAmends(saved: GitHandoff, repos: readonly GitRepoSummary[] | null): GitHandoff {
  const merging = repos?.filter(repo => repo.merging)
  if (!merging?.length) return saved
  const messages = { ...saved.messages }
  const untouched = { ...saved.untouched }
  let amend = saved.amend
  for (const { relativePath: path } of merging) {
    if (amend?.repo === path) amend = null
    if (Object.hasOwn(untouched, path) && messages[path] === untouched[path]) delete messages[path]
    delete untouched[path]
  }
  return { ...saved, messages, untouched, amend }
}
export function gitHandoffOf(state: Pick<GitHandoffState, 'repos' | 'messages' | 'untouched' | 'amendRepoId' | 'amendTarget' | 'comments'>): GitHandoff {
  const pathOf = (id: string): string | undefined => state.repos?.find(repo => repo.id === id)?.relativePath
  const amendRepo = state.amendRepoId ? state.repos?.find(repo => repo.id === state.amendRepoId) : undefined
  const comments: GitHandoffBucket[] = []
  let diffTexts = 0
  for (const bucket of state.comments.values()) {
    const repo = pathOf(bucket.repoId)
    if (repo === undefined) continue
    // The diff a bucket was written against only drives the "diff changed" warning: very large ones are left behind.
    const keepDiff = bucket.diffText !== null && bucket.diffText.length <= GIT_HANDOFF_LIMITS.diffText && diffTexts + bucket.diffText.length <= GIT_HANDOFF_LIMITS.total / 2
    if (keepDiff) diffTexts += bucket.diffText!.length
    comments.push({ repo, path: bucket.path, staged: bucket.staged, diffText: keepDiff ? bucket.diffText : null,
      items: [...bucket.items], pending: [...bucket.pending], unanchored: [...bucket.unanchored] })
  }
  return {
    messages: { ...state.messages },
    untouched: Object.fromEntries(state.untouched),
    amend: amendRepo && state.amendTarget.current ? { repo: amendRepo.relativePath, ...state.amendTarget.current } : null,
    comments,
  }
}

/**
 * Keep a workspace Git tab's commit message drafts, amend target and diff comments in main as they change, so they move
 * with the tab between windows however the window it leaves closes. The saved state comes back when the panel mounts:
 * messages at once (what is typed meanwhile wins), the amend target and comments once the repositories are listed, and
 * Amend only while the last commit is still the one it was turned on for. Nothing is sent before the saved state is read,
 * so an empty panel never replaces it, and what could not be placed yet is sent on with the panel's own state.
 */
function useGitDraftHandoff(profileId: string, toolTabId: string | undefined, state: GitHandoffState): void {
  const latest = useRef(state)
  latest.current = state
  const loaded = useRef<Promise<void> | null>(null)
  // Saved state not yet placed in this panel (its repositories are not listed yet).
  const unplaced = useRef<GitHandoff | null>(null)
  // Saved messages merged into state but not rendered yet: a send meanwhile includes them, so it never drops them.
  const unrendered = useRef<Record<string, string> | null>(null)
  // The amend target and comments placed in state but not rendered yet, carried the same way until a render shows them.
  const placing = useRef<{ at: number; amend: GitHandoff['amend']; comments: GitHandoffBucket[] } | null>(null)
  const renders = useRef(0)
  renders.current++
  // Bumped when the saved state arrives, so it is placed whether the repositories were listed before or after.
  const [arrived, setArrived] = useState(0)
  const push = useCallback(async (): Promise<void> => {
    if (!toolTabId || !loaded.current) return
    // A failed read rejects here: what main keeps is not replaced by a panel that never saw it.
    await loaded.current
    const own = gitHandoffOf(latest.current)
    if (unrendered.current) own.messages = { ...unrendered.current, ...own.messages }
    const carry = (handoff: GitHandoff, carried: Pick<GitHandoff, 'amend' | 'comments'> & { untouched?: Record<string, string> }): GitHandoff => ({
      ...handoff,
      untouched: { ...carried.untouched, ...handoff.untouched },
      amend: handoff.amend ?? carried.amend,
      comments: [...handoff.comments, ...carried.comments.filter(bucket => !handoff.comments.some(mine => handoffBucketKey(mine) === handoffBucketKey(bucket)))],
    })
    let handoff = own
    if (placing.current) handoff = carry(handoff, placing.current)
    if (unplaced.current) handoff = carry(handoff, unplaced.current)
    await window.copilotDesktop.gitDrafts(profileId, toolTabId, withoutMergingAmends(handoff, latest.current.repos))
  }, [profileId, toolTabId])
  useEffect(() => {
    if (!toolTabId) { loaded.current = null; unplaced.current = null; return }
    let live = true
    const read = (): Promise<void> => window.copilotDesktop.gitDraftsRead(profileId, toolTabId).then(saved => {
      if (!live || !saved) return
      saved = withoutMergingAmends(saved, latest.current.repos)
      unrendered.current = saved.messages
      latest.current.setMessages(current => ({ ...saved.messages, ...current }))
      unplaced.current = saved
      setArrived(count => count + 1)
    })
    const first = read()
    // A failed read is tried once more; a send waits on it and fails (unacknowledged) if it still cannot read.
    first.catch(() => {
      if (!live || loaded.current !== first) return
      const retry = read()
      retry.catch(() => undefined)
      loaded.current = retry
    })
    loaded.current = first
    return () => { live = false }
  }, [profileId, toolTabId])
  // The saved messages are rendered once every one of their repositories has a message in state.
  useEffect(() => {
    if (unrendered.current && Object.keys(unrendered.current).every(path => path in state.messages)) unrendered.current = null
  }, [state.messages])
  // Place the amend target and comments once both the saved state and the repositories they name are here, in either order.
  const repos = state.repos
  useEffect(() => {
    const saved = unplaced.current
    if (!saved || !repos) return
    unplaced.current = null
    const byPath = new Map(repos.map(repo => [repo.relativePath, repo]))
    const current = latest.current
    for (const [path, text] of Object.entries(saved.untouched)) if (!current.untouched.has(path)) current.untouched.set(path, text)
    let amend: GitHandoff['amend'] = null
    if (saved.amend && current.amendRepoId === null) {
      const repo = byPath.get(saved.amend.repo)
      if (repo && !repo.merging) {
        amend = saved.amend
        current.restoreAmend(repo.id, { headOid: amend.headOid, branch: amend.branch })
      }
    }
    const comments = saved.comments.filter(bucket => byPath.has(bucket.repo))
    placing.current = { at: renders.current, amend, comments }
    if (comments.length > 0) current.setComments(buckets => {
      const next = new Map(buckets)
      for (const bucket of saved.comments) {
        const repo = byPath.get(bucket.repo)
        if (!repo) continue
        const target = { repoId: repo.id, path: bucket.path, staged: bucket.staged }
        const key = bucketKey(target)
        if (!next.has(key)) next.set(key, { ...target, diffText: bucket.diffText, items: new Map(bucket.items), pending: bucket.pending, unanchored: bucket.unanchored })
      }
      return next
    })
  }, [repos, arrived])
  // A render after the placement shows it: the panel's own state carries it from then on.
  useEffect(() => { if (placing.current && renders.current > placing.current.at) placing.current = null })
  useEffect(() => {
    if (!toolTabId) return
    const timer = setTimeout(() => { void push().catch(() => undefined) }, 300)
    return () => clearTimeout(timer)
  }, [state.messages, state.amendRepoId, state.comments, repos, push, toolTabId])
  useEffect(() => toolTabId ? registerGitDraftFlusher(toolTabId, push) : undefined, [toolTabId, push])
}

/** Opens the project in the main process, follows its pushed changes, and closes it again on unmount. */
function useGitProject(profileId: string, enabled: boolean, folder?: string) {
  const [project, setProject] = useState({ profileId, state: initialGitProject })
  const [busy, setBusy] = useState(false)
  const handleRef = useRef<ReturnType<typeof acquireGitProjectSubscription> | null>(null)
  useEffect(() => {
    setBusy(false)
    if (!enabled) { setProject({ profileId, state: initialGitProject }); return }
    const handle = acquireGitProjectSubscription(profileId, window.copilotDesktop, state => setProject({ profileId, state }), undefined, folder)
    handleRef.current = handle
    return () => {
      if (handleRef.current === handle) handleRef.current = null
      handle.dispose()
    }
  }, [profileId, folder, enabled])
  const rescan = useCallback(() => {
    const handle = handleRef.current
    if (!handle) return
    setBusy(true)
    void handle.rescan().finally(() => { if (handleRef.current === handle) setBusy(false) })
  }, [])
  const state = enabled && project.profileId === profileId ? project.state : initialGitProject
  const { generation } = state
  const replace = useCallback((next: GitProjectView) => {
    handleRef.current?.replace(next, generation)
  }, [generation])
  const isCurrent = useCallback(() => handleRef.current?.isCurrent(generation) ?? false, [generation])
  const requests = useMemo(() => ({
    isCurrent,
    reportError: (cause: unknown) => handleRef.current?.reportError(cause, generation) ?? true,
    readSucceeded: () => handleRef.current?.readSucceeded(generation) ?? false,
  }), [generation, isCurrent])
  return { ...state, busy, rescan, replace, requests, isCurrent }
}

/**
 * The repository the panel shows. `stored` is what the person chose; `shown` is what the panel last showed when they
 * have not chosen. Without `shown`, "the first repository with changes" is asked again on every update, so committing
 * the last change in one repository would put the Commit and Discard buttons under the pointer onto another.
 */
/**
 * The entry of the worktree a session runs in. In a WSL workspace that is the linked worktree in exactly that folder,
 * as Linux spells it: one inside the workspace is listed under its relative path, like any repository found there, and
 * Linux tells folder names apart by case. Elsewhere it is the session worktree listed under that absolute path.
 */
export function sessionWorktreeRepo(repos: readonly GitRepoSummary[], path: string, wsl: boolean): GitRepoSummary | undefined {
  if (wsl) return repos.find(candidate => (candidate.kind === 'worktree' || candidate.linkedWorktree === true) && candidate.folder === path)
  return repos.find(candidate => candidate.kind === 'worktree' && candidate.relativePath.toLowerCase() === path.toLowerCase())
}

export function pickRepo(view: GitProjectView, stored: string | null, shown: string | null = null): GitRepoSummary | null {
  return view.repos.find(repo => repo.relativePath === stored)
    ?? (shown === null ? undefined : view.repos.find(repo => repo.relativePath === shown))
    ?? view.repos.find(repo => repo.state === 'ready' && (repo.merging || repo.changeCount > 0))
    ?? view.repos[0] ?? null
}

const stateLabel = (repo: GitRepoSummary): string =>
  repo.state === 'needs-review' ? 'Needs review' : repo.state === 'error' ? 'Error'
    : repo.merging ? 'Merge in progress' : repo.changeCount > 0 ? `${repo.changeCount} change${repo.changeCount === 1 ? '' : 's'}` : 'Clean'

export function RepoRow({ repo, selected, onSelect, disabled = false }: { repo: GitRepoSummary; selected: boolean; onSelect(): void; disabled?: boolean }): JSX.Element {
  const tone = repo.state === 'needs-review' ? 'review' : repo.state === 'error' ? 'error' : repo.merging || repo.changeCount > 0 ? 'dirty' : (repo.behind ?? 0) > 0 ? 'behind' : 'clean'
  return (
    <button type="button" className={`git-repo git-repo-${tone}${selected ? ' git-repo-selected' : ''}`} aria-pressed={selected} onClick={onSelect} disabled={disabled}
      title={disabled ? 'Wait for the running Git operation to finish, or cancel it, before switching repositories' : repo.relativePath === '.' ? repo.name : repo.relativePath}>
      <span className="git-repo-dot" aria-hidden="true" />
      <span className="git-repo-name">{repo.name}{repo.kind === 'parent' && <em> (parent)</em>}{repo.kind === 'worktree' && <em> (worktree)</em>}</span>
      <span className="git-repo-meta">{[repo.branch ?? (repo.detached ? 'detached' : ''), stateLabel(repo), (repo.behind ?? 0) > 0 ? `↓${repo.behind}` : ''].filter(Boolean).join(' · ')}</span>
      {(repo.kind === 'worktree' || (repo.relativePath !== '.' && repo.relativePath !== repo.name)) &&
        <span className="git-repo-path">{repo.relativePath}</span>}
    </button>
  )
}

function RepoSwitcher({ repos, repo, locked, active, onSelect }: {
  repos: readonly GitRepoSummary[]; repo: GitRepoSummary; locked: boolean; active: boolean; onSelect(repo: GitRepoSummary): void
}): JSX.Element {
  const id = useId()
  const picker = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { if (!active) picker.current?.hidePopover() }, [active])
  // Place the list under the button from its on-screen rect: the popover sits in the top layer, and CSS anchor()
  // without a resolved anchor falls back to auto, which put the list at the window's top-left corner.
  useLayoutEffect(() => {
    const list = picker.current
    if (!list) return
    const place = (): void => {
      const button = trigger.current
      if (!button) return
      const rect = button.getBoundingClientRect()
      const width = Math.min(360, window.innerWidth * 0.9)
      list.style.top = `${Math.round(rect.bottom)}px`
      list.style.left = `${Math.round(Math.max(4, Math.min(rect.left, window.innerWidth - width - 4)))}px`
    }
    const onBeforeToggle = (event: Event): void => { if ((event as ToggleEvent).newState === 'open') place() }
    const onResize = (): void => { if (list.matches(':popover-open')) place() }
    list.addEventListener('beforetoggle', onBeforeToggle)
    window.addEventListener('resize', onResize)
    return () => { list.removeEventListener('beforetoggle', onBeforeToggle); window.removeEventListener('resize', onResize) }
  }, [])
  return <>
    <button ref={trigger} type="button" className="git-repo-switch" popoverTarget={id} aria-label={`Switch repository, current repository ${repo.name}, ${repos.length} repositories`}
      title={`${repo.folder} · ${repos.length} repositories`}>
      <span>{repo.name}</span><span aria-hidden="true">▾</span>
    </button>
    <div id={id} ref={picker} popover="auto" className="git-repos" role="group" aria-label="Repositories">
      {repos.map(item => <RepoRow key={item.id} repo={item} selected={item.id === repo.id} disabled={locked && item.id !== repo.id}
        onSelect={() => { onSelect(item); picker.current?.hidePopover() }} />)}
    </div>
  </>
}

function fileParts(path: string): { name: string; folder: string } {
  const parts = path.replace(/\/$/, '').split('/')
  const name = parts.pop() ?? path
  return { name: path.endsWith('/') ? `${name}/` : name, folder: parts.join('/') }
}

/** Whether Discard applies to an entry: an untracked file or folder, or a tracked file with a working-tree change (not a conflict, a submodule or an added-but-empty file). */
/** The draft commit message kept for a repository. Folder names are arbitrary text, so `__proto__` or `constructor` must not read the object's own prototype. */
export function draftOf(drafts: Readonly<Record<string, string>>, key: string): string {
  return Object.prototype.hasOwnProperty.call(drafts, key) ? drafts[key] ?? '' : ''
}

export function canDiscard(entry: Pick<GitEntryView, 'kind' | 'worktree' | 'submodule'>): boolean {
  if (entry.kind === 'untracked') return true
  if (entry.submodule) return false
  return (entry.kind === 'changed' && ['M', 'T', 'D'].includes(entry.worktree)) || (entry.kind === 'renamed' && ['M', 'T'].includes(entry.worktree))
}

interface RowAction {
  /** The button's visible symbol and its accessible verb, for example "+" and "Stage". */
  symbol: string
  verb: string
  disabled: boolean
  run(entry: GitEntryView): void
  /** What the button says for this row when it acts on more than the row (the selected files); `verb` and the path otherwise. */
  labelOf?(entry: GitEntryView): string | null
}

const MULTI_SELECT_HINT = `${isMac ? 'Cmd' : 'Ctrl'}+click or Shift+click to select several`

/** How a click on a file row picks it: Shift for a range, Ctrl (Cmd on macOS) to add or remove one, otherwise only this one. */
const markMode = (event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): MarkMode =>
  event.shiftKey ? 'range' : isShortcutModifier(event) ? 'toggle' : 'only'

function navigateFiles(event: KeyboardEvent<HTMLDivElement>): void {
  if (!(event.target instanceof HTMLButtonElement) || !event.target.matches('.git-entry')) return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.git-entry'))
  const index = rows.indexOf(event.target)
  let next: number
  switch (event.key) {
    case 'ArrowDown': next = Math.min(index + 1, rows.length - 1); break
    case 'ArrowUp': next = Math.max(index - 1, 0); break
    case 'Home': next = 0; break
    case 'End': next = rows.length - 1; break
    default: return
  }
  event.preventDefault()
  const row = rows[next]
  row?.focus()
  if (row && !isShortcutModifier(event)) row.click()
}

function EntryRow({ entry, code, selected, marked, multiple, onSelect, action, extra }: {
  entry: GitEntryView; code: string; selected: boolean; marked: boolean; multiple: boolean; onSelect(mode: MarkMode): void; action?: RowAction | undefined; extra?: RowAction | undefined
}): JSX.Element {
  const { name, folder } = fileParts(entry.path)
  const path = entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path
  const actionLabel = (row: RowAction): string => row.labelOf?.(entry) ?? `${row.verb} ${entry.path}`
  return (
    <div className="git-entry-row">
      <button type="button" className={`git-entry${selected ? ' git-entry-selected' : ''}${marked ? ' git-entry-marked' : ''}`} aria-current={selected ? 'true' : undefined} aria-pressed={multiple ? marked : undefined}
        // Shift+click would otherwise select the text of every row in between.
        onMouseDown={event => { if (multiple && event.shiftKey) event.preventDefault() }}
        onKeyDown={event => {
          if (multiple && event.key === ' ' && !event.altKey) {
            event.preventDefault()
            if (!event.repeat) onSelect(event.shiftKey ? 'range' : 'toggle')
          }
        }}
        onClick={event => onSelect(multiple ? markMode(event) : 'only')}
        title={multiple ? `${path}\n${MULTI_SELECT_HINT}` : path}>
        <span className={`git-code git-code-${code === '?' ? 'untracked' : code}`} aria-hidden="true">{code}</span>
        <span className="git-entry-name">{name}</span>
        {folder && <span className="git-entry-folder">{folder}</span>}
      </button>
      {action && (
        <button type="button" className="git-entry-action" disabled={action.disabled} aria-label={actionLabel(action)} title={actionLabel(action)}
          onClick={() => action.run(entry)}>{action.symbol}</button>
      )}
      {extra && (
        <button type="button" className="git-entry-action git-entry-danger" disabled={extra.disabled} aria-label={actionLabel(extra)} title={actionLabel(extra)}
          onClick={() => extra.run(entry)}>{extra.symbol}</button>
      )}
    </div>
  )
}

export interface GitMarkedBarProps {
  count: number
  side: MarkSide
  trashLabel?: string
  /** How many of the selected files Discard applies to (none on the staged side). */
  discardable: number
  disabled: boolean
  onChangeIndex(): void
  onDiscard(): void
  onClear(): void
}

/** What can be done with the selected files at once; shown while two or more are selected. */
export function GitMarkedBar({ trashLabel = TRASH_LABEL, count, side, discardable, disabled, onChangeIndex, onDiscard, onClear }: GitMarkedBarProps): JSX.Element {
  const verb = side === 'staged' ? 'Unstage' : 'Stage'
  return (
    <div className="git-marked" role="toolbar" aria-label="Selected files">
      <span className="git-marked-count">{count} selected</span>
      <button type="button" className="git-group-action" disabled={disabled} onClick={onChangeIndex} title={`${verb} the ${count} selected files`}>{verb}</button>
      {side === 'working' && discardable > 0 && (
        <button type="button" className="git-group-action git-entry-danger" disabled={disabled} onClick={onDiscard}
          title={`Discard ${discardable === count ? 'the selected files' : `the ${discardable} selected files that can be discarded`}. You will be asked first; a copy of each changed file is saved, and untracked files go to the ${trashLabel}.`}>
          {discardable === count ? 'Discard' : `Discard ${discardable}`}
        </button>
      )}
      <button type="button" className="git-group-action" onClick={onClear} title="Select only the file shown">Clear</button>
    </div>
  )
}

interface GroupAction {
  label: string
  title: string
  disabled: boolean
  run(): void
}

function EntryGroup({ title, entries, codeOf, staged, selection, marked, multiple = true, onSelect, rowAction, groupAction, extraRowAction, extraGroupAction }: {
  title: string; entries: GitEntryView[]; codeOf(entry: GitEntryView): string; staged: boolean; selection: Selection | null
  /** Marked paths on this group's side, independent of the open preview. */
  marked: ReadonlySet<string> | null
  /** Whether several of these files can be selected at once (not conflicts, which are marked resolved one at a time). */
  multiple?: boolean
  onSelect(entry: GitEntryView, staged: boolean, mode: MarkMode, list: readonly string[]): void
  rowAction?: RowAction; groupAction?: GroupAction
  /** A second, destructive action (Discard): on the rows that can be discarded, and on the group. */
  extraRowAction?: (RowAction & { applies(entry: GitEntryView): boolean }) | undefined; extraGroupAction?: GroupAction | undefined
}): JSX.Element | null {
  if (entries.length === 0) return null
  const paths = entries.map(entry => entry.path)
  return (
    <section className="git-group" aria-label={title}>
      <div className="git-group-head">
        <h3>{title} ({entries.length})</h3>
        {groupAction && <button type="button" className="git-group-action" disabled={groupAction.disabled} title={groupAction.title} onClick={groupAction.run}>{groupAction.label}</button>}
        {extraGroupAction && <button type="button" className="git-group-action git-entry-danger" disabled={extraGroupAction.disabled} title={extraGroupAction.title} onClick={extraGroupAction.run}>{extraGroupAction.label}</button>}
      </div>
      {entries.map(entry => (
        <EntryRow key={`${staged ? 's' : 'u'}:${entry.path}`} entry={entry} code={codeOf(entry)} action={rowAction} extra={extraRowAction?.applies(entry) ? extraRowAction : undefined}
          selected={selection?.path === entry.path && selection.staged === staged} marked={marked?.has(entry.path) ?? false} multiple={multiple}
          onSelect={mode => onSelect(entry, staged, mode, paths)} />
      ))}
    </section>
  )
}

export function GitPanel({ profileId, wsl = false, folder, selectionKey = profileId, promptTarget, takeover = false, active = true, embedded = false, onClose, insert = insertIntoPrompt, sendTask, sessionWorktreePath = null, worktreeSessions = [], toolTabId, promptUnavailable, detached = false }: GitPanelProps): JSX.Element {
  const noPromptTarget = promptUnavailable ?? 'Open a session in this window first'
  const currentPromptTarget = useRef(promptTarget)
  useLayoutEffect(() => {
    currentPromptTarget.current = promptTarget
    return () => { currentPromptTarget.current = null }
  }, [promptTarget])
  const [operation, setOperation] = useState<{ kind: WriteKind; repoId: string } | null>(null)
  // Trust, note edits and prompt preparation can still need the current repo ID
  // when the last WSL panel hides. Release it after all requested actions settle.
  const [pendingActions, setPendingActions] = useState(0)
  const keepSubscribed = <T,>(action: Promise<T>): Promise<T> => {
    if (!wsl) return action
    setPendingActions(count => count + 1)
    return action.finally(() => setPendingActions(count => count - 1))
  }
  const enabled = !wsl || active || !!operation || pendingActions > 0
  const { view, error, busy, rescan, replace, reconnecting, generation, requests, isCurrent } = useGitProject(profileId, enabled, folder)
  const [storedRepo, setStoredRepo] = useState(() => readStoredRepo(selectionKey))
  const previousSelectionKey = useRef(selectionKey)
  useLayoutEffect(() => {
    if (selectionKey === previousSelectionKey.current) return
    // Reopening Git reuses its mounted view but gives the new tab its own saved selection.
    const choice = readStoredRepo(previousSelectionKey.current)
    if (choice !== null) {
      try { localStorage.setItem(repoStorageKey(selectionKey), choice) } catch { /* Keep the in-memory choice. */ }
    }
    previousSelectionKey.current = selectionKey
  }, [selectionKey])
  const [tab, setTab] = useState<Tab>('changes')
  const [overviewOpen, setOverviewOpen] = useState(false)
  const history = useRef<HistoryNavigation | null>(null)
  const [picked, setSelection] = useState<Selection | null>(null)
  const [filter, setFilter] = useState<{ repoId: string; value: string } | null>(null)
  const [marked, setMarks] = useState<(Marks & { repoId: string }) | null>(null)
  const [status, setStatus] = useState<GitRepoStatusView | null>(null)
  const [statusRetry, setStatusRetry] = useState(0)
  const [statusError, setStatusError] = useState<RepoError | null>(null)
  const previousStatus = useRef<GitRepoStatusView | null>(null)
  const [diff, setDiff] = useState<{ key: string; scope: string; value: GitDiff } | null>(null)
  const [diffFailure, setDiffFailure] = useState<{ key: string; message: string } | null>(null)
  const [notesOnly, setNotesOnly] = useNotesOnly()
  const [wholeFileChosen, setWholeFile] = useState(readWholeFile)
  // Without the code there is nothing more to show of the file.
  const wholeFile = wholeFileChosen && !notesOnly
  const [changeToolbar, setChangeToolbar] = useState<HTMLSpanElement | null>(null)
  const [listShare, setListShare] = useState(readListShare)
  const changesRef = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState<{ scope: string; diffText: string; anchor: DiffCursor; id: number; declined: boolean } | null>(null)
  const cursorSequence = useRef(0)
  // Comments on diff lines: one bucket per file and side (entry ids change with every status generation, so they are not
  // part of the key), each remembering the diff it was written against so the panel can warn when that has changed.
  const [comments, setComments] = useState<DiffCommentBuckets>(() => new Map())
  const [focusReload, setFocusReload] = useState(0)
  const wslRepos = wsl ? view?.repos : undefined
  const stateKeys = useMemo(() => wslRepos && gitPanelStateKeys(profileId, wslRepos), [profileId, wslRepos])
  const [feedbackByRepo, setFeedbackByRepo] = useState<ReadonlyMap<string, RepoFeedback>>(() => new Map())
  const updateFeedback = useCallback((repoId: string, feedback: RepoFeedback): void => {
    // Capture the mapping of the initiating render, including for writes that settle while hidden.
    const key = stateKeys?.key(repoId) ?? repoId
    setFeedbackByRepo(current => new Map(current).set(key, feedback))
  }, [stateKeys])
  const [working, setWorking] = useState(false)
  const [uncertainWrite, setUncertainWrite] = useState<string | null>(null)
  const [interruptedAction, setInterruptedAction] = useState<{ profileId: string; relativePath: string } | null>(null)
  // Writes: one at a time. `messages` keeps a draft per repository; `hooks` is set when a commit needs hook approval.
  const [messages, setMessages] = useState<Record<string, string>>({})
  // Set the moment a write starts, so output and Cancel belong to the repository that owns the write even if the view changes.
  const operationRepo = useRef<string | null>(null)
  const [progress, setProgress] = useState('')
  const [hookApproval, setHooks] = useState<HookApproval | null>(null)
  const [selectedCommitConfirmation, setSelectedCommitConfirmation] = useState<CommitAttempt | null>(null)
  // Branches: the list for the selected repository, a draft per repository, and a counter that reloads the list after a change.
  const [branches, setBranches] = useState<{
    repoId: string; headOid: string | null; branch: string | null; reload: number; items: GitBranchView[] | null; error: string | null
  } | null>(null)
  const [branchDrafts, setBranchDrafts] = useState<Record<string, string>>({})
  const [branchTitles, setBranchTitles] = useState<Record<string, string | null>>({})
  const [branchReload, setBranchReload] = useState(0)
  // Worktrees of the selected repository (read-only), shown under the branches.
  const [worktrees, setWorktrees] = useState<{ repoId: string; items: GitWorktreeView[] } | null>(null)
  const [worktreePriority, setWorktreePriority] = useState<{ repoId: string; path: string; request: string } | null>(null)
  const [worktreeError, setWorktreeError] = useState<RepoError | null>(null)
  // The session worktree the panel last followed, so a manual choice afterwards is kept until the session changes.
  const followedWorktree = useRef<string | null>(null)
  // A new target also identifies a new request, even when Amend is reopened on the same commit.
  const [amend, setAmend] = useState<{ repoId: string; target: AmendTarget } | null>(null)
  const [headCommit, setHeadCommit] = useState<{ target: AmendTarget; info: GitHeadCommitView } | null>(null)
  const amendPrefill = useRef<AmendTarget | null>(null)
  const untouchedAmendDrafts = useRef(new Map<string, string>())
  // A hidden or disconnected WSL view still needs the last repository paths to hand off diff comments.
  const draftRepos = useRef<{ profileId: string; repos: GitRepoSummary[] } | null>(null)
  if (stateKeys) draftRepos.current = { profileId, repos: stateKeys.drafts }
  useGitDraftHandoff(profileId, toolTabId, {
    repos: wsl && draftRepos.current?.profileId === profileId ? draftRepos.current.repos : view?.repos ?? null,
    messages, setMessages, untouched: untouchedAmendDrafts.current, comments, setComments,
    amendRepoId: amend?.repoId ?? null, amendTarget: { current: amend?.target ?? null },
    restoreAmend: (repoId, target) => setAmend(current => current ?? { repoId, target }),
  })
  // Set when a push finds the branch has no upstream: the person picks the remote and confirms before anything is sent.
  const [publish, setPublish] = useState<{ repoId: string; branch: string; headOid: string; remotes: string[]; remote: string } | null>(null)
  const [pullFailure, setPullFailure] = useState<PullFailure | null>(null)
  // The resolver last seen working, per repository, so the panel can say when it has finished.
  const lastResolver = useRef<Map<string, string>>(new Map())
  const resolveInFlight = useRef(false)
  const [resolveSending, setResolveSending] = useState(false)

  // Kept for this view of this project only: another tab's Git view, or another project, picks afresh.
  const shownScope = `${profileId}\0${selectionKey}`
  const shownRepo = useRef<{ scope: string; relativePath: string } | null>(null)
  const repo = view ? pickRepo(view, storedRepo, shownRepo.current?.scope === shownScope ? shownRepo.current.relativePath : null) : null
  shownRepo.current = repo ? { scope: shownScope, relativePath: repo.relativePath } : shownRepo.current?.scope === shownScope ? shownRepo.current : null
  const repoId = repo?.id ?? null
  const visibleRepo = useRef(repoId)
  useLayoutEffect(() => { visibleRepo.current = repoId }, [repoId])
  const stateKey = repoId && (stateKeys?.key(repoId) ?? repoId)
  const pathFilter = filter?.repoId === stateKey ? filter.value : ''
  const marks = marked?.repoId === stateKey ? marked : null
  const selection = picked?.repoId === stateKey ? picked : null
  // These outlive the diff view (including WSL resubscription). A draft belongs to its original file and side.
  const commentDraft = useMemo(createCommentDraft, [profileId, selectionKey, folder])
  const commentScope = JSON.stringify([picked?.repoId, picked?.path, picked?.staged, wholeFile])
  // The picked path and side survive a released WSL subscription. Live repo and entry IDs do not.
  const diffScroll = useMemo<DiffScroll>(() => ({ position: null }), [profileId, selectionKey, folder, commentScope, tab, overviewOpen])
  // Every note has its own ID, so a draft waits while the person looks at another file.
  const noteDrafts = useMemo(createNoteDrafts, [profileId, selectionKey, folder])
  const amending = amend !== null && amend.repoId === stateKey
  const amendRepo = amend && (stateKeys?.drafts ?? view?.repos)?.find(item => item.id === amend.repoId)
  const amendReady = amendRepo?.state === 'ready' && amendRepo.statusLoaded !== false
  const lost = amend && amendReady ? amendLostBy(amendRepo, amend.target) : null
  const target = amending && amendReady && !lost ? amend.target : null
  const amendInfo = target && headCommit?.target === target ? headCommit.info : null
  const visibleOperation = operation?.repoId === repoId ? operation : null
  const feedback = stateKey ? feedbackByRepo.get(stateKey) : undefined
  const canShowOverview = Boolean(view && view.repos.length > 1)
  const showOverview = canShowOverview && overviewOpen && operation === null

  useEffect(() => {
    // A released WSL subscription has no view until the next scan.
    if (!canShowOverview && (!wsl || view)) setOverviewOpen(false)
  }, [canShowOverview, wsl, view])
  useEffect(() => {
    if (tab !== 'history') history.current = null
  }, [tab])
  useEffect(() => {
    setOverviewOpen(false)
  }, [profileId, selectionKey])

  const switchRepo = useCallback((next: GitRepoSummary, persist: boolean): boolean => {
    if (operationRepo.current !== null) return false
    if (next.id !== repoId) {
      setHooks(null)
      setPublish(null)
      setAmend(null)
      setSelection(null)
      setMarks(null)
      setFilter(null)
    }
    setStoredRepo(next.relativePath)
    if (persist) {
      try { localStorage.setItem(repoStorageKey(selectionKey), next.relativePath) } catch { /* Keep the in-memory choice. */ }
    }
    return true
  }, [selectionKey, repoId])

  // When the active session runs in a worktree that is listed, show that worktree's repository (once per session worktree).
  useEffect(() => {
    if (selectionKey !== profileId && readStoredRepo(selectionKey) !== null) return
    if (!sessionWorktreePath) { followedWorktree.current = null; return }
    if (!view || followedWorktree.current === sessionWorktreePath) return
    const match = sessionWorktreeRepo(view.repos, sessionWorktreePath, wsl)
    if (match && switchRepo(match, false)) followedWorktree.current = sessionWorktreePath
  }, [view, sessionWorktreePath, switchRepo, operation, selectionKey, profileId, wsl])
  const ready = repo?.state === 'ready'
  // Another workspace may still hold the same Git runtime, so repository IDs can survive this panel's reconnection.
  useLayoutEffect(() => {
    previousStatus.current = null
    setStatus(null)
    setStatusError(null)
    setDiff(null)
    setDiffFailure(null)
    setBranches(null)
    setWorktrees(null)
    setWorktreeError(null)
    setHeadCommit(null)
    setHooks(null)
    setPublish(null)
    setCursor(null)
  }, [generation])
  // Changing the panel mode alone does not invalidate the current Git status.
  // WSL marks retain paths across subscriptions and use newly loaded entry IDs.
  useLayoutEffect(() => {
    if (!wsl) setMarks(null)
  }, [generation, wsl])
  const currentBranches = branches && branches.repoId === repo?.id && branches.headOid === repo.headOid
    && branches.branch === repo.branch && branches.reload === branchReload ? branches : null

  const acceptStatus = useCallback((next: GitRepoStatusView): void => {
    setStatus(current => visibleRepo.current !== next.repoId || (current?.repoId === next.repoId && current.generation > next.generation) ? current : next)
  }, [])

  // Reload on tab selection as well, including views such as empty History that may make no other request.
  useEffect(() => {
    if (!repo || repo.state !== 'ready') { setStatus(null); return }
    let stale = false
    window.copilotDesktop.gitStatus(profileId, repo.id)
      .then(next => { if (!stale && requests.readSucceeded()) { acceptStatus(next); setStatusError(null) } })
      .catch((cause: unknown) => { if (!stale && !requests.reportError(cause)) setStatusError({ repoId: repo.id, message: errorMessage(cause) }) })
    return () => { stale = true }
  }, [profileId, repo?.id, repo?.state, repo?.generation, repo?.headOid, repo?.branch, repo?.ahead, repo?.behind, requests, active, tab, statusRetry]) // eslint-disable-line react-hooks/exhaustive-deps

  const currentStatus = status && repo && status.repoId === repo.id ? status : null
  const selectedEntry = selection && currentStatus ? entryOnSide(currentStatus, selection.path, selection.staged) ?? null : null
  const currentStatusError = statusError?.repoId === repoId ? statusError.message : null

  // Reconcile selection and comments before showing a fresh status, including changes from a terminal or Copilot.
  useLayoutEffect(() => {
    if (!currentStatus || !stateKey) return
    const previous = previousStatus.current
    previousStatus.current = currentStatus
    setSelection(current => reconcileSelection(current, stateKey, currentStatus, previous))
    if (currentStatus.truncated) return
    const staged = new Set(currentStatus.staged.map(entry => entry.path))
    const working = new Set(groupsOnSide(currentStatus, false).flat().map(entry => entry.path))
    if (wsl) setMarks(current => {
      if (!current || current.repoId !== stateKey) return current
      const files = current.side === 'staged' ? staged : working
      const paths = current.paths.filter(path => files.has(path))
      return paths.length === current.paths.length ? current : paths.length ? { ...current, paths } : null
    })
    setComments(current => pruneCommentBuckets(current, stateKey, (path, isStaged) => (isStaged ? staged : working).has(path)))
  }, [currentStatus, stateKey, wsl])

  // The diff of the selected file: reload on selection, on a changed list, and when the window regains focus.
  // Entry IDs change for the entire list. Keep the same editor while we revalidate this file.
  const diffScope = repo && selectedEntry && selection ? JSON.stringify([profileId, repo.id, selection.path, selection.staged, wholeFile]) : null
  const waitingForStatus = !!repo && !!currentStatus && currentStatus.generation < repo.generation
  const diffKey = diffScope && selectedEntry ? JSON.stringify([diffScope, selectedEntry.id, repo?.contentStamp]) : null
  const diffError = diffFailure && diffFailure.key === diffKey ? diffFailure.message : null
  useEffect(() => {
    if (waitingForStatus) return
    if (!repo || !selectedEntry || !selection || !diffKey || !diffScope) { setDiff(null); setDiffFailure(null); return }
    let stale = false
    window.copilotDesktop.gitDiff(profileId, repo.id, selectedEntry.id, selection.staged, wholeFile)
      .then(value => {
        if (stale || !requests.readSucceeded()) return
        setDiff({ key: diffKey, scope: diffScope, value })
        setDiffFailure(null)
      })
      .catch((cause: unknown) => { if (!stale && !requests.reportError(cause)) setDiffFailure({ key: diffKey, message: errorMessage(cause) }) })
    return () => { stale = true }
  }, [profileId, diffKey, waitingForStatus, view, focusReload, requests]) // eslint-disable-line react-hooks/exhaustive-deps
  const diffReady = !!diff && diff.key === diffKey && !waitingForStatus && !diffError && !currentStatusError
  const notesKey = repo && selection ? JSON.stringify([profileId, repo.id, selection.path, selection.staged]) : null
  const [aiNotes, setAiNotes] = useState<{
    key: string; items: GitDiffNote[]; diff: GitDiff; diffKey: string; display: string; withheldReason: GitNotesWithheldReason | null; full?: 'file' | 'workspace' | undefined
  } | null>(null)
  const [notesFailure, setNotesFailure] = useState<{ key: string; diffKey: string; display: string; message: string } | null>(null)
  const [notesReload, setNotesReload] = useState<{ event?: GitDiffNotesChangedEvent }>({})
  const [askedDiffs] = useState(() => new WeakMap<GitDiff, string>())
  const display = useMemo(() => diff ? diffFingerprintText(diff.value) : '', [diff])
  const sameDisplay = aiNotes?.key === notesKey && aiNotes.diffKey === diff?.key && aiNotes.display === display
  // Without the code, the notes are all there is to read. Keep them with their own diff until the next ones are here.
  const heldNotes = notesOnly && !sameDisplay && aiNotes?.key === notesKey ? aiNotes : null
  const currentAiNotes = sameDisplay ? aiNotes.items : heldNotes?.items ?? []
  // A failed read settles this layout without making the notes ready for actions.
  const failedDisplay = notesFailure?.key === notesKey && notesFailure.diffKey === diff?.key && notesFailure.display === display
  // Report the currently visible diff selection to main so the CLI's `git-notes current` knows which file is open.
  useEffect(() => {
    // An open file of a commit reports itself.
    if (!toolTabId || !window.copilotDesktop.gitDiffContext || tab === 'history') return
    if (active && tab === 'changes' && !showOverview && repo && selection && diffReady) {
      void window.copilotDesktop.gitDiffContext({
        profileId,
        toolTabId,
        repoId: repo.id,
        path: selection.path,
        staged: selection.staged,
        wholeFile,
      }).catch(() => undefined)
      return () => {
        void window.copilotDesktop.gitDiffContext?.(null, { profileId, toolTabId }).catch(() => undefined)
      }
    }
    void window.copilotDesktop.gitDiffContext(null, { profileId, toolTabId }).catch(() => undefined)
    return undefined
  }, [active, tab, showOverview, profileId, toolTabId, repo?.id, selection?.path, selection?.staged, wholeFile, diffReady])
  useEffect(() => {
    if (!window.copilotDesktop.onGitNotesChanged) return
    return window.copilotDesktop.onGitNotesChanged(payload => {
      if (payload.profileId !== profileId || payload.path !== selection?.path || payload.commit) return
      setNotesReload({ event: payload })
    })
  }, [profileId, selection?.path])
  useEffect(() => {
    if (!repo || !selection || !notesKey || !diffKey || !diffReady || !window.copilotDesktop.gitNotesGet) {
      if (!notesKey) {
        setAiNotes(null)
        setNotesFailure(null)
      }
      return
    }
    let stale = false
    const key = notesKey
    // Only refresh the conversation on the same displayed object that initiated the ask.
    // Changing views or reloading the diff always reconciles anchors against Git.
    const update = notesReload.event
    const threadDiffHash = update && update.repoFolder === repo.folder && update.path === selection.path &&
      update.staged === selection.staged && update.threadDiffHash === askedDiffs.get(diff.value)
      ? update.threadDiffHash : undefined
    const load = async (): Promise<void> => {
      const hash = threadDiffHash ?? await displayedDiffHash(diff.value)
      if (stale) return
      const result = await window.copilotDesktop.gitNotesGet(profileId, repo.id, selection.path, selection.staged, wholeFile, threadDiffHash, hash)
      if (!stale) setNotesFailure(null)
      if (!stale) setAiNotes(current => result.threadOnly && current?.key === key && current.diffKey === diffKey && current.display === display
        ? { ...current, items: mergeNoteThreads(current.items, result.notes), full: result.full }
        : { key, items: result.notes, diff: diff.value, diffKey, display, withheldReason: result.withheldReason, full: result.full })
    }
    void load()
      .catch((cause: unknown) => {
        if (!stale) {
          setNotesFailure({ key, diffKey, display, message: errorMessage(cause) })
          setAiNotes(current => current?.key === key ? null : current)
          setNoteJump(null)
        }
      })
    return () => { stale = true }
  }, [profileId, repo?.id, repo?.folder, selection?.path, selection?.staged, notesKey, wholeFile, diffReady, diffKey, display, notesReload, askedDiffs])
  // A closed session can no longer answer. Its questions say so once another session is picked.
  const notesSession = useRef(promptTarget?.id)
  useEffect(() => {
    if (notesSession.current === promptTarget?.id) return
    notesSession.current = promptTarget?.id
    setNotesReload({})
  }, [promptTarget?.id])
  const [noteJump, setNoteJump] = useState<{ key: string; note: GitDiffNote } | null>(null)
  const notesReady = diffReady && sameDisplay
  useLayoutEffect(() => {
    if (!noteJump) return
    if (!wholeFile || noteJump.key !== notesKey || !active || showOverview || tab !== 'changes' || diffError || !repo) {
      setNoteJump(null)
      return
    }
    if (!notesReady || !aiNotes) return
    const { note } = noteJump
    const current = aiNotes.items.find(n => n.id === note.id)
    const card = Array.from(changesRef.current?.querySelectorAll<HTMLElement>('.git-diff-lines .git-diff-note') ?? [])
      .find(element => element.dataset.noteId === note.id)
    if (current && card && !current.location && !current.stale && !current.unanchored &&
      current.anchorRevision === note.anchorRevision && current.side === note.side &&
      current.startLine === note.startLine && current.endLine === note.endLine) {
      card.closest('.git-diff-row')?.scrollIntoView({ block: 'start', inline: 'nearest' })
      card.focus({ preventScroll: true })
    } else {
      updateFeedback(repo.id, { area: 'diff', notice: 'The original location is no longer visible. Check the saved note below.' })
    }
    setNoteJump(null)
  }, [noteJump, notesKey, notesReady, aiNotes, repo, wholeFile, active, showOverview, tab, diffError, updateFeedback])
  const cursorScope = JSON.stringify([repo?.id, repo?.branch, repo?.headOid, selection, wholeFile, notesOnly, tab, showOverview, promptTarget?.id])
  const activeCursor = !showOverview && cursor?.scope === cursorScope && diffReady && tab === 'changes'
    && cursor.diffText === diff.value.text ? cursor.anchor : null
  useLayoutEffect(() => { setCursor(null) }, [cursorScope])
  useLayoutEffect(() => {
    setCursor(current => current && diff && current.diffText !== diff.value.text ? null : current)
  }, [diff?.value.text])
  // Answer synchronously at submission time. Unmounting/closing the panel removes the provider.
  useLayoutEffect(() => {
    if (detached || !active || showOverview || !activeCursor || !repo || !selection || !diff || !promptTarget || promptTarget.manualOnly || !ready || currentStatusError) return
    const text = composeGitCursorContext({ folder: repo.folder, path: selection.path, staged: selection.staged,
      diffText: diff.value.text, ...activeCursor })
    const id = cursor!.id
    const provide = (event: Event): void => {
      const request = (event as CustomEvent<GitCursorContextRequest>).detail
      if (request.tabId !== promptTarget.id) return
      request.text = text
      // An acknowledgement for an older submission must not clear a line selected in the meantime.
      request.complete = attached => setCursor(current => current?.id === id
        ? attached ? null : { ...current, declined: true }
        : current)
    }
    window.addEventListener(GIT_CURSOR_CONTEXT_EVENT, provide)
    return () => window.removeEventListener(GIT_CURSOR_CONTEXT_EVENT, provide)
  }, [detached, active, activeCursor, cursor?.id, repo, selection, diff, promptTarget?.id, promptTarget?.manualOnly, ready, currentStatusError])
  const commentTarget = selection
  const commentKey = commentTarget ? bucketKey(commentTarget) : null
  const activeComments = commentKey ? comments.get(commentKey) ?? null : null
  const pendingComments = activeComments?.pending.length ?? 0
  const commentCount = activeComments ? activeComments.items.size + activeComments.unanchored.length + pendingComments : 0
  useLayoutEffect(() => {
    if (!pendingComments || !commentKey || !diffReady) return
    setComments(current => anchorMovedComments(current, commentKey, diff.value))
  }, [pendingComments, commentKey, diff, diffReady])
  // Compared by the changed lines alone, so comments written in the other view (more or less context) are not stale.
  const diffSignature = useMemo(() => diff ? diffChangeSignature(diff.value.text) : null, [diff])
  const baseline = activeComments?.diffText ?? null
  const baselineSignature = useMemo(() => baseline === null ? null : diffChangeSignature(baseline), [baseline])
  const commentsStale = baselineSignature !== null && diffReady && diffSignature !== baselineSignature
  const openSelectedFile = (): void => {
    if (!repo || !selection) return
    const repoId = repo.id
    void window.copilotDesktop.openFile({ profileId, folder: repo.folder }, selection.path).then(result => {
      if (!result.ok) updateFeedback(repoId, { area: 'diff', error: result.reason === 'missing' ? 'This file is not on disk. It may have been deleted.'
        : result.reason === 'limit' ? result.message ?? 'Too many files are open. Close a file tab first.' : 'Only files in the workspace can be opened.' })
    }, (cause: unknown) => updateFeedback(repoId, { area: 'diff', error: errorMessage(cause) }))
  }
  const toggleWholeFile = (): void => {
    const next = !wholeFile
    setWholeFile(next)
    try { localStorage.setItem(WHOLE_FILE_KEY, next ? '1' : '0') } catch { /* Keep the in-memory choice. */ }
  }
  const changeListShare = (next: number): void => {
    setListShare(next)
    try { localStorage.setItem(LIST_SHARE_KEY, String(Math.round(next))) } catch { /* Keep the in-memory choice. */ }
  }
  const changeComment = (key: string, anchor: DiffCommentAnchor, text: string | null): boolean => {
    if (!commentKey || !diffReady) return false
    const diffText = diff.value.text
    setComments(current => updateCommentBucket(current, commentTarget!, diffText, key, anchor, text))
    return true
  }
  const clearComments = (): void => { if (diffReady && commentKey) setComments(current => removeCommentBucket(current, commentKey)) }

  useEffect(() => {
    const onFocus = (): void => setFocusReload(count => count + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Read details only for the selected target. Git may have advanced before the next status refresh.
  useEffect(() => {
    if (!target || !repoId) return
    let stale = false
    window.copilotDesktop.gitHeadCommit(profileId, repoId)
      .then(info => { if (!stale && requests.readSucceeded()) setHeadCommit({ target, info }) })
      .catch((cause: unknown) => {
        if (stale || requests.reportError(cause)) return
        updateFeedback(repoId, { area: 'commit', error: errorMessage(cause) })
        setAmend(current => current?.target === target ? null : current)
      })
    return () => { stale = true }
  }, [target, profileId, repoId, generation, requests, updateFeedback])

  // Branches.
  useEffect(() => {
    if (tab !== 'branches' || !repo || repo.state !== 'ready') return
    let stale = false
    const scope = { repoId: repo.id, headOid: repo.headOid, branch: repo.branch, reload: branchReload }
    setBranches(null)
    window.copilotDesktop.gitBranches(profileId, repo.id)
      .then(items => { if (!stale && requests.readSucceeded()) setBranches({ ...scope, items, error: null }) })
      .catch((cause: unknown) => { if (!stale && !requests.reportError(cause)) setBranches({ ...scope, items: null, error: errorMessage(cause) }) })
    return () => { stale = true }
  }, [profileId, tab, repo?.id, repo?.state, repo?.headOid, repo?.branch, branchReload, requests]) // eslint-disable-line react-hooks/exhaustive-deps
  // Worktrees: reloaded with the branches, and whenever the project view changes (a session's worktree may have appeared).
  useEffect(() => {
    if ((wsl && !active) || tab !== 'branches' || !repo || repo.state !== 'ready') return
    let stale = false
    const priority = !wsl && worktreePriority?.repoId === repo.id ? worktreePriority : null
    window.copilotDesktop.gitWorktrees(profileId, repo.id, priority?.path, priority?.request)
      .then(items => { if (!stale && requests.readSucceeded()) { setWorktrees({ repoId: repo.id, items }); setWorktreeError(null) } })
      .catch((cause: unknown) => { if (!stale && !requests.reportError(cause)) setWorktreeError({ repoId: repo.id, message: errorMessage(cause) }) })
    return () => { stale = true }
  }, [wsl, active, profileId, tab, repo?.id, repo?.state, repo?.headOid, repo?.branch, branchReload, view, worktreePriority, requests]) // eslint-disable-line react-hooks/exhaustive-deps
  const interruptAction = (relativePath: string): void => { setInterruptedAction({ profileId, relativePath }) }
  const reportActionError = (cause: unknown, owner: { id: string; key: string }, area: FeedbackArea): void => {
    const handled = requests.reportError(cause)
    if (matchesGitError(cause, GIT_SUBSCRIPTION_MISSING)) {
      // The action never started. The panel may assign a new repository ID on reopening.
      interruptAction(owner.key)
    } else if (!handled) {
      updateFeedback(owner.id, { area, error: errorMessage(cause) })
    }
  }
  const trust = (): void => {
    if (!repo?.configHash) return
    setInterruptedAction(null)
    setWorking(true)
    updateFeedback(repo.id, { area: 'trust' })
    void keepSubscribed(window.copilotDesktop.gitTrust(profileId, repo.id, repo.configHash).then(replace)
      .catch((cause: unknown) => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'trust'))).finally(() => setWorking(false))
  }

  const pasteContext = async (targetId: string, text: string, area: 'diff' | 'commit' | 'files' | 'history'): Promise<boolean> => {
    if (!repo) return false
    if (await insert(targetId, text, repo.id) === false) {
      // A detached tool window also returns false when the person cancels.
      if (!detached) updateFeedback(repo.id, { area, error: 'The CLI prompt is unavailable. Open or resume the session and try again.' })
      return false
    }
    // The pasted text already identifies the code. Don't append a second selection on Enter.
    setCursor(current => current?.id === cursor?.id ? null : current)
    return true
  }

  const addToPrompt = (): void => {
    if (!repo || !selection || !selectedEntry || !diffReady || !promptTarget) return
    setInterruptedAction(null)
    const send = async (value: GitDiff): Promise<void> => {
      if (!isCurrent()) { interruptAction(repo.relativePath); return }
      const target = currentPromptTarget.current
      if (!target) { updateFeedback(repo.id, { area: 'diff', error: 'Open or resume a session in this project to add Git context.' }); return }
      if (detached && target.id !== promptTarget.id) { interruptAction(repo.relativePath); return }
      if (!await pasteContext(target.id, composeDiffPrompt({ repoName: repo.name, path: selection.path, staged: selection.staged, diff: value }), 'diff')) return
      updateFeedback(repo.id, { area: 'diff', notice: `Added to the prompt box of “${target.title}”. Review it and press Enter to send.` })
    }
    if (!wholeFile) { void send(diff.value).catch(cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')); return }
    // The whole file would crowd the change out of the prompt: send the change with its usual context instead.
    updateFeedback(repo.id, { area: 'diff' })
    const compact = window.copilotDesktop.gitDiff(profileId, repo.id, selectedEntry.id, selection.staged)
    void keepSubscribed(compact.then(send)
      .catch((cause: unknown) => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')))
  }

  const { ready: canUseGitNotes, unavailable: gitNotesUnavailable } = gitNotesAccess(promptTarget, promptUnavailable)

  const [requestingNotes, setRequestingNotes] = useState(false)
  const [askingQuestion, setAskingQuestion] = useState(false)
  const questionInFlight = useRef(false)
  const manualNotes = canUseGitNotes && detached
  const canPasteNotes = canUseGitNotes && !detached && !!promptTarget?.gitNotesPaste
  const askUnavailable = gitNotesUnavailable ?? promptTarget?.questionUnavailable ??
    (!toolTabId || detached ? 'Open this file in a docked Git tab to ask inline.'
      : !active || !diffReady ? 'Wait for the diff to refresh.'
        : requestingNotes || askingQuestion ? 'A request is already being sent.' : undefined)
  const canAsk = !askUnavailable
  const commitAskUnavailable = gitNotesUnavailable ?? promptTarget?.questionUnavailable ??
    (!toolTabId || detached ? 'Open this commit in a docked Git tab to ask inline.'
      : requestingNotes || askingQuestion ? 'A request is already being sent.' : undefined)
  const notesScope = JSON.stringify([profileId, toolTabId, diffKey, repo?.id, selection?.path, selection?.staged, wholeFile, promptTarget?.id, active, tab, showOverview])
  const currentNotesScope = useRef<string | null>(notesScope)
  useLayoutEffect(() => {
    currentNotesScope.current = notesScope
    return () => { currentNotesScope.current = null }
  }, [notesScope])

  const promptTargetId = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    promptTargetId.current = promptTarget?.id
    return () => { promptTargetId.current = undefined }
  }, [promptTarget?.id])

  const [reattaching, setReattaching] = useState(false)
  const notesBusy = askingQuestion || requestingNotes || reattaching
  const verifyUnavailable = !toolTabId || !notesReady ? 'Wait for the notes to load.'
    : aiNotes?.withheldReason ? gitNotesWithheldMessage(aiNotes.withheldReason)
      : diff?.value.kind !== 'text' || diff.value.truncated ? 'A verified text diff is required.' : undefined
  const refreshUnavailable = verifyUnavailable ?? gitNotesUnavailable
  const requestAiNotes = (refresh?: GitNoteRefresh): void => {
    if (!repo || !selection || !diffReady || !promptTarget || !canUseGitNotes || notesBusy || (refresh && refreshUnavailable)) return
    setInterruptedAction(null)
    const owner = { id: repo.id, key: repo.relativePath }
    const { path, staged } = selection
    const { id: targetId, title } = promptTarget
    const cursorId = cursor?.id
    if (!toolTabId) { updateFeedback(owner.id, { area: 'diff', error: 'Open this repository in a Git tab to add notes.' }); return }
    updateFeedback(owner.id, { area: 'diff' })
    setRequestingNotes(true)
    const send = async (): Promise<void> => {
      const request = refresh ? { ...refresh, diffHash: await displayedDiffHash(diff.value) } : undefined
      if (currentNotesScope.current !== notesScope) return
      const outcome = await window.copilotDesktop.gitNotesRequest({ profileId, toolTabId, repoId: owner.id, path, staged, wholeFile }, targetId, request)
      await applyGitNotesRequestOutcome(outcome, title, path, {
        isSame: () => currentNotesScope.current === notesScope,
        paste: prompt => pasteContext(targetId, prompt, 'diff'),
        clearCursor: () => setCursor(current => current?.id === cursorId ? null : current),
        setNotice: notice => updateFeedback(owner.id, { area: 'diff', notice }),
        setError: error => updateFeedback(owner.id, { area: 'diff', error }),
      })
    }
    void keepSubscribed(send()).catch(cause => reportActionError(cause, owner, 'diff')).finally(() => setRequestingNotes(false))
  }

  const explainAll = (commit?: { oid: string; subject: string }): void => {
    if (!repo || !promptTarget || !canUseGitNotes || notesBusy) return
    const owner = { id: repo.id, key: repo.relativePath }
    const { id: targetId, title } = promptTarget
    const area = commit ? 'history' as const : 'files' as const
    if (!toolTabId) { updateFeedback(owner.id, { area, error: 'Open this repository in a Git tab to add notes.' }); return }
    updateFeedback(owner.id, { area })
    setRequestingNotes(true)
    const send = async (): Promise<void> => {
      const outcome = await window.copilotDesktop.gitNotesExplainAll(profileId, commit ? commitNotesRepo(owner.id, commit.oid) : owner.id, toolTabId, targetId, commit?.subject)
      await applyGitNotesRequestOutcome(outcome, title, commit ? `commit ${commit.oid.slice(0, 7)}` : `all changes in ${repo.name}`, {
        // The request names its repository, so the open file does not matter.
        isSame: () => promptTargetId.current === targetId,
        paste: prompt => pasteContext(targetId, prompt, area),
        clearCursor: () => undefined,
        setNotice: notice => updateFeedback(owner.id, { area, notice }),
        setError: error => updateFeedback(owner.id, { area, error }),
      }, commit ? 'Explain this commit' : 'Explain all changes')
    }
    void keepSubscribed(send()).catch(cause => reportActionError(cause, owner, area)).finally(() => setRequestingNotes(false))
  }

  const reattachNote = async (note: GitDiffNote, side: DiffNoteSide, startLine: number, endLine: number): Promise<boolean> => {
    if (!repo || !selection || !toolTabId || !diffReady || notesBusy || verifyUnavailable) return false
    const { path, staged } = selection
    setReattaching(true)
    try {
      const diffHash = await displayedDiffHash(diff.value)
      if (currentNotesScope.current !== notesScope) return false
      await window.copilotDesktop.gitNotesReattach({ profileId, toolTabId, repoId: repo.id, path, staged, wholeFile }, {
        noteId: note.id, revision: note.revision ?? 0, sourceStaged: note.sourceStaged ?? staged, side, startLine, endLine, diffHash,
      })
      // The successful write broadcasts a reload to every Git panel, including this one.
      updateFeedback(repo.id, { area: 'diff', notice: 'Conversation reattached. Its previous explanation and questions are unchanged.' })
      return true
    } catch (cause) {
      reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')
      return false
    } finally { setReattaching(false) }
  }

  /** `commit` is the open file of a commit. Without it the question is about the selected uncommitted file. */
  const askQuestion = async (target: GitNoteQuestionTarget, question: string, commit?: AskPlace, fix = false): Promise<boolean> => {
    const manual = target.kind === 'note' && target.manual
    const place = commit ?? (selection && diffReady && repo ? { ...selection, repoId: repo.id, wholeFile, diff: diff.value, isSame: () => true } : null)
    if (!repo || !place || !toolTabId || !promptTarget || !window.copilotDesktop.gitNotesAsk ||
      questionInFlight.current || requestingNotes || !(manual ? manualNotes || canPasteNotes : commit ? !commitAskUnavailable : canAsk)) return false
    const owner = { id: repo.id, key: repo.relativePath }
    const area = commit ? 'history' as const : 'diff' as const
    const { path, staged, repoId } = place
    const cursorId = cursor?.id
    const isSame = () => currentNotesScope.current === notesScope && place.isSame()
    questionInFlight.current = true
    setAskingQuestion(true)
    setInterruptedAction(null)
    updateFeedback(repo.id, { area })
    try {
      const diffHash = await displayedDiffHash(place.diff)
      if (!isSame()) return false
      if (!commit) askedDiffs.set(place.diff, diffHash)
      const outcome = await window.copilotDesktop.gitNotesAsk({
        profileId, toolTabId, repoId, path, staged, wholeFile: place.wholeFile, diffHash, target, tabId: promptTarget.id, question, ...(fix && { fix }),
      })
      return await applyGitNoteAskOutcome(outcome, promptTarget.title, {
        isSame,
        paste: prompt => !!manual && isSame() ? pasteContext(promptTarget.id, prompt, area) : Promise.resolve(false),
        deleteQuestion: async questionId => {
          if (target.kind === 'note') await window.copilotDesktop.gitNotesDeleteQuestion(profileId, repoId, path, staged, target.noteId, questionId)
        },
        clearCursor: () => setCursor(current => current?.id === cursorId ? null : current),
        setNotice: notice => updateFeedback(repo.id, { area, notice }),
        setError: error => updateFeedback(repo.id, { area, error }),
        reportError: cause => { if (isSame()) reportActionError(cause, owner, area) },
      })
    } catch (cause) {
      if (isSame()) reportActionError(cause, owner, area)
      return false
    } finally {
      questionInFlight.current = false
      setAskingQuestion(false)
    }
  }

  const deleteAiNote = (noteId: string): void => {
    if (!repo || !selection || !window.copilotDesktop.gitNotesDelete) return
    const source = currentAiNotes.find(note => note.id === noteId)?.sourceStaged ?? selection.staged
    void keepSubscribed(window.copilotDesktop.gitNotesDelete(profileId, repo.id, selection.path, source, noteId)
      .then(changed => { if (!changed) setNotesReload({}) }, cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')))
  }

  const deleteAiNoteQuestion = (noteId: string, questionId: string): void => {
    if (!repo || !selection || !window.copilotDesktop.gitNotesDeleteQuestion) return
    const source = currentAiNotes.find(note => note.id === noteId)?.sourceStaged ?? selection.staged
    void keepSubscribed(window.copilotDesktop.gitNotesDeleteQuestion(profileId, repo.id, selection.path, source, noteId, questionId)
      .then(changed => { if (!changed) setNotesReload({}) }, cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')))
  }

  const clearAiNotes = (confirmed: GitNoteClearSelection): void => {
    if (!repo || !selection || !window.copilotDesktop.gitNotesClear || !notesReady || notesBusy) return
    void keepSubscribed(window.copilotDesktop.gitNotesClear(profileId, repo.id, selection.path, selection.staged, confirmed)
      .then(changed => { if (!changed) setNotesReload({}) }, cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')))
  }

  const insertLineContext = async (text: string, label: string, note = ''): Promise<boolean> => {
    if (!repo || !promptTarget) return false
    try {
      if (!await pasteContext(promptTarget.id, text, 'diff')) return false
      updateFeedback(repo.id, { area: 'diff', notice: `Added ${label} to the prompt box of “${promptTarget.title}”.`
        + note + ' Review it and press Enter to send.' })
      return true
    } catch (cause) {
      reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')
      return false
    }
  }

  const lineUnavailable = !promptTarget ? noPromptTarget
    : detached ? 'Return this Git tab to the panel to send a question.'
    : !active || !toolTabId || !promptTarget.canSendLine ? 'Open a running session on this computer or in WSL to send a question.'
    : requestingNotes || askingQuestion ? 'A request is already being sent.'
    : undefined

  const sendLine = async (anchor: DiffCommentAnchor, text: string): Promise<boolean> => {
    if (lineUnavailable || !repo || !selection || !diffReady || !toolTabId || !promptTarget || promptTarget.gitNotesReady
      || questionInFlight.current || !text.trim()) return false
    const { path, staged } = selection
    const { id, title } = promptTarget
    const owner = { id: repo.id, key: repo.relativePath }
    questionInFlight.current = true
    setAskingQuestion(true)
    setInterruptedAction(null)
    updateFeedback(owner.id, { area: 'diff' })
    try {
      const result = await window.copilotDesktop.gitLineAsk({ profileId, toolTabId, repoId: owner.id, path, staged, wholeFile }, id, anchor, text)
      if (result.result === 'refused') {
        updateFeedback(owner.id, { area: 'diff', error: `Question not sent. ${result.message}` })
        return false
      }
      setCursor(current => current?.id === cursor?.id ? null : current)
      const held = result.typed ? ' Your unsent keys are shown above the terminal.' : ''
      if (result.result === 'sent') {
        updateFeedback(owner.id, { area: 'diff', notice: `Sent your question about ${path} to “${title}”. Read the reply in the CLI.${held}` })
        return true
      }
      const reason = result.result === 'changed' ? 'The session changed.' : 'Desktop could not confirm the paste.'
      updateFeedback(owner.id, { area: 'diff', error: `${reason} Question not submitted. Check “${title}” for pasted text before trying again.${held}` })
    } catch (cause) {
      reportActionError(cause, owner, 'diff')
    } finally {
      questionInFlight.current = false
      setAskingQuestion(false)
    }
    return false
  }

  const addLineToPrompt = async (anchor: DiffCursor, text = ''): Promise<boolean> => {
    if (!repo || !selection || !diffReady) return false
    const context = composeGitCursorContext({ folder: repo.folder, path: selection.path, staged: selection.staged,
      diffText: diff.value.text, ...anchor })
    return text ? insertLineContext(`${text}\n\n${context}`, '1 comment') : insertLineContext(context, anchor.block ? 'the selected block' : 'the selected line')
  }

  const addCommentsToPrompt = (): void => {
    if (!repo || !selection || !diffReady || !activeComments || activeComments.pending.length || !promptTarget) return
    const ordered = orderedComments(activeComments)
    const result = composeReviewCommentsPrompt({ repoName: repo.name, path: selection.path, staged: selection.staged, comments: ordered })
    const left = ordered.length - result.included
    void insertLineContext(result.text, `${result.included} comment${result.included === 1 ? '' : 's'}`,
      (left > 0 ? ` ${left} did not fit.` : '') + (result.quotesDropped ? ' The quoted lines were left out to fit.' : ''))
  }

  const draftMessage = (): void => {
    if (!repo || !currentStatus?.staged.length || !promptTarget) return
    setInterruptedAction(null)
    // Read a bounded number of diffs, but hand the composer the whole staged inventory so it can name and count the rest.
    const read = currentStatus.staged.slice(0, MAX_DRAFT_FILES)
    const omitted = currentStatus.staged.slice(MAX_DRAFT_FILES).map(entry => entry.path)
    setWorking(true)
    updateFeedback(repo.id, { area: 'commit' })
    const prepare = Promise.all(read.map(entry => window.copilotDesktop.gitDiff(profileId, repo.id, entry.id, true).then(value => ({ path: entry.path, diff: value }))))
      .then(async parts => {
        if (!isCurrent()) { interruptAction(repo.relativePath); return }
        const target = currentPromptTarget.current
        if (!target) { updateFeedback(repo.id, { area: 'commit', error: 'Open or resume a session in this project to add Git context.' }); return }
        if (detached && target.id !== promptTarget.id) { interruptAction(repo.relativePath); return }
        if (!await pasteContext(target.id, composeCommitMessagePrompt({ repoName: repo.name, branch: repo.branch, parts, omitted, listTruncated: currentStatus.truncated }), 'commit')) return
        updateFeedback(repo.id, { area: 'commit', notice: `Asked “${target.title}” to draft a commit message. Review the prompt and press Enter to send.` })
      })
    void keepSubscribed(prepare
      .catch((cause: unknown) => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'commit'))).finally(() => setWorking(false))
  }

  // What a running write prints (a commit hook's messages, say) appears as it arrives.
  useEffect(() => window.copilotDesktop.onGitProgress(payload => {
    if (payload.profileId === profileId && payload.event.repoId === operationRepo.current) setProgress(previous => appendOutput(previous, payload.event.text))
  }), [profileId])

  const messageKey = repo?.relativePath ?? ''
  const merging = Boolean(repo?.merging || currentStatus?.summary.merging)
  const draft = draftOf(messages, messageKey)
  const message = merging && untouchedAmendDrafts.current.get(messageKey) === draft ? '' : draft
  useEffect(() => {
    for (const item of view?.repos ?? []) {
      if (!item.merging) continue
      const key = item.relativePath
      const prefill = untouchedAmendDrafts.current.get(key)
      if (prefill === undefined) continue
      untouchedAmendDrafts.current.delete(key)
      setMessages(current => current[key] === prefill ? { ...current, [key]: '' } : current)
    }
  }, [view, messages])
  // While Amend is on, an unverified target must block the entire attempt, including shortcuts and hook retries.
  const loadedTarget = target && amendInfo?.oid === target.headOid ? target : null
  const commitHead = amending ? loadedTarget : repo && { branch: branchOf(repo), headOid: repo.headOid }
  const commitAttempt: CommitAttempt | null = repo && currentStatus && commitHead ? {
    repoId: repo.id, generation: currentStatus.generation, message, amend: amending, ...commitHead,
  } : null
  const setMessage = (value: string): void => {
    amendPrefill.current = null
    if (value !== message) setHooks(null)
    if (value.trim() !== untouchedAmendDrafts.current.get(messageKey)?.trim()) untouchedAmendDrafts.current.delete(messageKey)
    setMessages(current => ({ ...current, [messageKey]: value }))
  }
  const suggestionDraft = amending || untouchedAmendDrafts.current.get(messageKey)?.trim() === message.trim() ? '' : message
  const branchDraftKey = repo?.folder ?? ''
  const newBranch = draftOf(branchDrafts, branchDraftKey)

  /** Run one write, show its outcome, and take the fresh status it returns. */
  const runWrite = (kind: WriteKind, owner: { id: string; key: string }, task: () => Promise<GitOperationResult>, options: {
    progress?: string
    seen?: { branch: string; headOid: string } | null
    attempt?: CommitAttempt
    indexMove?: { paths: readonly string[]; staged: boolean }
  } = {}): void => {
    if (operationRepo.current !== null || visibleRepo.current !== owner.id) return
    setInterruptedAction(null)
    setUncertainWrite(null)
    operationRepo.current = owner.id
    setOperation({ kind, repoId: owner.id })
    setProgress(options.progress ?? '')
    const area = writeArea[kind]
    updateFeedback(owner.id, { area })
    setHooks(null)
    setPublish(null)
    setPullFailure(null)
    const seenBranch = options.seen
    task().then((result: GitOperationResult) => {
      const next = result.status
      if (isCurrent() && next?.repoId === owner.id) {
        const latest = previousStatus.current
        if (result.ok && options.indexMove && !(latest?.repoId === owner.id && latest.generation > next.generation)) {
          const { paths, staged } = options.indexMove
          const destination = new Set(groupsOnSide(next, staged).flat().map(entry => entry.path))
          const moved = new Set(paths.filter(path => destination.has(path)))
          const ownerKey = stateKeys?.key(owner.id) ?? owner.id
          setSelection(current => current?.repoId === ownerKey && current.staged !== staged && moved.has(current.path)
            ? { ...current, staged } : current)
          setComments(current => {
            let updated = current
            for (const path of moved) {
              const source = updated.get(bucketKey({ repoId: ownerKey, path, staged: !staged }))
              if (source) updated = moveCommentBucket(updated, source)
            }
            return updated
          })
        }
        acceptStatus(next)
      }
      if (kind === 'pull' && seenBranch && (result.reason === 'diverged' || result.reason === 'local-changes')) {
        setPullFailure({ profileId, relativePath: owner.key, branch: seenBranch.branch, headOid: seenBranch.headOid, reason: result.reason, output: result.output })
      }
      const output = readableOutput(result.output).trimEnd()
      if (kind === 'worktree' && result.reason !== 'cancelled') setBranchReload(count => count + 1)
      if (result.ok) {
        updateFeedback(owner.id, { area, notice: result.message, warning: result.warning, output, recovery: result.cacheRecovery })
        // The draft that was committed belongs to the repository that committed it, whichever one is on screen now.
        if (kind === 'commit') {
          untouchedAmendDrafts.current.delete(owner.key)
          setMessages(current => options.attempt?.entryIds && current[owner.key] !== options.attempt.message
            ? current : { ...current, [owner.key]: '' })
          const committedKey = stateKeys?.key(owner.id) ?? owner.id
          setAmend(current => current?.repoId === committedKey ? null : current)
        }
      } else if (result.reason === 'cancelled' && (kind === 'discard' || kind === 'branch' || kind === 'worktree')) {
        updateFeedback(owner.id, { area, notice: result.message, output })
      } else if (result.reason === 'hooks-need-approval' && result.hooksHash && options.attempt) {
        // A new subscription invalidates the approval attempt. Keep the reason for the refusal visible.
        updateFeedback(owner.id, wsl ? { area, output, notice: result.message } : { area, output })
        setHooks({ attempt: options.attempt, names: result.hooks, hash: result.hooksHash })
      } else if (result.reason === 'needs-upstream' && result.remotes.length > 0 && seenBranch) {
        updateFeedback(owner.id, { area, output })
        setPublish({ repoId: owner.id, ...seenBranch, remotes: result.remotes, remote: result.remotes.includes('origin') ? 'origin' : result.remotes[0] ?? '' })
      } else {
        updateFeedback(owner.id, { area, error: result.message, output, recovery: result.cacheRecovery })
      }
    }).catch((cause: unknown) => {
      if (wsl && errorMessage(cause).endsWith(WSL_WRITE_UNKNOWN)) setUncertainWrite(errorMessage(cause))
      else reportActionError(cause, owner, area)
    }).finally(() => {
      operationRepo.current = null
      setOperation(null)
      // A pull can update tracking refs even when it cannot fast-forward.
      if (kind === 'branch' || kind === 'fetch' || kind === 'pull' || kind === 'push') setBranchReload(count => count + 1)
    })
  }

  const changeIndex = (kind: 'stage' | 'unstage', entries: readonly GitEntryView[]): void => {
    if (!repo || !currentStatus || entries.length === 0) return
    const generation = currentStatus.generation
    const ids = entries.map(entry => entry.id)
    setMarks(null)
    runWrite(kind, { id: repo.id, key: repo.relativePath }, () => kind === 'stage' ? window.copilotDesktop.gitStage(profileId, repo.id, ids, generation) : window.copilotDesktop.gitUnstage(profileId, repo.id, ids, generation),
      { indexMove: { paths: entries.map(entry => entry.path), staged: kind === 'stage' } })
  }

  // Keep a publish confirmation tied to the original local-only branch.
  const sync = (kind: GitSyncKind, publishTo: string | null = null, seen?: { branch: string; headOid: string }): void => {
    if (!repo) return
    const expected = kind === 'fetch' ? null : seen ? { branch: seen.branch, headOid: seen.headOid, upstream: null }
      : repo.branch !== null && repo.headOid !== null ? { branch: repo.branch, headOid: repo.headOid, upstream: repo.upstream } : null
    if (kind !== 'fetch' && expected === null) return
    runWrite(kind, { id: repo.id, key: repo.relativePath }, () => window.copilotDesktop.gitSync(profileId, repo.id, kind, publishTo, expected), { seen: expected })
  }

  // A branch change is for the branch, at the commit, that was on screen when the person clicked; main refuses if that has moved.
  const changeBranch = (action: 'create' | 'switch', name: string): void => {
    if (!repo || repo.headOid === null) return
    const expected = { branch: repo.detached ? null : repo.branch, headOid: repo.headOid }
    runWrite('branch', { id: repo.id, key: repo.relativePath }, async () => {
      const result = await window.copilotDesktop.gitBranch(profileId, repo.id, action, name, expected)
      if (result.ok && action === 'create') setBranchDrafts(current => ({ ...current, [repo.folder]: '' }))
      return result
    })
  }

  // The service verifies the preview's checkout again before confirming and before removing it.
  const removeWorktree = (worktree: GitWorktreeView): void => {
    if (!repo || !worktree.head) return
    const expected = { branch: worktree.branch, headOid: worktree.head }
    runWrite('worktree', { id: repo.id, key: repo.relativePath }, () =>
      window.copilotDesktop.gitWorktreeRemove(profileId, repo.id, worktree.path, expected))
  }

  // The native window in main lists the files and asks; nothing here decides for the person.
  const discard = (entries: readonly GitEntryView[]): void => {
    if (!repo || !currentStatus || entries.length === 0) return
    const generation = currentStatus.generation
    const ids = entries.map(entry => entry.id)
    setMarks(null)
    runWrite('discard', { id: repo.id, key: repo.relativePath }, () => window.copilotDesktop.gitDiscard(profileId, repo.id, ids, generation))
  }

  const commit = (approval: HookApproval | null, selected?: CommitAttempt): void => {
    const attempt = approval?.attempt ?? selected ?? commitAttempt
    if (!repo || !attempt || attempt.repoId !== repo.id || (approval && approval !== hooks)) return
    const { repoId, generation, branch, headOid, message } = attempt
    const hash = approval?.hash ?? null
    const owner = { id: repoId, key: repo.relativePath }
    setSelectedCommitConfirmation(null)
    if (attempt.entryIds) {
      runWrite('commit', owner, () => window.copilotDesktop.gitCommitSelected(profileId, repoId, attempt.entryIds!, message, generation, hash, { branch, headOid }), { attempt })
      return
    }
    if (attempt.amend) {
      if (headOid === null) return
      runWrite('commit', owner, () => window.copilotDesktop.gitAmend(profileId, repoId, message, generation, hash, { branch, headOid }), { attempt })
      return
    }
    const expected = approval || merging ? { branch, headOid } : undefined
    runWrite('commit', owner, () => window.copilotDesktop.gitCommit(profileId, repoId, message, generation, hash, expected), { attempt })
  }

  // Turning Amend on puts the last message in an empty box (so it can be edited); turning it off removes it again if it is untouched.
  const toggleAmend = (on: boolean): void => {
    if (!repo || (on && (merging || !repo.headOid || repo.statusLoaded === false || repo.state !== 'ready'))) return
    const next = on && repo.headOid ? { headOid: repo.headOid, branch: branchOf(repo) } : null
    if (on && feedback?.amendLost) {
      const { amendLost: _lost, ...previous } = feedback
      updateFeedback(repo.id, previous)
    }
    setAmend(next && stateKey ? { repoId: stateKey, target: next } : null)
    setHooks(null)
    amendPrefill.current = message.trim() === '' ? next : null
    if (!on && untouchedAmendDrafts.current.get(messageKey) === message) setMessage('')
  }
  useEffect(() => {
    if (!target || amendPrefill.current !== target || amendInfo?.oid !== target.headOid) return
    amendPrefill.current = null
    if (message.trim() !== '') return
    untouchedAmendDrafts.current.set(messageKey, amendInfo.message)
    setMessages(current => draftOf(current, messageKey).trim() ? current : { ...current, [messageKey]: amendInfo.message })
  }, [target, amendInfo, messageKey, message])

  // A successful commit clears its own target. Let other writes finish before reporting a changed target.
  const amendLost = target && amendInfo && amendInfo.oid !== target.headOid ? 'commit' : lost
  useEffect(() => {
    if (!amend || !amendLost || operation !== null) return
    amendPrefill.current = null
    setAmend(current => current === amend ? null : current)
    setHooks(null)
    setFeedbackByRepo(current => {
      const previous = current.get(amend.repoId)
      // Keep the write result in its own tab. Show one cancellation alongside the draft in Changes.
      const next: RepoFeedback = previous && (previous.area === 'branch' || previous.area === 'sync')
        ? { ...previous, amendLost }
        : { area: 'commit', amendLost }
      return new Map(current).set(amend.repoId, next)
    })
  }, [amend, amendLost, operation])
  const amendState: AmendState | null = !merging && repo && repo.headOid !== null ? {
    on: amending,
    loading: amending && !loadedTarget,
    lastMessage: amendInfo?.message ?? null,
    publishedTo: amendInfo?.publishedTo ?? [],
    isMerge: amendInfo?.isMerge ?? false,
  } : null

  // Cancel the repository that owns the running write, not whichever one is selected.
  const cancelWrite = (): void => { if (operation) void window.copilotDesktop.gitCancel(profileId, operation.repoId).catch(requests.reportError) }

  const feedbackAt = (area: FeedbackArea): JSX.Element | null => {
    if (visibleOperation && writeArea[visibleOperation.kind] === area && (area === 'files' || area === 'branch' || area === 'worktree')) {
      return <div className="git-feedback" data-area={area}>
        <button type="button" onClick={cancelWrite}>Cancel</button>
        <GitOutput text={progress} live />
      </div>
    }
    if (area === 'commit' && feedback?.amendLost) {
      return <GitFeedback feedback={{ area, error: amendLostMessage(feedback.amendLost) }} />
    }
    return feedback?.area === area && (feedback.notice || feedback.error || feedback.warning || feedback.output)
      ? <GitFeedback key={repoId} feedback={feedback} /> : null
  }

  const pickEntry = (entry: GitEntryView, staged: boolean, mode: MarkMode, list: readonly string[]): void => {
    if (!repoId || !stateKey) return
    setSelection({ repoId: stateKey, path: entry.path, staged })
    setMarks(current => ({ repoId: stateKey, ...nextMarks(current?.repoId === stateKey ? current : null,
      staged ? 'staged' : 'working', entry.path, list, mode) }))
    if (feedback?.area === 'diff') updateFeedback(repoId, { area: 'diff' })
  }
  // Two or more selected files on one side: the bar acts on them, and so does a row's own button when that row is one of them.
  const query = pathFilter.trim().toLowerCase()
  const matching = (entries: GitEntryView[]): GitEntryView[] => query
    ? entries.filter(entry => entry.path.toLowerCase().includes(query) || entry.originalPath?.toLowerCase().includes(query)) : entries
  const stagedFiles = matching(currentStatus?.staged ?? [])
  const changedFiles = matching(currentStatus?.unstaged ?? [])
  const newFiles = matching(currentStatus?.untracked ?? [])
  const conflictFiles = matching(currentStatus?.conflicted ?? [])
  const sideEntries = (side: MarkSide): GitEntryView[] => side === 'staged' ? stagedFiles : [...changedFiles, ...newFiles]
  const filterFiles = (value: string): void => {
    setFilter(stateKey && value ? { repoId: stateKey, value } : null)
    setMarks(null)
  }
  const markedNow = marks ? markedEntries(marks, marks.side, sideEntries(marks.side)) : []
  const stagedSelection = marks?.side === 'staged' && markedNow.length > 0 ? markedNow
    : selection?.staged ? stagedFiles.filter(entry => entry.path === selection.path) : []
  const selectedCommitAttempt: CommitAttempt | null = commitAttempt && !merging && !amending && stagedSelection.length > 0
    ? { ...commitAttempt, entryIds: stagedSelection.map(entry => entry.id) } : null
  const requestedCommit = hookApproval?.attempt
  const hooks = requestedCommit?.generation === repo?.generation && sameCommitAttempt(requestedCommit, requestedCommit?.entryIds ? selectedCommitAttempt : commitAttempt)
    ? hookApproval : null
  const selectedCommitConfirmedContext = selectedCommitConfirmation?.generation === repo?.generation
    && sameCommitAttempt(selectedCommitConfirmation, selectedCommitAttempt)
  useEffect(() => {
    if (selectedCommitConfirmation && !selectedCommitConfirmedContext) setSelectedCommitConfirmation(null)
    if (hookApproval && !hooks) setHooks(null)
  }, [selectedCommitConfirmation, selectedCommitConfirmedContext, hookApproval, hooks])
  const several = markedNow.length > 1 ? markedNow : []
  const markedPaths = new Set(markedNow.map(entry => entry.path))
  const groupMarks = (side: MarkSide): ReadonlySet<string> | null => marks?.side === side ? markedPaths : null
  const forRow = (entry: GitEntryView, side: MarkSide): GitEntryView[] => several.length > 0 && groupMarks(side)?.has(entry.path) ? several : [entry]
  const trashLabel = wsl ? `WSL recovery folder (~/${WSL_RECOVERY})` : TRASH_LABEL
  const discardableOf = (entries: readonly GitEntryView[]): GitEntryView[] => entries.filter(canDiscard)
  const rowLabel = (verb: string, side: MarkSide, pick: (entries: GitEntryView[]) => GitEntryView[] = entries => entries) => (entry: GitEntryView): string | null => {
    const entries = forRow(entry, side)
    return entries.length > 1 ? `${verb} the ${pick(entries).length} selected files` : null
  }
  const canInsert = promptTarget !== null

  // Resolve with Copilot: after a pull Copilot can finish, or while a merge is stopped on conflicts.
  const failure = pullFailure && repo && pullFailure.profileId === profileId && pullFailure.relativePath === repo.relativePath
    && pullFailure.branch === repo.branch && pullFailure.headOid === repo.headOid ? pullFailure : null
  // Conflicts from a cherry-pick, revert or rebase are not a merge: the task's "finish and commit the merge" would leave that
  // operation half done, so nothing is offered for them.
  const conflicted = (currentStatus?.conflicted.length ?? 0) > 0
  const situation: ResolvePullSituation | null = !repo || repo.detached || repo.branch === null ? null
    : conflicted ? (repo.merging ? 'conflicts' : null) : merging ? null : failure?.reason ?? null
  // The claim lives in main: closing and reopening the panel does not forget it, and main refuses the writes it covers.
  const resolver = repo?.resolver ?? null
  const publishOffer = publish && publish.repoId === repoId && publish.branch === repo?.branch && publish.headOid === repo.headOid && repo.upstream === null ? publish : null
  useEffect(() => {
    if (publish && !publishOffer) setPublish(null)
  }, [publish, publishOffer])
  const copilotWriting = resolver?.working === true
  const writesLocked = operation !== null || copilotWriting
  const lockedReason = copilotWriting ? `Copilot is working on this repository in “${resolver.title}”. Wait for it to finish.`
    : operation && !visibleOperation ? 'Wait for Git to finish in the other repository.' : null
  useEffect(() => {
    if (!view) return
    for (const item of view.repos) {
      const title = lastResolver.current.get(item.id)
      if (item.resolver?.working) lastResolver.current.set(item.id, item.resolver.title)
      else if (title !== undefined) {
        lastResolver.current.delete(item.id)
        if (!item.resolver) updateFeedback(item.id, { area: 'sync', notice: `“${title}” has finished. Check the Changes list and History, and what Copilot reported, before you push.` })
      }
    }
  }, [view, updateFeedback])

  const resolveWithCopilot = (): void => {
    if (!repo || !repo.branch || !situation || !promptTarget || !currentStatus) return
    if (wsl && !wslResolveOffered(active, promptTarget)) return
    const target = promptTarget
    const text = composeResolvePullPrompt({
      repoName: repo.name, folder: repo.folder, branch: repo.branch, upstream: repo.upstream, ahead: repo.ahead ?? 0, behind: repo.behind ?? 0, situation,
      output: failure?.output ?? '', blocked: failure?.reason === 'local-changes' ? filesInTheWay(failure.output) : [], conflicted: currentStatus.conflicted.map(entry => entry.path),
    })
    const owner = repo.id
    const deliver = sendTask ?? ((repoId: string, tabId: string, task: string) => sendOrPaste(profileId, repoId, tabId, task, insert, () => currentPromptTarget.current?.id))
    // One request at a time, until main's answer (and its claim) is in: a second click must not hand the task over twice.
    if (resolveInFlight.current) return
    setInterruptedAction(null)
    resolveInFlight.current = true
    setResolveSending(true)
    updateFeedback(owner, { area: 'sync' })
    // WSL has no native resolver claim. Only insert into the current prompt, never submit.
    const paste = async (): Promise<TaskDelivery> => {
      if (!isCurrent() || currentPromptTarget.current?.id !== target.id) return { result: 'refused', message: 'The session could not receive the prompt.' }
      const outcome = pastedResolve(await insert(target.id, text, owner), detached)
      if (outcome.result === 'pasted') setCursor(null)
      return outcome
    }
    const delivery = wsl ? keepSubscribed(paste()) : deliver(owner, target.id, text)
    delivery.finally(() => { resolveInFlight.current = false; setResolveSending(false) }).then(outcome => {
      if (outcome.result === 'cancelled') return
      if (outcome.result === 'refused') { updateFeedback(owner, { area: 'sync', error: outcome.message }); return }
      setPullFailure(current => current === failure ? null : current)
      updateFeedback(owner, { area: 'sync', notice: outcome.result === 'sent'
        ? `Asked “${target.title}” to pull and resolve the conflicts. Follow it in the session, and answer if it asks you something.`
        : `${outcome.message} The task is in the prompt box of “${target.title}”; press Enter there when it is ready.` })
    }).catch((cause: unknown) => reportActionError(cause, { id: owner, key: repo.relativePath }, 'sync'))
  }

  return <GitRequestContext.Provider value={requests}>
    <aside className="git-panel" aria-label="Git">
      <header className="git-panel-header">
        <h2>Git</h2>
        {repo && view && view.repos.length > 1
          ? <RepoSwitcher active={active} repos={view.repos} repo={repo} locked={operation !== null} onSelect={item => { if (switchRepo(item, true)) setOverviewOpen(false) }} />
          : <span className="git-panel-sub">{repo?.name ?? (view ? '0 repositories' : 'Loading…')}</span>}
        {canShowOverview && (
          <button
            type="button"
            className={`git-overview-toggle${showOverview ? ' git-overview-toggle-active' : ''}`}
            aria-pressed={showOverview}
            disabled={operation !== null}
            title={operation !== null
              ? 'Wait for the running Git operation to finish, or cancel it, before opening the repositories overview'
              : showOverview ? 'Return to the selected repository' : 'Show read-only overview of all repositories and worktrees'}
            onClick={() => setOverviewOpen(current => !current)}
          >
            Overview
          </button>
        )}
        <button type="button" className="icon-button" aria-label="Rescan repositories" title="Rescan this folder for repositories and refresh" disabled={busy || reconnecting || (wsl && !view && !error)}
          onClick={() => {
            // A successful scan may return identical metadata and otherwise never retry the failed read.
            if (currentStatusError) setStatusRetry(count => count + 1)
            setNotesReload({})
            setBranchReload(count => count + 1)
            rescan()
          }}>↻</button>
        {!embedded && <button type="button" className="icon-button" aria-label={takeover ? 'Close Git panel and return to the session' : 'Close Git panel'}
          title={takeover ? 'Back to the session' : 'Close (Ctrl+Shift+G)'} onClick={onClose}>×</button>}
      </header>

      {error && <p className="git-message git-message-error" role="alert">{error}</p>}
      {uncertainWrite && <p className="git-message git-message-error" role="alert">{uncertainWrite}</p>}
      {!view && !error && <p className="git-message" role="status">{reconnecting ? 'Reconnecting to Git repositories…' : 'Looking for repositories…'}</p>}
      {repo && interruptedAction?.profileId === profileId && interruptedAction.relativePath === repo.relativePath &&
        <p className="git-message git-message-error" role="alert">The Git action was cancelled before it started. Try the action again.</p>}
      {view && !view.git.available && <p className="git-message git-message-error" role="alert">{view.git.error}</p>}
      {view && view.git.available && !view.git.supported && <p className="git-message git-message-error" role="alert">{view.git.error}</p>}
      {view && view.git.available && view.repos.length === 0 && (
        <p className="git-message" role="status">No Git repositories were found in this project folder.{view.notes.length > 0 && ` ${view.notes.join(' ')}`}</p>
      )}
      {view && view.notes.length > 0 && view.repos.length > 0 && <p className="git-note" role="status">{view.notes.join(' ')}</p>}

      {showOverview && view && (
        <GitRepoOverview
          repos={view.repos}
          selectedRepoId={repoId}
          stale={Boolean(view.stale || error || reconnecting)}
          refreshing={busy}
          onSelect={item => {
            const switching = item.id !== repoId
            if (switchRepo(item, true)) {
              if (switching) setTab('changes')
              setOverviewOpen(false)
            }
          }}
        />
      )}

      {!showOverview && repo && (
        <div className="git-repo-view" key={generation}>
          {ready && (
            <div className="git-branch" role="status">
              <span className="git-branch-name">{repo.detached ? 'Detached HEAD' : repo.branch ?? 'No commits yet'}</span>
              {repo.upstream && <span className="git-branch-upstream">{repo.upstream}</span>}
              {(repo.ahead ?? 0) > 0 && <span className="git-ahead">↑{repo.ahead}</span>}
              {(repo.behind ?? 0) > 0 && <span className="git-behind">↓{repo.behind}</span>}
              <span className="git-branch-state">{stateLabel(repo)}</span>
            </div>
          )}

          {ready && (
            <GitSyncBar upstream={repo.upstream} ahead={repo.ahead} behind={repo.behind ?? 0}
              noBranch={repo.detached || repo.branch === null || repo.headOid === null}
              locked={writesLocked} running={visibleOperation && (visibleOperation.kind === 'fetch' || visibleOperation.kind === 'pull' || visibleOperation.kind === 'push') ? visibleOperation.kind : null}
              progress={visibleOperation ? progress : ''}
              publish={publishOffer}
              onSync={kind => sync(kind)} onChooseRemote={remote => setPublish(current => current && current === publishOffer ? { ...current, remote } : current)}
              onPublish={() => { if (publishOffer) sync('push', publishOffer.remote, publishOffer) }} onDismissPublish={() => setPublish(null)} onCancel={cancelWrite} />
          )}

          {feedbackAt('sync')}
          {ready && (!wsl || wslResolveOffered(active, promptTarget)) && situation && repo.branch && !copilotWriting && (
            <GitResolveBar manual={wsl} situation={situation} branch={repo.branch} upstream={repo.upstream} folder={repo.folder} target={promptTarget}
              outside={promptTarget?.cwd ? !folderWithin(repo.folder, promptTarget.cwd, wsl) : false}
              blocker={!promptTarget && promptUnavailable ? `${promptUnavailable}.` : resolveBlocker(promptTarget, operation !== null, resolveSending)} onResolve={resolveWithCopilot} />
          )}
          {copilotWriting && <p className="git-message git-message-info" role="status">{lockedReason}</p>}
          {repo.state === 'needs-review' && <GitReviewCard items={repo.reviewItems} working={working} onTrust={trust} />}

          {feedbackAt('trust')}
          {repo.state === 'error' && <p className="git-message git-message-error" role="alert">{repo.error ?? 'This repository could not be read.'}</p>}

          {/* Turns come from the app's own store, not from Git in the project, so they stay readable while the
              repository's settings wait for review: the reason a new turn has no snapshot is shown there. */}
          {repo.state === 'needs-review' && (
            <section className="git-turns-held" aria-label="Turns">
              <h3 className="git-section-title">Turns</h3>
              <GitTurns live={wsl} key={JSON.stringify([profileId, repo.id])} profileId={profileId} repoId={repo.id} refreshKey={repo.generation} />
            </section>
          )}

          {ready && (
            <>
              <div className="git-tabs" role="tablist" aria-label="Repository views">
                {(['changes', 'turns', 'history', 'branches'] as const).map((viewTab, index, tabs) => (
                  <button key={viewTab} type="button" role="tab" aria-selected={tab === viewTab} tabIndex={tab === viewTab ? 0 : -1}
                    onClick={() => setTab(viewTab)} onKeyDown={event => {
                      let next: number
                      switch (event.key) {
                        case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break
                        case 'ArrowRight': next = (index + 1) % tabs.length; break
                        case 'Home': next = 0; break
                        case 'End': next = tabs.length - 1; break
                        default: return
                      }
                      event.preventDefault()
                      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
                      setTab(tabs[next]!)
                    }}>{viewTab === 'changes' ? 'Changes' + (repo.changeCount ? ' (' + repo.changeCount + ')' : '') : viewTab === 'turns' ? 'Turns' : viewTab === 'history' ? 'History' : 'Branches'}</button>
                ))}
              </div>

              {currentStatusError && <p className="git-message git-message-error" role="alert">{currentStatusError}</p>}
              {tab === 'changes' && (!selection || diffError || diff?.scope === diffScope) && (
                <CommentRecovery draft={commentDraft} scope={commentScope} diff={diff?.scope === diffScope ? diff.value : null} />
              )}

              {tab === 'changes' && (
                // While a diff is shown, the list and the commit box scroll on their own above it, and the divider sets how
                // much of the height each gets: a long list must not push the diff out of sight.
                <div className={`git-changes${selection ? ' git-changes-split' : ''}`} ref={changesRef}>
                  <div className="git-changes-list" style={selection ? { flexBasis: `${listShare}%` } : undefined}>
                  {feedbackAt('files')}
                  {currentStatus && merging && !conflicted && <p className="git-message" role="status">Merge in progress. Enter a commit message to finish the merge.</p>}
                  {currentStatus && !merging && currentStatus.totalEntries === 0 && <p className="git-message" role="status">Nothing to commit. The working tree is clean.</p>}
                  {currentStatus && currentStatus.totalEntries > 0 && (
                    <GitNotesOverview key={JSON.stringify([profileId, repo.id])} profileId={profileId} repoId={repo.id} folder={repo.folder} active={active}
                      changeCount={currentStatus.totalEntries} refreshKey={JSON.stringify([repo.generation, repo.contentStamp, repo.headOid])}
                      busy={notesBusy} unavailable={gitNotesUnavailable} targetTitle={promptTarget?.title} onExplain={() => explainAll()}
                      onOpen={(path, staged) => { if (stateKey) setSelection({ repoId: stateKey, path, staged }) }} />
                  )}
                  {currentStatus && (
                    <div className="git-files" onKeyDown={event => {
                      if (event.key === 'Escape' && pathFilter) {
                        event.preventDefault()
                        event.stopPropagation()
                        filterFiles('')
                        event.currentTarget.querySelector<HTMLInputElement>('.git-path-filter')?.focus()
                      } else {
                        navigateFiles(event)
                      }
                    }}>
                      {(currentStatus.totalEntries > 0 || pathFilter) && <input type="search" className="git-path-filter"
                        aria-label="Filter changed files by path" placeholder="Filter by path" value={pathFilter}
                        onChange={event => filterFiles(event.target.value)} onKeyDown={event => {
                          if (event.key === 'ArrowDown') {
                            event.preventDefault()
                            const first = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.git-entry')
                            first?.focus()
                            first?.click()
                          }
                        }} />}
                      {query && currentStatus.totalEntries > 0 && ![stagedFiles, changedFiles, newFiles, conflictFiles].some(files => files.length) &&
                        <p className="git-note" role="status">No matching files.</p>}
                      {several.length > 0 && marks && (
                        <GitMarkedBar trashLabel={trashLabel} count={several.length} side={marks.side} discardable={marks.side === 'working' ? discardableOf(several).length : 0} disabled={writesLocked}
                          onChangeIndex={() => changeIndex(marks.side === 'staged' ? 'unstage' : 'stage', several)} onDiscard={() => discard(discardableOf(several))}
                          onClear={() => setMarks(selection ? { repoId: selection.repoId, side: selection.staged ? 'staged' : 'working', paths: [selection.path], anchor: selection.path } : null)} />
                      )}
                      <EntryGroup title="Conflicts" entries={conflictFiles} codeOf={() => 'U'} staged={false} selection={selection} marked={null} multiple={false} onSelect={pickEntry}
                        rowAction={{ symbol: '✓', verb: 'Mark resolved:', disabled: writesLocked, run: entry => changeIndex('stage', [entry]) }} />
                      <EntryGroup title="Staged" entries={stagedFiles} codeOf={entry => entry.index} staged selection={selection} marked={groupMarks('staged')} onSelect={pickEntry}
                        rowAction={{ symbol: '−', verb: 'Unstage', disabled: writesLocked, run: entry => changeIndex('unstage', forRow(entry, 'staged')), labelOf: rowLabel('Unstage', 'staged') }}
                        groupAction={{ label: query ? 'Unstage shown' : 'Unstage all', title: query ? 'Unstage matching files in this group' : currentStatus.truncated ? 'The file list is cut off, so this would only unstage the files shown' : 'Unstage every staged file', disabled: writesLocked || currentStatus.truncated, run: () => changeIndex('unstage', stagedFiles) }} />
                      <EntryGroup title="Changes" entries={changedFiles} codeOf={entry => entry.worktree} staged={false} selection={selection} marked={groupMarks('working')} onSelect={pickEntry}
                        rowAction={{ symbol: '+', verb: 'Stage', disabled: writesLocked, run: entry => changeIndex('stage', forRow(entry, 'working')), labelOf: rowLabel('Stage', 'working') }}
                        extraRowAction={{ symbol: '↶', verb: 'Discard', disabled: writesLocked, applies: canDiscard, run: entry => discard(discardableOf(forRow(entry, 'working'))), labelOf: rowLabel('Discard', 'working', discardableOf) }}
                        extraGroupAction={{ label: query ? 'Discard shown' : 'Discard all', title: query ? 'Discard matching files in this group' : currentStatus.truncated ? 'The file list is cut off, so this would only discard the files shown' : 'Discard every changed file. You will be asked first, and a copy of each is saved.', disabled: writesLocked || currentStatus.truncated, run: () => discard(changedFiles.filter(canDiscard)) }}
                        groupAction={{ label: query ? 'Stage shown' : 'Stage all', title: query ? 'Stage matching files in this group' : currentStatus.truncated ? 'The file list is cut off, so this would only stage the files shown' : 'Stage every changed file (not untracked ones)', disabled: writesLocked || currentStatus.truncated, run: () => changeIndex('stage', changedFiles) }} />
                      <EntryGroup title="Untracked" entries={newFiles} codeOf={() => '?'} staged={false} selection={selection} marked={groupMarks('working')} onSelect={pickEntry}
                        rowAction={{ symbol: '+', verb: 'Stage', disabled: writesLocked, run: entry => changeIndex('stage', forRow(entry, 'working')), labelOf: rowLabel('Stage', 'working') }}
                        extraRowAction={{ symbol: '↶', verb: 'Discard', disabled: writesLocked, applies: canDiscard, run: entry => discard(discardableOf(forRow(entry, 'working'))), labelOf: rowLabel('Discard', 'working', discardableOf) }}
                        extraGroupAction={{ label: query ? 'Discard shown' : 'Discard all', title: query ? 'Discard matching files in this group' : currentStatus.truncated ? 'The file list is cut off, so this would only discard the files shown' : `Move every untracked file to the ${trashLabel}. You will be asked first.`, disabled: writesLocked || currentStatus.truncated, run: () => discard(newFiles) }}
                        groupAction={{ label: query ? 'Stage shown' : 'Stage all', title: query ? 'Stage matching files in this group' : currentStatus.truncated ? 'The file list is cut off, so this would only stage the files shown' : 'Stage every untracked file', disabled: writesLocked || currentStatus.truncated, run: () => changeIndex('stage', newFiles) }} />
                      {currentStatus.truncated && <p className="git-note" role="status">Showing the first {currentStatus.staged.length + currentStatus.unstaged.length + currentStatus.untracked.length} of {currentStatus.totalEntries.toLocaleString()} changed files.</p>}
                    </div>
                  )}

                  {currentStatus && !(currentStatus.staged.length > 0 || message !== '' || visibleOperation?.kind === 'commit' || hooks !== null || amending) && amendState && (
                    <button type="button" className="git-amend-open" disabled={writesLocked} onClick={() => toggleAmend(true)} title="Fix the last commit: add staged files to it or change its message. Only for a commit that has not been pushed.">Amend last commit…</button>
                  )}
                  {currentStatus && (merging || currentStatus.staged.length > 0 || message !== '' || visibleOperation?.kind === 'commit' || hooks !== null || amending) && (
                    <GitCommitBox merging={merging} stagedCount={currentStatus.staged.length} conflictCount={currentStatus.conflicted.length}
                      message={message} onMessageChange={setMessage} busy={visibleOperation?.kind ?? null} progress={visibleOperation ? progress : ''}
                      canDraft={canInsert && currentStatus.staged.length > 0 && !working}
                      draftTitle={!currentStatus.staged.length ? 'There are no staged changes to describe.' : canInsert ? 'Put a prompt in the session asking Copilot to write a commit message for the staged files' : noPromptTarget}
                      onDraft={draftMessage} onCommit={() => commit(null)} onCancel={cancelWrite}
                      selected={!selectedCommitAttempt ? undefined : {
                        paths: stagedSelection.map(entry => entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path),
                        confirming: selectedCommitConfirmedContext,
                        onRequest: () => setSelectedCommitConfirmation(selectedCommitAttempt),
                        onConfirm: () => {
                          if (selectedCommitConfirmedContext && selectedCommitConfirmation) commit(null, selectedCommitConfirmation)
                        },
                        onCancel: () => setSelectedCommitConfirmation(null),
                      }}
                      hooks={hooks?.names ?? null} onApproveHooks={() => { if (hooks) commit(hooks) }} onDismissHooks={() => setHooks(null)}
                      amend={amendState} onToggleAmend={toggleAmend} lockedReason={lockedReason} />
                  )}
                  {feedbackAt('commit')}
                  {!selection && currentStatus && currentStatus.totalEntries > 0 && <p className="git-note">Select a file to see its diff.</p>}
                  </div>

                  {selection && (
                    <Splitter label="Resize file list and diff" orientation="horizontal" value={listShare} min={LIST_SHARE_MIN} max={LIST_SHARE_MAX} step={5}
                      containerRef={changesRef} fromPointer={(clientY, bounds) => (clientY - bounds.top) / bounds.height * 100} onChange={changeListShare} />
                  )}
                  {selection && (
                    <div className="git-diff-area">
                      <div className="git-diff-head">
                        <span className="git-diff-path" title={selection.path}>{selection.path}</span>
                        <span className="git-diff-side">{selection.staged ? 'staged' : 'working tree'}</span>
                        <span className="git-diff-mode">
                          <NotesOnlyButton notesOnly={notesOnly} onChange={setNotesOnly} />
                          {!notesOnly && <button type="button" className="git-diff-whole-file" aria-pressed={wholeFile} onClick={toggleWholeFile}
                            title={wholeFile ? 'Show only the changes and the lines around them' : 'Show the whole file with the changes in place'}>
                            Whole file
                          </button>}
                          {wholeFile && <span ref={setChangeToolbar} className="git-change-tools" />}
                        </span>
                        <span className="git-diff-file-actions">
                          <button type="button" className="git-diff-open-file" onClick={openSelectedFile} title="Open this file in a File tab">Open file</button>
                          <button type="button" className="git-diff-add-notes" disabled={!canUseGitNotes || !diffReady || notesBusy} onClick={() => requestAiNotes()}
                            title={canUseGitNotes ? `Ask “${promptTarget?.title}” to add AI notes explaining the changed code without editing source files` : gitNotesUnavailable}>
                            {requestingNotes ? 'Asking…' : 'Add notes'}
                          </button>
                          <button type="button" className="git-diff-add-prompt" disabled={!canInsert || !diffReady} onClick={addToPrompt}
                            title={canInsert ? `Put this diff in the prompt box of “${promptTarget?.title}”` : noPromptTarget}>
                            Add to prompt
                          </button>
                        </span>
                      </div>
                      {feedbackAt('diff')}
                      {notesReady && aiNotes.withheldReason && (
                        <GitNotesNotice reason={aiNotes.withheldReason} wholeFile={wholeFile} />
                      )}
                      {diffError && <p className="git-message git-message-error" role="alert">{diffError}</p>}
                      {!diffError && selectedEntry === null && currentStatus?.truncated && <p className="git-message" role="status">This file is outside the displayed changes.</p>}
                      {diff && diff.scope === diffScope && (
                        <GitDiffView key={diff.scope} diff={heldNotes?.diff ?? diff.value} cursor={activeCursor} notesOnly={notesOnly}
                          {...(wsl && !noteJump ? { scroll: {
                            memory: diffScroll, display: notesOnly ? 'notes:' + display : display, active,
                            noteLayout: sameDisplay ? 'ready' : failedDisplay || !window.copilotDesktop.gitNotesGet ? 'unavailable' : 'pending',
                          } } : {})}
                          {...(wholeFile ? { navigation: { toolbar: changeToolbar, ready: diffReady } } : {})}
                          {...(detached || !diffReady ? {} : { onCursor: (anchor: DiffCursor) => setCursor({ scope: cursorScope, diffText: diff.value.text, anchor, id: ++cursorSequence.current, declined: false }) })}
                          comments={{ refreshing: !diffReady, draft: commentDraft, scope: commentScope, askUnavailable,
                            onAskLine: ({ side, line, quote }, question) => keepSubscribed(askQuestion({ kind: 'line', side, line, text: quote }, question)),
                            items: new Map([...(activeComments?.items ?? [])].map(([key, item]) => [key, item.text])), onChange: changeComment,
                            ...(lineUnavailable ? { sendUnavailable: lineUnavailable } : !promptTarget?.gitNotesReady
                              ? { onSend: (anchor, text) => keepSubscribed(sendLine(anchor, text)) } : {}),
                            ...(canInsert ? { onAddToPrompt: addLineToPrompt } : { promptUnavailable: noPromptTarget }) }}
                          notes={{
                            drafts: noteDrafts, items: currentAiNotes, refreshing: !notesReady, held: !!heldNotes, busy: notesBusy,
                            verifyUnavailable, refreshUnavailable,
                            ...(!wholeFile && notesKey ? { onReveal: (note: GitDiffNote) => {
                              setNoteJump({ key: notesKey, note })
                              setNotesOnly(false)
                              setWholeFile(true)
                            } } : {}),
                            onReattach: (...args) => keepSubscribed(reattachNote(...args)),
                            onRegenerate: note => requestAiNotes({ mode: 'regenerate', noteId: note.id, revision: note.revision ?? 0 }),
                            canAsk, manual: manualNotes, canPaste: canPasteNotes, askUnavailable, fixUnavailable: promptTarget?.fixUnavailable,
                            onAsk: (noteId, question, fix, paste) => keepSubscribed(askQuestion({ kind: 'note', noteId, manual: manualNotes || !!paste }, question, undefined, fix)),
                            onRetry: (noteId, questionId) => { void keepSubscribed(askQuestion({ kind: 'retry', noteId, questionId }, '')) },
                            onDeleteNote: deleteAiNote,
                            onDeleteQuestion: deleteAiNoteQuestion,
                          }} />
                      )}
                      {!diffError && selectedEntry !== null && notesFailure && notesFailure.key === notesKey && !sameDisplay && (
                        <div className="git-message git-message-error git-diff-notes-error" role="alert">
                          <span>The notes could not be loaded: {notesFailure.message}</span>
                          <button type="button" onClick={() => { setNotesFailure(null); setNotesReload({}) }}>Try again</button>
                        </div>
                      )}
                      {!diffError && selectedEntry !== null && sameDisplay && aiNotes.full && (
                        <GitNotesLimit profileId={profileId} full={aiNotes.full} onCleared={() => setNotesReload({})}
                          onError={cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'diff')} />
                      )}
                      {!diffError && selectedEntry !== null && currentAiNotes.length > 0 && (
                        <GitNotesBar key={notesKey} items={currentAiNotes} disabled={!notesReady || notesBusy}
                          refreshUnavailable={refreshUnavailable} onRefresh={() => requestAiNotes({ mode: 'uncovered' })} onClear={clearAiNotes} />
                      )}
                      {!detached && activeCursor && <p className="git-cursor-status" role="status">
                        CLI context: {activeCursor.block?.label ?? `${activeCursor.side === 'old' ? 'old line' : 'line'} ${activeCursor.line}`}. {!canInsert ? noPromptTarget : promptTarget.manualOnly
                          ? 'Add the selected code to your CLI prompt.'
                          : cursor?.declined
                          ? 'Not added to the last prompt. The reference is still selected.'
                          : 'Added to your next question in the CLI.'}
                        {canInsert && (promptTarget.manualOnly || cursor?.declined) && <button type="button" onClick={() => void addLineToPrompt(activeCursor)}>Add to prompt</button>}
                        <button type="button" onClick={() => setCursor(null)} aria-label="Clear cursor context">Clear</button>
                      </p>}
                      {!diffError && selectedEntry !== null && activeComments && (
                        <div className="git-diff-comments-bar">
                          <span className="git-diff-comments-count">{commentCount} comment{commentCount === 1 ? '' : 's'}</span>
                          {commentsStale && <span className="git-diff-comments-stale" role="status">The diff changed since these were written; check they still apply.</span>}
                          {pendingComments > 0 && <span role="status">Checking comment locations…</span>}
                          {activeComments.unanchored.length > 0 && <div className="git-diff-unanchored">
                            <span className="git-diff-comments-stale" role="status">Review comments without a matching line.</span>
                            <ul>{activeComments.unanchored.map((comment, index) => <li key={index}>{comment.text}</li>)}</ul>
                          </div>}
                          <button type="button" disabled={!canInsert || !diffReady || pendingComments > 0} onClick={addCommentsToPrompt}
                            title={canInsert ? `Put these comments in the prompt box of “${promptTarget?.title}”` : noPromptTarget}>
                            Add comments to prompt
                          </button>
                          <button type="button" disabled={!diffReady} onClick={clearComments} title="Remove every comment on this file">Clear</button>
                        </div>
                      )}
                      {!diffError && !currentStatusError && selectedEntry !== null && !diffReady && (
                        <p className="git-message" role="status">{diff?.scope === diffScope ? 'Refreshing diff…' : 'Loading diff…'}</p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {tab === 'branches' && (
                <>
                  <GitBranchList key={repo.id} feedback={feedbackAt('branch')} branches={currentBranches?.items ?? null} error={currentBranches?.error ?? null}
                    locked={writesLocked || repo.headOid === null}
                    lockedReason={repo.headOid === null ? 'There are no commits yet. Make the first commit before creating or switching branches.' : null}
                    taskTitle={branchTitles[branchDraftKey] ?? null}
                    onTaskTitleChange={value => setBranchTitles(current => ({ ...current, [branchDraftKey]: value }))}
                    newName={newBranch} commitDraft={suggestionDraft}
                    onNewNameChange={value => setBranchDrafts(current => ({ ...current, [branchDraftKey]: value }))}
                    onCreate={() => changeBranch('create', newBranch.trim())} onSwitch={name => changeBranch('switch', name)} />
                  <GitWorktreeList key={JSON.stringify([profileId, repo.id])}
                    feedback={feedbackAt('worktree')} worktrees={worktrees && worktrees.repoId === repo.id ? worktrees.items : null}
                    error={worktreeError?.repoId === repoId ? worktreeError.message : null} sessions={worktreeSessions}
                    locked={writesLocked} onRemove={removeWorktree}
                    {...(wsl ? { onRefresh: () => setBranchReload(count => count + 1) } : {
                      ...(active ? { storage: { profileId, repoId: repo.id } } : {}),
                      onRecover: (request: string, ids: string[]) => runWrite('worktree', { id: repo.id, key: repo.relativePath },
                        () => window.copilotDesktop.gitWorktreeStorageRecover(profileId, repo.id, request, ids),
                        { progress: 'Checking selected folders for recovery…' }),
                      onCheckGithub: (path: string) => setWorktreePriority({ repoId: repo.id, path, request: crypto.randomUUID() }),
                    })} />
                  {wsl && <p className="git-note">Worktree storage inspection and cache cleanup are unavailable in WSL.</p>}
                </>
              )}

              {/* The list is read again when the repository's files change: a turn that just ended shows up. */}
              {tab === 'turns' && <GitTurns live={wsl} key={JSON.stringify([profileId, repo.id])} profileId={profileId} repoId={repo.id} refreshKey={`${repo.generation}:${repo.contentStamp ?? ""}`} />}

              {tab === 'history' && <GitHistory key={JSON.stringify([profileId, repo.id, repo.headOid])}
                {...(wsl ? { history, scope: JSON.stringify([selectionKey, stateKey, repo.headOid]) } : {})}
                profileId={profileId} repoId={repo.id} headOid={repo.headOid}
                notes={{
                  folder: repo.folder, toolTabId, active, busy: notesBusy, manual: manualNotes, canPaste: canPasteNotes, drafts: noteDrafts,
                  targetTitle: promptTarget?.title, unavailable: gitNotesUnavailable, askUnavailable: commitAskUnavailable,
                  fixUnavailable: promptTarget?.fixUnavailable,
                  feedback: feedbackAt('history'), keepSubscribed,
                  onExplain: (oid, subject) => explainAll({ oid, subject }),
                  onAsk: (target, question, place, fix) => keepSubscribed(askQuestion(target, question, place, fix)),
                  onError: cause => reportActionError(cause, { id: repo.id, key: repo.relativePath }, 'history'),
                }} />}
            </>
          )}
        </div>
      )}
    </aside>
  </GitRequestContext.Provider>
}
