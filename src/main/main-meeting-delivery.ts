/**
 * Meeting delivery in the main process: who a meeting message goes to, when a session can take it, and what the
 * person is told when it cannot be delivered.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { wslPromptRelays } from './wsl-desktop-send.js'
import {
  settleClosedMeeting,
  settleHostDelivery,
} from './workflow-meeting-journal.js'
import { join } from 'node:path'
import { app } from 'electron'
import type { PtySession } from './pty-session.js'
import { dialogOnScreen } from './session-task.js'
import type { MeetingDelivery } from './meeting.js'
import type { DeliveryGrant } from './deliver-pr.js'
import { MeetingTurnReader } from './meeting-turns.js'
import {
  broadcastState,
  followUpConfirmations,
  meetingHub,
  meetingOutbox,
  meetingWrites,
  writeAppLog,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  guestsReady,
  quittingAllSessions,
  tabsState,
} from './main-variables.js'
import { deliveryViews } from './main-workflow-stores.js'
import { scheduleMeetingPump } from './main-reviewer-seats.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { workflowsPaused } from './main-automation.js'
import { workflowDestinationBlocked } from './main-followups.js'
import {
  heldInput,
  promptDrafts,
} from './main-session-names.js'
import { runsInWorkspaceFolder } from './main-session-restart.js'
import { showNotification } from './main-window-tray.js'

// Review meetings between sessions (docs/session-meeting-plan.md): the hub decides, the outbox types, the readers tell what
// each session was asked and what it answered.
export function meetingRoot(): string { return join(app.getPath('userData'), 'meetings') }
export const meetingReaders = new Map<string, MeetingTurnReader>()

export const deferredHostReceipts = new Set<{ meetingId: string; sessionId: string; ids: Set<string> }>()
export const meetingCommands = new Map<string, Promise<unknown>>()
export const deliveryGrants = new Map<string, DeliveryGrant>()

let meetingPumpPromise: Promise<void> | null = null
let meetingPumpAgain = false
const meetingDeliveryChecks = new Map<string, () => boolean>()
export const meetingJournalTurns=new Map<string,{id:string;session:PtySession;sessionId:string;meetingId:string;deliveryId?:string|undefined;stopping:boolean;promptsBefore?:number}>()
/** A meeting's message the session recorded, then the person typed in it during that turn: what it answers now is theirs. */
export const meetingTurnsTakenOver=new Map<string,MeetingDelivery>()
export function endMeetingJournal(tabId:string,answered:boolean):void {
  const run=meetingJournalTurns.get(tabId)
  if(!run)return
  meetingJournalTurns.delete(tabId)
  const same=managedTabs.get(tabId)?.session===run.session&&tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId===run.sessionId&&!run.session.sessionBindingPending
  if(answered&&same&&!run.stopping){
    // Persist the meeting's round/reply state first. A crash in this gap remains uncertain, never an automatic repeat.
    void (meetingWrites.get(run.meetingId)??Promise.resolve()).then(()=>{
      if(meetingWrites.hasFailure(run.meetingId))deliveryJournal?.uncertain(run.id)
      else if(deliveryJournal?.get(run.id)?.state==='submitted')deliveryJournal.answered(run.id)
      broadcastState();scheduleMeetingPump(0)
    }).catch(()=>{deliveryJournal?.uncertain(run.id);broadcastState()})
  }else deliveryJournal?.uncertain(run.id)
}

export function meetingReader(tabId: string): MeetingTurnReader {
  let reader = meetingReaders.get(tabId)
  if (!reader) { reader = new MeetingTurnReader(); meetingReaders.set(tabId, reader) }
  return reader
}

/**
 * Typing can be lost without any error (observed in meeting W7A4: the delivery was submitted, but the session never recorded
 * the message). If the session records no matching prompt in time, the delivery becomes uncertain for the person to retry or
 * discard; it is never typed again automatically and the session's later turns are not taken as its answer.
 */
