import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { Terminal } from '@xterm/xterm'
import type { ConversationTurn, ConversationView } from '../../main/conversation-view.js'
import { shownScreenActivity } from '../../main/program-status.js'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import type { DesktopSessionTab } from '../../main/types.js'
import { conversationNoticeSlot, conversationScreen, resizeComposer, resizeHold, type ResizeHold } from '../conversation-screen.js'
import { loadViewer, type TextViewer } from '../file-viewers.js'

type TerminalRef = RefObject<Terminal | null>
type Layout = { height: number; working: boolean }

/** The terminal stays full size and receives input directly. Only a resize
 * can keep an existing reader over an incomplete frame. */
function useComposer(terminal: TerminalRef, cli: SessionCli, reader: RefObject<HTMLElement | null>) {
  const [layout, setLayout] = useState<Layout | null>(null)
  useEffect(() => {
    let timer = 0
    let fallback = 0
    let shown = false
    const disposables: { dispose(): void }[] = []
    // The parent opens xterm in its mount effect.
    const frame = requestAnimationFrame(() => {
      const term = terminal.current
      const screen = term?.element?.querySelector('.xterm-screen')
      const pane = term?.element?.closest('.terminal-pane')
      if (!term || !screen || !pane) return
      let { cols, rows: rowCount } = term
      let resizedAt: number | undefined
      let hold: ResizeHold | null = null
      let last: { top: number; reserve: number; working: boolean } | undefined
      const measure = (): Layout | null => {
        const now = performance.now()
        // The old composer can still be valid at fit time. The PTY gets
        // its new size afterwards and may clear the screen in a later write.
        if (term.cols !== cols || term.rows !== rowCount) {
          cols = term.cols
          rowCount = term.rows
          if (reader.current) resizedAt = now
        }
        const buffer = term.buffer.active
        if (buffer.viewportY !== buffer.baseY || term.rows > 256 || term.cols > 512) return null
        const rows = Array.from({ length: term.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '')
        const controls = conversationScreen(cli, rows)
        let top: number
        if (controls) {
          top = controls.top
          // Empty rows below the footer disappear first on a vertical shrink.
          const reserve = rows.findLastIndex(row => row.trim()) + 1 - top
          last = { top, reserve, working: controls.activity === 'working' }
          hold = null
        } else {
          if (!last || !reader.current || resizedAt === undefined) return null
          const estimate = resizeComposer(cli, rows, buffer.cursorY, Math.min(last.top, term.rows - last.reserve))
          if (!estimate) return null
          hold = resizeHold(now, resizedAt, hold, estimate.uncertain)
          if (!hold) return null
          top = estimate.top
        }
        const bounds = screen.getBoundingClientRect()
        const height = Math.floor(bounds.top - pane.getBoundingClientRect().top + bounds.height * top / term.rows)
        return height >= 120 ? { height, working: last.working } : null
      }
      const update = () => {
        clearTimeout(fallback)
        const next = measure()
        if (!next) {
          resizedAt = undefined
          hold = null
          last = undefined
          clearTimeout(timer)
          timer = 0
          shown = false
          setLayout(null)
        } else if (shown) {
          if (hold) fallback = window.setTimeout(update, hold.until - performance.now())
          setLayout(old => old?.height === next.height && old.working === next.working ? old : next)
        } else if (!timer) {
          timer = window.setTimeout(() => { timer = 0; shown = true; update() }, 100)
        }
      }
      disposables.push(term.onRender(update), term.onResize(update), term.onScroll(update), term.onWriteParsed(update))
      update()
    })
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      clearTimeout(fallback)
      for (const listener of disposables) listener.dispose()
    }
  }, [terminal, cli, reader])
  return layout
}

function useConversation(tabId: string, enabled: boolean) {
  const [view, setView] = useState<ConversationView>()
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let reading = false
    let timer = 0
    let previous = ''
    const refresh = async () => {
      clearTimeout(timer)
      if (document.hidden || reading || disposed) return
      reading = true
      const result = await window.copilotDesktop.readConversation(tabId).catch(() => ({ kind: 'unverified' } as const))
      reading = false
      if (disposed) return
      const revision = JSON.stringify(result)
      if (revision !== previous) {
        previous = revision
        setView(result)
      }
      timer = window.setTimeout(refresh, result.kind === 'ready' ? 1500 : 3000)
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [tabId, enabled])
  return view
}

const Markdown = memo(function Markdown({ text, viewer }: { text: string; viewer: TextViewer | null }) {
  if (viewer) {
    try {
      return <div className="conversation-markdown" dangerouslySetInnerHTML={{ __html: viewer.conversation(text) }} />
    } catch { /* Leave a readable plain-text message when parsing fails. */ }
  }
  return <div className="conversation-plain">{text}</div>
})

const missing = {
  unconfirmed: 'Final answer unavailable. Check Full Terminal.',
  interrupted: 'Turn interrupted.',
  error: 'The CLI reported an error. Check Full Terminal.',
  pending: 'No confirmed final answer yet. Check Full Terminal for the latest output.',
  complete: '',
}

