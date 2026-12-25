import { WandSparkles } from 'lucide-react'
import { useState } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'

export function SessionTitleButton({ tab, onError }: { tab: DesktopSessionTab; onError(message: string | null): void }) {
  const [pending, setPending] = useState(false)
  if (tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer) return null
  const disabled = tab.status === 'dormant' || tab.status === 'starting' || tab.status === 'stopping'
    || (tab.wslDistro && tab.status !== 'running' && tab.status !== 'approval-needed')
  const label = pending ? 'Naming session…' : 'Rename from chat history'
  const detail = disabled ? 'Start the session to name it from chat history'
    : tab.wslDistro || tab.cli === 'codex' || tab.cli === 'antigravity'
      ? 'Use up to three words from the first task in this chat'
      : 'Use the session model for up to three words (may use quota)'
  return <button type="button" className="icon-button session-title-button"
    disabled={pending || Boolean(disabled)} aria-busy={pending} aria-label={label} title={label + ' — ' + detail}
    onClick={() => {
      setPending(true)
      onError(null)
      void window.copilotDesktop.renameFromHistory(tab.id).then(message => { if (message) onError(message) })
        .catch(() => onError('Could not rename this session. Try again.')).finally(() => setPending(false))
    }}>
    {pending ? '…' : <WandSparkles size={15} aria-hidden="true" />}
  </button>
}
