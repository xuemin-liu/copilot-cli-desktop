import { useState } from 'react'
import { errorMessage } from '../errors.js'
import type { DesktopSessionTab } from '../../main/types.js'

export function CodexTerminalControl({ tab, onError }: { tab: DesktopSessionTab; onError: (message: string | null) => void }) {
  const [pending, setPending] = useState(false)
  const access = tab.terminalAccess
  if (tab.cli !== 'codex' || tab.sideChat || tab.remote || tab.tempReviewer || tab.reviewer || !access
    || (tab.status !== 'running' && tab.status !== 'approval-needed')) return null
  const wsl = tab.wslDistro
  const fallback = !tab.terminalShellOnly ? ''
    : wsl ? 'Codex did not accept the session tools, and its shell sandbox blocks the helper. Check Codex MCP support and restart the session. '
    : 'Only the shell helper is available. If access is denied, check Codex MCP support and restart the session. '
  if (access === 'allow-all') return <span title={fallback + 'Enabled by Desktop Allow all at launch'}>Terminal on{fallback && ' (shell only)'}</span>
  if (access === 'restart') return <span title="Restart this session to load the Desktop terminal helper">Terminal unavailable</span>
  if (access === 'ineligible') return <span title={`Terminal access requires an eligible ${wsl ? 'WSL' : 'local'} session. For read-only launches, start a new session with a writable sandbox.`}>Terminal off</span>
  const enable = access === 'available'
  return <button type="button" disabled={pending} aria-pressed={!enable}
    title={fallback + (wsl ? `Only this session’s own WSL terminals in ${wsl}. Codex /permissions is separate.`
      : 'Only Local terminals in this session. WSL and SSH require Desktop Allow all at launch. Codex /permissions is separate.')}
    onClick={() => {
      onError(null)
      setPending(true)
      void window.copilotDesktop.setCodexTerminalAccess(tab.id, enable)
        .catch(error => onError(errorMessage(error))).finally(() => setPending(false))
    }}>{enable ? 'Allow terminal' : 'Revoke terminal'}{fallback && ' (shell only)'}</button>
}
