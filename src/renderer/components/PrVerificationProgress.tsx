import { useEffect, useState, type JSX } from 'react'
import { PR_VERIFICATION_LABELS } from '../../main/pr-verification.js'
import type { TempReviewerGroupView } from '../../main/types.js'

function elapsed(start: number, end: number): string {
  const seconds = Math.max(0, Math.floor((end - start) / 1000))
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

/** The clock runs only while the details of a live review are open. */
export function PrVerificationProgress({ group }: { group: TempReviewerGroupView }): JSX.Element | null {
  const [now, setNow] = useState(Date.now)
  const running = group.stage !== 'ended' && group.seats.some(seat => seat.verification && seat.verification.endedAt === undefined)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])

  if (!group.verificationMode) return null
  return <section className="pr-verification" aria-label="Reviewer verification progress">
    <div className="meeting-strip-row">
      <strong>{PR_VERIFICATION_LABELS[group.verificationMode]} Review</strong>
      <span className="meeting-bar-quiet">Reviewer reports · Base {group.base.slice(0, 7)} · PR {group.head.slice(0, 7)}</span>
    </div>
    {group.seats.map(({ id, label, verdict, verification }) => {
      const pending = group.stage !== 'ended' && (verdict === 'starting' || verdict === 'reviewing')
      const report = verification?.report
      const tests = report?.tests ?? []
      return <div key={id} className="pr-verification-seat">
        <div className="meeting-strip-row">
          <strong>{label}</strong>
          {verification && <span className="meeting-bar-quiet">
            {elapsed(verification.startedAt, verification.endedAt ?? now)} elapsed · {report?.tokens === undefined ? 'Tokens unavailable' : report.tokens.toLocaleString() + ' tokens'}
          </span>}
        </div>
        {verification?.warning && <span className="meeting-strip-error">{verification.warning}</span>}
        {report ? <>
          <dl>
            <div><dt>Identified</dt><dd>{report.identified}</dd></div>
            <div><dt>Verifying</dt><dd>{report.verifying}</dd></div>
            <div><dt>Confirmed</dt><dd>{report.confirmed}</dd></div>
            <div><dt>Disproved</dt><dd>{report.disproved}</dd></div>
            <div><dt>Inconclusive</dt><dd>{report.inconclusive}</dd></div>
          </dl>
          {tests.length ? <details>
            <summary>{tests.filter(test => test.result === 'passed').length} passed · {tests.filter(test => test.result === 'failed').length} failed · {tests.filter(test => test.result === 'blocked').length} blocked</summary>
            <ul>{tests.map(({ name, result, revision }, index) => (
              <li key={index}><span>{revision === 'head' ? 'PR' : 'Base'}</span><span>{name}</span><strong className={'pr-test-' + result}>{result}</strong></li>
            ))}</ul>
          </details> : <span className="meeting-bar-quiet">No tests reported</span>}
        </> : <span className="meeting-bar-quiet">{pending ? 'Waiting for a report' : 'No verification report'}</span>}
      </div>
    })}
  </section>
}
