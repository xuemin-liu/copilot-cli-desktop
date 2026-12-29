/**
 * Desktop sends on a timer: project schedules, the schedule store, starting a send, the periodic tick and
 * reconciling sends after a restart.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { isWorkflowCliVersion } from './workflow-capabilities.js'
import {
  parseScheduleScope,
  recoverOccurrence,
  scheduleIsLate,
  scheduleScope,
  scheduleTick,
  type ScheduleView,
  scheduleViews,
  WorkflowSchedules,
} from './workflow-schedules.js'
import { wslPromptRelays } from './wsl-desktop-send.js'
import { WorkflowDeliveryRejected } from './workflow-deliveries.js'
import { join } from 'node:path'
import { app } from 'electron'
import { promptFirstLine } from './meeting-turns.js'
import { meetingReader } from './main-meeting-delivery.js'
import { wslInvitations } from './main-wsl-meetings.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { workflowDestinationBlocked } from './main-followups.js'
import { heldInput } from './main-session-names.js'
import { checkWslGitQuestionEcho } from './main-git-notes.js'
import {
  abortDesktopSend,
  confirmDesktopSend,
  desktopRecipient,
  desktopSendBlocker,
  desktopSendBound,
  desktopSendQuiet,
  type DesktopSendRequest,
  desktopSendsStarting,
  desktopSendTurns,
  endDesktopSends,
  keepGoingCheck,
  keepGoingLoops,
  nudgeKeepGoing,
  pasteWslPrompt,
  pauseForScheduleLock,
  pollWslPrompt,
  promptRelay,
  reportDesktopSendFailure,
  scheduleRetryAt,
  sendOccurrence,
  sendSessionTask,
  stopKeepGoing,
  unsentDesktopSends,
} from './main-desktop-sends.js'
import {
  broadcastState,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  projectSchedules,
  projectScheduleTimer,
  scheduleError,
  scheduleStore,
  setDeliveryError,
  setProjectScheduleError,
  setProjectSchedules,
  setScheduleError,
  setScheduleStore,
  tabsState,
} from './main-variables.js'
import { deliveryViews } from './main-workflow-stores.js'
import { currentScheduleLimits } from './main-settings-windows.js'

export function stopProjectSchedules(): void {
  clearInterval(projectScheduleTimer)
  projectSchedules?.close()
  setProjectSchedules(undefined)
}

export function failProjectSchedules(): void {
  stopProjectSchedules()
  setProjectScheduleError('Project schedules stopped. Check Desktop storage and restart.')
  broadcastState()
}

export function workflowSchedules(): WorkflowSchedules | null {
  if (typeof app.isReady !== 'function' || !app.isReady() || scheduleError) return null
  try { return (scheduleStore ?? setScheduleStore(new WorkflowSchedules(join(app.getPath('userData'), 'workflow-schedules.sqlite'), Date.now, currentScheduleLimits))) }
  catch { setScheduleError('Scheduled prompts are unavailable: their history could not be opened.'); return null }
}



/**
 * Types one desktop send. Rechecked after the recipient is verified, before paste and before Enter; the journal commits
 * intent before anything is typed. The prompt counts as submitted only when the session records it with this send's
 * nonce line (the confirm timer and onMeetingIdle decide), never because the paste went out.
 */
