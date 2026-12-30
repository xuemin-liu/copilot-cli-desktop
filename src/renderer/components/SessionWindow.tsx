import { useState } from 'react'
import type { JSX, ReactNode } from 'react'
import type { DesktopControlTabView, DesktopSendAvailability, DesktopSessionTab } from '../../main/types.js'
import { BrowserIcon } from './Icons.js'
import { DesktopControlPanel, DesktopControlToggle, showDesktopControl } from './DesktopControlPanel.js'
import type { SessionCloseOptions } from '../session-close-confirm.js'
import { SessionToolbar } from './SessionToolbar.js'
import { SessionTerminal } from './SessionTerminal.js'
import { UnsentInput } from './UnsentInput.js'
import { OperationError } from './OperationError.js'
import { KeepGoingBar } from './KeepGoingBar.js'
import { keepGoingAvailable, scheduleRecipient } from '../keep-going-format.js'
import type { KeepGoingView } from '../../main/keep-going.js'
import type { ScheduleView } from '../../main/workflow-schedules.js'

export function SessionWindow({ active = true, focused = true, multipleDocuments, toolsControl, gitOpen = false, onToggleGit, onManageSkillPacks, tab, tabs, error, onReturn, onClose, onRestart, onSleep, onShowLog, onChooseFolder, onDismissError, desktopControl, keepGoing, desktopSendAvailability, schedules = [], scheduleLimits, scheduleError = null, chatControl }: {
  tab: DesktopSessionTab
  tabs?: readonly Pick<DesktopSessionTab, 'id' | 'status'>[]
  active?: boolean
  focused?: boolean
  scheduleError?: string | null
  keepGoing?: KeepGoingView | undefined
  desktopSendAvailability?: DesktopSendAvailability | undefined
  schedules?: readonly ScheduleView[]
  scheduleLimits?: import('../../main/schedule-limits.js').ScheduleLimits | undefined
  desktopControl?: { allowed: boolean; ready: boolean; view: DesktopControlTabView | undefined }
  error: string | null
  onManageSkillPacks?: (tab: DesktopSessionTab) => void
  multipleDocuments?: boolean
  toolsControl?: ReactNode
  gitOpen?: boolean
  onToggleGit?: () => void
  chatControl?: ReactNode
  onReturn: () => void
  onClose?: (options?: SessionCloseOptions) => void
  onRestart: () => void
  onSleep?: () => void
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
  return <main className="session-window" aria-label={`Session window: ${tab.title}`}>
    <SessionToolbar inWindow tab={tab} tabs={tabs} toolsControl={toolsControl} gitOpen={gitOpen} onToggleGit={onToggleGit}
      browserControl={(!multipleDocuments || (!tab.remote && !tab.sideChat)) && <button type="button" className="icon-button"
        aria-label="Show browser" title="Bring this session's browser page forward"
        onClick={() => { void window.copilotDesktop.showBrowserInMain(tab.id).catch(error => setToolError(String(error))) }}><BrowserIcon /></button>}
      chatControl={chatControl} onRestart={onRestart} onSleep={multipleDocuments ? onSleep : undefined}
      desktopControl={showDesktop && <DesktopControlToggle view={desktopControl!.view} open={desktopPanel} onToggle={() => setDesktopPanel(open => !open)} />}
      keepGoingShown={keepGoingShown} onToggleKeepGoing={() => setKeepGoingPanel(open => !open)}
      onManageSkillPacks={onManageSkillPacks} onError={setToolError}
      windowControl={!multipleDocuments && <button type="button" onClick={onReturn} title="Close window without stopping the session (Ctrl+W)">Return to main window</button>}
      onClose={multipleDocuments ? onClose : undefined} />
    {showDesktop && desktopPanel && <DesktopControlPanel tab={tab} allowed={desktopControl!.allowed} ready={desktopControl!.ready} view={desktopControl!.view} />}
    {keepGoingShown && <KeepGoingBar key={scheduleRecipient(tab) ?? tab.id} tab={tab} loop={keepGoing} availability={desktopSendAvailability} schedules={schedules} scheduleLimits={scheduleLimits} storeError={scheduleError} />}
    {toolError && <OperationError message={toolError} onDismiss={() => setToolError(null)} />}
    {error && <OperationError message={error} {...(onDismissError ? { onDismiss: onDismissError } : {})} />}
    <UnsentInput tab={tab} />
    <SessionTerminal tab={tab} active={active} focused={focused} onRestart={onRestart} onShowLog={onShowLog} onChooseFolder={onChooseFolder} />

  </main>
}
