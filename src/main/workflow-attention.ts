import type { DesktopSessionTab } from './types.js'
import { shownScreenActivity } from './program-status.js'
import { linuxTaskRecovery } from './workflow-capabilities.js'
import type { MeetingView } from './meeting.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import type { WorkflowTask } from './workflow-types.js'
import type { FollowupGrant } from './workflow-followups.js'
import type { WorkflowDelivery } from './workflow-deliveries.js'
import type { PrPostView } from './types.js'
import type { KeepGoingView } from './keep-going.js'
import type { OccurrenceHold, ScheduleView } from './workflow-schedules.js'

export const ATTENTION_REASONS = ['Session stopped unexpectedly', 'Needs approval', 'Review meeting paused', 'Co-work waiting for the host', 'Task needs input', 'Ready for review', 'Task blocked or failed',
  'Follow-ups need attention', 'Handoff needs reconciliation', 'Task resource unavailable', 'Task outcome needs review', 'PR post needs checking',
  'Keep going stopped', 'Scheduled prompt missed', 'Scheduled prompt not sent'] as const
export type AttentionReason = typeof ATTENTION_REASONS[number]
/** A scheduled prompt held for the person, shown with its preview and due time beside Send now and Discard. */
export interface HeldPrompt { id: string; preview: string; dueAt: number; hold: OccurrenceHold; sendBlocked?: string; repeatId?: string }
export interface AttentionItem { tabId: string; sessionId?: string; reviewUrl?: string; recovery?: string; subjectId?:string; evidence?:string[]; title: string; reasons: AttentionReason[]; key: string; held?: HeldPrompt[] }
/** Desktop sends that may need the person: a loop that stopped by itself, a scheduled prompt held for them. */
export interface AttentionExtras { keepGoing?: readonly KeepGoingView[]; schedules?: readonly ScheduleView[] }
const heldOccurrences=(schedules:readonly ScheduleView[],sessionId:string|null|undefined,hold:'missed'|'target'):ScheduleView[]=>
  schedules.filter(schedule=>schedule.sessionId===sessionId&&(schedule.pending?.hold===hold
    || (hold==='target' && schedule.pending?.hold==='receipt')))