export async function startDesktopSend(request: DesktopSendRequest): Promise<'sent' | 'busy' | 'refused'> {
  const { tabId, sessionId } = request
  const session = managedTabs.get(tabId)?.session, journal = deliveryJournal
  if (!session || !journal || desktopSendsStarting.has(tabId)) return 'busy'
  const ok = (): boolean => request.wanted() && !shuttingDown() && managedTabs.get(tabId)?.session === session
    && desktopSendBlocker(tabId) === null && desktopSendBound(tabId, sessionId)
    && (!sessionId.startsWith('wsl:') || !workflowDestinationBlocked(session.lastSessionId))
  if (!ok() || !desktopSendQuiet(tabId, sessionId)) return 'busy'
  desktopSendsStarting.add(tabId)
  try {
    const relay = sessionId.startsWith('wsl:') ? wslPromptRelays.get(session) : undefined
    const status = await relay?.probe({ nonce: promptFirstLine(request.text), fresh: true })
    const ready = relay ? () => !!status?.idle && relay.status === status && wslPromptRelays.get(session) === relay
      : await session.prepareMeetingDelivery(sessionId)
    if (!ready() || !ok() || !desktopSendQuiet(tabId, sessionId)) return 'busy'
    let delivery: import('./workflow-deliveries.js').WorkflowDelivery
    try { delivery = journal.enqueue({ sessionId, source: request.kind, revision: request.revision, scope: request.scope, text: request.text }) }
    catch (error) {
      if (!(error instanceof WorkflowDeliveryRejected)) setDeliveryError('Handoff history could not be saved; automatic delivery is disabled.')
      return 'refused'
    }
    const nonceLine = promptFirstLine(delivery.text)
    const reader = meetingReader(tabId)
    let scheduleBegun = false, pasteAuthorized = false
    const cleanUnsent = (): void => {
      const state = journal.get(delivery.id)?.state
      if (state !== 'queued' && state !== 'submitting') return
      // A failure inside journal.begin may leave its intent behind. This gate never authorized the paste.
      if (state === 'submitting') journal.notSubmitted(delivery.id)
      if (scheduleBegun) { request.notBegun?.(); scheduleBegun = false }
      journal.removeUnsent(delivery.id)
    }
    try {
      const hooks = {
        beforePaste: () => {
          if (!ready() || !ok()) return false
          if (relay) {
            const tab=tabsState.tabs.find(t=>t.id===tabId)
            if (!tab?.lastSessionId || desktopRecipient(tab)!==sessionId) return false
            journal.bindWslTarget(sessionId,tab.workspaceProfileId,tab.lastSessionId)
          }
          if (request.beforeBegin) {
            if (!request.beforeBegin()) return false
            scheduleBegun = true
          }
          if (!journal.begin(delivery.id, () => ready() && ok())) return false
          desktopSendTurns.set(tabId, { kind: request.kind, deliveryId: delivery.id, nonceLine, scope: request.scope, session, sessionId,
            promptsBefore: reader.desktopPromptCount, reporting: request.reporting, takenOver: false, recorded: false, ...(request.occurrenceId ? { occurrenceId: request.occurrenceId } : {}) })
          if (!relay) reader.expectExactDesktopPrompt(nonceLine)
          request.began?.(delivery.id)
          pasteAuthorized = true
          return true
        },
        // The paste itself ends the delivery revision `ready` was taken at. Recheck the bound recipient before Enter.
        beforeEnter: () => {
          const run = desktopSendTurns.get(tabId)
          try { return run?.deliveryId === delivery.id && !run.takenOver && ok() }
          catch (error) { reportDesktopSendFailure(error); return false }
        },
        aborted: () => abortDesktopSend(tabId, delivery.id),
      }
      const result = relay && status ? pasteWslPrompt(tabId, session, relay, status.offset, delivery.text, hooks)
        : sendSessionTask(tabId, delivery.text, false, hooks)
      if (result.result === 'sent' && pasteAuthorized) {
        journal.submitted(delivery.id)
        return 'sent'
      }
      return result.result === 'refused' ? 'refused' : 'busy'
    } finally {
      if (pasteAuthorized) {
        confirmDesktopSend(tabId, delivery.id)
        broadcastState()
      } else {
        try { cleanUnsent() }
        catch (error) { unsentDesktopSends.set(delivery.id, cleanUnsent); reportDesktopSendFailure(error) }
      }
    }
  } finally { desktopSendsStarting.delete(tabId) }
}

