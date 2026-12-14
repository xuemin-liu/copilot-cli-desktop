import { useState } from 'react'
import { errorMessage } from '../errors.js'
import type { DesktopSessionTab } from '../../main/types.js'

export function CodexTerminalControl({ tab, onError }: { tab: DesktopSessionTab; onError: (message: string | null) => void }) {
  const [pending, setPending] = useState(false)
  const access = tab.terminalAccess
  if (tab.cli !== 'codex' || tab.sideChat || tab.remote || tab.tempReviewer || tab.reviewer || !access
    || (tab.status !== 'running' && tab.status !== 'approval-needed')) return null
  if (access === 'allow-all') return <span title="Enabled by Desktop Allow all at launch">Terminal on</span>
  if (access === 'restart') return <span title="Restart this session to load the Desktop terminal helper">Terminal unavailable</span>
  if (access === 'ineligible') return <span title="Terminal access requires an eligible local session. For read-only launches, start a new session with a writable sandbox.">Terminal off</span>
  const enable = access === 'available'
  return <button type="button" disabled={pending} aria-pressed={!enable}
    title="Access to this session’s local terminals is separate from Codex /permissions. The helper needs loopback network access."
    onClick={() => {
      onError(null)
      setPending(true)
      void window.copilotDesktop.setCodexTerminalAccess(tab.id, enable)
        .catch(error => onError(errorMessage(error))).finally(() => setPending(false))
    }}>{enable ? 'Allow terminal' : 'Revoke terminal'}</button>
}
