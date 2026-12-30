import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { PreviewReview } from './ManualReview.js'
import { terminalPullInput, type TerminalPullDiscovery, type TerminalPullPage, type TerminalPullPreview as PullResult,
  type TerminalPullSummary } from '../../main/terminal-pr-preview-types.js'

export interface PullPreviewView {
  links: string[]
  discovery: TerminalPullDiscovery | null
  paging: boolean
  pageError: 'signed-out' | 'unavailable' | null
  detail: { url: string; result: PullResult | null } | null
}

export function updatePullList(view: PullPreviewView, result: TerminalPullDiscovery): PullPreviewView {
  const previous = view.discovery
  if (previous?.kind === 'ready' && view.paging) {
    if (result.kind === 'signed-out' || result.kind === 'unavailable') return { ...view, paging: false, pageError: result.kind }
    if (result.kind === 'ready') {
      const pulls = new Map(previous.pulls.map(pull => [pull.number, pull]))
      for (const pull of result.pulls) pulls.set(pull.number, pull)
      result = { ...result, pulls: [...pulls.values()] }
    }
  }
  return { ...view, discovery: result, paging: false, pageError: null }
}

interface Props {
  view: PullPreviewView
  workspaceId: string | undefined
  wslDistro: string | undefined
  onSelect: (url: string) => void
  onMore: (page: TerminalPullPage) => void
  onBack: () => void
  onClose: () => void
  changeFocus: (action: () => void) => void
}

function reviewAction(result: PullResult | null, url: string, workspaceId: string | undefined, wslDistro: string | undefined) {
  if (result?.kind !== 'ready' || (result.state !== 'open' && result.state !== 'draft')) return null
  switch (result.review) {
    case 'own':
      return <PreviewReview key={JSON.stringify([workspaceId, url])} url={url} workspaceId={workspaceId} wslDistro={wslDistro} />
    case 'fork': return <p>AI review is unavailable for PRs from forks.</p>
    case 'other-author': return <p>AI review is available for PRs you authored.</p>
    case 'outside-workspace': return <p>To request an AI review, open this PR in a session for its repository.</p>
    default: return <p>Could not verify eligibility for AI review.</p>
  }
}

