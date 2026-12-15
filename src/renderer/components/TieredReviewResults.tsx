import { useEffect, useState, type JSX } from 'react'
import { sessionCliLabel } from '../../main/session-cli.js'
import { REVIEW_TIER_LABEL } from '../../main/tiered-review-settings.js'
import type { ReviewFindingGroup, ReviewSeat, TieredReviewView } from '../../main/tiered-review.js'

function reviewerName(seat: ReviewSeat): string {
  return `${sessionCliLabel(seat.cli)} · ${seat.model || 'model unassigned'}`
}

function Seat({ seat, label }: { seat: ReviewSeat; label: string }): JSX.Element {
  return <li>
    <strong>{label}</strong> {reviewerName(seat)}
    <p>{seat.state}{seat.detail ? ` · ${seat.detail}` : ''}</p>
    {seat.discardedFindings && <p>Skipped {seat.discardedFindings} invalid or excess findings.</p>}
    {seat.usage && <p>{[
      seat.usage.inputTokens === undefined ? null : `${seat.usage.inputTokens.toLocaleString()} input tokens`,
      seat.usage.outputTokens === undefined ? null : `${seat.usage.outputTokens.toLocaleString()} output tokens`,
      seat.usage.costUsd === undefined ? null : `$${seat.usage.costUsd.toFixed(4)} USD`,
    ].filter(Boolean).join(' · ')}</p>}
  </li>
}

function Findings({ groups, run }: { groups: readonly ReviewFindingGroup[]; run: TieredReviewView }): JSX.Element {
  return <ol>{groups.map(({ id, finding, sources, quorum, decision }) =>
    <li key={id}>
      <strong>{finding.severity} · {finding.path}:{finding.line} ({finding.side})</strong>
      <p>{finding.description}</p>
      <p>{finding.evidence}</p>
      <p>{sources.length} reviewer{sources.length === 1 ? '' : 's'}{run.tier === 'lite' && (quorum ? ' · quorum met' : ' · below quorum')}</p>
      {run.checker && <p>Checker · {decision?.verdict ?? 'unverified'}{decision && ` · ${decision.reason}`}</p>}
      {decision?.quote && <blockquote>{decision.quote} <cite>{decision.path}</cite></blockquote>}
      <details><summary>Reviewer evidence</summary><ul>{sources.map(source => {
        const seat = run.reviewers.find(seat => seat.id === source.seat)
        return <li key={source.seat}>{seat ? reviewerName(seat) : source.seat}
          <p>{source.finding.description}</p><p>{source.finding.evidence}</p>
        </li>
      })}</ul></details>
    </li>)}</ol>
}

function Run({ run }: { run: TieredReviewView }): JSX.Element {
  const [now, setNow] = useState(Date.now)
  const [error, setError] = useState('')
  const active = run.endedAt === undefined
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  const completed = run.reviewers.filter(seat => seat.state === 'succeeded').length
  const secondary = (group: ReviewFindingGroup): boolean => group.decision?.verdict === 'rejected' ||
    (run.tier === 'lite' && completed >= run.quorum && !group.quorum && !['critical', 'high'].includes(group.finding.severity))
  const primary = run.findings.filter(group => !secondary(group))
  const filtered = run.findings.filter(secondary)
  return <details className="workflow-review-run" open={active || undefined}>
    <summary>{REVIEW_TIER_LABEL[run.tier]} review{run.revision ? ` · PR #${run.revision.number}` : ''} · {run.phase}{run.degraded ? ' · degraded' : ''}</summary>
    <p>{completed}/{run.reviewers.length} reviewers succeeded · {Math.max(0, Math.floor(((run.endedAt ?? now) - run.startedAt) / 1000))} s
      {run.tier === 'lite' ? ` · quorum ${run.quorum}` : ''}</p>
    {run.revision && <p title={`Head ${run.revision.head}, base ${run.revision.base}`}>
      {run.revision.head.slice(0, 8)} against {run.revision.base.slice(0, 8)}
      {run.freshness && ` · ${run.freshness === 'current' ? 'current when checked' : run.freshness}`}
    </p>}
    {run.detail && <p role="status">{run.detail}</p>}
    {active && <button type="button" onClick={() => {
      void window.copilotDesktop.cancelTieredReview(run.id).catch(() => setError('The review could not be cancelled'))
    }}>Cancel review</button>}
    {error && <p role="alert">{error}</p>}
    <details><summary>Reviewer progress and usage</summary><ul>
      {run.reviewers.map((seat, index) => <Seat key={seat.id} seat={seat} label={`Reviewer ${index + 1}`} />)}
      {run.checker && <Seat seat={run.checker} label="Checker" />}
    </ul></details>
    {run.phase === 'complete' && !run.findings.length && <p>{completed ? 'No findings reported.' : 'No usable review results.'}</p>}
    {primary.length > 0 && <Findings groups={primary} run={run} />}
    {filtered.length > 0 && <details>
      <summary>{run.tier === 'lite' ? 'Below quorum' : 'Rejected by checker'} ({filtered.length})</summary>
      <Findings groups={filtered} run={run} />
    </details>}
  </details>
}

export function TieredReviewResults({ runs }: { runs: readonly TieredReviewView[] }): JSX.Element {
  return <>{runs.map(run => <Run key={run.id} run={run} />)}</>
}
