import { createContext, useContext, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import type { DesktopState, WorkspaceProfile } from '../../main/types.js'
import { REVIEW_TIER_LABEL, type ReviewTier } from '../../main/tiered-review-settings.js'
import { errorMessage } from '../errors.js'

type ReviewSettings = Pick<DesktopState, 'profiles' | 'tieredReviewDefault'>
interface Launches {
  settings: ReviewSettings
  pending: ReadonlySet<string>
  run: (key: string, launch: () => Promise<void>) => void
}

const Reviews = createContext<Launches | null>(null)

/** A native review can activate a new tab and dismiss the picker before enrollment finishes. */
export function ManualReviewProvider({ desktop, onError, children }: {
  desktop: ReviewSettings; onError: (message: string) => void; children: ReactNode
}): JSX.Element {
  const active = useRef(new Set<string>())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const run = (key: string, launch: () => Promise<void>) => {
    if (active.current.has(key)) return
    active.current.add(key)
    setPending(new Set(active.current))
    void launch().catch(error => onError(errorMessage(error))).finally(() => {
      active.current.delete(key)
      setPending(new Set(active.current))
    })
  }
  return <Reviews.Provider value={{ settings: desktop, pending, run }}>
    {children}
  </Reviews.Provider>
}

const launchKey = (id: string | undefined, url: string) => JSON.stringify([id, url.toLowerCase()])

/** Tasks supplies editable fields. Preview supplies a fixed URL and session workspace. */
export function ManualReviewForm({ workspace, url, tier, onStarted, children, autoFocus = false }: {
  workspace: WorkspaceProfile | undefined; url: string; tier: ReviewTier; onStarted: () => void; children: ReactNode; autoFocus?: boolean
}): JSX.Element {
  const reviews = useContext(Reviews)
  const key = launchKey(workspace?.id, url)
  const pending = reviews?.pending.has(key)
  const [consent, setConsent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A result for an earlier form belongs in the window, never under a different PR.
  const revision = useRef(0)
  useLayoutEffect(() => {
    setConsent(false)
    setError(null)
    return () => { revision.current++ }
  }, [workspace?.id, workspace?.wsl?.name, url, tier])
  const launch = async () => {
    const submitted = revision.current
    setConsent(false)
    setError(null)
    try {
      await window.copilotDesktop.startPrReview(url, true, workspace?.id, tier)
      if (revision.current === submitted) onStarted()
    } catch (reason) {
      if (revision.current !== submitted) throw new Error(`Could not start the review for ${url}. ${errorMessage(reason)}`)
      setError(errorMessage(reason))
    }
  }
  return <form onSubmit={event => {
    event.preventDefault()
    if (consent && !pending) reviews?.run(key, launch)
  }}>
    {children}
    {tier === 'existing'
      ? workspace?.wsl
        ? <p>Linux reviewers read isolated copies in {workspace.wsl.name} and post comments through Linux gh. They review updates and marked replies.</p>
        : <p>Copilot runs the review in its sandbox. Desktop posts reviews on GitHub and reviews again when the author replies or pushes.</p>
      : <p>{REVIEW_TIER_LABEL[tier]} review runs once. Assigned providers receive the diff and relevant source code for verification. See Tasks in the main window for results.</p>}
    <label className="workflow-review-consent">
      <input type="checkbox" autoFocus={autoFocus} disabled={pending} checked={consent} onChange={event => setConsent(event.target.checked)} />
      <span>{tier === 'existing' ? workspace?.wsl ? 'Allow Linux reviewers to analyze this PR and publish comments on updates'
        : 'Allow the reviewer to run the PR’s code in Copilot’s sandbox with network access' : 'Allow the assigned providers to analyze this PR'}</span>
    </label>
    <button disabled={pending || !consent || !reviews} type="submit">
      {pending ? 'Requesting review…' : tier === 'existing' ? 'Start the review loop' : `Start ${REVIEW_TIER_LABEL[tier]} review`}
    </button>
    {error && <p className="input-dialog-error" role="alert">{error}</p>}
  </form>
}

export function PreviewReview({ url, workspaceId, wslDistro }: {
  url: string; workspaceId: string | undefined; wslDistro: string | undefined
}): JSX.Element | null {
  const reviews = useContext(Reviews)
  const [expanded, setExpanded] = useState(false)
  const [requested, setRequested] = useState(false)
  if (!reviews) return null
  const workspace = reviews.settings.profiles.find(profile => profile.id === workspaceId && !profile.general)
  if (!workspace || workspace.wsl?.name !== wslDistro) return <p>Open this PR in its project workspace to request a review.</p>
  const tier = workspace.tieredReview?.tier ?? reviews.settings.tieredReviewDefault?.tier ?? 'existing'
  if (requested) return <p role="status">Review requested. Check Tasks in the main window for progress or errors.</p>
  const pending = reviews.pending.has(launchKey(workspace.id, url))
  if (!expanded) return <button type="button" className="primary-button terminal-pull-review" disabled={pending}
    onClick={() => setExpanded(true)}>{pending ? 'Requesting review…' : 'Start AI Review'}</button>
  return <div className="workflow-review-start">
    <ManualReviewForm autoFocus workspace={workspace} url={url} tier={tier} onStarted={() => setRequested(true)}>
      <strong>AI review in <bdi>{workspace.name}</bdi></strong>
    </ManualReviewForm>
  </div>
}
