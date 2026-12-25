import type { JSX } from 'react'
import { workflowSessionAction } from '../../main/workflow-capabilities.js'
import type { DesktopSessionTab } from '../../main/types.js'
import type { WorkflowTask } from '../../main/workflow-types.js'

export interface WorkflowSessions {
  tabs?: readonly DesktopSessionTab[] | undefined
  tasks?: readonly WorkflowTask[] | undefined
}

export function WorkflowSessionLink({ sessionId, tabs = [], tasks = [], task, linuxProject, label = 'Open session', onError }:
  WorkflowSessions & { sessionId: string; task?: WorkflowTask; linuxProject?: string | undefined; label?: string; onError(message: string): void }): JSX.Element {
  const action = workflowSessionAction(sessionId, tabs, task ?? tasks.find(t => t.sessionId === sessionId), linuxProject)
  if (!action.open) return <p>{action.recovery}</p>
  const open = action.open
  return <button type="button" onClick={() => {
    void open(window.copilotDesktop).catch(() => onError('The linked session could not be opened.'))
  }}>{label}</button>
}
