import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { createPortal } from 'react-dom'
import type { DesktopSessionTab } from '../../main/types.js'
import { ConversationPane } from './ConversationPane.js'
import { GitPullRequest } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SerializeAddon } from '@xterm/addon-serialize'
import { OperationError } from './OperationError.js'
import { errorMessage } from '../errors.js'
import { TerminalReplay, historyLineEndings } from '../terminal-replay.js'
import { installScrollAnchor } from '../terminal-scroll-anchor.js'
import { VOICE_RETRY_DELAYS } from '../../main/codex-voice.js'
import { CodexVoiceRetry } from '../codex-voice-retry.js'
import { handleTerminalPaste, isNativePasteKey } from '../terminal-paste.js'
import { isMac } from '../platform.js'
import { INSERT_PROMPT_EVENT, promptInsertText } from '../prompt-insert.js'
import { requestGitCursorContext } from '../git-cursor-context.js'
import {
  Osc8LinkFilter,
  REJECTED_OSC8_URI,
  findLinksAtRow,
  formatTerminalLinkPreview,
  isSupportedOsc8Payload,
  parseTerminalHyperlink,
  type TerminalLinkTarget,
} from '../terminal-links.js'
import { installTerminalPullLinks } from '../terminal-pr-links.js'
import { TerminalPullPreview, updatePullList, type PullPreviewView } from './TerminalPullPreview.js'
import type { TerminalPullPage } from '../../main/terminal-pr-preview-types.js'
import { TERMINAL_PULL_PREVIEW_MODAL, terminalPullActionSlot } from '../terminal-pr-preview-events.js'
import { LinkClickGate } from '../terminal-link-click.js'
import { onTerminalData } from '../terminal-data.js'
import { ClipboardWriteGate, decodeOsc52ClipboardWrite, stripOsc52Commands } from '../osc52-clipboard.js'
import {
  ClipboardRedrawRecovery,
  NativeCopyGestureTracker,
  clipboardRedrawOutput,
  findClipboardFooterRow,
  isClipboardOnlyViewport,
  isCursorHome,
  normalizeClipboardSnapshot,
} from '../terminal-redraw.js'

export interface TerminalPaneProps {
  tabId: string
  conversation?: DesktopSessionTab | undefined
  active: boolean
  focused?: boolean
  retryCodexVoice?: boolean
  sessionProcessId: number | null
  workspaceId?: string
  wslDistro?: string | undefined
  /** The session has no process (not running, crashed or ended): its notice owns the focus, not the terminal. */
  stopped?: boolean
  /** Told whether the terminal holds any text, so a stopped session's notice can leave old output in view. */
  onHasTextChange?: (hasText: boolean) => void
}

/** Whether anything is on screen or in the scrollback. Reads the buffer itself: a stopped session has no snapshot. */
/** How long an open may take before the pane says it is still working. Most answer well inside this. */
const LINK_PROGRESS_DELAY_MS = 300
/** A notice about a clicked link lies over the terminal's first rows, so it leaves by itself. */
const LINK_NOTICE_SHOWN_MS = 8000
/** A path a CLI broke over rows is tried in shorter readings too, but none is started after this long. */
const LINK_RETRY_MS = 3000

function terminalHasText(terminal: Terminal): boolean {
  const buffer = terminal.buffer.active
  if (buffer.baseY > 0) return true
  for (let row = 0; row < terminal.rows; row += 1) {
    if (buffer.getLine(row)?.translateToString(true).trim()) return true
  }
  return false
}

