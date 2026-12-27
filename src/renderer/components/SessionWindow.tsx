import { SessionStatus } from './SessionStatus.js'
import { useState } from 'react'
import type { JSX, ReactNode } from 'react'
import type { DesktopControlTabView, DesktopSendAvailability, DesktopSessionTab } from '../../main/types.js'
import { SessionTitleButton } from './SessionTitleButton.js'
import { BrowserIcon, KeepGoingIcon } from './Icons.js'
import { CodexTerminalControl } from './CodexTerminalControl.js'
import { DesktopControlPanel, DesktopControlToggle, showDesktopControl } from './DesktopControlPanel.js'
import { SessionTerminal } from './SessionTerminal.js'
import { UnsentInput } from './UnsentInput.js'
import { terminalPullActionSlot } from '../terminal-pr-preview-events.js'
import { WslSessionInfo } from './WslSessionInfo.js'
import { AttachFiles } from './WslFiles.js'
import { OperationError } from './OperationError.js'
import { BundledSkillsMenu } from './BundledSkillsMenu.js'
import { bundledSkillsPickerShown } from '../../main/bundled-skills.js'
import { KeepGoingBar } from './KeepGoingBar.js'
import { keepGoingAvailable, scheduleRecipient } from '../keep-going-format.js'
import { sideChatBadge } from '../../main/side-chat.js'
import { sessionCloseButtonLabel, sessionCloseButtonTitle, shouldSkipCloseConfirm, type SessionCloseOptions } from '../session-close-confirm.js'
import type { KeepGoingView } from '../../main/keep-going.js'
import type { ScheduleView } from '../../main/workflow-schedules.js'

export function SessionWindow({ active = true, focused = true, multipleDocuments, toolsControl, gitControl, onManageSkillPacks, tab, tabs, error, onReturn, onClose, onRestart, onShowLog, onChooseFolder, onDismissError, desktopControl, keepGoing, desktopSendAvailability, schedules = [], scheduleError = null, chatControl }: {
  tab: DesktopSessionTab
  tabs?: readonly Pick<DesktopSessionTab, 'id' | 'status'>[]
  active?: boolean
  focused?: boolean
  scheduleError?: string | null
  keepGoing?: KeepGoingView | undefined
  desktopSendAvailability?: DesktopSendAvailability | undefined
  schedules?: readonly ScheduleView[]
  desktopControl?: { allowed: boolean; ready: boolean; view: DesktopControlTabView | undefined }
  error: string | null
  onManageSkillPacks?: (tab: DesktopSessionTab) => void
  multipleDocuments?: boolean
  toolsControl?: ReactNode
  gitControl?: ReactNode
  chatControl?: ReactNode
  onReturn: () => void
  onClose?: (options?: SessionCloseOptions) => void
  onRestart: () => void
  onShowLog: () => void
  onChooseFolder?: () => void
  onDismissError?: () => void
}): JSX.Element {
  const [toolError, setToolError] = useState<string | null>(null)
  const [desktopPanel, setDesktopPanel] = useState(false)
  const [keepGoingPanel, setKeepGoingPanel] = useState(false)
  const keepGoingShown = keepGoingAvailable(tab) && (keepGoingPanel || keepGoing !== undefined
    || schedules.some(view => view.sessionId === scheduleRecipient(tab) && (view.state === 'active' || view.pending !== null)))
  const showDesktop = desktopControl && showDesktopControl(tab, desktopControl.allowed, desktopControl.ready, desktopControl.view)
  const hasTools = Boolean(toolsControl)
  const wslInfo = tab.wslDistro && !tab.remote && (
    <WslSessionInfo tab={tab} distro={tab.wslDistro} tools={tab.wslSessionTools} chat={tab.wslChat} cli={tab.cli ?? 'copilot'}
      allowAll={tab.otherCliConfig?.approval === 'allow-all'} shellOnly={tab.terminalShellOnly === true} detached />
  )
  return <main className="session-window" aria-label={`Session window: ${tab.title}`}>
    <header className="session-pane-header">
      <span className="session-pane-title" title={tab.title}>{tab.title}</span>
      {hasTools && wslInfo}
      {toolsControl}
      <SessionTitleButton key={tab.id} tab={tab} onError={setToolError} />
      {tab.wslDistro && tab.remote && <span className="side-chat-badge">Remote via WSL · {tab.wslDistro}</span>}
      {!hasTools && wslInfo}
      {tab.wslDistro && !tab.remote && <AttachFiles tab={tab} />}
      {gitControl}
      <span className="terminal-pull-action-slot" id={terminalPullActionSlot(tab.id)} />
      <span className="session-browser-actions">
        {(!multipleDocuments || (!tab.remote && !tab.sideChat)) && <button type="button" className="icon-button"
          aria-label="Show browser" title="Bring this session's browser page forward"
          onClick={() => { void window.copilotDesktop.showBrowserInMain(tab.id).catch(error => setToolError(String(error))) }}><BrowserIcon /></button>}
        {chatControl}
        {!tab.remote && <button type="button" className="icon-button session-restart" aria-label={`Restart ${tab.title}`} title="Restart session"
          disabled={tab.status === 'starting' || tab.status === 'stopping'} onClick={onRestart}>↻</button>}
        {showDesktop && <DesktopControlToggle view={desktopControl!.view} open={desktopPanel} onToggle={() => setDesktopPanel(open => !open)} />}
      </span>
      {keepGoingAvailable(tab) && <button type="button" className="icon-button session-keep-going-toggle" aria-pressed={keepGoingShown}
        aria-label={`Keep going and scheduled prompts for ${tab.title}`} title="Keep going and scheduled prompts" onClick={() => setKeepGoingPanel(open => !open)}><KeepGoingIcon /></button>}
      {bundledSkillsPickerShown(tab) && <BundledSkillsMenu tab={tab} onManage={onManageSkillPacks} />}
      <span className="session-window-statuses">
        <CodexTerminalControl tab={tab} onError={setToolError} />
        <span role="status"><SessionStatus tab={tab} reserveWidth /></span>
      </span>
      {tab.sideChat && <span className="side-chat-badge" title={tab.permissionWarning ?? undefined}>{sideChatBadge(tab)}</span>}
      {!multipleDocuments && <button type="button" onClick={onReturn} title="Close window without stopping the session (Ctrl+W)">Return to main window</button>}
      {multipleDocuments && onClose && <button type="button" className="icon-button session-close"
        data-close-session-id={tab.id}
        onMouseDown={(event) => { if (event.shiftKey) event.preventDefault() }}
        onClick={(event) => onClose({ skipConfirm: shouldSkipCloseConfirm(event), source: 'window' })}
        aria-label={`${sessionCloseButtonLabel(tab)} ${tab.title}`}
        title={sessionCloseButtonTitle(tab, tabs)}>×</button>}
    </header>
    {showDesktop && desktopPanel && <DesktopControlPanel tab={tab} allowed={desktopControl!.allowed} ready={desktopControl!.ready} view={desktopControl!.view} />}
    {keepGoingShown && <KeepGoingBar key={scheduleRecipient(tab) ?? tab.id} tab={tab} loop={keepGoing} availability={desktopSendAvailability} schedules={schedules} storeError={scheduleError} />}
    {toolError && <OperationError message={toolError} onDismiss={() => setToolError(null)} />}
    {error && <OperationError message={error} {...(onDismissError ? { onDismiss: onDismissError } : {})} />}
    <UnsentInput tab={tab} />
    <SessionTerminal tab={tab} active={active} focused={focused} onRestart={onRestart} onShowLog={onShowLog} onChooseFolder={onChooseFolder} />

  </main>
}