export function desktopSendTick(): void {
  if (shuttingDown()) return
  for (const entries of wslInvitations.values()) for (const invitation of entries.values()) invitation.current()
  const now = Date.now()
  let changed = false
  for (const [tabId, loop] of keepGoingLoops) {
    if (!tabsState.tabs.some(t => t.id === tabId)) { endDesktopSends(tabId, 'closed'); keepGoingLoops.delete(tabId); changed = true; continue }
    if (!loop.active) continue
    const session = managedTabs.get(tabId)?.session
    if (session && wslPromptRelays.get(session)?.awaitingRefresh) continue
    const reason = keepGoingCheck(loop)
    if (reason) { stopKeepGoing(loop, reason); changed = true; continue }
    if (loop.isDue(now)) void nudgeKeepGoing(loop).catch(error => { loop.backOff(Date.now()); reportDesktopSendFailure(error) })
  }
  const store = workflowSchedules()
  if (now >= scheduleRetryAt) {
    for (const [id, clean] of unsentDesktopSends) {
      try { clean(); unsentDesktopSends.delete(id); changed = true }
      catch (error) { reportDesktopSendFailure(error); if (Date.now() < scheduleRetryAt) break }
    }
  }
  if (store && Date.now() >= scheduleRetryAt) {
    try {
      for (const schedule of store.list()) {
        if (schedule.state !== 'active') continue
        const action = scheduleTick(schedule, store.pending(schedule.id) !== null, now)
        if (action.kind !== 'none') { store.apply(schedule.id, action); changed = true }
      }
      for (const occurrence of store.unsettled()) if (occurrence.state === 'minted' && occurrence.hold === null && occurrence.dueAt <= now) void sendOccurrence(store, occurrence).catch(reportDesktopSendFailure)
    } catch (error) {
      if (!pauseForScheduleLock(error)) { setScheduleError('Scheduled prompts stopped after a storage failure. Restart Desktop to recover.'); changed = true }
    }
  }
  for (const tab of tabsState.tabs) {
    if (!tab.wslDistro || tab.cli) continue
    const relay = isWorkflowCliVersion(tab.cliVersion) ? promptRelay(tab) : undefined
    if (!relay?.connected && tab.status === 'approval-needed') void checkWslGitQuestionEcho(tab.id).catch(() => {})
    if (!relay || relay.busy || heldInput.has(tab.id) || desktopSendsStarting.has(tab.id)) continue
    if (!relay.connected) {
      if (desktopSendTurns.has(tab.id)) { endDesktopSends(tab.id, 'closed'); changed = true }
    } else void pollWslPrompt(tab, relay).catch(reportDesktopSendFailure)
  }
  if (changed) broadcastState()
}

/**
 * At startup: keep-going activations do not survive a restart, so their queued rows are cancelled and resolved scopes
 * retired; uncertain rows wait for Discard. Each scheduled occurrence is reconciled with its journal row (FVAR/RSZ2 table).
 */
export function reconcileDesktopSends(): void {
  const journal = deliveryJournal
  if (!journal || deliveryError) return
  const rows = deliveryViews()
  for (const scope of new Set(rows.filter(r => r.scope.startsWith('keep-going:')).map(r => r.scope))) { journal.cancelScope(scope); journal.retireScope(scope) }
  const store = workflowSchedules()
  if (!store) return
  const now = Date.now()
  const rank = (state: string): number => ['submitting', 'submitted', 'uncertain'].includes(state) ? 0 : state === 'queued' ? 1 : state === 'answered' ? 2 : 3
  try {
    for (const occurrence of store.occurrences()) {
      const schedule = store.get(occurrence.scheduleId)
      if (!schedule) continue
      const scope = scheduleScope(schedule.id, occurrence.id)
      const row = rows.filter(r => r.scope === scope).sort((a, b) => rank(a.state) - rank(b.state))[0] ?? null
      const recovery = recoverOccurrence(occurrence, schedule.kind, row?.state ?? null, scheduleIsLate(schedule, occurrence.dueAt, now))
      const cancelQueued = (): void => { journal.cancelScope(scope) }
      switch (recovery.kind) {
        case 'send': cancelQueued(); break
        case 'hold': cancelQueued(); store.hold(occurrence.id, recovery.hold); break
        case 'cancel-and-settle': cancelQueued(); store.settle(occurrence.id, recovery.outcome); journal.retireScope(scope); break
        case 'settle': store.settle(occurrence.id, recovery.outcome); journal.retireScope(scope); break
        case 'retire': journal.retireScope(scope); break
        case 'keep': case 'await-person': break
      }
    }
    // A scope whose occurrence is gone (its schedule was removed) is retired once resolved.
    for (const scope of new Set(rows.map(r => r.scope))) {
      const ref = parseScheduleScope(scope)
      if (ref && !store.occurrence(ref.occurrenceId)) journal.retireScope(scope)
    }
  } catch { setScheduleError('Scheduled prompts could not be reconciled. Restart Desktop to recover.') }
}

export function scheduleViewsNow(): ScheduleView[] {
  const store = workflowSchedules()
  if (!store) return []
  try { return scheduleViews(store.list(), store.unsettled()) }
  catch { setScheduleError('Scheduled prompts are unavailable: their history could not be read.'); return [] }
}
