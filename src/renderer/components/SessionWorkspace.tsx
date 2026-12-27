import { GitFork } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { JSX, ReactNode } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import { visibleSessionTabs } from '../../main/session-tab-machine.js'
import { sessionCliLabel } from '../../main/session-cli.js'
import { isSideChatOtherCli, sideChatBadge } from '../../main/side-chat.js'
import { SessionTerminal } from './SessionTerminal.js'
import { terminalPullActionSlot } from '../terminal-pr-preview-events.js'
import { WslSessionInfo } from './WslSessionInfo.js'
import { AttachFiles } from './WslFiles.js'
import { ImportedContext } from './ImportedContext.js'
import { UnsentInput } from './UnsentInput.js'
import { terminalLayout } from '../tool-dock-state.js'
import { resolveCompactVisibleTabId } from '../peek-state.js'
import { BrowserIcon, GitBranchIcon, KeepGoingIcon, SideChatIcon } from './Icons.js'
import { OperationError } from './OperationError.js'
import { SessionTitleButton } from './SessionTitleButton.js'
import { CodexTerminalControl } from './CodexTerminalControl.js'
import { DesktopControlPanel, DesktopControlToggle, showDesktopControl } from './DesktopControlPanel.js'
import type { DesktopControlTabView, DesktopSendAvailability } from '../../main/types.js'
import { bundledSkillsPickerShown } from '../../main/bundled-skills.js'
import { BundledSkillsMenu } from './BundledSkillsMenu.js'
import { sessionCloseButtonTitle, shouldSkipCloseConfirm, type SessionCloseOptions } from '../session-close-confirm.js'
import { KeepGoingBar } from './KeepGoingBar.js'
import { keepGoingAvailable, scheduleRecipient } from '../keep-going-format.js'
import type { KeepGoingView } from '../../main/keep-going.js'
import type { ScheduleView } from '../../main/workflow-schedules.js'

interface SessionWorkspaceProps {
  /** Keep the document's own toolbar while sharing the split and reviewer panes. */
  renderDocument?: ((visible: boolean, focused: boolean) => JSX.Element) | undefined
  tabs: DesktopSessionTab[]
  activeTabId: string | null
  activeProfileId?: string | null
  canOpenTab: boolean
  onActivate: (tabId: string) => void
  onFork: (tab: DesktopSessionTab) => void
  onClose: (tabId: string, options?: SessionCloseOptions) => void
  onRestart: (tabId: string) => void
  /** Clear the named saved settings of a tab that could not launch with them, then start it again. */
  onUseCliSettings?: (tabId: string, keys: string[]) => void
  onChooseFolder?: (tabId: string) => void
  onShowLog: (tabId: string) => void
  onCreate: () => void
  /** Project tools live in the existing session toolbar; also available with no sessions. */
  toolsControl?: ReactNode
  onManageSkillPacks?: (tab: DesktopSessionTab) => void
  chatControl?: ReactNode
  documentWindows?: string[] | null
  poppedOutTabIds?: string[]
  /** Native popovers paint above the app's overlays. Unmount them while a dialog or tools cover the session. */
  toolbarObscured?: boolean
  onPopOut?: (tabId: string) => void
  /** Browser controls select a session in the shared tools dock. */
  browserOpenId?: string | null
  onOpenBrowser?: (tabId: string) => void
  /** Git panel toggle in the main session's header. Omitted where the panel is not available. */
  gitOpen?: boolean
  onToggleGit?: () => void
  /** Desktop control: allowed in Settings, which sessions started with its helper, and each session's state. */
  desktopControlAllowed?: boolean
  desktopControlReadyTabIds?: string[]
  desktopControl?: Record<string, DesktopControlTabView>
  /** Keep going loops and scheduled prompts, for each Copilot pane's bar. */
  keepGoing?: readonly KeepGoingView[]
  desktopSendAvailability?: Record<string, DesktopSendAvailability>
  schedules?: readonly ScheduleView[]
  scheduleError?: string | null
  /** Optional temporary reviewer tab being peeked in the right-hand split pane without leaving the host tab. */
  peekTabId?: string | null
  /** Renderer-local keyboard focus when the user focuses a peeked temporary reviewer pane. */
  focusedPeekTabId?: string | null
  onFocusPeek?: (tabId: string | null) => void
  onClearPeek?: () => void
}