export function TerminalPullPreview({ view, workspaceId, wslDistro, onSelect, onMore, onBack, onClose, changeFocus }: Props): JSX.Element {
  const titleId = useId()
  const inputId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const [filter, setFilter] = useState('')
  const { discovery, detail } = view
  const showingDetail = detail !== null
  useEffect(() => {
    const node = dialog.current!
    changeFocus(() => node.showModal())
    return () => changeFocus(() => node.close())
  }, [])
  useEffect(() => {
    changeFocus(() => (showingDetail ? close : input).current?.focus())
  }, [showingDetail])

  const workspace = discovery?.workspace
  const repository = workspace?.repository ?? null
  const signIn = wslDistro ? `Run gh auth login in ${wslDistro} to view PRs.` : 'Sign in to GitHub CLI to view PR details.'
  const target = terminalPullInput(filter, repository)
  const search = filter.trim().toLowerCase()
  const number = /^#?\d+$/.test(search) ? search.replace('#', '') : null
  const invalid = !target && ((number !== null && discovery !== null) || /^https?:/.test(search))
  const pulls = discovery?.kind === 'ready' ? discovery.pulls : []
  const next = discovery?.kind === 'ready' ? discovery.next : null
  const matches = pulls.filter(pull => pull.matchesBranch)
  const unique = !next?.branchAfter && matches.length === 1
  const visible = (pull: TerminalPullSummary) => !search || pull.title.toLowerCase().includes(search)
    || (number !== null && String(pull.number).includes(number))
  const branchPulls = matches.filter(visible)
  const openPulls = pulls.filter(pull => !pull.matchesBranch && visible(pull))
  const listStatus = () => {
    if (!discovery) return 'Looking for open PRs…'
    if (discovery.kind === 'unknown') return 'Workspace repository unknown. Enter a full GitHub PR URL.'
    if (discovery.kind === 'cancelled') return 'Lookup cancelled. Reopen the picker to refresh.'
    if (discovery.kind === 'signed-out' || view.pageError === 'signed-out') return signIn
    if (discovery.kind !== 'ready' || view.pageError) return 'Could not load open PRs.'
    if (view.paging) return 'Loading more PRs…'
    if (!openPulls.length && !branchPulls.length) {
      if (next) return 'No matches in loaded PRs. More PRs are available.'
      return search ? 'No matching open PRs.' : 'No open PRs.'
    }
    if (next) return 'Filtering loaded PRs. More PRs are available.'
    if (workspace?.branch && !matches.length) return 'No open PR for this branch.'
    return null
  }
  const pullUrl = (pull: TerminalPullSummary) => `https://github.com/${repository}/pull/${pull.number}`
  const listed = new Set(pulls.map(pull => pullUrl(pull).toLowerCase()))
  const shortcuts = view.links.filter(url => {
    const key = url.toLowerCase()
    if (listed.has(key)) return false
    listed.add(key)
    return true
  })
  const row = (pull: TerminalPullSummary) => {
    return <button type="button" key={pull.number} onClick={() => onSelect(pullUrl(pull))}
      className={pull.matchesBranch && unique ? 'terminal-pull-match' : undefined}>
      <span><strong>#{pull.number}</strong> <bdi>{pull.title}</bdi></span>
      <small>into <bdi>{pull.base}</bdi></small>
    </button>
  }
  const moveFocus = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' || event.nativeEvent.isComposing) return
    const buttons = Array.from(dialog.current!.querySelectorAll<HTMLButtonElement>('.terminal-pull-options button'))
    const active = document.activeElement
    const index = buttons.findIndex(button => button === active)
    if (active !== input.current && index === -1) return
    event.preventDefault()
    const nextIndex = event.key === 'ArrowDown' ? index + 1 : index === -1 ? buttons.length - 1 : index - 1
    const destination = buttons[nextIndex] ?? input.current
    destination?.focus()
  }
  return createPortal(<dialog ref={dialog} className="input-dialog terminal-pull-dialog" aria-labelledby={titleId}
    onKeyDown={moveFocus} onCancel={event => { event.preventDefault(); onClose() }}>
    <h2 id={titleId}>Preview GitHub PR</h2>
    {!detail ? <>
      <form onSubmit={event => { event.preventDefault(); if (target) onSelect(target.url) }}>
        <label htmlFor={inputId}>PR number, title or GitHub PR URL</label>
        <div className="terminal-pull-search">
          <input id={inputId} ref={input} value={filter} onChange={event => setFilter(event.target.value)}
            autoComplete="off" spellCheck={false} placeholder="Filter open PRs or enter a number or URL" />
          <button type="submit" disabled={!target}>Preview</button>
        </div>
        {invalid && <p className="input-dialog-error" role="alert">{number && !repository
          ? 'A PR number needs a known repository. Enter a full GitHub PR URL.'
          : 'Use a positive PR number or https://github.com/owner/repo/pull/123.'}</p>}
      </form>
      <div className="terminal-pull-status" role="status">
        {workspace && <div><strong>{workspace.repository}</strong> · {workspace.branch ? <bdi>{workspace.branch}</bdi> : 'No current branch'}</div>}
        {listStatus()}
      </div>
      <div className="terminal-pull-options">
        {branchPulls.length > 0 && <section><h3>Current branch</h3>{branchPulls.map(row)}</section>}
        {shortcuts.length > 0 && <section className="terminal-pull-targets" aria-label="Visible GitHub PR links">
          <h3>Visible in terminal</h3>
          {shortcuts.map(url => <button key={url} type="button" onClick={() => onSelect(url)}>{url}</button>)}
        </section>}
        {openPulls.length > 0 && <section><h3>Open pull requests</h3>{openPulls.map(row)}</section>}
      </div>
    </> : <>
      <p className="terminal-pull-url">{detail.url}</p>
      {detail.result === null ? <p role="status">Loading PR details…</p> : detail.result.kind === 'ready' ? <>
        <h3>{detail.result.title}</h3>
        <dl className="terminal-pull-details">
          <dt>State</dt><dd>{detail.result.state}</dd>
          <dt>Current PR head</dt><dd><code>{detail.result.head}</code></dd>
          <dt>Checks</dt><dd>{detail.result.checks === 'unknown' ? 'Unknown' : detail.result.checks}</dd>
        </dl>
      </> : <p role="status">{detail.result.kind === 'signed-out' ? signIn : detail.result.kind === 'cancelled' ? 'Preview cancelled.' : 'PR details unavailable.'}</p>}
      <div className="terminal-pull-actions">
        <button type="button" className="terminal-pull-github" onClick={() => { void window.copilotDesktop.openExternalUrl(detail.url).catch(() => undefined) }}>Open on GitHub</button>
        {reviewAction(detail.result, detail.url, workspaceId, wslDistro)}
      </div>
    </>}
    <div className="input-dialog-actions">
      {detail ? <button type="button" onClick={onBack}>Back to PRs</button>
        : next && <button type="button" disabled={view.paging} onClick={() => onMore(next)}>Load more</button>}
      <button type="button" ref={close} onClick={onClose}>Close</button>
    </div>
  </dialog>, document.body)
}
