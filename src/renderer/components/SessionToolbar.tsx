import type { JSX, ReactNode } from 'react'
import { MessagesSquare, SquareTerminal } from 'lucide-react'
import { conversationNoticeSlot } from '../conversation-screen.js'
import { bundledSkillsPickerShown } from '../../main/bundled-skills.js'
import { sideChatBadge } from '../../main/side-chat.js'
import type { DesktopSessionTab } from '../../main/types.js'
import { keepGoingAvailable } from '../keep-going-format.js'
import { sessionCloseButtonLabel, sessionCloseButtonTitle, shouldSkipCloseConfirm, type SessionCloseOptions } from '../session-close-confirm.js'
import { terminalPullActionSlot } from '../terminal-pr-preview-events.js'
import { BundledSkillsMenu } from './BundledSkillsMenu.js'
import { CodexTerminalControl } from './CodexTerminalControl.js'
import { GitBranchIcon, KeepGoingIcon } from './Icons.js'
import { editActionSlot } from './PendingEditPreview.js'
import { SessionStatus } from './SessionStatus.js'
import { SessionTitleButton } from './SessionTitleButton.js'
import { AttachFiles } from './WslFiles.js'
import { WslSessionInfo } from './WslSessionInfo.js'

interface SessionToolbarProps {
  tab: DesktopSessionTab
  tabs: readonly Pick<DesktopSessionTab, 'id' | 'status'>[] | undefined
  inWindow?: boolean
  visible?: boolean
  poppedOut?: boolean
  obscured?: boolean
  titleExtras?: ReactNode
  toolsControl?: ReactNode
  gitOpen?: boolean
  onToggleGit?: (() => void) | undefined
  browserControl?: ReactNode
  chatControl?: ReactNode
  forkControl?: ReactNode
  onRestart?: (() => void) | undefined
  onSleep?: (() => void) | undefined
  desktopControl?: ReactNode
  keepGoingShown: boolean
  onToggleKeepGoing: () => void
  onManageSkillPacks?: ((tab: DesktopSessionTab) => void) | undefined
  onError: (message: string | null) => void
  windowControl?: ReactNode
  onClose?: ((options: SessionCloseOptions) => void) | undefined
}

