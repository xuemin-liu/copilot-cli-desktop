/**
 * window.copilotDesktop, the reviews part. Its calls are answered in src/main/main-ipc-reviews.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { CliModelOption } from '../main/cli-model-catalog.js'
import type { SessionCli } from '../main/session-cli.js'
import type { ReviewTier } from '../main/tiered-review-settings.js'
import type { DesktopState } from '../main/types.js'
import type { DesktopBridgeParts } from './parts.js'

export interface ReviewsBridge {
  confirmFollowupApproval(id:string,shown:import('../main/pr-loop-rules.js').ApprovalEvidence):Promise<void>
  extendFollowup(id:string):Promise<void>
  dismissPrPost(id:string):Promise<void>
  startPrReview(url: string, consent: boolean, profileId?: string, tier?: ReviewTier): Promise<void>
  cancelTieredReview(id: string): Promise<void>
  readTestEvidence(id: string, head: string): Promise<import('../main/pr-test-evidence.js').TestEvidence | null>
  tempReviewerAction(
    groupId: string,
    action: 'stop' | 'retry' | 'dismiss' | 'dismiss-ended' | 'check-revision',
    payload?: string,
    expectedRound?: number,
  ): Promise<DesktopState>
  pauseFollowup(id:string):Promise<void>
  automationModels(cli: SessionCli): Promise<CliModelOption[]>
  configureAutomation(projectId:string,repository:string,template:import('../main/workflow-automation-source.js').AutomationTemplate,actors:string[],id?:string,delivery?:import('../main/automation-delivery.js').IssueDelivery,pullReview?:import('../main/automation-delivery.js').PullReview):Promise<void>
  setAutomationLimits(id:string,revision:string,version:string,daily:number|null,concurrency:number,confirmed:boolean):Promise<void>
  inspectIssueLaunch(id:string):Promise<import('../main/issue-launch-inspection.js').IssueInspection>
  retryIssueLaunch(id:string,confirmation:string):Promise<void>
  automationAction(id:string,action:'off'|'preview'|'automatic'|'start'|'delete',revision?:string,version?:string,confirmed?:boolean):Promise<void>
  pauseAutomatic(paused:boolean,projectId?:string):Promise<void>
}

export const reviewsBridge = ({ ipcRenderer }: DesktopBridgeParts): ReviewsBridge => ({
  confirmFollowupApproval: (id, shown) => ipcRenderer.invoke('desktop:followup-confirm-approval', id, shown),
  extendFollowup: (id) => ipcRenderer.invoke('desktop:followup-extend', id),
  dismissPrPost: (id) => ipcRenderer.invoke('desktop:pr-post-dismiss', id),
  startPrReview: (url, consent, profileId, tier) => ipcRenderer.invoke('desktop:pr-review-start', url, consent, profileId, tier),
  cancelTieredReview: (id) => ipcRenderer.invoke('desktop:tiered-review-cancel', id),
  readTestEvidence: (id, head) => ipcRenderer.invoke('desktop:pr-test-evidence', id, head),
  tempReviewerAction: (groupId, action, payload, expectedRound) => ipcRenderer.invoke('desktop:temp-reviewer-action', groupId, action, payload, expectedRound),
  pauseFollowup: (id) => ipcRenderer.invoke('desktop:followup-pause', id),
  automationModels: (cli) => ipcRenderer.invoke('desktop:automation-models', cli),
  configureAutomation: (projectId, repository, template, actors, id, delivery, pullReview) => ipcRenderer.invoke('desktop:automation-configure', projectId, repository, template, actors, id, delivery, pullReview),
  setAutomationLimits: (id, revision, version, daily, concurrency, confirmed) => ipcRenderer.invoke('desktop:automation-limits', id, revision, version, daily, concurrency, confirmed),
  inspectIssueLaunch: id => ipcRenderer.invoke('desktop:inspect-issue-launch', id),
  retryIssueLaunch: (id, confirmation) => ipcRenderer.invoke('desktop:retry-issue-launch', id, confirmation),
  automationAction: (id, action, revision, version, confirmed) => ipcRenderer.invoke('desktop:automation-action', id, action, revision, version, confirmed),
  pauseAutomatic: (paused, projectId) => ipcRenderer.invoke('desktop:automation-pause', paused, projectId),
})
