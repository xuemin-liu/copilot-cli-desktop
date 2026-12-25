import type { PermissionPreset } from './permission-presets.js'
import type { DesktopSessionTab } from './types.js'
import type { WorkflowTask } from './workflow-types.js'

export interface TaskReportingCapability {
  version: string | null
  sideChat: boolean
  preset: PermissionPreset | null
  remote?: boolean
  tempReviewer?: boolean
}

/** Unattended launches, follow-ups and desktop sends still require the verified CLI. */
export const WORKFLOW_CLI_VERSION = '1.0.105'

export function isWorkflowCliVersion(version: string | null | undefined): boolean {
  return version === WORKFLOW_CLI_VERSION
}

/** Compatibility of Keep going and scheduled prompts with the CLI selected at session launch. */
export function desktopSendVersionRefusal(version: string | null, reportedVersion: string | null = null): string | null {
  if (version && reportedVersion && version !== reportedVersion) {
    return `This session reports Copilot CLI ${reportedVersion}. The launch check found ${version}, so Desktop could not verify compatibility for Keep going or scheduled prompts.`
  }
  if (isWorkflowCliVersion(version)) return null
  const running = version ? `This session runs Copilot CLI ${version}.` : 'This session’s Copilot CLI version is unknown.'
  return `${running} Keep going and scheduled prompts are verified with Copilot CLI ${WORKFLOW_CLI_VERSION} only.`
}

/** Why an automatic launch is refused when the installed CLI is not the verified one; null when it is. */
export function automaticWorkVersionRefusal(installed: string | null | undefined): string | null {
  if (!installed || isWorkflowCliVersion(installed)) return null
  return `Automatic work is verified with Copilot CLI ${WORKFLOW_CLI_VERSION} only, and version ${installed} is installed`
}

/** Reporting observes submitted work and grants no permissions. It does not authorize automatic input. */
export function supportsTaskReporting(capability: TaskReportingCapability | undefined): boolean {
  return capability !== undefined && Boolean(capability.version?.trim())
    && !capability.sideChat && !capability.remote && !capability.tempReviewer
    && capability.preset != null && capability.preset !== 'read-only'
}

export function isTaskConversation(tab: DesktopSessionTab): boolean {
  return !tab.cli && (!tab.wslDistro || isWorkflowCliVersion(tab.cliVersion)) && !tab.tempReviewer && !!tab.lastSessionId
}

/** Windows History cannot reopen a conversation from the Linux CLI store. */
export function linuxTaskRecovery(sessionId: string): string {
  return `The WSL tab is closed. In New tab → Sessions, find the original WSL project. If needed, use Copilot CLI in that project to resume session ${sessionId} if it is still stored.`
}

type SessionActions = { activateTab(id: string): Promise<unknown>; openSessionHistory(id: string): Promise<unknown> }

/** Host History cannot select a Linux conversation. Keep the project binding even if a tab closes. */
export function workflowSessionAction(sessionId: string, tabs: readonly DesktopSessionTab[],
  task?: WorkflowTask, linuxProject?: string) {
  const project = task?.repositoryPath?.startsWith('wsl:') ? task.projectId : linuxProject
  const tab = tabs.find(t => t.wslDistro && !t.remote && !t.cli && !t.tempReviewer && t.lastSessionId === sessionId
    && (project === undefined ? !task : t.workspaceProfileId === project))
  if (tab) return { open: (api: SessionActions) => api.activateTab(tab.id) }
  if (project !== undefined) return { recovery: linuxTaskRecovery(sessionId) }
  return { open: (api: SessionActions) => api.openSessionHistory(sessionId) }
}

export function tabSupportsTaskReporting(tab: DesktopSessionTab): boolean {
  return !tab.wslDistro && isTaskConversation(tab) && supportsTaskReporting({
    version: tab.cliVersion, sideChat: Boolean(tab.sideChat), remote: tab.remote, preset: tab.sessionPermissionPreset,
  })
}
