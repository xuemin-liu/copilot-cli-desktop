import { WandSparkles } from 'lucide-react'
import { useState } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import { historyModelFailures } from '../../main/wsl-history-model.js'

export function SessionTitleButton({ tab, onError }: { tab: DesktopSessionTab; onError(message: string | null): void }) {
  const [pending, setPending] = useState(false)
  const [lastSource, setLastSource] = useState('')
  if (tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer) return null
  const disabled = tab.status === 'dormant' || tab.status === 'starting' || tab.status === 'stopping'
    || (tab.wslDistro && tab.status !== 'running' && tab.status !== 'approval-needed')
  const label = pending ? 'Naming session…' : 'Rename from chat history'
  const detail = disabled ? 'Start the session to name it from chat history'
    : tab.wslHistory?.title ? `Ask Linux Copilot (${tab.wslHistory.model}) to name this chat. This may use quota. Offline fallback is available.`
    : tab.wslDistro || tab.cli === 'codex' || tab.cli === 'antigravity'
      ? 'Choose the main task locally and use up to three words'
      : 'Ask the session model to rank tasks from chat history and name the main one (may use quota)'
  return <button type="button" className="icon-button session-title-button"
    disabled={pending || Boolean(disabled)} aria-busy={pending} aria-label={label} title={label + ' — ' + detail + lastSource}
    onClick={() => {
      setPending(true)
      onError(null)
      setLastSource('')
      void window.copilotDesktop.renameFromHistory(tab.id).then(result => {
        if (typeof result === 'string') onError(result)
        else if (result?.source === 'model') setLastSource(' Last named by Linux Copilot.')
        else if (result?.source === 'local') {
          setLastSource(' Last named offline.')
          onError('Named offline. ' + historyModelFailures[result.reason])
        }
      })
        .catch(() => onError('Could not rename this session. Try again.')).finally(() => setPending(false))
    }}>
    {pending ? '…' : <WandSparkles size={15} aria-hidden="true" />}
  </button>
}
