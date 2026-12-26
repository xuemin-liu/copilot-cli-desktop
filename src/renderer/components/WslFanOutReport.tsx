import { useState } from 'react'
import type { FanOutResult, WslFanOutPaste } from '../../main/types.js'

export interface WslFanOutReportData {
  runId: string
  distro: string
  prompt: string
  result: FanOutResult
  pastes: Record<string, WslFanOutPaste | 'timeout'>
}

const pasteLabel = {
  waiting: 'Waiting for an empty prompt',
  pasted: 'Task pasted',
  elsewhere: 'Separate window · paste manually',
  gone: 'Session closed or stopped',
  skipped: 'Paste skipped · check the prompt',
  timeout: 'Prompt timed out · check folder trust',
}

export async function prefillWslAttempt(runId: string, tabId: string, prompt: string): Promise<WslFanOutPaste | 'timeout'> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const outcome = await window.copilotDesktop.pasteWslFanOut(runId, tabId, prompt).catch(() => 'skipped' as const)
    if (outcome !== 'waiting') return outcome
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return 'timeout'
}

export function WslFanOutReport({ data }: { data: WslFanOutReportData }) {
  const [copy, setCopy] = useState('')
  const { result, prompt, pastes, distro } = data
  if (!result.wsl) return null
  const { attempts, head } = result.wsl
  return <details className="wsl-fan-out-report" open>
    <summary><strong>{distro} · Started {result.tabIds.length} of {result.requested} sessions from <code title={head}>{head.slice(0, 12)}</code></strong></summary>
    {result.stopped && <p>{result.stopped}</p>}
    <ol>{attempts.map(attempt => <li key={attempt.branch}>
      <b>{attempt.branch}</b> · {attempt.tabId ? pasteLabel[pastes[attempt.tabId] ?? 'waiting']
        : attempt.status === 'created' ? 'Created without a running session'
        : attempt.status === 'uncertain' ? 'Creation uncertain' : 'Not created by this run'}
      <div><code>{attempt.path}</code></div>
      {attempt.detail && <div>{attempt.detail}</div>}
    </li>)}</ol>
    {result.tabIds.length > 0 && <p>Review any folder trust prompts. Press Enter in each session to send. Use the Git panel to compare tabs.</p>}
    <button type="button" onClick={() => void window.copilotDesktop.copyText(prompt)
      .then(() => setCopy('Copied'), () => setCopy('Copy failed'))}>Copy task</button> {copy}
  </details>
}
