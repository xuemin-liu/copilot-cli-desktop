import { useEffect, useId, useRef, type JSX } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import { historyModelFailures } from '../../main/wsl-history-model.js'
import type { CloseSummaryPreview } from '../../main/session-close-summary.js'
import { describeSessionClosePrompt, type SessionClosePromptContext } from '../session-close-confirm.js'

export interface CloseSessionDialogProps {
  tab: DesktopSessionTab
  context?: SessionClosePromptContext
  pending: boolean
  error: string | null
  showSummary?: boolean
  summary?: CloseSummaryPreview | null | undefined
  onCancel: () => void
  onConfirm: () => void
}

const FOCUSABLE_SELECTOR = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]):not(:disabled)'

export function CloseSessionDialog({ tab, context, pending, error, showSummary, summary, onCancel, onConfirm }: CloseSessionDialogProps): JSX.Element {
  const titleId = useId()
  const bodyId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(pending)
  pendingRef.current = pending
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  const copy = describeSessionClosePrompt(tab, context)
  const summaryProgress = tab.wslHistory?.summary
    ? 'Reading a local summary first. Linux Copilot may use quota even if you cancel.'
    : tab.wslDistro || tab.cli === 'codex' || tab.cli === 'antigravity'
    ? 'Generating a local summary.'
    : tab.cli === 'claude' ? 'Generating a summary with this session’s model. This may use model quota.'
      : 'Generating a summary. This may use model quota.'

  // Move focus into the dialog on open, and keep focus inside when `pending` toggles disabled buttons.
  useEffect(() => {
    if (pending) {
      dialogRef.current?.focus()
    } else {
      ;(cancelRef.current ?? dialogRef.current)?.focus()
    }
  }, [pending])

  // Trap Escape, Tab/Shift+Tab, and stray focusin (e.g. TerminalPane focusing xterm behind the backdrop).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!pendingRef.current) onCancelRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (!active || !dialog.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first)?.focus()
        return
      }
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first?.focus()
      }
    }
    const handleFocusIn = (event: FocusEvent): void => {
      const dialog = dialogRef.current
      if (!dialog) return
      if (event.target instanceof Node && dialog.contains(event.target)) return
      if (pendingRef.current) {
        dialog.focus()
      } else {
        ;(cancelRef.current ?? dialog).focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
    }
  }, [])

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault()
      }}
    >
      <div
        ref={dialogRef}
        className="input-dialog close-session-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <h2 id={titleId}>{copy.title}</h2>
        <p id={bodyId} className="close-session-message">{copy.message}</p>
        <p className="fork-hint">{copy.hint}</p>
        {showSummary && <div className="close-session-summary" role="status">
          {summary === undefined ? summaryProgress
            : summary === null ? 'A summary is unavailable for this session.'
              : <>
                <strong>{summary.source === 'local' ? 'Local summary' : tab.wslDistro ? 'Linux Copilot summary' : 'Session summary'}</strong><p>{summary.text}</p>
                {summary.historyModel === 'pending'
                  ? <small>{pending ? 'Saving the local summary.' : 'Asking Linux Copilot. Close now to save this text. Cancel may still use quota.'}</small>
                  : summary.historyModel && <small>{historyModelFailures[summary.historyModel]}</small>}
                {summary.previous && <><small>Closing replaces the saved summary.</small><p>{summary.previous}</p></>}
                <small>Edit it later in the Sessions tab.</small>
              </>}
        </div>}
        {error && <p className="input-dialog-error" role="alert">{error}</p>}
        <div className="input-dialog-actions">
          <button ref={cancelRef} type="button" autoFocus disabled={pending} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="danger-button" disabled={pending} onClick={onConfirm}>
            {pending ? 'Closing…' : copy.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