function savedSplit(): number {
  try {
    const value = Number(localStorage.getItem('side-chat-split') ?? 55)
    return Number.isFinite(value) ? Math.min(75, Math.max(25, value)) : 55
  } catch { return 55 }
}

export function SessionWorkspace({ renderDocument, onManageSkillPacks, tabs, activeTabId, activeProfileId = null, canOpenTab, onActivate, onFork, onClose, onRestart, onUseCliSettings, onChooseFolder, onShowLog, onCreate, toolsControl, chatControl, documentWindows, poppedOutTabIds = [], toolbarObscured = false, onPopOut, browserOpenId = null, onOpenBrowser, gitOpen = false, onToggleGit, desktopControlAllowed = false, desktopControlReadyTabIds = [], desktopControl = {}, keepGoing = [], desktopSendAvailability = {}, schedules = [], scheduleError = null, peekTabId = null, focusedPeekTabId = null, onFocusPeek, onClearPeek }: SessionWorkspaceProps): JSX.Element {
  const [terminalError, setTerminalError] = useState<{ id: string; message: string } | null>(null)
  const { main, side } = visibleSessionTabs({ tabs, activeTabId }, peekTabId, activeProfileId)
  const effectiveFocusedPeekId = focusedPeekTabId && focusedPeekTabId === peekTabId ? focusedPeekTabId : null
  const focusedTabId = effectiveFocusedPeekId ?? activeTabId
  const activatePane = (tab: DesktopSessionTab): void => {
    if (tab.tempReviewer) {
      onFocusPeek?.(tab.id)
      return
    }
    if (effectiveFocusedPeekId !== null) onFocusPeek?.(null)
    if (tab.id !== activeTabId) onActivate(tab.id)
  }
  const [split, setSplit] = useState(savedSplit)
  const [desktopPanels, setDesktopPanels] = useState<ReadonlySet<string>>(new Set())
  const [keepGoingPanels, setKeepGoingPanels] = useState<ReadonlySet<string>>(new Set())
  const toggleKeepGoingPanel = (tabId: string): void => setKeepGoingPanels(previous => { const next = new Set(previous); if (next.has(tabId)) next.delete(tabId); else next.add(tabId); return next })
  /** Shown when opened, and always while the session has a loop or a schedule. */
  const keepGoingShown = (tab: DesktopSessionTab): boolean => keepGoingAvailable(tab) && (keepGoingPanels.has(tab.id)
    || keepGoing.some(view => view.tabId === tab.id) || schedules.some(view => view.sessionId === scheduleRecipient(tab) && (view.state === 'active' || view.pending !== null)))
  const toggleDesktopPanel = (tabId: string): void => setDesktopPanels(open => {
    const next = new Set(open)
    if (!next.delete(tabId)) next.add(tabId)
    return next
  })
  const areaRef = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  useEffect(() => {
    const element = areaRef.current
    if (!element) return
    const measure = (): void => {
      const width = Math.round(element.getBoundingClientRect().width)
      if (width > 0) setAvailable(width)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [])
  const layout = terminalLayout(available, side !== null, split)
  const showSplit = side !== null && !layout.single
  const standaloneReviewer = Boolean(main?.tempReviewer && !side)
  const hasTopBar = Boolean((side && layout.single) || (standaloneReviewer && toolsControl))
  const compactActiveId = resolveCompactVisibleTabId({ main, side, focusedTabId, single: layout.single })
  const dragging = useRef<number | null>(null)
  const updateSplit = (value: number): void => {
    const next = Math.min(75, Math.max(25, value))
    setSplit(next)
    try { localStorage.setItem('side-chat-split', String(next)) } catch { /* Keep the in-memory size. */ }
  }

  return (
    <div ref={areaRef} className={`terminal-area${showSplit ? ' terminal-area-split' : ''}`}
      style={{ gridTemplateColumns: showSplit ? `minmax(0, ${layout.split}fr) 6px minmax(0, ${100 - layout.split}fr)` : 'minmax(0, 1fr)', gridTemplateRows: hasTopBar ? 'auto minmax(0, 1fr)' : 'minmax(0, 1fr)' }}>
      {side && layout.single && <nav className="compact-session-switch" aria-label="Visible terminal">
        {[main, side].map(tab => tab && <button type="button" key={tab.id} aria-pressed={tab.id === compactActiveId} onClick={() => activatePane(tab)}>{tab.tempReviewer ? 'Temp reviewer: ' : tab.sideChat ? 'Side chat: ' : ''}{tab.title}</button>)}
      </nav>}
      {standaloneReviewer && toolsControl && (
        <div className="standalone-tools-bar" role="toolbar" aria-label="Workspace tools">
          {toolsControl}
        </div>
      )}
      {!main && !side && (
        <div className="empty-state">
          <p>No sessions are open.</p>
          <button type="button" onClick={onCreate}>Start a session</button>
          {toolsControl}
        </div>
      )}
      {/* Keep every terminal under the same keyed parent. Docking, focusing,
          hiding, and closing a neighbor must not remount another xterm. */}
      {tabs.map((tab) => {
        const visible = layout.single && side ? tab.id === compactActiveId : tab.id === main?.id || tab.id === side?.id
        const focused = tab.id === focusedTabId
        const busy = tab.status === 'starting' || tab.status === 'stopping'
        const canForkTab = tab.status === 'running' && !!tab.lastSessionId && tab.activity !== 'working'
          && tab.screenActivity !== 'working' && tab.screenActivity !== 'approval-needed'
        const desktopReady = desktopControlReadyTabIds.includes(tab.id)
        const showDesktop = showDesktopControl(tab, desktopControlAllowed, desktopReady, desktopControl[tab.id])
        return (
          <section key={tab.id} className={`session-pane${visible ? ' session-pane-visible' : ''}${focused ? ' session-pane-focused' : ''}`}
            style={{ gridColumn: showSplit && tab.id === side?.id ? 3 : 1, gridRow: hasTopBar ? 2 : 1 }}
            aria-label={`${tab.tempReviewer ? 'Temporary reviewer' : tab.sideChat ? 'Side chat' : 'Main session'}: ${tab.title}`}
            onFocusCapture={() => { if (!focused) activatePane(tab) }}
            onPointerDown={() => { if (!focused) activatePane(tab) }}>
            {renderDocument && !tab.tempReviewer ? renderDocument(visible, focused) : <>
            <header className="session-pane-header">
              <span className="session-pane-title" title={tab.title}>{tab.title}
                {tab.cli && <span className="session-cli-chip" title={`This tab runs ${sessionCliLabel(tab.cli)}${tab.cliVersion ? ` ${tab.cliVersion}` : ''}`}>{sessionCliLabel(tab.cli)}</span>}
                {(tab.worktree ?? tab.wslWorktree) && <span className="session-worktree-chip" title={`Worktree ${(tab.worktree ?? tab.wslWorktree)!.path}`}>⎇ {(tab.worktree ?? tab.wslWorktree)!.branch ?? (tab.worktree ?? tab.wslWorktree)!.name}</span>}
              </span>
              {!poppedOutTabIds.includes(tab.id) && <SessionTitleButton tab={tab}
                onError={message => setTerminalError(message ? { id: tab.id, message } : null)} />}
              {!tab.tempReviewer && !tab.reviewer && toolsControl}
              <span className="terminal-pull-action-slot" id={terminalPullActionSlot(tab.id)} />
              {tab.wslDistro && visible && (tab.remote || toolbarObscured || poppedOutTabIds.includes(tab.id)
                ? <span className="side-chat-badge">{tab.remote && 'Remote via '}WSL · {tab.wslDistro}</span>
                : <WslSessionInfo tab={tab} distro={tab.wslDistro} tools={tab.wslSessionTools} chat={tab.wslChat} cli={tab.cli ?? 'copilot'} allowAll={tab.otherCliConfig?.approval === 'allow-all'} shellOnly={tab.terminalShellOnly === true} />)}
              {tab.wslDistro && !tab.remote && visible && !poppedOutTabIds.includes(tab.id) && <AttachFiles tab={tab} />}
              {!poppedOutTabIds.includes(tab.id) && <CodexTerminalControl tab={tab}
                onError={message => setTerminalError(message ? { id: tab.id, message } : null)} />}
              {bundledSkillsPickerShown(tab) && !poppedOutTabIds.includes(tab.id) && <BundledSkillsMenu tab={tab} onManage={onManageSkillPacks} />}
              {onToggleGit && !tab.sideChat && !tab.tempReviewer && !tab.reviewer && (
                <button type="button" className="icon-button session-git-toggle" aria-pressed={gitOpen} aria-label={gitOpen ? 'Hide Git panel' : 'Show Git panel'}
                  title="Git (Ctrl+Shift+G)" onClick={onToggleGit}><GitBranchIcon /></button>
              )}
              <span className="session-browser-actions">
                {onOpenBrowser && !tab.tempReviewer && !tab.reviewer && <button type="button" className="icon-button session-browser-toggle" aria-expanded={browserOpenId === tab.id} aria-label="Open browser"
                  title="Browser" onClick={() => onOpenBrowser(tab.id)}><BrowserIcon /></button>}
                {tab.id === main?.id && chatControl}
                {!tab.remote && !tab.tempReviewer && !tab.reviewer && (
                  <button type="button" className="icon-button session-restart" disabled={busy} onClick={() => onRestart(tab.id)}
                    aria-label={`Restart ${tab.title}`}
                    title="Restart this session, keeping the same conversation, its model and its saved permissions">↻</button>
                )}
                {showDesktop && (
                  <DesktopControlToggle view={desktopControl[tab.id]} open={desktopPanels.has(tab.id)} onToggle={() => toggleDesktopPanel(tab.id)} />
                )}
              </span>
              {keepGoingAvailable(tab) && <button type="button" className="icon-button session-keep-going-toggle" aria-pressed={keepGoingShown(tab)}
                aria-label={`Keep going and scheduled prompts for ${tab.title}`} title="Keep going and scheduled prompts" onClick={() => toggleKeepGoingPanel(tab.id)}><KeepGoingIcon /></button>}
              {!documentWindows && onPopOut && !tab.tempReviewer && !tab.reviewer && <button type="button" className="icon-button" title="Open in new window" aria-label={`Open ${tab.title} in new window`} onClick={() => onPopOut(tab.id)}>↗</button>}
              {tab.tempReviewer ? (
                <>
                  <span className="side-chat-badge" title={`Temporary reviewer for ${tab.tempReviewer.repository} ${tab.tempReviewer.prLabel}`}>Temp reviewer</span>
                  {onClearPeek && peekTabId === tab.id && (
                    <button type="button" className="meeting-bar-button" onClick={onClearPeek}
                      aria-label={`Hide ${tab.title}`} title="Hide reviewer pane — keep the review running in the background">Hide</button>
                  )}
                </>
              ) : tab.reviewer ? (
                <span className="side-chat-badge" title="Sandboxed pull request review session">PR reviewer</span>
              ) : tab.sideChat ? (
                <span className="side-chat-badge" title={tab.permissionWarning ?? 'Only file-view and search tools are exposed to the model; not an OS sandbox.'}>{sideChatBadge(tab)}</span>
              ) : !tab.remote && tab.cli === 'antigravity' ? (
                <button type="button" className="icon-button session-fork" aria-label="Fork into new tab"
                  disabled={!canOpenTab || !canForkTab}
                  title={!canOpenTab ? 'Close a tab before forking' : !canForkTab ? 'Wait for a saved, idle Antigravity session'
                    : 'Copy this conversation into a new tab with normal workspace permissions'}
                  onClick={() => onFork(tab)}><GitFork size={16} aria-hidden="true" /></button>
              ) : !tab.remote && (!tab.cli || isSideChatOtherCli(tab.cli)) && (
                <button type="button" className="icon-button session-fork" aria-label="Fork into side chat"
                  disabled={busy || !canOpenTab || side !== null || !tab.canFork || tab.status === 'dormant' || tab.status === 'completed' || tab.status === 'crashed'}
                  title={tab.wslDistro && (tab.status === 'dormant' || tab.status === 'completed' || tab.status === 'crashed')
                    ? 'Start this session to fork a side chat'
                    : !tab.canFork
                    ? (tab.cli ? `Update ${sessionCliLabel(tab.cli)} and restart this session to fork a side chat` : `Requires Copilot CLI 1.0.82 or newer${tab.wslDistro ? ' in this distribution' : ''}; update and restart this session`)
                    : side ? 'Close the existing side chat before forking again'
                      : 'Copy saved conversation history into an independent right-hand pane'}
                  onClick={() => onFork(tab)}><SideChatIcon /></button>
              )}
              <button type="button" className="icon-button session-close"
                data-close-session-id={tab.id}
                onMouseDown={(event) => { if (event.shiftKey) event.preventDefault() }}
                onClick={(event) => onClose(tab.id, { skipConfirm: shouldSkipCloseConfirm(event), source: 'header' })}
                aria-label={`Close ${tab.sideChat ? 'side chat ' : ''}${tab.title}`}
                title={sessionCloseButtonTitle(tab, tabs)}>×</button>
            </header>
            {terminalError?.id === tab.id && <OperationError message={terminalError.message} onDismiss={() => setTerminalError(null)} />}
            <ImportedContext tab={tab} poppedOut={poppedOutTabIds.includes(tab.id)} />
            <UnsentInput tab={tab} />
            {tab.cli && tab.otherCliBlocked && tab.otherCliBlocked.length > 0 && (
              <div className="other-cli-blocked" role="alert">
                <p>
                  {sessionCliLabel(tab.cli)} did not start with this tab&rsquo;s saved settings:{' '}
                  {tab.otherCliBlocked.map((field) => `${field.label} “${field.value}” (${field.reason})`).join('; ')}.
                  {tab.status !== 'dormant' && tab.status !== 'crashed' && tab.status !== 'completed' ? ' The current session keeps running.' : ''}
                </p>
                {onUseCliSettings && (
                  <button type="button" disabled={busy}
                    onClick={() => onUseCliSettings(tab.id, tab.otherCliBlocked!.map((field) => field.key))}>
                    Use {sessionCliLabel(tab.cli)} settings for {tab.otherCliBlocked.length === 1 ? 'this' : 'these'} and start
                  </button>
                )}
              </div>
            )}
            {showDesktop && desktopPanels.has(tab.id) && (
              <DesktopControlPanel tab={tab} allowed={desktopControlAllowed} ready={desktopReady} view={desktopControl[tab.id]} />
            )}
            {keepGoingShown(tab) && !poppedOutTabIds.includes(tab.id) && <KeepGoingBar key={scheduleRecipient(tab) ?? tab.id} tab={tab} loop={keepGoing.find(view => view.tabId === tab.id)}
              availability={desktopSendAvailability[tab.id]} schedules={schedules} storeError={scheduleError} />}
            {/* A popped-out session shows its terminal and its stopped notice in its own window only. */}
            {poppedOutTabIds.includes(tab.id) ? (
              <div className="session-terminal">
                <div className="empty-state"><p>{documentWindows && !documentWindows.includes(tab.id)
                  ? 'This session window is closed.' : 'This session is open in another window.'}</p>
                  <button type="button" onClick={() => onActivate(tab.id)}>Show session window</button>
                </div>
              </div>
            ) : <SessionTerminal tab={tab} active={visible} focused={focused} onRestart={() => onRestart(tab.id)} onShowLog={() => onShowLog(tab.id)}
              onChooseFolder={onChooseFolder ? () => onChooseFolder(tab.id) : undefined} />}
          </>}
          </section>
        )
      })}
      {showSplit && (
        <div className="side-chat-divider" role="separator" aria-label="Resize side chat" aria-orientation="vertical"
          aria-valuenow={Math.round(layout.split)} aria-valuemin={25} aria-valuemax={75} tabIndex={0}
          onPointerDown={(event) => {
            event.preventDefault()
            dragging.current = event.pointerId
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            if (dragging.current !== event.pointerId) return
            const bounds = areaRef.current?.getBoundingClientRect()
            if (bounds?.width) updateSplit((event.clientX - bounds.left) / bounds.width * 100)
          }}
          onPointerUp={(event) => {
            dragging.current = null
            event.currentTarget.releasePointerCapture(event.pointerId)
          }}
          onLostPointerCapture={() => { dragging.current = null }}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            updateSplit(event.key === 'Home' ? 25 : event.key === 'End' ? 75 : split + (event.key === 'ArrowLeft' ? -2 : 2))
          }} />
      )}
    </div>
  )
}