function Updates({ updates, after, viewer }: { updates: ConversationTurn['updates']; after: number; viewer: TextViewer | null }) {
  const shown = updates.filter(update => update.after === after)
  return shown.length > 0 && <div className="conversation-updates">
    <strong className="conversation-author">Assistant</strong>
    {shown.map(({ text }, i) => <Markdown key={i} text={text} viewer={viewer} />)}
  </div>
}

function Messages({ turns, working, terminal, viewer }: { turns: ConversationTurn[]; working: boolean; terminal: TerminalRef; viewer: TextViewer | null }) {
  const [preview, setPreview] = useState('')
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [turns, working, viewer])
  const url = (target: EventTarget) => target instanceof Element ? target.closest<HTMLElement>('a[data-url]')?.dataset.url : undefined
  const open = (target: EventTarget) => {
    const href = url(target)
    if (href) void window.copilotDesktop.openExternalUrl(href).catch(() => setPreview('Could not open this link.'))
  }
  return <>
    <div className="conversation-messages" ref={scroll} tabIndex={0} role="region" aria-label="Conversation history"
      onScroll={event => {
        const el = event.currentTarget
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 30
      }}
      onMouseOver={event => setPreview(url(event.target) ?? '')} onMouseLeave={() => setPreview('')}
      onFocus={event => setPreview(url(event.target) ?? '')} onBlur={() => setPreview('')}
      onClick={event => open(event.target)}
      onKeyDown={event => {
        if (event.key === 'Enter' && url(event.target)) { event.preventDefault(); open(event.target) }
        if (event.key === 'Escape') { event.preventDefault(); terminal.current?.focus() }
      }}>
      {turns.map(({ prompts, updates, answer, state }, index) => <article className="conversation-turn" key={index}>
        {prompts.map((prompt, i) => <Fragment key={i}>
          <div className="conversation-prompt">
            <strong className="conversation-author">You</strong>
            <Markdown text={prompt} viewer={viewer} />
          </div>
          <Updates updates={updates} after={i + 1} viewer={viewer} />
        </Fragment>)}
        {answer ? <div className="conversation-answer">
          <strong className="conversation-author">Assistant</strong>
          <Markdown text={answer} viewer={viewer} />
        </div> : !(working && index === turns.length - 1 && state === 'pending') && <p className="conversation-missing">{missing[state]}</p>}
      </article>)}
    </div>
    {preview && <div className="conversation-link-preview">{preview}</div>}
  </>
}

function explanation(tab: DesktopSessionTab, view: ConversationView | undefined, layout: Layout | null) {
  if (tab.remote || tab.sideChat) return 'Conversation Only needs a local or WSL main session.'
  if (tab.status === 'approval-needed' || shownScreenActivity(tab) === 'approval-needed') return 'Respond in Full Terminal.'
  if (tab.status !== 'running') return 'Conversation Only needs a running session.'
  if (!view) return 'Reading conversation…'
  if (view.kind === 'unverified') return 'Cannot verify this session’s history. Showing Full Terminal.'
  if (view.kind === 'unsupported') return sessionCliLabel(tab.cli) + ' history format unavailable. Showing Full Terminal.'
  if (view.kind === 'limit') return 'History exceeds the reader limits. Showing Full Terminal.'
  if (view.kind !== 'ready' || !view.turns.length) return 'Waiting for saved prompts. Showing Full Terminal.'
  if (view.turns.at(-1)?.state === 'error') return 'Check the CLI error in Full Terminal.'
  if (!layout) return 'Full Terminal is visible until the CLI input is clear.'
  return ''
}

export function ConversationPane({ tab, terminal }: { tab: DesktopSessionTab; terminal: TerminalRef }) {
  const [notice, setNotice] = useState<HTMLElement | null>(null)
  useEffect(() => { setNotice(document.getElementById(conversationNoticeSlot(tab.id))) }, [tab.id])
  const enabled = tab.status === 'running' && !tab.remote && !tab.sideChat
  const [viewer, setViewer] = useState<TextViewer | null>(() => window.copilotFileViewers?.text ?? null)
  useEffect(() => {
    if (!enabled || viewer) return
    let active = true
    void loadViewer('text').then(loaded => { if (active) setViewer(loaded) }).catch(() => {})
    return () => { active = false }
  }, [enabled, viewer])
  const reader = useRef<HTMLElement>(null)
  const layout = useComposer(terminal, tab.cli ?? 'copilot', reader)
  const view = useConversation(tab.id, enabled)
  const reason = explanation(tab, view, layout)
  if (reason || !layout || view?.kind !== 'ready') {
    return notice && createPortal(<span role="status" title={reason}>{reason}</span>, notice)
  }
  const working = layout.working || tab.activity === 'working' || shownScreenActivity(tab) === 'working'
  return <section ref={reader} className="conversation-reader" style={{ height: layout.height }} aria-label="Conversation Only">
    <header><strong>Conversation Only</strong>
      <span role="status">{working && 'Working…'}</span>
      <button type="button" onClick={() => {
        terminal.current?.focus()
        void window.copilotDesktop.setConversationOnly(tab.id, false).catch(() => {})
      }}>Full Terminal</button>
    </header>
    <Messages turns={view.turns} working={working} terminal={terminal} viewer={viewer} />
  </section>
}
