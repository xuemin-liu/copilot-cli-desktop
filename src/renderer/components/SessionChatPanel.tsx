import { useCallback, useLayoutEffect, useRef, useState, type FormEvent, type JSX, type ReactNode } from 'react'
import { CHAT_IMAGE_LIMIT, MAX_CHAT_IMAGE_BYTES, MAX_SESSION_CHAT_POST_CHARS, SESSION_CHAT_IDLE_MINUTES, WSL_CHAT_IMAGE_ERROR, type SessionChatAction, type SessionChatReviewer, type SessionChatView } from '../../main/session-chat-types.js'
import type { TempReviewerGroupView } from '../../main/types.js'
import { confirmKey, handleComposerKeyDown } from '../composer-shortcuts.js'
import { errorMessage } from '../errors.js'
import { GIT_PANEL_DEFAULT_WIDTH, ProjectDock, type ProjectDockProps } from './ProjectDock.js'

export const SESSION_CHAT_TOOL_ID = 'session-chat'
const shortcuts = `Enter or ${confirmKey} to send · Shift+Enter or Alt+Enter for a new line`

export function CloseChatDialog({ chat, hasDraft, onCancel, onKeepRunning, onStopAndClose }: {
  chat: SessionChatView; hasDraft: boolean; onCancel(): void; onKeepRunning(): void; onStopAndClose(): void
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useLayoutEffect(() => {
    if (!pending && chat.stage === 'closed') onCancel()
  }, [chat.stage, pending, onCancel])

  const stop = async (): Promise<void> => {
    setPending(true)
    setError('')
    try {
      await window.copilotDesktop.sessionChatAction(chat.ownerTabId, { type: 'stop', chatId: chat.id })
      // Switching owner or replacing the chat unmounts this dialog, invalidating this request.
      if (dialog.current?.open) onStopAndClose()
    } catch (cause) {
      setError(errorMessage(cause))
      setPending(false)
    }
  }

  return (
    <dialog ref={dialog} className="input-dialog close-chat-dialog" aria-labelledby="close-chat-title"
      aria-describedby="close-chat-detail" onCancel={event => { event.preventDefault(); if (!pending) onCancel() }}>
      <h2 id="close-chat-title">Close the Chat tab?</h2>
      <p id="close-chat-detail">Stop the background sessions or keep them running for follow-up questions.
        {' '}Once Chat is ready, it stops after {SESSION_CHAT_IDLE_MINUTES} minutes without a new message.
        {hasDraft && <> <strong>Keep running</strong> keeps your unsent message in memory in this window.
          {' '}<strong>Stop chat and close</strong> discards it.</>}</p>
      {error && <p role="alert" className="input-dialog-error">{error}</p>}
      <div className="input-dialog-actions">
        <button type="button" disabled={pending} onClick={onCancel}>Cancel</button>
        <button type="button" disabled={pending} onClick={onKeepRunning}>Keep running</button>
        <button type="button" disabled={pending} onClick={() => void stop()}>{pending ? 'Stopping…' : 'Stop chat and close'}</button>
      </div>
    </dialog>
  )
}

export function DetachedSessionChatDock({ children, chat, onClose, onLayout }: {
  children: ReactNode; chat: ReactNode; onClose(): void; onLayout?: ProjectDockProps['onLayout']
}): JSX.Element {
  const [width, setWidth] = useState(GIT_PANEL_DEFAULT_WIDTH)
  return <div className="tool-panel-workspace detached-session-workspace">
    <ProjectDock {...(onLayout ? { onLayout } : {})} open={Boolean(chat)} width={width} onWidthChange={setWidth} panel={() => chat && (
      <aside className="workspace-tools" aria-label="Session chat tools">
        <div className="workspace-tools-header">
          <div role="tablist" aria-label="Session tabs">
            <div className="tool-tab">
              <button type="button" role="tab" data-tab-id={SESSION_CHAT_TOOL_ID} aria-selected="true" aria-controls={`tool-content-${SESSION_CHAT_TOOL_ID}`}>Chat</button>
            </div>
          </div>
          <button type="button" className="icon-button" aria-label="Close Chat tab" onClick={onClose}>×</button>
        </div>
        {chat}
      </aside>
    )}>{children}</ProjectDock>
  </div>
}

const STAGE_LABEL: Record<SessionChatView['stage'], string> = {
  starting: 'Starting background sessions…',
  answering: 'Waiting for answers…',
  discussing: 'Participants are discussing the answers…',
  ready: `Ready. Stops after ${SESSION_CHAT_IDLE_MINUTES} min idle.`,
  waiting: 'Waiting for a background session to join.',
  closed: 'Chat closed.',
}

export function SessionChatPanel({ draft, setDraft, image, setImage, wsl, onClear, onSend, busy, canEdit, tabId, title, chat, group, canStart, active, focusRequest,
  reviewers, reviewerKey, selectReviewer }: {
  reviewers: SessionChatReviewer[]
  reviewerKey: string
  selectReviewer(key: string): void
  image: File | undefined
  setImage: (image: File | null) => void
  wsl: boolean
  onClear: () => void
  tabId: string
  title: string
  chat: SessionChatView | undefined
  group: TempReviewerGroupView | undefined
  canStart: boolean
  active: boolean
  draft: string
  setDraft: (text: string) => void
  onSend: (form: HTMLFormElement) => Promise<void>
  busy: boolean
  canEdit: boolean
  focusRequest: number
}): JSX.Element {
  const composer = useRef<HTMLTextAreaElement>(null)
  const lastFocusRequest = useRef(0)
  const history = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const lastFollowedScrollTop = useRef<number | null>(null)
  const sending = useRef(false)
  const [stopping, setStopping] = useState(false)
  const [seatBusy, setSeatBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const open = chat !== undefined && chat.stage !== 'closed'
  const selected = reviewers.find(reviewer => reviewer.key === reviewerKey)
  const stale = reviewerKey !== '' && !selected
  const canSend = open ? chat.stage === 'ready' : canStart && !stale && reviewers.length > 0
  const sendDisabled = !canEdit || !canSend || (!draft.trim() && !image) || busy || stopping
  const lastMessageId = chat?.messages.at(-1)?.id

  const scrollToLatest = useCallback(() => {
    const viewport = history.current
    if (!viewport?.clientHeight || !followLatest.current) return
    viewport.scrollTop = viewport.scrollHeight
    lastFollowedScrollTop.current = viewport.scrollTop
  }, [])

  useLayoutEffect(() => {
    const viewport = history.current
    if (!active || !viewport) return
    const observer = new ResizeObserver(scrollToLatest)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [active, scrollToLatest])

  useLayoutEffect(() => {
    if (!active || lastFocusRequest.current === focusRequest) return
    lastFocusRequest.current = focusRequest
    composer.current?.focus()
  }, [active, focusRequest])

  useLayoutEffect(() => {
    if (active) scrollToLatest()
  }, [active, chat?.id, lastMessageId, scrollToLatest])

  const act = (action: SessionChatAction): Promise<void> => window.copilotDesktop.sessionChatAction(tabId, action)
  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (sendDisabled || sending.current) return
    sending.current = true
    setError(null)
    followLatest.current = true
    try {
      await onSend(event.currentTarget)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      sending.current = false
    }
  }
  const stop = async (chatId: string): Promise<void> => {
    setStopping(true)
    setError(null)
    try { await act({ type: 'stop', chatId }) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setStopping(false) }
  }
  const recover = async (groupId: string, seatId: string, action: 'retry' | 'dismiss'): Promise<void> => {
    setSeatBusy(seatId)
    setError(null)
    try { await window.copilotDesktop.tempReviewerAction(groupId, action, seatId) }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setSeatBusy(null) }
  }

  return (
    <section id={`tool-content-${SESSION_CHAT_TOOL_ID}`} className="session-chat-panel" role="tabpanel"
      aria-labelledby="session-chat-title" hidden={!active}>
      <header className="session-chat-header">
        <h2 id="session-chat-title" title={title}>{title}</h2>
      </header>
      <div className="session-chat-history" ref={history} role="log" aria-label="Chat messages" tabIndex={0}
        onScroll={event => {
          const viewport = event.currentTarget
          if (!active || !viewport.clientHeight) return
          // A scroll we queued may arrive after a resize has moved the bottom again.
          if (viewport.scrollTop === lastFollowedScrollTop.current) return
          lastFollowedScrollTop.current = null
          followLatest.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80
        }}>
        {!chat && <p className="session-chat-empty">Ask a question to start. Background sessions use this project's reviewer settings and committed files.</p>}
        {chat?.earlierMessages && <p className="session-chat-empty">Earlier messages are in the transcript.</p>}
        {chat?.messages.map(message => (
          <article key={`${chat.id}/${message.id}`} className={`session-chat-message session-chat-message-${message.kind}`}>
            <header><strong>{message.author}</strong>{message.kind === 'discussion' && <span>Discussion</span>}</header>
            <p>{message.text}</p>
          </article>
        ))}
      </div>
      {open && group && group.seats.some(seat => seat.needsAttention) && (
        <ul className="session-chat-seats" aria-label="Background sessions that need attention">
          {group.seats.filter(seat => seat.needsAttention).map(seat => (
            <li key={seat.id}>
              <span><strong>{seat.label}</strong> {seat.error ?? 'Session unavailable.'}</span>
              <button type="button" disabled={seatBusy !== null || stopping} onClick={() => { void recover(group.id, seat.id, 'retry') }}>Retry</button>
              <button type="button" disabled={seatBusy !== null || stopping} onClick={() => { void recover(group.id, seat.id, 'dismiss') }}>Dismiss</button>
            </li>
          ))}
        </ul>
      )}
      {chat && <p className="session-chat-status" role="status">
        {chat.closeReason ?? (group?.awaitingConsent ? 'Waiting for you to allow the background sessions.' : chat.stage === 'waiting' && group?.notice ? group.notice : STAGE_LABEL[chat.stage])}
      </p>}
      {error && <p className="input-dialog-error" role="alert">{error}</p>}
      <form className="session-chat-composer" onSubmit={event => { void submit(event) }}>
        {!open && (reviewers.length ? (
          <label className="session-chat-reviewer">
            Chat with
            <select value={reviewerKey} title={selected?.label} disabled={!canEdit || busy} onChange={event => {
              selectReviewer(event.target.value)
              setError(null)
            }}>
              {stale && <option value={reviewerKey} disabled>Reviewer unavailable. Choose again.</option>}
              <option value="">All reviewers</option>
              {reviewers.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        ) : <p className="session-chat-status">Add a reviewer in Settings to start a chat.</p>)}
        <div className="session-chat-draft">
          <label htmlFor="session-chat-message">Message</label>
          {(draft || image) && <button type="button" disabled={busy || stopping} onClick={() => {
            onClear()
            setError(null)
            composer.current?.focus()
          }}>Clear draft</button>}
        </div>
        <textarea id="session-chat-message" ref={composer} rows={3} value={draft} disabled={!canEdit} maxLength={MAX_SESSION_CHAT_POST_CHARS}
          aria-describedby="session-chat-shortcuts" title={shortcuts}
          onPaste={event => {
            const data = event.clipboardData
            if (data.getData('text/plain')) return
            const files = Array.from(data.files).filter(file => file.type.startsWith('image/'))
            const file = files[0]
            if (!file) return
            event.preventDefault()
            if (wsl) return setError(WSL_CHAT_IMAGE_ERROR)
            if (image) return setError('Remove the attached image before pasting another.')
            if (files.length !== 1 || file.type !== 'image/png' || !file.size || file.size > MAX_CHAT_IMAGE_BYTES) return setError(CHAT_IMAGE_LIMIT)
            setError(null)
            setImage(file)
          }}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => handleComposerKeyDown(event, {
            onEdit: setDraft,
            onEnter: () => event.currentTarget.form?.requestSubmit(),
          })} />
        <span id="session-chat-shortcuts">{shortcuts}</span>
        {image && <div className="session-chat-image">
          <span role="status">Pasted image · PNG · {Math.ceil(image.size / 1024)} KiB</span>
          <button type="button" disabled={busy} aria-label="Remove pasted image" onClick={() => {
            setImage(null)
            setError(null)
            composer.current?.focus()
          }}>Remove</button>
        </div>}
        <div className="input-dialog-actions">
          {chat && <button type="button" onClick={() => {
            setError(null)
            void act({ type: 'transcript', chatId: chat.id }).catch(cause => setError(errorMessage(cause)))
          }}>Open transcript</button>}
          {open && <button type="button" className="session-chat-stop" disabled={stopping} onClick={() => { void stop(chat.id) }}>Stop chat</button>}
          <button type="submit" className="primary-button" disabled={sendDisabled}>Send</button>
        </div>
      </form>
    </section>
  )
}