export const MEETING_PROMPT_CONFIRM_MS = 60_000
export const meetingPromptChecks = new Map<string, NodeJS.Timeout>()
export function confirmMeetingPrompt(tabId: string, deliveryId: string, seen: number): void {
  clearTimeout(meetingPromptChecks.get(tabId))
  const timer = setTimeout(() => {
    if (meetingPromptChecks.get(tabId) === timer) meetingPromptChecks.delete(tabId)
    const run = meetingJournalTurns.get(tabId)
    if (run?.id !== deliveryId || meetingReader(tabId).desktopPromptCount !== seen) return
    void writeAppLog(`Meeting ${run.meetingId}: session ${tabId} did not record the typed message within ${MEETING_PROMPT_CONFIRM_MS / 1000} s; the handoff is uncertain.`).catch(() => {})
    endMeetingJournal(tabId, false)
    followUpConfirmations.wakeEnded(tabId, meetingOutbox.turnEnded(tabId))
    meetingReader(tabId).cancelExpectedDesktopPrompt()
    broadcastState()
    scheduleMeetingPump(0)
  }, MEETING_PROMPT_CONFIRM_MS)
  timer.unref()
  meetingPromptChecks.set(tabId, timer)
}

export function meetingParty(tabId: string): { tabId: string; title: string; folder: string | null } {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const session = managedTabs.get(tabId)?.session
  return { tabId, title: tab?.title ?? 'A session', folder: session ? session.sessionCwd : tab?.sessionCwd ?? null }
}

export function coWorkTabFolder(tabId: string): string | null {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId && !candidate.wslDistro && !candidate.remote && !candidate.sideChat && !candidate.tempReviewer && !candidate.reviewer)
  if (!tab) return null
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId && !candidate.general)
  const fallback = runsInWorkspaceFolder(tab) ? profile?.path ?? null : null
  return managedTabs.get(tab.id)?.session.sessionCwd ?? tab.sessionCwd ?? tab.worktree?.path ?? tab.launchWorktreePath ?? fallback
}

export function coWorkMeetingParty(tabId: string): { tabId: string; title: string; folder: string | null } {
  const party = meetingParty(tabId)
  return party.folder !== null ? party : { ...party, folder: coWorkTabFolder(tabId) }
}

/**
 * A resumed session reads as idle from its history before its CLI is ready ("Resuming session…", then a "Loading" spinner);
 * keys typed then are lost. A meeting types only once the CLI has turned on bracketed paste (its prompt takes input) and its
 * output has been still for a moment (nothing is loading).
 */
export const MEETING_SETTLE_MS = 1_500
export const sessionLastOutputAt = new Map<string, number>()
export function meetingPromptSettled(tabId: string): boolean {
  const session = managedTabs.get(tabId)?.session
  return session !== undefined && session.sessionBindingReady && session.bracketedPaste && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS
}

export function meetingPromptShown(tabId: string): boolean {
  return meetingPromptSettled(tabId) && !sessionDialogMayBeOpen(tabId) && meetingDeliveryChecks.get(tabId)?.() === true
}

/** After a command, a dialog may have the keyboard: typed text would go into it, and Enter would choose something there. */
export function sessionDialogMayBeOpen(tabId: string): boolean {
  const session = managedTabs.get(tabId)?.session
  const draft = promptDrafts.get(tabId)
  if (!session || !draft) return false
  if (draft.panelMayBeOpen && wslPromptRelays.has(session)) {
    const frame = session.copilotInputFrame
    if (frame) return dialogOnScreen(frame.controls)
    // A narrow Copilot prompt omits "open sidebar". Look for picker hints on the
    // current frame, since the output history can still contain a closed menu.
    const rows = session.currentScreenRows
    return dialogOnScreen(rows ? rows.join('\n') : session.recentOutputText)
  }
  return draft.afterCommand && dialogOnScreen(session.recentOutputText)
}

