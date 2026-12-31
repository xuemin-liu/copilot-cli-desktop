import { useContext, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { formatReviewText } from '../../main/git-review-format.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'
import { formatFileSize } from '../file-viewers.js'
import type { GitOperationResult, GitWorktreePull, GitWorktreeView, WorktreeStorageReport } from '../../main/git-types.js'

export interface WorktreeSession {
  /** Canonical worktree folder the session runs in. */
  path: string
  title: string
}

export interface GitWorktreeListProps {
  storage?: { profileId: string; repoId: string }
  feedback?: ReactNode
  /** Null while loading. */
  worktrees: readonly GitWorktreeView[] | null
  error: string | null
  /** Desktop sessions that run in a worktree, so each entry can say who uses it. */
  sessions: readonly WorktreeSession[]
  /** A write is running: nothing can be removed. */
  locked?: boolean
  onRemove?(worktree: GitWorktreeView): void
  onRefresh?(): void
  onRecover?(request: string, ids: string[]): void
  onCheckGithub?(path: string): void
}

const samePath = (left: string, right: string): boolean => left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase()

function WorktreePullLink({ pull }: { pull: GitWorktreePull }): JSX.Element {
  const [failed, setFailed] = useState(false)
  const openPull = () => {
    setFailed(false)
    void window.copilotDesktop.openExternalUrl(pull.url).catch(() => setFailed(true))
  }
  return <>
    <button type="button" className="git-worktree-pr" onClick={openPull} title={pull.url}>PR #{pull.number} into {formatReviewText(pull.baseBranch)}</button>
    {failed && <span role="status"> Could not open the pull request.</span>}
  </>
}

const linuxOrigins = { desktop: 'Created by Desktop', existing: 'Existing checkout', interrupted: 'Interrupted creation', unverified: 'Unverified checkout' }

function users(worktree: GitWorktreeView, sessions: readonly WorktreeSession[]): string[] {
  if (!worktree.linux) return sessions.filter(session => samePath(session.path, worktree.path)).map(session => session.title)
  // The host includes other workspaces and saved tabs. This panel can also see new sessions since the last refresh.
  return [...new Set([...worktree.linux.sessions, ...sessions.filter(session => session.path === worktree.path).map(session => session.title)])]
}

/** What is notable about a worktree, in the order a reader needs it. */
export function worktreeFlags(worktree: GitWorktreeView, sessions: readonly WorktreeSession[]): string[] {
  const flags: string[] = []
  if (worktree.main) flags.push('main worktree')
  if (worktree.bare) flags.push('bare')
  if (worktree.detached) flags.push('detached')
  if (worktree.locked !== null) flags.push(worktree.locked === 'locked' ? 'locked' : `locked: ${worktree.locked}`)
  if (worktree.prunable !== null) flags.push(worktree.prunable === 'prunable' ? 'prunable' : `prunable: ${worktree.prunable}`)
  if (worktree.linux) flags.push(worktree.linux.distribution, linuxOrigins[worktree.linux.origin])
  const using = users(worktree, sessions)
  if (using.length > 0) flags.push(`used by ${using.join(', ')}`)
  return flags
}

/** Why a worktree cannot be removed from the panel, or null when it can be offered (the service checks again, and asks). */
export function removeBlocker(worktree: GitWorktreeView, sessions: readonly WorktreeSession[]): string | null {
  if (worktree.main) return 'The main worktree is the repository itself.'
  if (worktree.current) return 'This is the worktree shown in the panel. Choose its repository first.'
  if (worktree.bare) return 'This worktree is bare.'
  if (worktree.locked !== null) return 'It is locked.'
  if (worktree.linux) {
    if (worktree.linux.blocked) return worktree.linux.blocked
    if (worktree.linux.origin !== 'desktop' || !worktree.head || !worktree.branch || worktree.prunable !== null || worktree.detached) {
      return 'Desktop could not verify this Linux checkout.'
    }
    return users(worktree, sessions).length ? 'A session uses this checkout.' : null
  }
  if (worktree.prunable !== null) return 'Git already considers it prunable; run git worktree prune from a terminal.'
  if (worktree.eligibility?.kind === 'blocked' || worktree.eligibility?.kind === 'unverified') return worktree.eligibility.reason
  if (!worktree.eligibility) {
    if (worktree.merged === null) return 'There is no default branch to check its branch against.'
    if (!worktree.merged) return 'Its branch is not merged into the default branch.'
  }
  if (!worktree.head) return 'Its checkout tip could not be verified.'
  const using = users(worktree, sessions)
  if (using.length > 0) return `It is used by ${using.join(', ')}.`
  return null
}

function RecoveryFolder({ folder }: { folder: string }): JSX.Element {
  const [message, setMessage] = useState('')
  return <div className="git-cache-folder">
    <bdi>{formatReviewText(folder)}</bdi>
    <button type="button" onClick={() => {
      void window.copilotDesktop.copyText(folder).then(() => setMessage('Copied'), () => setMessage('Select the path to copy it manually.'))
    }}>Copy path</button>
    {message && <span role="status">{message}</span>}
  </div>
}

export function CacheRecoveryResult({ result }: { result: NonNullable<GitOperationResult['cacheRecovery']> }): JSX.Element {
  return <div className="git-storage-report">
    <p>Recoverable data · {result.bytes >= 1024 && <>{formatFileSize(result.bytes)} · </>}{result.bytes.toLocaleString()} bytes</p>
    <ul>{result.moved.map(name => <li key={name}>{formatReviewText(name)}/</li>)}</ul>
    {result.remaining.map(name => <p key={name}>{result.failed === name ? 'Not moved' : 'Not attempted'} — {formatReviewText(name)}/</p>)}
    <RecoveryFolder folder={result.folder} />
    <p>To restore, move the folders back to the checkout without overwriting new files.
      To free disk space, dispose of the recovery files yourself. Desktop keeps them even if you remove the worktree.</p>
  </div>
}

export function StorageReport({ report, locked, onRecover }: {
  report: WorktreeStorageReport; locked?: boolean; onRecover?(ids: string[]): void
}): JSX.Element {
  const [selected, setSelected] = useState<string[]>([])
  const offer = onRecover && !report.incomplete && !report.readOnlyReason && report.candidates.some(item => item.selectionId)
  const bytes = report.candidates.reduce((sum, item) => sum + (item.selectionId && selected.includes(item.selectionId) ? item.bytes : 0), 0)
  return <div className="git-storage-report">
    <p>Snapshot of top-level folders. Sizes estimate logical file data. External processes cannot be ruled out.</p>
    {report.readOnlyReason && <p>{report.readOnlyReason}</p>}
    {report.incomplete && <p role="alert">Inspection incomplete. Some folders could not be measured.</p>}
    {!!report.recoveryFolders?.length && <details>
      <summary>Previous recovery folders ({report.recoveryFolders.length})</summary>
      <p>Check restore.jsonl and the folders on disk. Move them back to restore, or dispose of them to free space.</p>
      {report.recoveryFolders.map(folder => <RecoveryFolder key={folder} folder={folder} />)}
    </details>}
    {!report.candidates.length && <p>No verified cache candidates found.</p>}
    {report.candidates.map(item => <div key={item.path}>
      <label>
        {offer && item.selectionId && <input type="checkbox" checked={selected.includes(item.selectionId)}
          disabled={locked || (selected.length >= 8 && !selected.includes(item.selectionId))}
          onChange={event => {
            const id = item.selectionId!
            setSelected(event.target.checked ? [...selected, id] : selected.filter(key => key !== id))
          }} />}
        <strong><bdi>{formatReviewText(item.path)}/</bdi> · {formatFileSize(item.bytes)}</strong>
      </label>
      <p>{item.kind === 'dependencies'
        ? 'Ignored local dependencies with an install marker. Reinstall with the project’s package manager.'
        : 'Ignored folder marked by CACHEDIR.TAG. Verify that its tool can regenerate the contents.'}</p>
      {item.hardLinkedBytes > 0 && <p>Includes {formatFileSize(item.hardLinkedBytes)} in hard-linked files, possibly shared.</p>}
      {item.skippedLinks > 0 && <p>Links skipped: {item.skippedLinks}</p>}
      {item.readOnlyReason && <p>{item.readOnlyReason}</p>}
    </div>)}
    {offer && <div>
      <p>Select up to 8 folders you can rebuild. Recovery keeps them beside the worktree until you dispose of them. No space is freed immediately.</p>
      <button type="button" disabled={locked || !selected.length} onClick={() => onRecover(selected)}>Move selected to recovery…</button>
      <span>{selected.length} selected · {formatFileSize(bytes)}</span>
    </div>}
    {!!report.excluded.length && <details>
      <summary>Excluded ({report.excluded.length})</summary>
      {report.excluded.map(item => <p key={item.path}><bdi>{formatReviewText(item.path)}</bdi> — {item.reason}</p>)}
    </details>}
  </div>
}

interface Inspection {
  path: string
  request: string
  report?: WorktreeStorageReport
  error?: string
}

/** A checkout nobody is known to use. Linux paths are compared exactly, and the host's list of users counts as well. */
export function canInspect(row: GitWorktreeView, sessions: readonly WorktreeSession[]): boolean {
  return !row.main && !row.current && !row.bare && row.locked === null && row.prunable === null && !!row.head
    && users(row, sessions).length === 0
}

const rowKey = (row: GitWorktreeView): string => JSON.stringify([row.path, row.head, row.branch])

export function GitWorktreeList({ worktrees, error, storage, feedback, sessions, locked = false, onRemove, onRefresh, onRecover, onCheckGithub }: GitWorktreeListProps): JSX.Element {
  const { reportError, readSucceeded } = useContext(GitRequestContext)
  const [inspection, setInspection] = useState<Inspection | null>(null)
  const pending = useRef<{ request: string; cancel: () => void } | null>(null)
  const clear = (): void => {
    pending.current?.cancel()
    pending.current = null
    setInspection(null)
  }
  useEffect(() => () => {
    pending.current?.cancel()
    pending.current = null
  }, [])
  useEffect(() => {
    if (inspection && (error || !storage || !worktrees?.some(row => rowKey(row) === inspection.path && canInspect(row, sessions)))) clear()
  }, [worktrees, inspection, sessions, storage, error])
  const inspect = (row: GitWorktreeView): void => {
    if (!storage || !row.head) return
    pending.current?.cancel()
    const { profileId, repoId } = storage
    const request = crypto.randomUUID()
    const current = { request, path: rowKey(row) }
    setInspection(current)
    pending.current = { request, cancel: () => {
      void window.copilotDesktop.gitWorktreeStorageCancel(profileId, repoId, request).catch(() => {})
    } }
    const finish = (result: () => Inspection | null): void => {
      if (pending.current?.request !== request) return
      const next = result()
      if (!next?.report) pending.current = null
      setInspection(next)
    }
    void window.copilotDesktop.gitWorktreeStorage(profileId, repoId, request, row.path, { branch: row.branch, headOid: row.head })
      .then(report => finish(() => readSucceeded() ? { ...current, report } : null),
        (cause: unknown) => finish(() => reportError(cause) ? null : { ...current, error: errorMessage(cause) }))
  }
  const busy = !!inspection && !inspection.report && !inspection.error
  const linked = worktrees?.some(row => !row.main)
  return (
    <section className="git-worktrees" aria-label="Worktrees">
      <h3 className="git-section-title">Worktrees{onRefresh && <button type="button" className="git-worktree-pr" disabled={locked} onClick={onRefresh}>Check again</button>}</h3>
      {feedback}
      {error && <p className="git-message git-message-error" role="alert">{error}</p>}
      {worktrees === null && !error && <p className="git-message" role="status">Loading worktrees…</p>}
      {worktrees !== null && !linked && <p className="git-note" role="status">No linked worktrees. A session started with the worktree launch option gets one.</p>}
      {worktrees !== null && linked && (
        <ul className="git-worktree-list">
          {worktrees.map(worktree => (
            <li key={worktree.path} data-wsl={worktree.linux ? true : undefined} className={worktree.current ? 'git-worktree-row git-worktree-current' : 'git-worktree-row'}>
              <span className="git-worktree-branch" title={worktree.branch ?? (worktree.detached ? 'detached HEAD' : '')}>
                {formatReviewText(worktree.branch ?? (worktree.detached ? `detached at ${worktree.head?.slice(0, 7) ?? '?'}` : '(no branch)'))}
              </span>
              {worktree.current && <span className="git-branch-badge">shown</span>}
              <span className="git-worktree-path" title={worktree.path}>{formatReviewText(worktree.path)}</span>
              {worktreeFlags(worktree, sessions).length > 0 && <span className="git-worktree-flags">{worktreeFlags(worktree, sessions).map(formatReviewText).join(' · ')}</span>}
              {worktree.linux && !worktree.main && <span className="git-worktree-eligibility">
                <bdi>{formatReviewText(worktree.linux.recovery ?? removeBlocker(worktree, sessions) ?? 'Check for changes and unique commits before removal. The branch will be kept.')}</bdi>
              </span>}
              {!worktree.main && worktree.eligibility && <span className="git-worktree-eligibility">
                {formatReviewText(worktree.eligibility.reason)}
                {'pull' in worktree.eligibility && worktree.eligibility.pull && <WorktreePullLink pull={worktree.eligibility.pull} />}
                {worktree.eligibility.kind === 'unverified' && worktree.eligibility.canCheckGithub && onCheckGithub
                  && <button type="button" className="git-worktree-pr" disabled={locked} onClick={() => onCheckGithub(worktree.path)}>Check GitHub</button>}
              </span>}
              {storage && !error && canInspect(worktree, sessions) && <div className="git-worktree-storage">
                <button type="button" disabled={locked || busy} onClick={() => inspect(worktree)}>Inspect storage</button>
                {inspection?.path === rowKey(worktree) && <>
                  <button type="button" onClick={clear}>{busy ? 'Cancel' : 'Dismiss'}</button>
                  {busy && <span role="status"> Inspecting…</span>}
                  {inspection.error && <p role="alert">{formatReviewText(inspection.error)}</p>}
                  {inspection.report && <StorageReport key={inspection.request} report={inspection.report} locked={locked}
                    {...(onRecover ? { onRecover: (ids: string[]) => {
                      // The panel write now owns this request. Changing Git tabs only dismisses
                      // unused previews, and must not cancel an already confirmed move.
                      pending.current = null
                      setInspection(null)
                      onRecover(inspection.request, ids)
                    } } : {})} />}
                </>}
              </div>}
              {onRemove && (!worktree.linux || worktree.linux.origin === 'desktop') && !worktree.main && (() => {
                const blocker = removeBlocker(worktree, sessions)
                const label = worktree.linux ? 'Preview cleanup' : 'Remove worktree'
                return <button type="button" className="git-worktree-remove" disabled={locked || !!error || blocker !== null} aria-label={`${label} ${worktree.branch ?? worktree.path}`}
                  title={blocker ?? (worktree.linux || worktree.eligibility?.kind === 'github'
                    ? 'Remove the clean worktree after confirmation. Its branch and saved session history are kept.'
                    : 'Delete this worktree\'s folder, including files Git ignores there. Its branch is kept. You will be asked to confirm, and Git refuses if it has uncommitted changes.')}
                  onClick={() => onRemove(worktree)}>{worktree.linux ? 'Preview cleanup…' : 'Remove'}</button>
              })()}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
