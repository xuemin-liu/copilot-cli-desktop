import { useCallback, useContext, useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { TurnFiles, TurnSummary } from '../../main/checkpoint-store.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'
import { GitDiffView } from './GitDiffView.js'

type ChangedFile = TurnFiles['files'][number]
/** `reload` changes when the person asks for the list again: open details and patches are read again too. */
interface TurnProps { profileId: string; repoId: string; turn: TurnSummary; reload: number }

const turnKey = (turn: TurnSummary): string => `${turn.sessionId}\n${turn.n}`

function TurnPatch({ profileId, repoId, turn, file, reload }: TurnProps & { file: ChangedFile }): JSX.Element {
  const { readSucceeded, reportError } = useContext(GitRequestContext)
  const [patch, setPatch] = useState<{ text: string; truncated: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stale = false
    // An error from an earlier try must not outlive the answer that follows it.
    setError(null)
    if (!file.binary && !file.leftOut) window.copilotDesktop.gitTurnDiff(profileId, repoId, turn.sessionId, turn.n, file.path)
      .then(value => { if (!stale && readSucceeded()) { setPatch(value); setError(null) } })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [profileId, repoId, turn.sessionId, turn.n, file, reload, readSucceeded, reportError])
  if (file.leftOut) return <p role="status" className="git-turn-observed">This file was left out of the snapshot at the start or at the end of the turn (a link, or over 25 MB at that moment), so whether it changed is not known.</p>
  if (error) return <p role="alert" className="git-message git-message-error">{error}</p>
  if (!patch && !file.binary) return <p role="status">Loading diff…</p>
  return <GitDiffView diff={{ entryId: `${turnKey(turn)}\n${file.path}`, path: file.path, kind: file.binary ? 'binary' : patch?.text ? 'text' : 'empty',
    text: patch?.text ?? '', truncated: patch?.truncated ?? false, added: file.added, deleted: file.deleted }} />
}

function TurnDetails({ profileId, repoId, turn, reload }: TurnProps): JSX.Element {
  const { readSucceeded, reportError } = useContext(GitRequestContext)
  const [details, setDetails] = useState<TurnFiles | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [path, setPath] = useState<string | null>(null)
  useEffect(() => {
    let stale = false
    setError(null)
    if (turn.diffable && !turn.unchanged) window.copilotDesktop.gitTurnFiles(profileId, repoId, turn.sessionId, turn.n)
      .then(value => { if (!stale && readSucceeded()) { setDetails(value); setError(null) } })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [profileId, repoId, turn.sessionId, turn.n, turn.diffable, turn.unchanged, reload, readSucceeded, reportError])
  return <section className="git-commit-details" aria-label="Turn details">
    {turn.state === 'open' && <p role="status">This turn is still running. Its changes can be shown when it ends.</p>}
    {turn.state === 'incomplete' && <p role="status">No comparison available: {turn.note ?? 'this turn has no snapshot of its end'}.</p>}
    {turn.unchanged && <p>{turn.notCaptured ? 'No changes found in the files compared.' : 'No files changed during this turn.'}</p>}
    {turn.diffable && !turn.unchanged && <p className="git-turn-observed">Changes observed during this turn. They can include edits you or another session made at the same time.</p>}
    {error && <p role="alert" className="git-message git-message-error">{error}</p>}
    {turn.diffable && !turn.unchanged && !error && !details && <p role="status">Loading changes…</p>}
    {details && details.files.length === 0 && !details.truncated && <p>No files changed during this turn.</p>}
    {details && details.files.map(file => <div key={file.path}>
      <button type="button" className="git-commit-file" aria-expanded={path === file.path}
        onClick={() => setPath(path === file.path ? null : file.path)}>{file.path}{file.leftOut ? ' (not compared)' : ''}</button>
      {path === file.path && <TurnPatch profileId={profileId} repoId={repoId} turn={turn} file={file} reload={reload} />}
    </div>)}
    {details?.truncated && <p role="status">The changed file list was cut short.</p>}
    {details?.uncertain && <p role="status">Some paths were left out of this turn’s snapshots and the record of them is incomplete: a file shown here as added or deleted may have been left out instead.</p>}
    {turn.notCaptured > 0 && <p role="status" title={turn.notCapturedSample.join('\n')}>
      {turn.notCaptured === 1 ? '1 path was' : `${turn.notCaptured} paths were`} left out of the snapshot (links, files over 25 MB, submodules or embedded repositories).
    </p>}
  </section>
}

const stateLabel = (turn: TurnSummary): string => turn.state === 'open' ? 'Running' : turn.state === 'incomplete' ? 'No snapshot' : turn.unchanged ? (turn.notCaptured ? 'Partial comparison' : 'No changes') : ''

/**
 * The turns of the sessions that worked in this repository, newest first, each with the changes observed between its
 * start and its end. The parent remounts it when the repository changes; `refreshKey` reloads the list.
 */
export function GitTurns({ profileId, repoId, refreshKey, live }: { profileId: string; repoId: string; refreshKey: unknown; live?: boolean | undefined }): JSX.Element {
  const { reportError, readSucceeded } = useContext(GitRequestContext)
  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<{ available: boolean; warning?: string; turns: TurnSummary[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => setReload(value => value + 1), [])

  useEffect(() => {
    let stale = false
    // Linux snapshots finish independently of the Git status scan, even for a held or unchanged repository.
    let timer: ReturnType<typeof setTimeout>
    const read = () => window.copilotDesktop.gitTurns(profileId, repoId)
      .then(value => { if (!stale && readSucceeded()) { setView(value); setError(null) } })
      .catch((cause: unknown) => {
        if (stale) return
        setView(null)
        if (!reportError(cause)) setError(errorMessage(cause))
      })
      .finally(() => { if (live && !stale) timer = setTimeout(read, 3000) })
    void read()
    return () => { stale = true; clearTimeout(timer) }
  }, [profileId, repoId, refreshKey, reload, reportError, readSucceeded, live])

  return (
    <div className="git-turns">
      {error && <p className="git-message git-message-error" role="alert">{error}</p>}
      {!error && !view && <p className="git-message" role="status">Loading turns…</p>}
      {view && !view.available && <p className="git-message" role="status">Turn checkpoints are not available here. Check that Git is installed and Turn checkpoints is on in Settings. Repositories above the project folder are excluded.</p>}
      {view?.warning && <p className="git-message" role="status">{view.warning}</p>}
      {view?.available && !view.warning && view.turns.length === 0 && <p className="git-message" role="status">No turns yet. Captured Copilot prompts and their file changes appear here.</p>}
      {live && view?.available && <p className="git-message">After <code>/new</code> or <code>/resume</code> in the CLI, open the conversation from New tab → Sessions to capture future turns.</p>}
      {view && view.turns.length > 0 && <ol className="git-log">
        {view.turns.map(turn => {
          const key = turnKey(turn)
          const state = stateLabel(turn)
          return <li key={key}>
            <button type="button" className="git-log-subject" aria-expanded={selected === key} title={turn.label}
              onClick={() => setSelected(selected === key ? null : key)}>{turn.label || '(no prompt text)'}</button>
            <span className="git-log-meta">{new Date(turn.startedAt).toLocaleString()}{state ? ` · ${state}` : ''}</span>
            {selected === key && <TurnDetails profileId={profileId} repoId={repoId} turn={turn} reload={reload} />}
          </li>
        })}
      </ol>}
      {view && <button type="button" onClick={refresh}>Refresh</button>}
    </div>
  )
}