/** After this long the person hears about a message that cannot be typed. Shorter ones are a session finishing what it does. */
const MEETING_BLOCK_NOTICE_MS = 15_000
/** A message waiting behind a running turn is usually a session at work, so this says something only when that looks stuck. */
const MEETING_BEHIND_TURN_NOTICE_MS = 5 * 60_000
const LOST_DELIVERY_REASON = 'A message to it may not have arrived. Choose Send again or Discard in Handoffs.'
/** A recalled prompt is left alone this long, in case the person is still looking through their history. */
const RECALLED_PROMPT_QUIET_MS = 5_000
// Closing the conversation in the meeting moves this tab to the one left, which leaves the meeting: say which to keep.
const MEETING_RETAINED_SESSIONS = 'Keep the conversation in this meeting open, and close the other running conversations in the Copilot CLI sidebar: closing the one in this meeting leaves the meeting.'
/** The store could not be listed, so the other conversations are not known to exist: nothing for the person to close. */
const MEETING_VERIFYING_SESSION = 'The desktop is still verifying this conversation.'

/**
 * Why meeting messages cannot be typed into this tab's conversation now: several conversations retained by its CLI (the
 * person closes the others), or one not verified yet (the desktop retries). Null when they can be typed. The reason comes
 * from the same read as the readiness, so a read still in flight cannot change it.
 */
export function meetingRecipientPause(session: PtySession): 'retained' | 'verifying' | null {
  if (session.sessionBindingReady) return null
  const binding = session.bindingDiagnostic
  return binding.kind === 'bound' && binding.retained === true ? 'retained' : 'verifying'
}

/** What a host or reviewer agent tells the person when the conversation it is in cannot be sent meeting messages yet. */
export function meetingPauseForPerson(pause: 'retained' | 'verifying'): string {
  return pause === 'retained'
    ? `Automatic meeting messages are paused. ${MEETING_RETAINED_SESSIONS}`
    : `Automatic meeting messages are paused until the desktop verifies this conversation.`
}

/**
 * Why a session cannot take a meeting's message now, in words for the person. Every refusal on the way to typing ends up as
 * "try again later", and a session can stay refused for good, so this is what makes that visible.
 */
export function meetingBlockReason(tabId: string): string | null {
  const next = meetingOutbox.next(tabId)
  if (next && meetingWrites.hasFailure(next.meetingId)) return meetingWrites.blocked(next.meetingId)
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const session = managedTabs.get(tabId)?.session
  const draft = promptDrafts.get(tabId)
  if (!tab || !session || !draft) return 'Its session is not running. Start or resume it.'
  if (tab.status === 'approval-needed') return 'It is waiting for an approval. Answer it in that tab.'
  if (deliveryError) return deliveryError
  if (workflowsPaused(tab.workspaceProfileId)) return 'Automatic work is paused for this project.'
  if (draft.beforeFirstEnter) return 'Its session picker is open. Choose a session in that tab.'
  if (sessionDialogMayBeOpen(tabId)) return 'It may have a menu or dialog open. Close it with Esc, and the message goes in.'
  if (draft.typed) return 'Its prompt box may hold text. Send it, or clear it with Ctrl+C, and the message goes in.'
  if (session.activity !== 'idle' && session.activity !== null) return 'It is still working on another turn.'
  const binding = session.bindingDiagnostic
  if (binding.kind === 'bound' && !binding.deliveryReady) return meetingRecipientPause(session) === 'retained' ? MEETING_RETAINED_SESSIONS : MEETING_VERIFYING_SESSION
  if (session.sessionBindingPending) return 'Its session is changing.'
  if (workflowDestinationBlocked(tab.lastSessionId)) return tab.lastSessionId ? 'An earlier message to it may not have arrived. Choose Send again or Discard in Handoffs.' : 'Its session has not started yet. Send it a first prompt.'
  if (!session.bracketedPaste) return 'Its prompt is not ready for a message yet.'
  if (Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) < MEETING_SETTLE_MS) return 'Its terminal is still printing.'
  // Copilot stores a session only with its first prompt, and until then the desktop cannot prove which session input would reach.
  if (binding.kind !== 'bound') return 'Its session has not been used yet. Send it a first prompt, and the message goes in.'
  return null
}

