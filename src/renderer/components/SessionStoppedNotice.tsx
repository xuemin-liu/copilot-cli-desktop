import { disabledCliReason } from '../../main/session-cli.js'
import { useDisabledClis } from '../disabled-clis.js'
import { useEffect, useRef } from 'react'
import type { JSX } from 'react'
import type { DesktopSessionTab, SessionFolderMissing } from '../../main/types.js'

export interface StoppedNoticeContent {
  heading: string
  text: string | null
  /** The label of the button that starts the session again, or null where it cannot be started from here. */
  action: string | null
  /** The label of the button that picks a replacement for a missing folder. */
  chooseFolder?: string
  showLog: boolean
}

type NoticeTab = Pick<DesktopSessionTab, 'status' | 'remote' | 'tempReviewer' | 'reviewer'>
  & Partial<Pick<DesktopSessionTab, 'cli' | 'folderMissing' | 'wslDistro' | 'wslLaunchProblem' | 'lastSessionId' | 'sideChat' | 'withholdAutoStart'>>

/** What a tab says when the folder it would start in is missing: Check again once it is back, or replace it, and what a
 * replacement changes. The session is never started in another folder by itself. */
export function folderMissingContent(problem: SessionFolderMissing): StoppedNoticeContent {
  const scope = problem.kind === 'workspace'
    ? `Choosing a replacement changes this workspace's folder for ${problem.sessions === 1 ? 'its saved session' : `all ${problem.sessions} of its saved sessions`}. Worktrees are not changed.`
    : 'Choosing a replacement changes only this session. The project folder and other worktrees are not changed.'
  const buttons = { action: 'Check again', chooseFolder: 'Choose replacement folder…', showLog: false }
  if (problem.kind === 'workspace') {
    return { heading: 'This session\'s workspace folder is missing', text: `${problem.path} no longer exists. Restore it and use Check again, or choose its new location. ${scope}`, ...buttons }
  }
  if (problem.kind === 'folder') {
    return { heading: 'The folder this session last ran in is missing', text: `${problem.path} no longer exists. Restore it and use Check again, or choose the project folder or one of its worktrees. ${scope}`, ...buttons }
  }
  if (problem.reason === 'unusable') {
    return {
      heading: 'This session\'s folder cannot be used as a worktree of this project',
      text: `${problem.path}${problem.issue ? ` (${problem.issue})` : ''}. If the project or the worktree moved, run "git worktree repair" in the project folder, then use Check again. ${scope}`,
      ...buttons,
    }
  }
  return {
    heading: 'This session\'s worktree folder is missing',
    text: `${problem.path} no longer exists. If the worktree moved, run "git worktree repair <its new folder>" in the project folder, then choose its new folder; if it was removed, choose the project folder or another worktree. ${scope}`,
    ...buttons,
  }
}

/** A session without a process: its terminal takes no input until it is resumed or restarted. */
export function sessionStopped(tab: NoticeTab): boolean {
  return tab.status === 'dormant' || tab.status === 'crashed' || tab.status === 'completed'
}

/** What to say over a terminal whose session has no process, or null for one that runs. The text makes no promise
 * about the conversation: a restart resumes it only when the CLI still has it stored. */
