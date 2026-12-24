import { GitOutput } from './GitOutput.js'
import type { JSX } from 'react'
import { formatReviewText } from '../../main/git-review-format.js'

/** Amend mode: the last commit, as the box needs it. */
export interface AmendState {
  /** Whether the person has chosen to amend. */
  on: boolean
  /** Loading the last commit's message and where it is published. */
  loading: boolean
  /** The last commit's message; null until loaded. */
  lastMessage: string | null
  /** Remote branches that already contain it. Amending is refused when this is not empty. */
  publishedTo: readonly string[]
  isMerge: boolean
}

export interface GitCommitBoxProps {
  stagedCount: number
  merging?: boolean
  conflictCount: number
  message: string
  onMessageChange(value: string): void
  /** The write running now, or null. While one runs, nothing else can be started. */
  busy: 'stage' | 'unstage' | 'commit' | 'fetch' | 'pull' | 'push' | 'branch' | 'discard' | 'worktree' | null
  /** What the running write (a commit hook, usually) has printed so far. */
  progress: string
  canDraft: boolean
  draftTitle: string
  onDraft(): void
  onCommit(): void
  onCancel(): void
  selected?: {
    paths: readonly string[]
    confirming: boolean
    onRequest(): void
    onConfirm(): void
    onCancel(): void
  } | undefined
  /** Set when a commit would run repository hooks the person has not approved yet. */
  hooks: readonly string[] | null
  onApproveHooks(): void
  onDismissHooks(): void
  /** Null when the repository has no commit to amend. */
  amend: AmendState | null
  onToggleAmend(on: boolean): void
  /** Set while something outside the panel (Copilot resolving a pull) is writing to the repository: Commit waits, and says why. */
  lockedReason?: string | null
}

/** Why Commit is unavailable, or null when it is available. */
export function commitBlocker(stagedCount: number, conflictCount: number, message: string, amend?: AmendState | null, merging = false): string | null {
  if (conflictCount > 0) return 'Resolve the conflicts and stage the result first.'
  if (amend?.on) {
    if (amend.loading || amend.lastMessage === null) return 'Loading the last commit…'
    if (amend.isMerge) return 'The last commit is a merge. Amend it from a terminal.'
    if (amend.publishedTo.length > 0) return `The last commit is already on ${amend.publishedTo.slice(0, 3).join(', ')}. Amending it would need a force push, which the panel never does.`
    if (message.trim() === '') return 'Write a commit message.'
    if (stagedCount === 0 && message.trim() === amend.lastMessage.trim()) return 'Stage files, or change the message.'
    return null
  }
  if (!merging && stagedCount === 0) return 'Stage the files you want to commit.'
  if (message.trim() === '') return 'Write a commit message.'
  return null
}

/** The message box and Commit button, with the hook approval and live progress a commit can need. */
export function GitCommitBox(props: GitCommitBoxProps): JSX.Element {
  const { stagedCount, conflictCount, message, busy, hooks, merging } = props
  const amend = merging ? null : props.amend
  const amending = amend?.on === true
  const blocker = props.lockedReason ?? commitBlocker(stagedCount, conflictCount, message, amend, merging)
  const canCommit = blocker === null && busy === null && hooks === null
  const writing = busy === 'commit'
  const selected = merging ? undefined : props.selected
  return (
    <section className="git-commit" aria-label="Commit">
      {amend && (
        <label className="git-amend-toggle">
          <input type="checkbox" checked={amend.on} disabled={busy !== null || hooks !== null || Boolean(props.lockedReason)} onChange={event => props.onToggleAmend(event.target.checked)} />
          Amend the last commit
        </label>
      )}
      <textarea aria-label={amending ? 'Message for the amended commit' : 'Commit message'} placeholder="Commit message (Ctrl+Enter to commit)" rows={3} maxLength={100_000} value={message}
        disabled={busy !== null} onChange={event => props.onMessageChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (canCommit) props.onCommit() }
        }} />

      {hooks && (
        <div className="git-hooks" role="alertdialog" aria-label="Approve repository hooks">
          <p><strong>This repository has hooks that {amending ? 'an amend' : 'a commit'} would run:</strong> {hooks.map(name => formatReviewText(name)).join(', ')}.</p>
          <p>Hooks run with your permissions. Allow only hooks you recognise. Changes to hook files or Git hook settings require approval again. For configured hooks, approval covers the command text. Git can run an updated external program without asking again.</p>
          <div className="git-hooks-actions">
            <button type="button" className="primary-button" onClick={props.onApproveHooks}>{amending ? 'Allow these hooks and amend' : 'Allow these hooks and commit'}</button>
            <button type="button" onClick={props.onDismissHooks}>{amending ? 'Don\u2019t amend' : 'Don\u2019t commit'}</button>
          </div>
        </div>
      )}

      {selected?.confirming && (
        <div className="git-selected-confirm" role="alertdialog" aria-label="Commit selected staged files">
          <p>Commit the staged versions of these files using the message above?</p>
          <ul>{selected.paths.map(path => <li key={path}>{formatReviewText(path)}</li>)}</ul>
          <div className="git-hooks-actions">
            <button type="button" className="primary-button" disabled={!canCommit || amending} onClick={selected.onConfirm}>Commit selected</button>
            <button type="button" onClick={selected.onCancel}>Cancel</button>
          </div>
        </div>
      )}
      <div className="git-commit-row">
        <button type="button" disabled={!props.canDraft || busy !== null} onClick={props.onDraft} title={props.draftTitle}>Draft with Copilot</button>
        {writing && <button type="button" onClick={props.onCancel} title="Stop what Git is doing now">Cancel</button>}
        {selected && !selected.confirming && <button type="button" disabled={!canCommit || amending} onClick={selected.onRequest}>Commit selected staged files…</button>}
        <button type="button" className="primary-button git-commit-button" disabled={!canCommit} onClick={props.onCommit}>
          {writing ? (amending ? 'Amending…' : 'Committing…') : merging ? 'Finish merge'
            : amending ? `Amend commit${stagedCount > 0 ? ` (+${stagedCount} file${stagedCount === 1 ? '' : 's'})` : ''}` : `Commit ${stagedCount} file${stagedCount === 1 ? '' : 's'}`}
        </button>
      </div>
      {blocker && busy === null && hooks === null && <p className="git-note">{blocker}</p>}
      {writing && <GitOutput text={props.progress} live />}
    </section>
  )
}