/** Only history is in the box, and nothing the person wrote: clear it, as nobody can recover a stalled meeting from a key they forgot. */
async function clearRecalledPrompt(tabId: string): Promise<void> {
  const session = managedTabs.get(tabId)?.session
  const draft = promptDrafts.get(tabId)
  const sessionId = tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId
  const head = meetingOutbox.next(tabId)
  const clearable = (): boolean => head !== null && meetingOutbox.next(tabId) === head && managedTabs.get(tabId)?.session === session && tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId === sessionId
    && draft?.recalled === true && session?.activity === 'idle' && !heldInput.has(tabId) && draft.quiet(Date.now(), RECALLED_PROMPT_QUIET_MS)
    && meetingOutbox.canDeliver(tabId)
  if (!session || !draft || !sessionId || !clearable()) return
  // Ctrl+C is input too: it goes only to a recipient verified just now, never to another conversation the CLI keeps running.
  const ready = await session.prepareMeetingDelivery(sessionId)
  if (!ready() || !clearable()) return
  session.write('\x03')
  draft.note('\x03')
}

/** Each session's latest answer to a prompt the person typed: the person can hand it in when a meeting's message could not be typed. */
export const sessionAnswers = new Map<string, { text: string; at: number }>()
const meetingBlocksTold = new Set<string>()
let meetingBlocksShown = ''
const lostDeliveriesSeen = new Map<string, number>()

/** The tab holding this session now. */
export function tabOfSession(sessionId: string): string | null {
  return tabsState.tabs.find((tab) => tab.lastSessionId === sessionId)?.id ?? null
}

/** Each open meeting's message that was typed and never confirmed. It has left the outbox, and only the person can settle it. */
export function lostMeetingDeliveries(): Array<{ tabId: string; meetingId: string; reason: string; since: number }> {
  const now = Date.now()
  const seen = new Set<string>()
  const lost = deliveryViews().flatMap((delivery) => {
    const meetingId = delivery.scope.startsWith('meeting/') ? delivery.scope.slice('meeting/'.length) : ''
    const tabId = delivery.state === 'uncertain' && meetingHub.isOpen(meetingId) ? tabOfSession(delivery.sessionId) : null
    if (!tabId) return []
    seen.add(delivery.id)
    if (!lostDeliveriesSeen.has(delivery.id)) lostDeliveriesSeen.set(delivery.id, now)
    return [{ tabId, meetingId, reason: LOST_DELIVERY_REASON, since: lostDeliveriesSeen.get(delivery.id)! }]
  })
  for (const id of lostDeliveriesSeen.keys()) if (!seen.has(id)) lostDeliveriesSeen.delete(id)
  return lost
}

/** Every message the person should hear about by now. */
export function stalledMeetingDeliveries(): Array<{ tabId: string; meetingId: string; reason: string; since: number }> {
  const now = Date.now()
  const blocked = meetingOutbox.blockedDeliveries().filter(item =>
    (!item.behindTurn && meetingWrites.hasFailure(item.meetingId))
    || now - item.since >= (item.behindTurn ? MEETING_BEHIND_TURN_NOTICE_MS : MEETING_BLOCK_NOTICE_MS))
  const lost = lostMeetingDeliveries().filter((item) => now - item.since >= MEETING_BLOCK_NOTICE_MS && !blocked.some((other) => other.tabId === item.tabId && other.meetingId === item.meetingId))
  return [...blocked, ...lost]
}