export function stoppedNoticeContent(tab: NoticeTab): StoppedNoticeContent | null {
  if (tab.status === 'starting') return { heading: 'Starting…', text: null, action: null, showLog: false }
  if (!sessionStopped(tab)) return null
  // A remote tab cannot be restarted here. Only its connection is known to have ended, not the remote session.
  if (tab.remote) return { heading: 'The connection to this remote session ended', text: 'Close this tab and connect again to continue.', action: null, showLog: false }
  if (tab.tempReviewer) {
    return {
      heading: tab.status === 'crashed' ? 'This reviewer stopped unexpectedly' : 'This reviewer session has ended',
      text: 'Use Retry in the reviewers bar to start it again, or Dismiss to close it.',
      action: null,
      showLog: tab.status === 'crashed',
    }
  }
  if (tab.reviewer) {
    return {
      heading: tab.status === 'crashed' ? 'This review session stopped unexpectedly' : 'This review session has ended',
      text: 'Close this tab and start a new review to continue.',
      action: null,
      showLog: tab.status === 'crashed',
    }
  }
  if (tab.wslDistro && tab.wslLaunchProblem) {
    return {
      heading: 'Could not start the session in WSL (' + tab.wslDistro + ')',
      text: tab.wslLaunchProblem,
      action: 'Try again',
      showLog: true,
    }
  }
  if (tab.folderMissing) return folderMissingContent(tab.folderMissing)
  if (tab.status === 'dormant' && tab.sideChat && tab.withholdAutoStart) {
    return { heading: 'This side chat is not running', text: 'Desktop could not verify the fork. Try resuming it or fork a new side chat.', action: 'Resume session', showLog: false }
  }
  if (tab.status === 'dormant' && tab.lastSessionId === null) {
    return { heading: 'This session is not running', text: 'This tab will start a new conversation.', action: 'Start session', showLog: false }
  }
  if (tab.status === 'dormant') return { heading: 'This session is not running', text: 'Resume to start it again.', action: 'Resume session', showLog: false }
  if (tab.status === 'crashed') return { heading: 'This session stopped unexpectedly', text: 'Restart to start it again.', action: 'Restart session', showLog: true }
  return { heading: 'This session has ended', text: 'Restart to start it again.', action: 'Restart session', showLog: false }
}

export interface SessionStoppedNoticeProps {
  tab: NoticeTab
  /** The terminal still shows text: the notice is a bar under it, not a card over it. */
  hasText: boolean
  /** The pane is on screen and is the one that has the keyboard. Only then does the button take the focus. */
  focused: boolean
  onRestart: () => void
  onShowLog: () => void
  /** Picks a replacement for a missing folder; without it, the notice offers only Check again. */
  onChooseFolder?: (() => void) | undefined
}

export function SessionStoppedNotice({ tab, hasText, focused, onRestart, onShowLog, onChooseFolder }: SessionStoppedNoticeProps): JSX.Element | null {
  const blocked = useDisabledClis()
  const cli = tab.cli ?? 'copilot'
  const content: StoppedNoticeContent | null = sessionStopped(tab) && blocked.includes(cli)
    ? { heading: 'Session paused', text: disabledCliReason(cli), action: null, showLog: false }
    : stoppedNoticeContent(tab)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const wasFocused = useRef(false)
  const action = content?.action ?? null
  useEffect(() => {
    const becameFocused = focused && !wasFocused.current
    wasFocused.current = focused
    if (!focused || !action) return
    // Selecting the pane gives its button the focus, so Enter resumes. When the session stops while the pane is
    // already selected, take the focus only from its own terminal: never from a field the person types in, such as
    // the address bar of the pane's browser.
    const current = document.activeElement
    const terminal = rootRef.current?.closest('.session-terminal')
    if (becameFocused || !current || current === document.body || terminal?.contains(current)) buttonRef.current?.focus()
  }, [focused, action])
  // A session that is starting says so only over an empty terminal; a bar would resize a restarting one twice.
  if (!content || (tab.status === 'starting' && hasText)) return null
  const chooseFolder = content.chooseFolder && onChooseFolder ? content.chooseFolder : null
  const buttons = (content.action || content.showLog || chooseFolder) && <div className="session-stopped-actions">
    {content.action && <button ref={buttonRef} type="button" className="primary-button" onClick={onRestart}>{content.action}</button>}
    {chooseFolder && <button type="button" onClick={onChooseFolder}>{chooseFolder}</button>}
    {content.showLog && <button type="button" onClick={onShowLog}>Show log</button>}
  </div>
  return <div ref={rootRef} className={`session-stopped-notice ${hasText ? 'session-stopped-bar' : 'session-stopped-overlay'}`} role="status">
    <div className="session-stopped-card">
      <p className="session-stopped-heading">{content.heading}</p>
      {content.text && <p className="session-stopped-text">{content.text}</p>}
      {buttons}
    </div>
  </div>
}
