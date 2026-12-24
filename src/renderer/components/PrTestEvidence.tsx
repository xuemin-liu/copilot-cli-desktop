import { useState } from 'react'
import type { TestEvidence } from '../../main/pr-test-evidence.js'

type Open = { openUrl(url: string): void }

export function EvidenceResults({ evidence, openUrl }: Open & { evidence: TestEvidence }) {
  const { reports, checks, head } = evidence
  const sha = head.slice(0, 7)
  const associated = reports?.items.filter(item => item.associated) ?? []
  const unassociated = reports?.items.filter(item => !item.associated) ?? []
  const links = (items: typeof associated) => items.map(item => (
    <button type="button" key={item.url} className="meeting-bar-button" onClick={() => openUrl(item.url)}>{item.name}</button>
  ))
  return <div className="pr-test-evidence">
    <div>Latest checks for <code title={head}>{sha}</code></div>
    {!checks ? 'Checks unavailable' : !checks.items.length ? 'No check runs found' : checks.items.map(({ url, name, state, run, attempt }, index) => (
      <div key={index}>
        {url ? <button type="button" className="meeting-bar-button" onClick={() => openUrl(url)}>{name}</button> : name}
        {' · '}{state}{run && ` · Run ${run}`}{attempt && ` · Attempt ${attempt}`}
      </div>
    ))}
    <div>Artifacts reported for <code title={head}>{sha}</code></div>
    {!reports ? 'PR artifacts unavailable' : associated.length ? <div>{links(associated)}</div> : 'No matching PR artifacts found'}
    {unassociated.length > 0 && <div>Without a commit association {links(unassociated)}</div>}
    {(reports?.limited || checks?.limited) && <small>Only the first 100 results per source were checked.</small>}
  </div>
}

export function PrTestEvidence({ id, head, openUrl }: Open & { id: string; head: string }) {
  const [result, setResult] = useState<TestEvidence | 'loading' | 'unavailable' | null>(null)
  async function load() {
    setResult('loading')
    try {
      const evidence = await window.copilotDesktop.readTestEvidence(id, head)
      setResult(evidence?.groupId === id && evidence.head === head ? evidence : 'unavailable')
    } catch {
      setResult('unavailable')
    }
  }
  return <div>
    <button type="button" className="meeting-bar-button" disabled={result === 'loading'} onClick={() => void load()}>
      {result === 'loading' ? 'Loading test evidence…' : result ? 'Refresh test evidence' : 'Test evidence'}
    </button>
    <div aria-live="polite">
      {result === 'unavailable' && 'Test evidence unavailable'}
      {result && typeof result === 'object' && <EvidenceResults evidence={result} openUrl={openUrl} />}
    </div>
  </div>
}