export function TerminalPane({ tabId, conversation, active, focused = active, sessionProcessId, workspaceId, wslDistro, stopped = false, retryCodexVoice = false, onHasTextChange }: TerminalPaneProps): JSX.Element {
  const onHasTextChangeRef = useRef(onHasTextChange)
  onHasTextChangeRef.current = onHasTextChange
  // A stopped session cannot redraw its screen, and xterm drops the rows that no longer fit when it shrinks. So while
  // a stopped terminal holds text it keeps the size it had; what does not fit under the notice scrolls instead.
  const hasTextRef = useRef(false)
  const stoppedRef = useRef(stopped)
  stoppedRef.current = stopped
  const refitRef = useRef<(() => void) | null>(null)
  const wasStoppedRef = useRef(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const clipboardRedrawRef = useRef<ClipboardRedrawRecovery | null>(null)
  const scrollAnchorRef = useRef<ReturnType<typeof installScrollAnchor> | null>(null)
  // `pending`: the open it describes has not answered yet. Only an answered one leaves by itself.
  const [linkNotice, setLinkNotice] = useState<{ message: string; tone: 'error' | 'info'; pending?: true } | null>(null)
  const [linkPreview, setLinkPreview] = useState<string | null>(null)
  const [voiceRetryNumber, setVoiceRetryNumber] = useState<number | null>(null)
  const voiceRetry = useRef<CodexVoiceRetry | null>(null)
  const linkRequestRef = useRef(0)
  const linkClickRef = useRef<LinkClickGate | null>(null)
  const pullLinks = useRef<(() => string[]) | null>(null)
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null)
  const pullOpener = useRef<HTMLElement | null>(null)
  const [pullView, setPullView] = useState<PullPreviewView | null>(null)
  const pullOpen = useRef(false)
  const pullRequest = useRef<string | null>(null)
  const previewFocusTransition = useRef(false)
  const changePreviewFocus = (action: () => void): void => {
    previewFocusTransition.current = true
    try { action() } finally { previewFocusTransition.current = false }
  }
  const session = useRef({ active, focused, stopped, sessionProcessId, workspaceId, retryCodexVoice })
  session.current = { active, focused, stopped, sessionProcessId, workspaceId, retryCodexVoice }
  const setPullOpen = (open: boolean): void => {
    pullOpen.current = open
    window.dispatchEvent(new CustomEvent(TERMINAL_PULL_PREVIEW_MODAL, { detail: { tabId, open } }))
  }
  const cancelPullRequest = (): void => {
    const id = pullRequest.current
    pullRequest.current = null
    if (id) void window.copilotDesktop.cancelTerminalPullPreview(tabId, id).catch(() => undefined)
  }
  const closePull = (restoreFocus = false): void => {
    cancelPullRequest()
    if (pullOpen.current) setPullOpen(false)
    setPullView(null)
    const opener = pullOpener.current
    pullOpener.current = null
    if (restoreFocus && session.current.active && session.current.focused) {
      requestAnimationFrame(() => {
        if (pullOpen.current || !session.current.active || !session.current.focused) return
        changePreviewFocus(() => {
          if (!session.current.stopped) terminalRef.current?.focus()
          else if (opener?.isConnected) opener.focus()
        })
      })
    }
  }
  // One in-flight request per picker. A direct URL or visible link can preempt a slow list read.
  const requestPull = <T,>(send: (id: string, processId: number | null) => Promise<T>, fallback: T,
    apply: (view: PullPreviewView, result: T) => PullPreviewView): void => {
    if (!pullOpen.current || !session.current.active || !session.current.focused) return
    cancelPullRequest()
    const id = crypto.randomUUID()
    pullRequest.current = id
    const processId = session.current.sessionProcessId
    const workspace = session.current.workspaceId
    void send(id, processId).catch(() => fallback).then(result => {
      if (pullRequest.current !== id) return
      pullRequest.current = null
      if (session.current.active && session.current.focused && session.current.sessionProcessId === processId
        && session.current.workspaceId === workspace) setPullView(view => view && apply(view, result))
    })
  }
  const loadPulls = (page: TerminalPullPage | null): void => {
    if (page) setPullView(view => view && { ...view, paging: true, pageError: null })
    requestPull((id, pid) => window.copilotDesktop.listTerminalPulls(tabId, id, page, pid),
      { kind: 'unavailable', workspace: null }, updatePullList)
  }
  const openPullPicker = (): void => {
    if (!session.current.active || !session.current.focused || pullOpen.current) return
    voiceRetry.current?.cancel()
    pullOpener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : document.getElementById(terminalPullActionSlot(tabId))?.querySelector('button') ?? null
    setPullOpen(true)
    setPullView({ links: pullLinks.current?.() ?? [], discovery: null, paging: false, pageError: null, detail: null })
    loadPulls(null)
  }
  const selectPull = (url: string): void => {
    setPullView(view => view && { ...view, paging: false, detail: { url, result: null } })
    requestPull((id, pid) => window.copilotDesktop.previewTerminalPull(tabId, id, url, pid),
      { kind: 'unavailable' }, (view, result) => ({ ...view, detail: { url, result } }))
  }
  const backToPulls = (): void => {
    cancelPullRequest()
    setPullView(view => view && { ...view, detail: null })
    if (!pullView?.discovery) loadPulls(null)
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const terminal = new Terminal({
      // No convertEol: the PTY already ends lines with CR LF, and ConPTY sends a bare LF to mean "down one row, same
      // column". Turning that into CR LF put text in the wrong column, so ConPTY's later redraws (for example after
      // Claude Code's /clear) left stray characters behind.
      fontFamily: 'Cascadia Code, Consolas, "Courier New", monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: {
        background: '#0b1020',
        foreground: '#e6edf3',
        cursor: '#58a6ff',
        scrollbarSliderBackground: '#617088',
        scrollbarSliderHoverBackground: '#7786a0',
        scrollbarSliderActiveBackground: '#94a3b8',
      },
    })
    const fitAddon = new FitAddon()
    const serializeAddon = new SerializeAddon()
    terminal.loadAddon(fitAddon)
    terminal.loadAddon(serializeAddon)
    terminal.open(container)
    fitAddon.fit()
    const scrollAnchor = installScrollAnchor(terminal)
    scrollAnchorRef.current = scrollAnchor
    const voice = new CodexVoiceRetry(terminal, () => {
      const current = session.current
      return current.retryCodexVoice && current.active && current.focused && !current.stopped
        && !pullOpen.current && !document.hidden && document.hasFocus()
        && document.activeElement === terminal.textarea ? current.sessionProcessId : null
    }, (pid, sequence) => window.copilotDesktop.retryCodexVoice(tabId, pid, sequence), setVoiceRetryNumber)
    voiceRetry.current = voice
    container.addEventListener('focusout', voice.cancel)
    window.addEventListener('blur', voice.cancel)
    document.addEventListener('visibilitychange', voice.cancel)
    const cancelOnResize = terminal.onResize(voice.cancel)
    terminalRef.current = terminal
    fitRef.current = fitAddon
    const scrollbackRender = terminal.onRender(() => {
      terminal.element?.classList.toggle('terminal-has-scrollback', terminal.buffer.active.baseY > 0)
    })

    let hasText = false
    const reportHasText = (): void => {
      const next = terminalHasText(terminal)
      if (next === hasText) return
      hasText = next
      hasTextRef.current = next
      onHasTextChangeRef.current?.(next)
    }
    const writeParsedDisposable = terminal.onWriteParsed(reportHasText)

    const copyStatusElement = document.createElement('div')
    copyStatusElement.className = 'terminal-copy-status'
    container.appendChild(copyStatusElement)
    let copyStatusTimer = 0
    const hideCopyConfirmation = (): void => {
      window.clearTimeout(copyStatusTimer)
      copyStatusElement.classList.remove('terminal-copy-status-visible')
    }
    const readNativeCopyStatus = (): { row: number; text: string } | null => {
      for (let row = terminal.rows - 1; row >= 0; row -= 1) {
        const text = terminal.buffer.active
          .getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? ''
        if (text.trim().toLowerCase() === 'copied to clipboard') return { row, text }
      }
      return null
    }
    const showCopyConfirmation = (status: { row: number; text: string }): void => {
      // The collapsed first-copy frame can place its status near the top.
      // Find the footer in the restored buffer instead; never mask a guessed
      // row if the CLI's footer layout is not recognized.
      const lines = Array.from({ length: terminal.rows }, (_, row) => terminal.buffer.active
        .getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? '')
      const footerRow = findClipboardFooterRow(lines)
      if (footerRow === null) return
      const screen = terminal.element?.querySelector('.xterm-screen')
      if (!screen) return
      const screenRect = screen.getBoundingClientRect()
      const paneRect = container.getBoundingClientRect()
      if (screenRect.width === 0 || screenRect.height === 0) return
      const nativeRow = screen.querySelector('.xterm-rows')?.children.item(footerRow)
      const rowRect = nativeRow?.getBoundingClientRect()
      const rowStyle = nativeRow ? window.getComputedStyle(nativeRow) : null
      const viewport = terminal.element?.querySelector('.xterm-scrollable-element')
      const rowHeight = rowRect?.height ?? screenRect.height / terminal.rows
      // Only a restored frame needs a fallback. Cover exactly the native row,
      // including its whitespace, rather than the pane's bottom padding/gap.
      hideCopyConfirmation()
      copyStatusElement.textContent = status.text
      Object.assign(copyStatusElement.style, {
        left: `${(rowRect?.left ?? screenRect.left) - paneRect.left}px`,
        top: `${(rowRect?.top ?? screenRect.top + footerRow * rowHeight) - paneRect.top}px`,
        width: `${rowRect?.width ?? screenRect.width}px`,
        height: `${rowHeight}px`,
        lineHeight: `${rowHeight}px`,
        fontFamily: rowStyle?.fontFamily ?? terminal.options.fontFamily,
        fontSize: rowStyle?.fontSize ?? `${terminal.options.fontSize}px`,
        // Copilot can change xterm's default colors with OSC 10/11, without
        // changing options.theme. Use the currently rendered terminal colors.
        color: rowStyle?.color ?? terminal.options.theme?.foreground ?? '#e6edf3',
        background: viewport ? window.getComputedStyle(viewport).backgroundColor : terminal.options.theme?.background ?? '#0b1020',
      })
      copyStatusElement.classList.add('terminal-copy-status-visible')
      copyStatusTimer = window.setTimeout(hideCopyConfirmation, 1_800)
    }

    const clipboardRedraw = new ClipboardRedrawRecovery({
      captureSnapshot: () => normalizeClipboardSnapshot(
        pullLinkAdapter?.serializeSnapshot() ?? serializeAddon.serialize({ scrollback: 0, excludeModes: true }),
      ),
      beginSynchronizedOutput: () => {
        // This runs during the input event, before the gesture reaches the PTY.
        // Incoming process output is therefore queued after the mode change.
        terminal.write('\u001b[?2026h')
      },
      isViewportCollapsed: () => {
        const lines: string[] = []
        for (let row = 0; row < terminal.rows; row += 1) {
          lines.push(terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? '')
        }
        return isClipboardOnlyViewport(lines)
      },
      completeSynchronizedOutput: (snapshot, showCopyStatus) => {
        // A healthy frame already contains Copilot's own status. Only retain
        // its text/row when restoring the snapshot would replace that status.
        const copyStatus = snapshot !== null && showCopyStatus ? readNativeCopyStatus() : null
        hideCopyConfirmation()
        // Ending synchronized-output mode makes xterm paint the completed
        // state once, without exposing Copilot's intermediate blank frame.
        terminal.write(clipboardRedrawOutput(snapshot), () => {
          if (copyStatus) showCopyConfirmation(copyStatus)
        })
      },
      schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
      cancel: (timerId) => window.clearTimeout(timerId),
    })
    clipboardRedrawRef.current = clipboardRedraw
    const nativeCopyGesture = new NativeCopyGestureTracker()
    const clipboardWriteGate = new ClipboardWriteGate()
    // Copilot writes OSC 52 before trying its OS clipboard backend. On the
    // affected Windows releases its quoted cmd.exe -> clip.exe invocation
    // exits with code 1; accepting OSC 52 here gives the embedded terminal
    // the same clipboard fallback that supporting native terminals provide.
    const osc52Disposable = terminal.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52ClipboardWrite(data)
      if (clipboardWriteGate.consumeDecodedWrite(text)) {
        void window.copilotDesktop.copyText(text)

        // Hold xterm rendering across Copilot's first-copy update. Recovery is
        // completed from the actual cursor-home redraw below, not a fixed delay
        // from OSC 52: Copilot 1.0.81 can spend more than 100 ms trying its
        // native clipboard backend before it emits the destructive TUI frame.
        clipboardRedraw.onClipboardCopy()
      }
      // Consume every OSC 52 command. In particular, do not answer clipboard
      // read requests from terminal output and expose desktop clipboard data.
      return true
    })

    // Copilot's top-left cursor move confirms that its destructive first-copy
    // redraw has begun. The healthy snapshot was already captured at OSC 52;
    // Copilot 1.0.81 can mutate cells before this parser boundary is observed.
    const cursorHomeDisposable = terminal.parser.registerCsiHandler({ final: 'H' }, (params) => {
      if (isCursorHome(params)) clipboardRedraw.onCursorHome()
      return false
    })
    const eraseLineDisposable = terminal.parser.registerCsiHandler({ final: 'K' }, () => {
      clipboardRedraw.onEraseLine(terminal.rows)
      return false
    })

    const pullLinkAdapter = installTerminalPullLinks(terminal)
    pullLinks.current = pullLinkAdapter?.visible ?? null
    const preserveRejected = Boolean(pullLinks.current)
    // The toolbar slot is committed alongside the terminal. Link scanning is optional.
    setActionSlot(document.getElementById(terminalPullActionSlot(tabId)))
    const osc8Filter = new Osc8LinkFilter(preserveRejected)
    // Reject unsupported OSC 8 destinations before xterm claims their cell range, so visible paths still fall back to scanLineForLinks.
    const osc8Disposable = terminal.parser.registerOscHandler(8, (data) => !isSupportedOsc8Payload(data)
      && !(preserveRejected && (data === `;${REJECTED_OSC8_URI}` || data === `id=desktop-restore;${REJECTED_OSC8_URI}`)))

    const writePtyOutput = (data: string, sequence: number): void => {
      terminal.write(osc8Filter.filter(data), () => {
        const copyStatusRendered = clipboardRedraw.isAwaitingCopyStatus() && readNativeCopyStatus() !== null
        clipboardRedraw.onOutputParsed(copyStatusRendered)
        voice.output(sequence)
      })
    }

    // A plain click on a path opens the file in a File tab; with Ctrl (Cmd on macOS) it is shown in the file manager.
    const openTarget = (link: TerminalLinkTarget, reveal: boolean) => link.type === 'url'
      ? window.copilotDesktop.openExternalUrl(link.text)
      : window.copilotDesktop.openFile({ tabId }, link.text, { ...(link.line ? { line: link.line } : {}), ...(link.column ? { column: link.column } : {}), ...(reveal ? { reveal } : {}) })
    const openLink = async (link: TerminalLinkTarget, reveal: boolean, shorter: readonly TerminalLinkTarget[] = []): Promise<void> => {
      const request = ++linkRequestRef.current
      setLinkNotice(null)
      // An open that answers at once shows nothing; only one that takes a while says it is still working.
      const slow = setTimeout(() => {
        if (request === linkRequestRef.current) setLinkNotice({ message: link.type === 'url' ? 'Opening link…' : reveal ? 'Revealing file…' : 'Opening file…', tone: 'info', pending: true })
      }, LINK_PROGRESS_DELAY_MS)
      try {
        const started = performance.now()
        let result = await openTarget(link, reveal)
        for (const reading of shorter) {
          if (request !== linkRequestRef.current) return
          if (!result || result.ok || result.reason === 'limit' || performance.now() - started > LINK_RETRY_MS) break
          const next = await openTarget(reading, reveal)
          // A shorter reading that does not open either says nothing new: the notice is about the whole path.
          if (!next || next.ok || next.reason === 'limit') result = next
        }
        if (request !== linkRequestRef.current) return
        if (result && !result.ok) {
          setLinkNotice(result.reason === 'missing'
            ? { message: `File or folder not found or inaccessible: ${link.text}`, tone: 'info' }
            : result.reason === 'limit' ? { message: result.message ?? 'Too many files are open. Close a file tab first.', tone: 'error' }
            : { message: `Only paths within the session workspace can be opened: ${link.text}. Settings > File links can allow others.`, tone: 'error' })
        } else setLinkNotice(null)
      } catch (error) {
        if (request === linkRequestRef.current) {
          setLinkNotice({ message: `Could not ${link.type === 'url' ? 'open link' : reveal ? 'reveal file' : 'open file'}: ${errorMessage(error)}`, tone: 'error' })
        }
      } finally {
        clearTimeout(slow)
      }
    }
    // The click that opens a link is not also Copilot's: see LinkClickGate.
    const linkClick = new LinkClickGate()
    linkClickRef.current = linkClick
    // A release that happens in another window never arrives here: forget the press it would have answered.
    const forgetLinkPress = (): void => { linkClick.reset(); setLinkPreview(null) }
    window.addEventListener('blur', forgetLinkPress)
    const activateLink = (event: MouseEvent, link: TerminalLinkTarget | null, shorter?: readonly TerminalLinkTarget[]): void => {
      if (event.button !== 0 || event.shiftKey || !link || !linkClick.opens()) return
      void openLink(link, event.ctrlKey || event.metaKey, shorter)
    }
    // Copilot renders Markdown destinations as OSC 8 links. xterm only activates HTTP(S) by default.
    terminal.options.linkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, uri) => activateLink(event, parseTerminalHyperlink(uri)),
      hover: (_event, uri) => {
        const link = parseTerminalHyperlink(uri)
        linkClick.hover(link !== null)
        setLinkPreview(link ? formatTerminalLinkPreview(link) : null)
      },
      leave: () => {
        linkClick.hover(false)
        setLinkPreview(null)
      },
    }
    // Use xterm's link provider instead of capturing and replaying left-mouse
    // gestures. Copilot therefore receives native mouse selection and scroll
    // input unchanged while printed URLs and paths remain clickable.
    const linkDisposable = terminal.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const row = bufferLineNumber - 1
        const find = () => findLinksAtRow((line) => terminal.buffer.active.getLine(line), terminal.cols, row)
        const links = find().flatMap((found) => {
          let link = found
          const onRow = link.cells.filter(cell => cell.row === row)
          // Between the rows of a link the CLI broke lie its border, label and scroll bar. Those stay the CLI's.
          const cells = link.joined ? onRow : link.cells
          const first = cells[0]
          const last = cells.at(-1)
          const column = onRow[0]?.column
          if (!first || !last) return []
          const preview = () => setLinkPreview(link.joined && link.type === 'url' ? link.text : null)
          return [{
            text: link.text,
            range: {
              start: { x: first.column + 1, y: first.row + 1 },
              end: { x: last.column + last.width, y: last.row + 1 },
            },
            activate: (event: MouseEvent) => {
              // xterm keeps a link while the pointer rests on its row, also when the CLI has since printed the next one.
              const fresh = find().find(other => other.cells.some(cell => cell.row === row && cell.column === column))
              const shown = link
              link = fresh ?? link
              // An address is opened only as it was shown. The next click opens the one shown now.
              if (link.text !== shown.text && (link.type === 'url' || shown.type === 'url')) preview()
              else activateLink(event, link, link.joined?.shorter)
            },
            hover: () => { linkClick.hover(true); preview() },
            leave: () => { linkClick.hover(false); setLinkPreview(null) },
          }]
        })
        callback(links.length > 0 ? links : undefined)
      },
    })

    const copySelection = (): boolean => {
      if (!terminal.hasSelection()) return false
      void window.copilotDesktop.copyText(terminal.getSelection())
      terminal.clearSelection()
      return true
    }

    // Unmodified mouse gestures belong to Copilot's native TUI. A user can
    // still hold Shift to make an xterm selection; copy that fallback through
    // Electron, while Ctrl+C without an xterm selection reaches Copilot.
    const pullShortcut = (event: KeyboardEvent) => (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
      && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'p'
    const pane = container.closest<HTMLElement>('.session-pane, .session-window') ?? container.closest<HTMLElement>('.session-terminal')
    const paneShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !pullShortcut(event) || container.contains(event.target as Node)
        || !session.current.active || !session.current.focused || document.querySelector('dialog[open], [aria-modal="true"]')) return
      event.preventDefault()
      openPullPicker()
    }
    pane?.addEventListener('keydown', paneShortcut)
    terminal.attachCustomKeyEventHandler((event) => {
      if (pullShortcut(event)) {
        event.preventDefault()
        if (event.type === 'keydown' && !event.repeat) openPullPicker()
        return false
      }
      // Let Chromium dispatch paste; keyup still runs xterm's focus handling.
      if (isNativePasteKey(event)) return false
      // macOS copies with Cmd+C, which never reaches Copilot; Ctrl+C there stays the interrupt key below.
      if (isMac && event.type === 'keydown' && event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'c') {
        return !copySelection()
      }
      if (event.type === 'keydown' && event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'c') {
        if (copySelection()) return false
        // Ctrl+C is Copilot's interrupt key unless a recent native mouse or
        // keyboard selection identifies this invocation as selected-text copy.
        // Never arm the render guard without that bounded evidence.
        if (nativeCopyGesture.consumeSelection()) {
          clipboardWriteGate.authorize()
          clipboardRedraw.onCopyGesture()
        }
      } else if (event.type === 'keydown') {
        nativeCopyGesture.onKeyDown(event.key, event.shiftKey)
      }
      return true
    })

    const handleContextMenu = (event: MouseEvent): void => {
      if (!terminal.hasSelection()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void window.copilotDesktop.showTerminalContextMenu(terminal.getSelection())
    }
    const handleMouseDown = (event: MouseEvent): void => {
      voice.cancel()
      linkClick.press(event.button, event.shiftKey)
      nativeCopyGesture.onMouseDown(event.button, event.shiftKey, event.clientX, event.clientY, event.detail)
      if (event.button === 2 && !terminal.hasSelection()) {
        // Right-click is Copilot's explicit native copy command, unlike the
        // ambiguous Ctrl+C interrupt. Arm it unconditionally so coalesced or
        // off-element drag events cannot leave the first copy unprotected.
        nativeCopyGesture.consumeSelection()
        clipboardWriteGate.authorize()
        clipboardRedraw.onCopyGesture()
      }
    }
    const handleMouseMove = (event: MouseEvent): void => {
      nativeCopyGesture.onMouseMove(event.buttons, event.clientX, event.clientY)
    }
    const handleMouseUp = (event: MouseEvent): void => {
      nativeCopyGesture.onMouseUp(event.button, event.clientX, event.clientY)
    }
    // Only intercept right-click for Shift/xterm selections. Otherwise the
    // mouse sequence remains Copilot-owned and its native selected-text copy
    // reaches this app through the OSC 52 handler above.
    const handlePaste = (event: ClipboardEvent): void => handleTerminalPaste(event, terminal)
    container.addEventListener('paste', handlePaste, true)
    const handleInsertPrompt = (event: Event): void => {
      const detail = (event as CustomEvent<{ tabId?: unknown; text?: unknown; image?: unknown; focus?: unknown; requestId?: unknown }>).detail
      if (detail?.tabId !== tabId) return
      voice.cancel()
      if (typeof detail.requestId === 'string') {
        event.preventDefault()
        void window.copilotDesktop.acceptToolPrompt(detail.requestId, tabId).then(accepted => {
          if (accepted && container.isConnected) terminal.focus()
        }).catch(() => undefined)
        return
      }
      if (detail.image === true) terminal.input('\u001bv', true)
      else if (typeof detail.text === 'string') terminal.paste(promptInsertText(detail.text, terminal.modes.bracketedPasteMode))
      else if (detail.focus !== true) return
      // Acknowledge: the sender learns that a pane in this window took the insert.
      event.preventDefault()
      terminal.focus()
    }
    window.addEventListener(INSERT_PROMPT_EVENT, handleInsertPrompt)
    container.addEventListener('mousedown', handleMouseDown, true)
    container.addEventListener('mousemove', handleMouseMove, true)
    container.addEventListener('mouseup', handleMouseUp, true)
    container.addEventListener('contextmenu', handleContextMenu, true)

    const sendInput = (data: string, cursorReport: boolean): void => {
      if (!data || data === '\u001b[200~\u001b[201~') return
      const confirmVoice = session.current.retryCodexVoice ? voice.input(data) : undefined
      const context = data === '\r' ? requestGitCursorContext(tabId) : undefined
      void window.copilotDesktop.writeTab(tabId, data, context?.text, cursorReport).then(
        result => {
          confirmVoice?.(result.voiceArmed === true)
          context?.complete?.(result.gitCursorContextAttached)
        },
        () => {
          confirmVoice?.(false)
          context?.complete?.(false)
        },
      )
    }
    // xterm synchronously emits focus reports from its textarea handlers.
    // Capture the other end of the transition before those handlers run.
    let editTransition = false
    const noteFocus = (event: FocusEvent) => {
      const other = event.relatedTarget
      editTransition = terminal.modes.sendFocusMode && other instanceof Element
        && !!pane?.contains(other) && !!other.closest('.edit-toggle, .pending-edit')
    }
    container.addEventListener('blur', noteFocus, true)
    container.addEventListener('focus', noteFocus, true)
    const terminalData = onTerminalData(terminal, (produced, cursorReport) => {
      if (produced === '\u001b[I' || produced === '\u001b[O') {
        const suppress = editTransition || previewFocusTransition.current
        editTransition = false
        if (suppress) return
      }
      for (const data of linkClick.filter(produced)) sendInput(data, cursorReport)
    })

    // Subscribe before fetching the backlog so startup output cannot fall in
    // the gap between those operations.
    // Historic OSC 52 commands must not overwrite today's clipboard.
    const replay = new TerminalReplay(data => terminal.write(osc8Filter.filter(historyLineEndings(stripOsc52Commands(data)))), writePtyOutput)
    const unsubscribe = window.copilotDesktop.onTabOutput((payload) => {
      if (payload.tabId === tabId) replay.push(payload)
    })
    void replay.join(window.copilotDesktop.getTabSnapshot(tabId))

    let fitFrame = 0
    const fitTerminal = (): void => {
      // A resize invalidates the fallback's captured row geometry. Copilot
      // redraws the footer for the new terminal size itself.
      hideCopyConfirmation()
      cancelAnimationFrame(fitFrame)
      fitFrame = requestAnimationFrame(() => {
        // display:none panes have no usable geometry. Preserve their last
        // viewport instead of sending hidden/placeholder sizes to Copilot.
        if (container.clientWidth === 0 || container.clientHeight === 0) return
        if (stoppedRef.current && hasTextRef.current) return
        fitAddon.fit()
        void window.copilotDesktop.resizeTab(tabId, terminal.cols, terminal.rows)
      })
    }
    refitRef.current = fitTerminal
    const resizeObserver = new ResizeObserver(fitTerminal)
    resizeObserver.observe(container)

    return () => {
      voice.cancel()
      voiceRetry.current = null
      cancelOnResize.dispose()
      container.removeEventListener('focusout', voice.cancel)
      container.removeEventListener('blur', noteFocus, true)
      container.removeEventListener('focus', noteFocus, true)
      window.removeEventListener('blur', voice.cancel)
      document.removeEventListener('visibilitychange', voice.cancel)
      linkRequestRef.current++
      replay.dispose()
      unsubscribe()
      cancelAnimationFrame(fitFrame)
      window.clearTimeout(copyStatusTimer)
      clipboardRedraw.dispose()
      clipboardWriteGate.clear()
      if (clipboardRedrawRef.current === clipboardRedraw) clipboardRedrawRef.current = null
      resizeObserver.disconnect()
      container.removeEventListener('paste', handlePaste, true)
      window.removeEventListener(INSERT_PROMPT_EVENT, handleInsertPrompt)
      window.removeEventListener('blur', forgetLinkPress)
      linkClickRef.current = null
      closePull()
      pane?.removeEventListener('keydown', paneShortcut)
      pullLinks.current = null
      container.removeEventListener('mousedown', handleMouseDown, true)
      container.removeEventListener('mousemove', handleMouseMove, true)
      container.removeEventListener('mouseup', handleMouseUp, true)
      container.removeEventListener('contextmenu', handleContextMenu, true)
      linkDisposable.dispose()
      scrollbackRender.dispose()
      writeParsedDisposable.dispose()
      if (hasText) onHasTextChangeRef.current?.(false)
      hasTextRef.current = false
      refitRef.current = null
      osc52Disposable.dispose()
      osc8Disposable.dispose()
      osc8Filter.reset()
      cursorHomeDisposable.dispose()
      terminalData.dispose()
      eraseLineDisposable.dispose()
      copyStatusElement.remove()
      scrollAnchor.dispose()
      scrollAnchorRef.current = null
      terminal.dispose()
    }
    // Intentionally only re-run when the bound tab changes: this effect owns
    // the terminal instance's full lifecycle for the tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId])

  useEffect(() => { voiceRetry.current?.cancel() }, [active, focused, stopped, sessionProcessId, retryCodexVoice])

  useEffect(() => {
    // A restart replaces the Copilot process without replacing this keyed
    // TerminalPane. Re-arm its per-process first-copy workaround whenever the
    // process id changes (including the intermediate null starting state).
    clipboardRedrawRef.current?.rearm()
    // The old process's reprint is not coming any more.
    scrollAnchorRef.current?.reset()
  }, [sessionProcessId])

  useEffect(() => { closePull() }, [active, focused, sessionProcessId, tabId, workspaceId, wslDistro, stopped])

  useEffect(() => {
    // Invalidate pending clicks as well as the visible notice when switching
    // tabs; a late filesystem response must not resurrect the old message.
    linkRequestRef.current++
    setLinkNotice(null)
    setLinkPreview(null)
    // A link press held when the tab was switched away has lost its release; it must not reach the CLI later.
    linkClickRef.current?.reset()
  }, [active, tabId])

  useEffect(() => {
    // "Opening…" stays for as long as the open is pending; what it ends in is shown for a while, then removed.
    if (!linkNotice || linkNotice.pending) return
    const timer = setTimeout(() => setLinkNotice(current => current === linkNotice ? null : current), LINK_NOTICE_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [linkNotice])

  useEffect(() => {
    if (!active) return
    if (!(stopped && hasTextRef.current)) fitRef.current?.fit()
    // A stopped session's notice holds the focus (its Resume button); the terminal takes it back once it runs.
    if (focused && !stopped && !pullOpen.current) terminalRef.current?.focus()
  }, [active, focused, stopped])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    if (!stopped) {
      if (!wasStoppedRef.current) return
      // The session runs again: take the pane's real size, and tell the new process.
      wasStoppedRef.current = false
      container.scrollTop = 0
      container.scrollLeft = 0
      refitRef.current?.()
      return
    }
    wasStoppedRef.current = true
    // The end of the output, where a failing CLI says why, is what shows above the notice.
    const frame = requestAnimationFrame(() => { container.scrollTop = container.scrollHeight })
    return () => cancelAnimationFrame(frame)
  }, [stopped, active])

  return <div className={`terminal-pane${active ? ' terminal-pane-active' : ''}`}>
    {active && voiceRetryNumber !== null && <div className="terminal-link-preview" role="status">
      Retrying Codex voice ({voiceRetryNumber}/{VOICE_RETRY_DELAYS.length}). Press Esc to cancel.
    </div>}
    {active && linkNotice && <OperationError message={linkNotice.message} tone={linkNotice.tone} className="terminal-link-error"
      onDismiss={() => { linkRequestRef.current++; setLinkNotice(null) }} />}
    {active && voiceRetryNumber === null && linkPreview && <div className="terminal-link-preview" role="status">{linkPreview}</div>}
    {active && focused && actionSlot && createPortal(<button type="button" className="icon-button terminal-pull-action" onMouseDown={event => event.preventDefault()} onClick={openPullPicker}
      aria-label="Preview GitHub PR" title={`Preview GitHub PR (${isMac ? 'Cmd' : 'Ctrl'}+Shift+P)`}><GitPullRequest size={16} aria-hidden="true" /></button>, actionSlot)}
    {active && focused && pullView && <TerminalPullPreview view={pullView} workspaceId={workspaceId} wslDistro={wslDistro} onSelect={selectPull}
      onMore={loadPulls} onBack={backToPulls} onClose={() => closePull(true)} changeFocus={changePreviewFocus} />}
    <div ref={containerRef} className={`terminal-viewport${stopped ? ' terminal-viewport-stopped' : ''}`} />
    {active && conversation && <ConversationPane
      key={JSON.stringify([tabId, workspaceId, wslDistro, conversation.cli, sessionProcessId, conversation.lastSessionId, conversation.catalogId])}
      tab={conversation} terminal={terminalRef} />}
  </div>
}
