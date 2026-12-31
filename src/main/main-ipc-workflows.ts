/**
 * IPC registrations for workflows: project schedules, Keep Going, schedules, deliveries, tasks and follow-up
 * defaults.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { isTaskConversation } from './workflow-capabilities.js'
import {
  parseScheduleScope,
  scheduleScope,
} from './workflow-schedules.js'
import { parseGithubPullUrl } from './workflow-github.js'
import { isRuleInvestigation } from './workflow-types.js'
import type {
  ProjectScheduleInput,
  ScheduleAction,
} from './project-schedules.js'
import { meetingDeliverySource } from './workflow-meeting-journal.js'
import { ipcMain } from 'electron'
import { sessionCliLabel } from './session-cli.js'
import { isValidSessionId } from './session-id.js'
import type { PromptDraft } from './session-name-sync.js'
import { promptFirstLine } from './meeting-turns.js'
import {
  meetingJournalTurns,
  tabOfSession,
} from './main-meeting-delivery.js'
import { managedTabs } from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  automaticTurns,
  taskContext,
} from './main-automation.js'
import {
  interruptAutomatic,
  linuxPromptReady,
  releaseAutomatic,
  taskHandoffBlocked,
} from './main-followups.js'
import {
  desktopRecipient,
  desktopSendSnapshot,
  desktopSendsStarting,
  desktopSendTurns,
  enableKeepGoing,
  finishKeepGoing,
  keepGoingLoops,
  keepGoingMoreRefusal,
  receiptOverdue,
  retireDesktopSendScope,
  scheduleSetupRefusal,
  sessionRecordedPrompt,
  sessionTaskAvailability,
  stopKeepGoing,
} from './main-desktop-sends.js'
import {
  confirmWslInput,
  editableSchedule,
  heldRecipient,
  KEEP_GOING_TAB,
  projectTarget,
  receiptConfirmation,
} from './main-schedules.js'
import {
  automationCloses,
  broadcastState,
  linuxProof,
  meetingHub,
  meetingOutbox,
  taskWarnings,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  followups,
  linuxReviews,
  projectSchedules,
  scheduleError,
  tabsState,
} from './main-variables.js'
import {
  followupViews,
  openFollowups,
  workflows,
} from './main-workflow-stores.js'
import {
  desktopSendTick,
  workflowSchedules,
} from './main-send-timer.js'
import { scheduleMeetingPump } from './main-reviewer-seats.js'

export function registerProjectScheduleIpc(): void {
  ipcMain.handle('desktop:project-schedule-create', (event, input: ProjectScheduleInput) => {
    assertTrustedIpcSender(event)
    if (!projectSchedules || !input) throw new Error('Project schedules are unavailable.')
    const { snapshot, permissions } = projectTarget(input.projectId, input.cli)
    if (input.cli !== 'auto') requireEnabledCli(input.cli)
    projectSchedules.create(input, snapshot, permissions)
  })
  ipcMain.handle('desktop:project-schedule-action', (event, id: string, action: ScheduleAction) => {
    assertTrustedIpcSender(event)
    if (!projectSchedules) throw new Error('Project schedules are unavailable.')
    projectSchedules.action(id, action)
  })
}

export function registerKeepGoingIpc(): void {
  ipcMain.handle('desktop:keep-going-set', (event, tabId: unknown, enabled: unknown, options: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !KEEP_GOING_TAB.test(tabId) || typeof enabled !== 'boolean') throw new Error('Invalid keep-going request')
    if (enabled) {
      const value = (options && typeof options === 'object' && !Array.isArray(options) ? options : {}) as Record<string, unknown>
      if (value.message !== undefined && (typeof value.message !== 'string' || value.message.length > 2_000)) throw new Error('Invalid keep-going message')
      const tab = tabsState.tabs.find(t => t.id === tabId)
      if (tab?.wslDistro && value.recipient !== desktopRecipient(tab)) throw new Error('The Linux conversation changed.')
      const snapshot = tab?.wslDistro && desktopSendSnapshot(tabId)
      const check = snapshot && receiptOverdue(tab) ? receiptConfirmation('keep-going', { tabId, snapshot }) : null
      if (check || value.confirmation !== undefined) {
        if (!check || check.token !== value.confirmation) throw new Error('Check the last input in Copilot and start Keep going again.')
        check.session.confirmEmptyCopilotPrompt()
        if (check.session.idleCopilotPrompt !== 'empty') throw new Error('Wait for an empty Copilot prompt and try again.')
      }
      enableKeepGoing(tabId, { delaySeconds: value.delaySeconds, budget: value.budget, message: value.message })
      if (check) confirmWslInput(check.draft)
    } else {
      const loop = keepGoingLoops.get(tabId)
      if (loop) stopKeepGoing(loop, 'off')
    }
    broadcastState()
  })
  ipcMain.handle('desktop:keep-going-action', (event, tabId: unknown, action: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !KEEP_GOING_TAB.test(tabId) || (action !== 'more' && action !== 'dismiss')) throw new Error('Invalid keep-going request')
    const loop = keepGoingLoops.get(tabId)
    if (!loop) return
    if (action === 'more') {
      const reason = keepGoingMoreRefusal(loop)
      if (reason) throw new Error(reason)
      loop.allowMore()
      if (loop.active && managedTabs.get(tabId)?.session.activity === 'idle') loop.idle(Date.now())
    } else if (!loop.active && loop.inFlight === null) {
      finishKeepGoing(loop)
      keepGoingLoops.delete(tabId)
    }
    broadcastState()
  })

  ipcMain.handle('desktop:schedule-edit', (event, tabId: unknown, id: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session')
    const reason = scheduleSetupRefusal(tabId)
    if (reason) throw new Error(reason)
    const store = workflowSchedules(), tab = tabsState.tabs.find(t => t.id === tabId)!
    if (!store) throw new Error('Scheduled prompts are unavailable.')
    return store.editDetails(editableSchedule(tabId, id), desktopRecipient(tab)!, desktopSendSnapshot(tabId)!)
  })
}

export function registerWorkflowIpc(): void {
  ipcMain.handle('desktop:schedule-delete', (event, id: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id)) throw new Error('Invalid schedule')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const schedule = store.get(id)
    if (!schedule) return
    if (schedule.state === 'active') {
      const pending = store.pending(id)
      store.end(id, 'deleted')
      if (pending) retireDesktopSendScope(scheduleScope(id, pending.id))
    } else store.remove(id)
    broadcastState()
  })

  /** What Send now would change for a held prompt: the session as it is now, if it differs from the scheduled one. */
  ipcMain.handle('desktop:schedule-recipient', (event, id: unknown): { change: string; token: string; unconfirmed?: boolean } | null => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id)) throw new Error('Invalid scheduled prompt')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const occurrence = store.occurrence(id)
    if (!occurrence || occurrence.state !== 'minted') throw new Error('This scheduled prompt has already been sent or settled.')
    if (occurrence.hold !== 'target' && occurrence.hold !== 'receipt') return null
    const recipient = heldRecipient(store, occurrence.scheduleId)
    const check = occurrence.hold === 'receipt' && receiptConfirmation(id, recipient)
    if (check) return { change: recipient.change ?? '', token: check.token, unconfirmed: true }
    return recipient.change === null ? null : { change: recipient.change, token: recipient.snapshot }
  })
  ipcMain.handle('desktop:schedule-occurrence', (event, id: unknown, action: unknown, token: unknown): void => {
    assertTrustedIpcSender(event)
    if (action === 'send-now-here' && (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token))) throw new Error('Invalid scheduled prompt action')
    if (typeof id !== 'string' || !isValidSessionId(id) || (action !== 'send-now' && action !== 'send-now-here' && action !== 'discard')) throw new Error('Invalid scheduled prompt action')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const occurrence = store.occurrence(id)
    if (!occurrence || occurrence.state !== 'minted') throw new Error('This scheduled prompt has already been sent or settled.')
    if (action === 'send-now' || action === 'send-now-here') {
      let confirmed: PromptDraft | undefined
      if (occurrence.hold === 'target' || occurrence.hold === 'receipt') {
        const recipient = heldRecipient(store, occurrence.scheduleId)
        const check = occurrence.hold === 'receipt' ? receiptConfirmation(id, recipient) : null
        if ((check || recipient.change !== null) && action !== 'send-now-here') throw new Error('Confirm the session and its last input before sending.')
        // Only the recipient the person saw and confirmed, even if the session has since returned to the scheduled one:
        // a confirmation of anything else needs a fresh one.
        if (action === 'send-now-here' && (check?.token ?? recipient.snapshot) !== token) throw new Error('The session changed again since you confirmed. Check it and use Send now again.')
        if (check) {
          check.session.confirmEmptyCopilotPrompt()
          if (check.session.idleCopilotPrompt !== 'empty') throw new Error('Wait for an empty Copilot prompt and try Send now again.')
          confirmed = check.draft
        }
        if (recipient.change !== null) store.retarget(occurrence.scheduleId, recipient.snapshot)
      } else if (action === 'send-now-here') throw new Error('This scheduled prompt is not waiting for a changed session. Use Send now.')
      if (!store.release(id)) throw new Error('This scheduled prompt is not waiting for you.')
      if (confirmed) confirmWslInput(confirmed)
    } else {
      const scope = scheduleScope(occurrence.scheduleId, id)
      store.settle(id, 'discarded')
      deliveryJournal?.cancelScope(scope)
      retireDesktopSendScope(scope)
    }
    broadcastState()
    desktopSendTick()
  })
  ipcMain.handle('desktop:delivery-action', async (event, id: unknown, action: unknown): Promise<void | 'checking-history'> => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || (action !== 'retry' && action !== 'discard')) throw new Error('Invalid handoff action')
    if (!deliveryJournal || deliveryError) throw new Error('Handoff history is unavailable')
    const target = deliveryJournal.get(id)
    if (action==='retry' && target?.batch && !followups?.canRetryBatch(target.scope,target.sessionId))
      throw new Error('The original follow-up enrollment is unavailable. Inspect the session and continue manually if needed.')
    if (action==='retry' && target && isRuleInvestigation(target.source))
      throw new Error('Inspect the investigation session, continue there manually if needed, then discard the handoff.')
    const desktopSend = target !== null && (target.scope.startsWith('keep-going:') || parseScheduleScope(target.scope) !== null)
    if (action === 'retry' && desktopSend) throw new Error('A keep-going or scheduled prompt is never sent again by itself. Discard it, then use Send now on the schedule or turn keep going on again.')
    if (action === 'discard' && desktopSend && target) {
      const ref = parseScheduleScope(target.scope)
      // A prompt the CLI recorded while Desktop was not reading its log (a restart in between) still used its slot.
      const log = ref ? await sessionRecordedPrompt(target.sessionId, promptFirstLine(target.text)) : { recorded: false, done: false }
      if (log === 'checking-history') return log
      const journal = deliveryJournal
      if (!journal || deliveryError) throw new Error('Handoff history is unavailable')
      // It may have moved on while the log was read: only a handoff still waiting for a decision is discarded.
      const live = journal.get(id)?.state
      if (live !== 'queued' && live !== 'uncertain') throw new Error('This handoff is not waiting for a decision.')
      // The occurrence's outcome and count are saved first, in one write: if it fails, or Desktop exits before the journal
      // write below, the handoff stays to be discarded again and the count is not lost. A settled occurrence ignores a repeat.
      if (ref) {
        const store = workflowSchedules()
        if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable. Restart Desktop, then discard it.')
        // An answer the session gave, done marker included, still ends the schedule the way it asked.
        try { store.settle(ref.occurrenceId, 'discarded', log.done, log.recorded) }
        catch { throw new Error('The scheduled prompt could not be updated. Try again in a moment.') }
      }
      journal.discard(id)
      retireDesktopSendScope(target.scope)
      broadcastState()
      return
    }
    const ref = target ? meetingDeliverySource(target) : null
    const tabId = ref && target ? tabOfSession(target.sessionId) : null
    if (action === 'retry') {
      deliveryJournal.retry(id)
      if (ref && tabId && !meetingOutbox.hasDelivery(tabId, ref.deliveryId)) {
        const outstanding = meetingHub.outstandingDelivery(tabId, ref.meetingId, ref.deliveryId)
        if (outstanding) {
          const { recovered: _recovered, ...fresh } = outstanding
          meetingOutbox.enqueue(tabId, fresh)
        }
      }
    } else {
      deliveryJournal.discard(id)
      if (ref && tabId) meetingHub.hostDeliveryDiscarded(tabId, ref.meetingId, ref.deliveryId)
    }
    // The journal now reflects the person's decision. Only release the held turn.
    for (const [idOfTab,run] of automaticTurns)
      if (run.deliveryId===id && run.digest && run.checkHeld) releaseAutomatic(idOfTab)
    scheduleMeetingPump(0)
    broadcastState()
  })
  ipcMain.handle('desktop:task-create', async (event,tabId:unknown,title:unknown,replace:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof tabId!=='string'||typeof title!=='string'||title.length>120||typeof replace!=='boolean')throw new Error('Invalid task choice')
    const tab=tabsState.tabs.find(tab=>tab.id===tabId),store=workflows()
    if(!tab?.lastSessionId||!store)throw new Error('Open a known session before tracking it')
    if(tab.cli)throw new Error(`Tasks track Copilot sessions; this one runs ${sessionCliLabel(tab.cli)}.`)
    if (!isTaskConversation(tab)) throw new Error('Choose a local Copilot conversation to track.')
    const recipient=managedTabs.get(tabId)?.session
    const evidence=tab.wslDistro && recipient ? await linuxProof(tab,recipient) : null
    if (tab.wslDistro && (!evidence || workflows()!==store)) throw new Error('Verify the Linux Copilot session first.')
    const verifiedIdle=evidence ? evidence.activity==='idle' && !!recipient && linuxPromptReady(tab,recipient) : recipient?.sessionBindingReady&&recipient.bindingDiagnostic.kind==='bound'&&recipient.bindingDiagnostic.sessionId===tab.lastSessionId&&recipient.lastSessionId===tab.lastSessionId&&recipient.activity==='idle'
    // Adoption is bookkeeping. Replacement additionally requires proof that no old worker/input is in flight.
    if(replace&&(!verifiedIdle||meetingHub.meetingOf(tabId)||automaticTurns.has(tabId)||meetingJournalTurns.has(tabId)||desktopSendTurns.has(tabId)||desktopSendsStarting.has(tabId)||(meetingOutbox.inTurn(tabId)||meetingOutbox.next(tabId))||taskHandoffBlocked(tab.lastSessionId,tab.workspaceProfileId,!!tab.wslDistro)
      ||!tab.wslDistro && (sessionTaskAvailability(tabId,false).result!=='sent'||managedTabs.get(tabId)?.session.sessionBindingPending)))throw new Error('Finish the meeting, wait for a verified idle, empty prompt and reconcile handoffs before starting another task')
    const previous=store.active(tab.lastSessionId)
    if(Boolean(previous)!==replace)throw new Error('Task state changed; refresh the task list')
    const scoped=tab.wslDistro && desktopRecipient(tab)
    if (scoped) deliveryJournal?.bindWslTarget(scoped,tab.workspaceProfileId,tab.lastSessionId)
    store.manual(tab.lastSessionId,tab.workspaceProfileId,title,replace,taskContext(tab))
    automationCloses.forget(tabId)
    if(previous)for(const grant of followupViews().filter(g=>g.taskId===previous.id&&g.enabled))followups?.pause(grant.id)
    taskWarnings.clear(tabId);broadcastState()
  })
  ipcMain.handle('desktop:task-action', (event, id: unknown, action: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || !['unknown','working','needs-input','ready','blocked','failed','completed','cancelled','delete'].includes(String(action))) throw new Error('Invalid task action')
    const store = workflows()
    if (!store) throw new Error('Task tracking is unavailable')
    if(action==='delete'){
      const task=store.list().find(task=>task.id===id)
      if(!task||taskHandoffBlocked(task.sessionId,task.projectId,!!task.repositoryPath?.startsWith('wsl:'))||[...automaticTurns.values()].some(run=>run.grant.taskId===id))throw new Error('Reconcile active work and handoffs before deleting its task history')
      store.remove(id);broadcastState();return
    }
    const sessionId = store.sessionIdForTask(id)
    const finish = action === 'completed' || action === 'cancelled'
    const previous = action === 'completed' && sessionId ? store.active(sessionId) : null
    if (finish) store.finish(id, action)
    else store.manualOutcome(id, action as import('./workflow-types.js').TaskOutcome)
    if (previous?.id === id && previous.outcome !== 'failed') automationCloses.completed(id)
    for (const tab of tabsState.tabs) {
      if (sessionId && tab.lastSessionId === sessionId) taskWarnings.clear(tab.id)
    }
    if (!finish) { broadcastState(); return }
    linuxReviews?.cancel(id)
    for(const run of automaticTurns.values())if(run.grant.taskId===id)interruptAutomatic(run.grant)
    for(const grant of followupViews().filter(g=>g.taskId===id&&g.enabled))followups?.pause(grant.id)
    broadcastState()
  })
  ipcMain.handle('desktop:followup-enroll', async(event,taskId:unknown,url:unknown,reviewers:unknown,checks:unknown,completeOnMerge:unknown=false,options:unknown={}):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof taskId!=='string'||typeof url!=='string'||!Array.isArray(reviewers)||!reviewers.every(r=>typeof r==='string')||typeof checks!=='boolean'||typeof completeOnMerge!=='boolean')throw new Error('Invalid follow-up settings')
    const parsed=options&&typeof options==='object'&&!Array.isArray(options)?options as Record<string,unknown>:null
    if(!parsed||Object.keys(parsed).some(key=>key!=='role'&&key!=='includeExisting')||(parsed.role!==undefined&&parsed.role!=='author'&&parsed.role!=='follow-up')||(parsed.includeExisting!==undefined&&typeof parsed.includeExisting!=='boolean'))throw new Error('Invalid follow-up settings')
    const enrollOptions:import('./workflow-followups.js').EnrollOptions=parsed.role==='author'?{role:'author',includeExisting:parsed.includeExisting===true}:{}
    const controller=await openFollowups()
    const grant=await controller.enroll(taskId,url,reviewers,checks,completeOnMerge,enrollOptions);workflows()?.link(grant.sessionId,{pullUrl:`https://github.com/${grant.repository}/pull/${grant.number}`});broadcastState()
  })
  ipcMain.handle('desktop:followup-default-save',async(event,projectId:unknown,url:unknown,names:unknown,checks:unknown,complete:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||!desktopConfig.profiles.some(profile=>profile.id===projectId&&!profile.general)||typeof url!=='string'||url.length>300
      ||!Array.isArray(names)||!names.every(name=>typeof name==='string')||typeof checks!=='boolean'||typeof complete!=='boolean')throw new Error('Invalid project defaults')
    const repository=parseGithubPullUrl(url).repository,controller=await openFollowups()
    await controller.saveDefault(projectId,repository,names,checks,complete);broadcastState()
  })
  ipcMain.handle('desktop:followup-default-remove',(event,projectId:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||!followups)throw new Error('Project defaults are unavailable')
    followups.removeDefault(projectId);broadcastState()
  })
}