/** Both hosts supply the actions they support. Keep their visual and keyboard order here. */
export function SessionToolbar({
  tab, tabs, inWindow = false, visible = true, poppedOut = false, obscured = false, titleExtras,
  toolsControl, gitOpen = false, onToggleGit, browserControl, chatControl, forkControl, onRestart, onSleep, desktopControl,
  keepGoingShown, onToggleKeepGoing, onManageSkillPacks, onError, windowControl, onClose,
}: SessionToolbarProps): JSX.Element {
  const distro = visible && tab.wslDistro
  const wslInfo = distro && (tab.remote || obscured || poppedOut
    ? <span className="side-chat-badge">{tab.remote && 'Remote via '}WSL · {distro}</span>
    : <WslSessionInfo tab={tab} distro={distro} tools={tab.wslSessionTools} chat={tab.wslChat}
        cli={tab.cli ?? 'copilot'} allowAll={tab.otherCliConfig?.approval === 'allow-all'} shellOnly={tab.terminalShellOnly === true} detached={inWindow} />)
  const closeLabel = inWindow ? sessionCloseButtonLabel(tab) : tab.sideChat ? 'Close side chat' : 'Close'
  return <header className="session-pane-header">
    <span className="session-pane-title" title={tab.title}>
      <span className="conversation-notice" id={conversationNoticeSlot(tab.id)} /><span>{tab.title}{titleExtras}</span>
    </span>
    {Boolean(toolsControl) && wslInfo}
    {toolsControl}
    {!poppedOut && <SessionTitleButton key={tab.id} tab={tab} onError={onError} />}
    {!toolsControl && wslInfo}
    {distro && !poppedOut && <AttachFiles tab={tab} />}
    {onToggleGit && <button type="button" className="icon-button session-git-toggle" aria-pressed={gitOpen}
      aria-label={gitOpen ? 'Hide Git panel' : 'Show Git panel'} title="Git (Ctrl+Shift+G)" onClick={onToggleGit}><GitBranchIcon /></button>}
    {/* TerminalPane caches this portal target for the life of the tab. */}
    <span className="terminal-pull-action-slot" id={terminalPullActionSlot(tab.id)} />
    <span className="session-browser-actions">
      {browserControl}
      {chatControl}
      {forkControl}
      {!tab.remote && onRestart && <button type="button" className="icon-button session-restart"
        disabled={tab.status === 'starting' || tab.status === 'stopping'} onClick={onRestart} aria-label={`Restart ${tab.title}`}
        title="Restart this session, keeping the same conversation, its model and its saved permissions">↻</button>}
      {!tab.remote && !tab.tempReviewer && !tab.reviewer && tab.status !== 'dormant' && onSleep && <button type="button" className="icon-button session-sleep"
        disabled={tab.status === 'starting' || tab.status === 'stopping'} onClick={onSleep} aria-label={`Sleep ${tab.title}`}
        title="Sleep: stop this session to free its memory and close this window. Resume it from the sidebar">☾</button>}
      {desktopControl}
    </span>
    <div className="session-prompt-actions">
      <span className="edit-action-slot" id={editActionSlot(tab.id)} />
      {!poppedOut && !tab.tempReviewer && !tab.reviewer && <button type="button" className="icon-button conversation-toggle"
        aria-label={tab.conversationOnly ? 'Show Full Terminal' : 'Show Conversation Only'} aria-pressed={!!tab.conversationOnly}
        aria-describedby={tab.conversationOnly ? conversationNoticeSlot(tab.id) : undefined}
        title={tab.conversationOnly ? 'Show Full Terminal' : 'Conversation Only — show prompts and replies'}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { void window.copilotDesktop.setConversationOnly(tab.id, !tab.conversationOnly)
          .catch(() => onError('Could not change this session’s view.')) }}>
        {tab.conversationOnly ? <SquareTerminal size={16} /> : <MessagesSquare size={16} />}
      </button>}
      {keepGoingAvailable(tab) && <button type="button" className="icon-button session-keep-going-toggle" aria-pressed={keepGoingShown}
        aria-label={`Keep going and scheduled prompts for ${tab.title}`} title="Keep going and scheduled prompts" onClick={onToggleKeepGoing}><KeepGoingIcon /></button>}
      {!poppedOut && bundledSkillsPickerShown(tab) && <BundledSkillsMenu tab={tab} onManage={onManageSkillPacks} />}
    </div>
    {tab.tempReviewer ? (
      <span className="side-chat-badge" title={`Temporary reviewer for ${tab.tempReviewer.repository} ${tab.tempReviewer.prLabel}`}>Temp reviewer</span>
    ) : tab.reviewer ? (
      <span className="side-chat-badge" title="Sandboxed pull request review session">PR reviewer</span>
    ) : tab.sideChat && (
      <span className="side-chat-badge" title={tab.permissionWarning ?? 'Only file-view and search tools are exposed to the model; not an OS sandbox.'}>{sideChatBadge(tab)}</span>
    )}
    <span className="session-toolbar-end">
      <span className="session-window-statuses">
        {!poppedOut && <CodexTerminalControl tab={tab} onError={onError} />}
        {inWindow && <span role="status"><SessionStatus tab={tab} reserveWidth /></span>}
      </span>
      <span className="session-window-actions">
        {windowControl}
        {onClose && <button type="button" className="icon-button session-close" data-close-session-id={tab.id}
          onMouseDown={event => { if (event.shiftKey) event.preventDefault() }}
          onClick={event => onClose({ skipConfirm: shouldSkipCloseConfirm(event), source: inWindow ? 'window' : 'header' })}
          aria-label={`${closeLabel} ${tab.title}`} title={sessionCloseButtonTitle(tab, tabs)}>×</button>}
      </span>
    </span>
  </header>
}
