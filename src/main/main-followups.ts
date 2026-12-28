/**
 * Follow-ups: finding the tab, watching a Linux prompt, holding a turn, and ending an automatic run.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  isWorkflowCliVersion,
  tabSupportsTaskReporting,
} from './workflow-capabilities.js'
import { createHash } from 'node:crypto'
import type { FollowupGrant } from './workflow-followups.js'
import { wslLaunchIds } from './wsl-session.js'
import { wslKey } from './wsl-location.js'
import type { PtySession } from './pty-session.js'
import type { DesktopSessionTab } from './types.js'
import {
  meetingPromptSettled,
  meetingReaders,
} from './main-meeting-delivery.js'
import {
  automationCloses,
  broadcastState,
  linuxProof,
  meetingHub,
  meetingOutbox,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  tabsState,
  workflowError,
  workflowStore,
} from './main-variables.js'
import { deliveryViews } from './main-workflow-stores.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  automaticProjectReady,
  automaticTurns,
  workflowsPaused,
  workflowViews,
} from './main-automation.js'
import {
  isReviewerTask,
  reviewerTasks,
  sameRealPath,
  validReviewerTask,
} from './main-reviewer-tasks.js'
import { heldInput } from './main-session-names.js'
import {
  desktopRecipient,
  desktopSendsStarting,
  desktopSendTurns,
  promptRelay,
  sessionTaskAvailability,
  wslPromptReady,
} from './main-desktop-sends.js'

export function followupTab(task: import('./workflow-types.js').WorkflowTask): DesktopSessionTab | null {
  const matches=tabsState.tabs.filter(tab=>tab.lastSessionId===task.sessionId)
  return matches.length===1&&matches[0]!.workspaceProfileId===task.projectId?matches[0]!:null
}
export function linuxTabProfile(tab:DesktopSessionTab, session:PtySession) {
  const profile = desktopConfig.profiles.find(p=>p.id===tab.workspaceProfileId)
  const live = tabsState.tabs.find(t=>t.id===tab.id)
  if (!profile?.wsl || !tab.wslDistro || tab.wslDistro!==profile.wsl.name || tab.cli || tab.remote || tab.sideChat
    || !tab.lastSessionId || live?.lastSessionId!==tab.lastSessionId || live.workspaceProfileId!==profile.id
    || live.wslWorktree?.path!==tab.wslWorktree?.path || managedTabs.get(tab.id)?.session!==session
    || !wslLaunchIds.has(session) || session.lastSessionId!==tab.lastSessionId || !isWorkflowCliVersion(tab.cliVersion)
    || tabsState.tabs.filter(t=>t.lastSessionId===tab.lastSessionId).length!==1) return null
  return profile
}

export function linuxPromptReady(tab:DesktopSessionTab,session:PtySession) {
  // All senders must wait for every manual prompt to appear in the Linux history.
  return !!linuxTabProfile(tab,session) && !meetingHub.meetingOf(tab.id) && !promptRelay(tab)?.meeting && !heldInput.has(tab.id)
    && wslPromptReady(tab.id,session,'paste')
}

export function promptHash(text:string) {
  return createHash('sha256').update(text).digest('hex')
}

export async function watchLinuxPrompt(id:string,session:PtySession,receipt:string,offset:number,owner?:string) {
  const run=automaticTurns.get(id),tab=tabsState.tabs.find(t=>t.id===id)
  if (!run || !tab || run.deliveryId!==receipt || run.session!==session) return
  let misses=0, observed:number|undefined
  while (automaticTurns.get(id)===run && !run.stopping) {
    await new Promise(resolve=>setTimeout(resolve,2000))
    if (automaticTurns.get(id)!==run || run.stopping) return
    const proof=await linuxProof(tab,session).catch(()=>null)
    if (automaticTurns.get(id)!==run || run.stopping) return
    if (!proof) {
      if (++misses<15) continue
      break
    }
    misses=0
    if (owner && owner!==proof.owner) break
    owner=proof.owner
    if (proof.offset===offset && observed===undefined) continue
    if (proof.offset<=offset || proof.digest!==run.digest || proof.failed
      || (observed!==undefined && observed!==proof.offset)) break
    observed=proof.offset
    run.proofOwner=owner
    run.proofOffset=proof.offset
    if (proof.activity==='idle' && run.authorized()) {
      endAutomatic(id,true,session)
      return
    }
  }
  if (automaticTurns.get(id)===run && !run.stopping) holdLinuxTurn(id,false)
}

export function followupPermission(task: import('./workflow-types.js').WorkflowTask):string|null {
  if(shuttingDown()||workflowError||deliveryError||workflowsPaused(task.projectId))return null
  const tab=followupTab(task),session=tab?managedTabs.get(tab.id)?.session:null
  if (tab?.wslDistro && session) {
    const project=linuxTabProfile(tab,session)
    if (!project?.wsl || task.repositoryPath!==wslKey(project.wsl) || task.worktreePath!==tab.wslWorktree?.path
      || !tab.sessionPermissionPreset || tab.sessionPermissionPreset==='read-only') return null
    return promptHash(JSON.stringify([project.id,task.repositoryPath,task.worktreePath,task.sessionId,wslLaunchIds.get(session),
      tab.cliVersion,tab.sessionPermissionPreset,tab.sessionPermissionMode,project.launch,project.permissionPreset]))
  }
  if(!tab||!session||!session.sessionCwd||!isWorkflowCliVersion(tab.cliVersion)||!tabSupportsTaskReporting(tab))return null
  if(isReviewerTask(task.id)&&(!validReviewerTask(task.id,tab)||!sameRealPath(session.sessionCwd,reviewerTasks.get(task.id)!.area.checkout)))return null
  // Unlike manual meeting delivery, unattended work requires positively established ownership.
  const binding=session.bindingDiagnostic
  if(binding.kind!=='bound'||binding.sessionId!==task.sessionId||!binding.deliveryReady)return null
  return createHash('sha256').update(JSON.stringify([task.sessionId,task.projectId,session.sessionCwd,tab.cliVersion,tab.sessionPermissionPreset,tab.sessionPermissionMode])).digest('hex')
}
/** A request to stop is not proof of a stop. Keep the slot until the pinned turn is
 * idle, its session exits, or the person reconciles the uncertain handoff. */