function scheduleActions(held:readonly ScheduleView[]):HeldPrompt[]{
  return held.map(schedule => {
    const pending = schedule.pending!
    return { id: pending.id, preview: schedule.preview, dueAt: pending.dueAt, hold: pending.hold!,
      ...(schedule.state === 'active' && schedule.kind === 'every' ? { repeatId: schedule.id } : {}),
      ...(pending.sendBlocked ? { sendBlocked: pending.sendBlocked } : {}) }
  })
}
export function attentionTitle(value: string): string {
  return redactDiagnosticText(value.replace(/[\p{Cc}\p{Cf}]/gu, '')).slice(0, 120).trim() || 'Copilot session'
}
function evidence(subject:string,reasons:readonly AttentionReason[],task:WorkflowTask|undefined,meetings:readonly MeetingView[],grant:FollowupGrant|undefined,uncertain:readonly WorkflowDelivery[],
  loop?:KeepGoingView,missed:readonly ScheduleView[]=[],unsent:readonly ScheduleView[]=[]):string[]{
  return reasons.map(reason=>JSON.stringify([subject,reason,
    ['Ready for review','Task needs input','Task blocked or failed','Task outcome needs review'].includes(reason)?[task?.id,task?.outcome,task?.reports?.at(-1)?.reportedAt??task?.createdAt??task?.updatedAt]
      :reason==='Review meeting paused'?meetings.filter(meeting=>meeting.stage==='paused').map(meeting=>[meeting.id,meeting.round,meeting.pauseReason])
      :reason==='Co-work waiting for the host'?meetings.filter(meeting=>meeting.hostBlock).map(meeting=>[meeting.id,meeting.round,meeting.hostBlock])
      :reason==='Follow-ups need attention'?[grant?.id,grant?.health]
      :reason==='Handoff needs reconciliation'?uncertain.map(delivery=>delivery.id).sort()
      :reason==='PR post needs checking'?grant?.id??null
      :reason==='Task resource unavailable'?task?.id
      :reason==='Keep going stopped'?[loop?.id,loop?.stopReason,loop?.stopSeq]
      :reason==='Scheduled prompt missed'?missed.map(schedule=>schedule.pending?.id).sort()
      :reason==='Scheduled prompt not sent'?unsent.map(schedule=>schedule.pending?.id).sort():null]))
}
/** Activity is not an outcome: idle/completed/dormant processes never imply a reviewable result. */
/** A PR-loop post whose landing is unknown blocks the loop's next post: uncertain, or an intent not settled for five minutes. */
const POST_STUCK_MS = 5 * 60_000
const SETTLED_HEALTH = ['watching', 'paused', 'closed', 'approved']
export function workflowAttention(tabs: readonly DesktopSessionTab[], meetings: readonly MeetingView[], tasks: readonly WorkflowTask[] = [],grants:readonly FollowupGrant[]=[],deliveries:readonly WorkflowDelivery[]=[],posts:readonly PrPostView[]=[],now=Date.now(),extras:AttentionExtras={}): AttentionItem[] {
  const schedules=extras.schedules??[]
  const result: AttentionItem[] = []
  const stuck=new Set(posts.filter(post=>post.state==='uncertain'||now-post.createdAt>=POST_STUCK_MS).map(post=>post.grantId))
  const unsettled=(sessionId:string|null|undefined):FollowupGrant|undefined=>grants.find(g=>g.sessionId===sessionId&&stuck.has(g.id))
  const key = (tab: DesktopSessionTab) => tab.wslDistro ? tab.wslPromptRecipient ?? null : tab.lastSessionId
  // WSL prompts use a distribution-bound recipient. Tasks still use the CLI session ID.
  const taskSession=(tab:DesktopSessionTab)=>{
    const task=tasks.find(t=>t.sessionId===tab.lastSessionId && t.outcome!=='completed' && t.outcome!=='cancelled')
    if (task?.repositoryPath?.startsWith('wsl:'))
      return tab.wslDistro && tab.workspaceProfileId===task.projectId ? tab.lastSessionId : null
    return tab.wslDistro ? null : tab.lastSessionId
  }
  for (const tab of tabs) {
    const recipient = key(tab)
    const session=taskSession(tab)
    const reasons: AttentionReason[] = []
    if (tab.status === 'crashed') reasons.push('Session stopped unexpectedly')
    if (tab.status === 'approval-needed' || (tab.status === 'running' && shownScreenActivity(tab) === 'approval-needed')) reasons.push('Needs approval')
    const hosted = meetings.filter(m => m.hostTabId === tab.id || m.hostDesktopTabId === tab.id)
    if (hosted.some(m => m.stage === 'paused')) reasons.push('Review meeting paused')
    if (hosted.some(m => m.stage === 'host' && m.hostBlock)) reasons.push('Co-work waiting for the host')
    const task = tasks.find(t => t.sessionId === session && t.outcome !== 'completed' && t.outcome !== 'cancelled')
    if(task?.origin==='automation'&&task.outcome==='unknown'&&!task.awaitingSubmission)reasons.push('Task outcome needs review')
    if(task?.resources?.worktree==='missing')reasons.push('Task resource unavailable')
    if (task?.outcome === 'ready') reasons.push('Ready for review')
    if (task?.outcome === 'needs-input') reasons.push('Task needs input')
    if (task?.outcome === 'blocked' || task?.outcome === 'failed') reasons.push('Task blocked or failed')
    const grant=grants.find(g=>g.sessionId===session&&!SETTLED_HEALTH.includes(g.health))
    if(grant)reasons.push('Follow-ups need attention')
    const postGrant=unsettled(session)
    if(postGrant)reasons.push('PR post needs checking')
    const uncertain=deliveries.filter(d=>(d.sessionId===session||(tab.wslDistro&&d.sessionId===recipient))&&d.state==='uncertain')
    if(uncertain.length)reasons.push('Handoff needs reconciliation')
    const loop=extras.keepGoing?.find(view=>view.tabId===tab.id&&view.needsAttention)
    if(loop)reasons.push('Keep going stopped')
    const missed=heldOccurrences(schedules,recipient,'missed'),unsent=heldOccurrences(schedules,recipient,'target')
    if(missed.length)reasons.push('Scheduled prompt missed')
    if(unsent.length)reasons.push('Scheduled prompt not sent')
    if(reasons.length){const subject=recipient??tab.id,facts=evidence(subject,reasons,task,hosted,grant??postGrant,uncertain,loop,missed,unsent),actions=scheduleActions([...missed,...unsent])
      result.push({tabId:tab.id,subjectId:subject,title:attentionTitle(tab.title),reasons,evidence:facts,key:JSON.stringify(facts),...(actions.length?{held:actions}:{})})}

  }
  const represented=new Set(tabs.flatMap(tab=>[tab.wslDistro ? key(tab) : null,taskSession(tab)]))
  const closedTasks=[...tasks].sort((a,b)=>Number(['completed','cancelled'].includes(a.outcome))-Number(['completed','cancelled'].includes(b.outcome))||b.updatedAt-a.updatedAt)
  for(const task of closedTasks){
    if(represented.has(task.sessionId))continue
    represented.add(task.sessionId)
    const reasons:AttentionReason[]=[]
    if(!['completed','cancelled'].includes(task.outcome)&&task.resources?.worktree==='missing')reasons.push('Task resource unavailable')
    if(task.origin==='automation'&&task.outcome==='unknown'&&!task.awaitingSubmission)reasons.push('Task outcome needs review')
    if(task.outcome==='needs-input')reasons.push('Task needs input')
    if(task.outcome==='blocked'||task.outcome==='failed')reasons.push('Task blocked or failed')
    if(task.outcome==='ready')reasons.push('Ready for review')
    const grant=grants.find(grant=>grant.taskId===task.id&&grant.enabled&&!SETTLED_HEALTH.includes(grant.health))
    if(grant)reasons.push('Follow-ups need attention')
    const postGrant=unsettled(task.sessionId)
    if(postGrant)reasons.push('PR post needs checking')
    const uncertain=deliveries.filter(delivery=>delivery.sessionId===task.sessionId&&delivery.state==='uncertain')
    if(uncertain.length)reasons.push('Handoff needs reconciliation')
    const missed=heldOccurrences(schedules,task.sessionId,'missed'),unsent=heldOccurrences(schedules,task.sessionId,'target')
    if(missed.length)reasons.push('Scheduled prompt missed')
    if(unsent.length)reasons.push('Scheduled prompt not sent')
    if(reasons.length){const facts=evidence(task.sessionId,reasons,task,[],grant??postGrant,uncertain,undefined,missed,unsent),actions=scheduleActions([...missed,...unsent])
      const target=task.reviewOnly
        ? task.pullUrl ? {reviewUrl:task.pullUrl} : {recovery:'Check the review in Tasks.'}
        : task.repositoryPath?.startsWith('wsl:') ? {recovery:linuxTaskRecovery(task.sessionId)} : {sessionId:task.sessionId}
      result.push({tabId:`task:${task.id}`,...target,subjectId:task.sessionId,title:attentionTitle(task.title),reasons,evidence:facts,key:JSON.stringify(facts),...(actions.length?{held:actions}:{})})}

  }
  for(const delivery of deliveries){
    if(delivery.state!=='uncertain'||represented.has(delivery.sessionId))continue
    represented.add(delivery.sessionId)
    const uncertain=deliveries.filter(candidate=>candidate.sessionId===delivery.sessionId&&candidate.state==='uncertain')
    // A closed conversation may also have a prompt held for the person: its reasons and controls join this item.
    const missed=heldOccurrences(schedules,delivery.sessionId,'missed'),unsent=heldOccurrences(schedules,delivery.sessionId,'target')
    const reasons:AttentionReason[]=['Handoff needs reconciliation',...(missed.length?['Scheduled prompt missed' as const]:[]),...(unsent.length?['Scheduled prompt not sent' as const]:[])]
    const facts=evidence(delivery.sessionId,reasons,undefined,[],undefined,uncertain,undefined,missed,unsent),actions=scheduleActions([...missed,...unsent])
    result.push({tabId:`handoff:${delivery.sessionId}`,sessionId:delivery.sessionId,subjectId:delivery.sessionId,title:'Workflow handoff',reasons,evidence:facts,key:JSON.stringify(facts),...(actions.length?{held:actions}:{})})
  }
  // A held scheduled prompt whose session has no tab and no task is still the person's to send or discard.
  for(const schedule of schedules){
    if(!schedule.pending?.hold||represented.has(schedule.sessionId))continue
    represented.add(schedule.sessionId)
    const missed=heldOccurrences(schedules,schedule.sessionId,'missed'),unsent=heldOccurrences(schedules,schedule.sessionId,'target')
    const reasons:AttentionReason[]=[...(missed.length?['Scheduled prompt missed' as const]:[]),...(unsent.length?['Scheduled prompt not sent' as const]:[])]
    const facts=evidence(schedule.sessionId,reasons,undefined,[],undefined,[],undefined,missed,unsent)
    result.push({tabId:`schedule:${schedule.sessionId}`,sessionId:schedule.sessionId,subjectId:schedule.sessionId,title:attentionTitle(schedule.title),reasons,evidence:facts,key:JSON.stringify(facts),held:scheduleActions([...missed,...unsent])})
  }
  const rank = (item: AttentionItem): number => item.reasons.includes('Session stopped unexpectedly') ? 0 : item.reasons.includes('Needs approval') ? 1
    : item.reasons.some(reason=>reason==='Task blocked or failed'||reason==='Handoff needs reconciliation'||reason==='Follow-ups need attention'||reason==='Task resource unavailable'||reason==='PR post needs checking')?2
    : item.reasons.some(reason=>reason==='Task needs input'||reason==='Review meeting paused'||reason==='Co-work waiting for the host'||reason==='Task outcome needs review'||reason==='Keep going stopped'||reason==='Scheduled prompt missed'||reason==='Scheduled prompt not sent')?3:4
  return result.sort((a, b) => rank(a) - rank(b))
}
