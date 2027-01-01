import { useState } from 'react'
import type { JSX } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import { supportsVoiceRetry } from '../../main/codex-voice.js'
import { isWindows } from '../platform.js'
import { TerminalPane } from './TerminalPane.js'
import { PendingEditPreview, previewKey } from './PendingEditPreview.js'
import { SessionStoppedNotice, sessionStopped, stoppedNoticeContent } from './SessionStoppedNotice.js'

export interface SessionTerminalProps {
  tab: DesktopSessionTab
  /** The pane is on screen. */
  active: boolean
  focused?: boolean
  onRestart: () => void
  onShowLog: () => void
  /** Picks a replacement for the session's missing folder. */
  onChooseFolder?: (() => void) | undefined
}

/** A session's terminal with the notice that explains it when the session has no process. The terminal stays
 * mounted under the notice, so output from before the session stopped is kept. */
export function SessionTerminal({ tab, active, focused = active, onRestart, onShowLog, onChooseFolder }: SessionTerminalProps): JSX.Element {
  const [hasText, setHasText] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const notice = stoppedNoticeContent(tab) !== null && !(tab.status === 'starting' && hasText)
  const edit = active && focused && previewKey(tab)
  return <>
    {edit && <PendingEditPreview key={edit} tab={tab} onVisibilityChange={setPreviewing} />}
    <div className={`session-terminal${notice && hasText ? ' session-terminal-with-bar' : ''}`}>
      <TerminalPane tabId={tab.id} active={active} focused={focused} sessionProcessId={tab.processId} workspaceId={tab.workspaceProfileId}
        conversation={tab.conversationOnly && !previewing ? tab : undefined}
        wslDistro={tab.wslDistro}
        retryCodexVoice={supportsVoiceRetry(tab, isWindows)}
        stopped={sessionStopped(tab)} onHasTextChange={setHasText} />
      <SessionStoppedNotice tab={tab} hasText={hasText} focused={active && focused} onRestart={onRestart} onShowLog={onShowLog} onChooseFolder={onChooseFolder} />
    </div>
  </>
}