export function holdLinuxTurn(id:string,interrupt:boolean) {
  const run=automaticTurns.get(id)
  if (!run?.digest) return
  // A lost observation holds capacity, but does not cancel the original deadline.
  // Pause, cancellation or the deadline can still request an interrupt while held.
  if (interrupt) {
    run.stopping=true
    clearTimeout(run.timer)
  }
  if (run.checkHeld) { run.checkHeld(); return }
  deliveryJournal?.uncertain(run.deliveryId)
  // The handoff records uncertainty. Changing a follow-up's outcome here would
  // revoke its own grant and cause the authorization timer to stop a healthy turn.
  if (run.ruleId && workflowStore?.active(run.grant.sessionId)?.id===run.grant.taskId)
    workflowStore.automationStatus(run.grant.taskId,'needs-input','Check the Linux turn. Its project slot is held until idle, exit or handoff reconciliation.')
  broadcastState()
  let checking=false
  const check=async()=>{
    if (shuttingDown() || automaticTurns.get(id)!==run) return
    const tab=tabsState.tabs.find(t=>t.id===id)
    const proof=tab && tab.lastSessionId===run.grant.sessionId ? await linuxProof(tab,run.session).catch(()=>null) : null
    if (shuttingDown() || automaticTurns.get(id)!==run) return
    if (proof && proof.digest===run.digest && proof.offset>(run.afterOffset??-1) &&
        (run.proofOffset===undefined || run.proofOffset===proof.offset) && (!run.proofOwner || run.proofOwner===proof.owner)) {
      run.proofOwner=proof.owner
      run.proofOffset=proof.offset
      if (proof.activity==='idle') { endAutomatic(id,false,run.session); return }
      if (run.stopping && !run.interruptSent && proof.activity==='working') {
        run.interruptSent=true
        try { run.session.write('\x03') } catch { /* A failed interrupt still occupies the slot. */ }
      }
    }
  }
  const poll=()=>{
    if (checking || shuttingDown() || automaticTurns.get(id)!==run) return
    checking=true
    clearTimeout(run.heldTimer)
    void check().finally(()=>{
      checking=false
      if (automaticTurns.get(id)===run && !shuttingDown()) {
        run.heldTimer=setTimeout(poll,10_000)
        run.heldTimer.unref()
      }
    })
  }
  run.checkHeld=poll
  poll()
}
export function interruptAutomatic(grant:FollowupGrant):void {
  for(const [tabId,run] of automaticTurns)if(run.grant.id===grant.id&&!run.stopping){
    if (run.digest) {
      holdLinuxTurn(tabId,true)
      continue
    }
    run.stopping=true;clearTimeout(run.timer)
    deliveryJournal?.uncertain(run.deliveryId)
    if(managedTabs.get(tabId)?.session===run.session&&tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId===run.grant.sessionId&&run.session.lastSessionId===run.grant.sessionId&&run.session.bindingDiagnostic.kind==='bound'&&run.session.sessionBindingReady)run.session.write('\x03')
  }
}
export function releaseAutomatic(tabId:string) {
  const run=automaticTurns.get(tabId)
  if(!run)return
  clearTimeout(run.heldTimer);clearTimeout(run.timer);automaticTurns.delete(tabId)
  meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
  return run
}
export function endAutomatic(tabId:string,answered:boolean,linux?:PtySession):void {
  const run=releaseAutomatic(tabId)
  if(!run)return
  const delivery=deliveryJournal?.get(run.deliveryId)
  const bound=managedTabs.get(tabId)?.session===run.session&&tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId===run.grant.sessionId&&(run.digest ? linux===run.session : run.session.bindingDiagnostic.kind==='bound')
  if(answered&&bound&&!run.stopping&&delivery?.state==='submitted'){
    deliveryJournal?.answered(run.deliveryId)
    if(tabsState.tabs.find(t=>t.id===tabId)?.sessionPermissionPreset==='read-only') {
      workflowStore?.unreportedTurn(run.grant.sessionId)
      if (run.ruleId && workflowStore?.active(run.grant.sessionId)?.id === run.grant.taskId)
        automationCloses.started(tabId, run.session, { id:run.ruleId, projectId:run.grant.projectId },
          { kind:'investigation', taskId:run.grant.taskId })
    }
  }
  else {
    deliveryJournal?.uncertain(run.deliveryId)
    // A follow-up's journal already blocks delivery until reconciliation. Changing
    // its task here would also block an explicit retry after the slot is released.
    if (run.digest && run.ruleId && workflowStore?.active(run.grant.sessionId)?.id===run.grant.taskId)
      workflowStore.automationStatus(run.grant.taskId,'needs-input','Check the Linux conversation and reconcile the handoff in Tasks.')
  }
  broadcastState()
}
export function workflowDestinationBlocked(sessionId:string|null):boolean {
  if(!deliveryJournal||deliveryError||!sessionId)return true
  const deliveries=deliveryViews()
  return Boolean(deliveryError)||deliveries.some(d=>d.sessionId===sessionId&&['submitting','submitted','uncertain'].includes(d.state))
}
export function taskHandoffBlocked(sessionId:string,projectId:string,linux:boolean):boolean {
  if (workflowDestinationBlocked(sessionId)) return true
  if (!linux) return false
  // Also recognize pre-upgrade rows while their original conversation is open.
  const tab=tabsState.tabs.find(t=>t.wslDistro && t.workspaceProfileId===projectId && t.lastSessionId===sessionId)
  const recipient=tab && desktopRecipient(tab)
  if (recipient && workflowDestinationBlocked(recipient)) return true
  return !deliveryJournal || deliveryJournal.hasWslHandoff(projectId,sessionId)
}
export function followupReady(grant:FollowupGrant):boolean {
  const task=workflowViews().find(task=>task.id===grant.taskId),tab=task?followupTab(task):null
  return Boolean(tab&&!automaticTurns.has(tab.id)&&!desktopSendTurns.has(tab.id)&&!desktopSendsStarting.has(tab.id)&&!meetingOutbox.inTurn(tab.id)&&!meetingOutbox.readyTabs().includes(tab.id)
    &&automaticProjectReady(grant.projectId,tab.id)
    &&(tab.wslDistro ? !workflowDestinationBlocked(desktopRecipient(tab)) && !!managedTabs.get(tab.id) && linuxPromptReady(tab,managedTabs.get(tab.id)!.session)
      : meetingPromptSettled(tab.id)&&sessionTaskAvailability(tab.id).result==='sent')&&!workflowDestinationBlocked(grant.sessionId))
}