/** Tells the person, once per stall, which message cannot be typed and why, and keeps the meeting strip current. */
export function reportBlockedDeliveries(): void {
  const long = stalledMeetingDeliveries()
  const told = new Set<string>()
  for (const { tabId, meetingId, reason } of long) {
    const key = `${meetingId}/${tabId}`
    told.add(key)
    if (meetingBlocksTold.has(key)) continue
    const title = tabsState.tabs.find((tab) => tab.id === tabId)?.title ?? 'A session'
    void writeAppLog(`Meeting ${meetingId}: could not deliver to "${title}" (${tabId}): ${reason}`).catch(() => {})
    showNotification('Copilot CLI Desktop', `Meeting ${meetingId} cannot reach "${title}". ${reason}`)
  }
  meetingBlocksTold.clear()
  for (const key of told) meetingBlocksTold.add(key)
  const shown = JSON.stringify(long.map(({ tabId, meetingId, reason }) => [tabId, meetingId, reason]))
  if (shown !== meetingBlocksShown) { meetingBlocksShown = shown; broadcastState() }
}

export async function pumpMeetingOutbox(): Promise<void> {
  if (meetingPumpPromise) { meetingPumpAgain = true; return meetingPumpPromise }
  const run = (async () => {
    do {
      meetingPumpAgain = false
      try {
        if (shuttingDown()) return
        if (meetingWrites.needsRetry) {
          const scopes = new Set(deliveryViews().map(item => item.scope))
          for (const prior of deferredHostReceipts) scopes.add('meeting/' + prior.meetingId)
          meetingWrites.retryDue(id => !guestsReady || !!deliveryError || meetingHub.isOpen(id)
            || meetingOutbox.hasMeetingWork(id) || scopes.has('meeting/' + id))
        }
        // A manual post supersedes only the host receipts captured before that post. Wait for
        // its durable snapshot even if the original write failed and a later pump repaired it.
        for (const prior of deferredHostReceipts) {
          await meetingWrites.get(prior.meetingId)
          if (meetingWrites.blocked(prior.meetingId) || !deliveryJournal || deliveryError) continue
          settleHostDelivery(deliveryJournal, 'meeting/' + prior.meetingId, prior.sessionId, prior.ids)
          deferredHostReceipts.delete(prior)
          broadcastState()
        }
        await Promise.all(meetingOutbox.readyTabs().map(async tabId => {
          const next = meetingOutbox.next(tabId)
          if (!next) return
          await meetingWrites.get(next.meetingId)
          if (meetingWrites.blocked(next.meetingId) || meetingOutbox.next(tabId) !== next) return
          await clearRecalledPrompt(tabId)
          const session = managedTabs.get(tabId)?.session
          const sessionId = tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId
          if (!session || !sessionId || !meetingPromptSettled(tabId)) return
          const ready = await session.prepareMeetingDelivery(sessionId)
          meetingDeliveryChecks.set(tabId, () => meetingOutbox.next(tabId) === next && managedTabs.get(tabId)?.session === session
            && tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId === sessionId && ready())
        }))
        if (shuttingDown()) return
        meetingOutbox.pump()
        for(const scope of new Set(deliveryViews().filter(d=>d.scope.startsWith('meeting/')).map(d=>d.scope))){
          const id=scope.slice('meeting/'.length)
          // Not before meetings are restored, when an open meeting only looks closed.
          if(guestsReady&&deliveryJournal&&!meetingHub.isOpen(id)&&!meetingOutbox.hasMeetingWork(id)){
            await meetingWrites.get(id)
            if(!meetingWrites.blocked(id)&&!meetingHub.isOpen(id)&&!meetingOutbox.hasMeetingWork(id))settleClosedMeeting(deliveryJournal,scope)
          }
        }
      } finally {
        meetingDeliveryChecks.clear()
        reportBlockedDeliveries()
      }
    } while (meetingPumpAgain)
  })().finally(() => {
    meetingPumpPromise = null
    if (!quittingAllSessions && (meetingOutbox.hasWork() || meetingWrites.needsRetry || deferredHostReceipts.size)) scheduleMeetingPump()
  })
  meetingPumpPromise = run
  return run
}
