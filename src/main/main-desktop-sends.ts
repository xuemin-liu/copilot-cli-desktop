/**
 * Desktop sends and Keep Going: tasks and commands sent to a session, WSL prompt pasting and recovery,
 * confirming and settling sends.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  desktopSendVersionRefusal,
  tabSupportsTaskReporting,
} from './workflow-capabilities.js'
import {
  desktopNonceLine,
  KEEP_GOING_MARKER,
  KeepGoingLoop,
  type KeepGoingStop,
  type KeepGoingView,
  keepGoingView,
  markerInFinal,
  newNonce,
  nudgeText,
  PERSON_STOPS,
} from './keep-going.js'
import {
  parseScheduleScope,
  scheduledText,
  scheduleScope,
  type WorkflowSchedules,
} from './workflow-schedules.js'
import { createHash } from 'node:crypto'
import {
  type WslPromptRelay,
  wslPromptRelays,
} from './wsl-desktop-send.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PtySession } from './pty-session.js'
import { sessionCliLabel } from './session-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { isValidSessionId } from './session-id.js'
import type { PromptDraft } from './session-name-sync.js'
import {
  isPassiveTerminalInput,
  pasteLanded,
  sessionTaskDecision,
  type SessionTaskSend,
  taskPasteSequence,
} from './session-task.js'
import {
  type CompletedTurn,
  MeetingTurnReader,
  promptFirstLine,
} from './meeting-turns.js'
import { SessionActivityTracker } from './session-activity.js'
import type { DesktopSessionTab } from './types.js'
import type { DesktopSendAvailability } from './types.js'
import {
  MEETING_PROMPT_CONFIRM_MS,
  MEETING_SETTLE_MS,
  meetingJournalTurns,
  meetingPromptSettled,
  meetingReader,
  meetingReaders,
  sessionDialogMayBeOpen,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import {
  invitationReadiness,
  wslInviteTarget,
  wslMeetings,
} from './main-wsl-meetings.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  broadcastState,
  meetingHub,
  meetingOutbox,
  scheduleTaskEnter,
  tempReviewers,
  writeAppLog,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  desktopSendsStartedAt,
  scheduleError,
  tabsState,
} from './main-variables.js'
import {
  deliveryViews,
  workflows,
} from './main-workflow-stores.js'
import { scheduleActivityBroadcast } from './main-session-events.js'
import { cancelHeldInput } from './main-tab-selection.js'
import {
  reconcileDesktopSends,
  startDesktopSend,
  workflowSchedules,
} from './main-send-timer.js'
import {
  managedTabs,
  sessionOutputSequences,
} from './main-state.js'
import { noteTurn } from './main-git-runtime.js'
import {
  automaticTurns,
  workflowsPaused,
  workflowViews,
} from './main-automation.js'
import { workflowDestinationBlocked } from './main-followups.js'
import {
  heldInput,
  inputTransitionPending,
  promptDrafts,
  scheduleHeldInput,
  wslDeliveryHolds,
  wslReviewIntents,
} from './main-session-names.js'
import { receiptToken } from './main-schedules.js'
import { notePromptInput } from './main-prompt-input.js'

export function sameSessionRecipient(tabId:string,session:PtySession,sessionId:string|null):boolean {
  return managedTabs.get(tabId)?.session===session&&tabsState.tabs.find(tab=>tab.id===tabId)?.lastSessionId===sessionId
    &&session.lastSessionId===sessionId&&!session.sessionBindingPending
}
/** The first conversation of a process that began without one. Codex and Antigravity get an ID only after the first prompt. */
export const firstConversations=new WeakMap<PtySession,string>()
/** Like `sameSessionRecipient`, but a session that had no ID yet may have received its first one since. */
export function sameConversation(tabId:string,session:PtySession,sessionId:string|null):boolean {
  const first=firstConversations.get(session)
  return sameSessionRecipient(tabId,session,sessionId)||(sessionId===null&&first!==undefined&&sameSessionRecipient(tabId,session,first))
}
export function sessionTaskAvailability(tabId:string,needsWrite=true):SessionTaskSend {
  if(inputTransitionPending(tabId))return {result:'busy',message:'This session is changing. Wait for it to finish.'}
  const tab=tabsState.tabs.find(t=>t.id===tabId),session=managedTabs.get(tabId)?.session,draft=promptDrafts.get(tabId)
  if(!tab||!session||!draft)return {result:'refused',message:'This session is not running. Start or resume it first.'}
  if(tab.wslDistro)return {result:'refused',message:'Automatic tasks are unavailable for WSL sessions.'}
  return sessionTaskDecision({status:tab.status,activity:session.activity,promptVisible:session.recentOutputText.includes('open sidebar'),preset:tab.sessionPermissionPreset,
    sideChat:tab.sideChat===true,remote:tab.remote,cli:tab.cli,draft:!draft.empty,recentInput:!draft.quiet(),picker:draft.beforeFirstEnter,dialog:sessionDialogMayBeOpen(tabId),typing:heldInput.has(tabId),bracketedPaste:session.bracketedPaste},needsWrite)
}
export function sendSessionTask(tabId: string, text: string, needsWrite = true, hooks?: {beforePaste():boolean;beforeEnter():boolean;aborted():void;submitted?():void;maximumChars?:number}): SessionTaskSend {
  if(!hooks&&(automaticTurns.has(tabId)||meetingJournalTurns.has(tabId)||desktopSendTurns.has(tabId)||desktopSendsStarting.has(tabId)))return {result:'busy',message:'An automatic task turn is still running.'}
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const managed = managedTabs.get(tabId)
  const draft = promptDrafts.get(tabId)
  if (!tab || !managed || !draft) return { result: 'refused', message: 'This session is not running. Start or resume it first.' }
  const session = managed.session
  const recipientId=tab.lastSessionId
  const decision = sessionTaskAvailability(tabId,needsWrite)
  if (decision.result !== 'sent') return decision
  if(hooks&&!hooks.beforePaste())return {result:'busy',message:'Authorization changed.'}
  const held: string[] = []
  heldInput.set(tabId, held)
  const holding = (): boolean => heldInput.get(tabId) === held
  const release = (): void => {
    if (!holding()) return
    heldInput.delete(tabId)
    if(!sameSessionRecipient(tabId,session,recipientId))return
    const current = managedTabs.get(tabId)?.session
    for (const data of held) { promptDrafts.get(tabId)?.note(data); current?.write(data) }
  }
  const paste = taskPasteSequence(text,hooks?.maximumChars)
  draft.note(paste)
  // The turn's start is snapshotted from before the task is pasted.
  noteTurn((turns) => turns.preSend(tabId))
  session.write(paste)
  // Copilot needs a moment to take a large paste before Enter submits it.
  scheduleHeldInput(held,() => {
    if (holding() && sameSessionRecipient(tabId,session,recipientId)) {
      if(!hooks||hooks.beforeEnter()){session.write('\r'); promptDrafts.get(tabId)?.note('\r'); promptDrafts.get(tabId)?.commandOpensNoDialog();hooks?.submitted?.()}
      else {session.write('\x03');draft.note('\x03');hooks.aborted();noteTurn((turns) => turns.sendAborted(tabId))}
    } else {if(holding())cancelHeldInput(tabId,true);hooks?.aborted();noteTurn((turns) => turns.sendAborted(tabId))}
    release()
  },300,scheduleTaskEnter)
  return decision
}

/** Types a one-line slash command (a meeting's `/add-dir`) at the same safe moment, holding back keys pressed meanwhile. */
export function sendSessionCommand(tabId: string, command: string,authorize?:()=>boolean): boolean {
  if(inputTransitionPending(tabId))return false
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const managed = managedTabs.get(tabId)
  const draft = promptDrafts.get(tabId)
  if (!tab || tab.wslDistro || !managed || !draft || tab.status !== 'running' || tab.remote) return false
  const session = managed.session
  const recipientId=tab.lastSessionId
  const ready = session.activity === 'idle' || (session.activity === null && session.recentOutputText.includes('open sidebar'))
  if (!ready || !draft.empty || !draft.quiet() || draft.beforeFirstEnter || sessionDialogMayBeOpen(tabId) || heldInput.has(tabId)) return false
  const held: string[] = []
  heldInput.set(tabId, held)
  const text = command.replace(/[\u0000-\u001f\u007f]/g, '')
  draft.note(text)
  session.write(text, 'add-dir')
  scheduleHeldInput(held,() => {
    if (heldInput.get(tabId) !== held) return
    if(!sameSessionRecipient(tabId,session,recipientId)){cancelHeldInput(tabId,true);return}
    heldInput.delete(tabId)
    if (managedTabs.get(tabId)?.session === session) {
      if(!authorize||authorize()){session.write('\r', 'add-dir'); promptDrafts.get(tabId)?.note('\r'); promptDrafts.get(tabId)?.commandOpensNoDialog()}
      else {session.write('\x03','add-dir');draft.note('\x03')}
    }
    for (const data of held) { promptDrafts.get(tabId)?.note(data); managedTabs.get(tabId)?.session.write(data) }
  }, 200)
  return true
}

// Desktop sends: keep going (docs/keep-going.md) and scheduled prompts (docs/scheduled-prompts.md). Both type desktop words
// into an idle Copilot session the person opted in, through the same journal, recipient checks and exact prompt correlation.
export const keepGoingLoops = new Map<string, KeepGoingLoop>()
/** The desktop send being answered in a tab, from its journal begin until its interaction settles: at most one per tab. */
interface DesktopSendTurn {
  kind: 'keep-going' | 'schedule'; deliveryId: string; nonceLine: string; scope: string; session: PtySession; sessionId: string
  promptsBefore: number; reporting: boolean; occurrenceId?: string
  /** The person typed over it (a key between paste and Enter, or a prompt of their own): their action discarded it. */
  takenOver: boolean
  recorded: boolean
}
export const desktopSendTurns = new Map<string, DesktopSendTurn>()
export const desktopSendsStarting = new Set<string>()
export const desktopSendChecks = new Map<string, NodeJS.Timeout>()
export const unsentDesktopSends = new Map<string, () => void>()

export let scheduleRetryAt = 0

export function pauseForScheduleLock(error: unknown): boolean {
  const code = ((error as { errcode?: number } | null)?.errcode ?? -1) & 255
  if (code !== 5 && code !== 6) return false // SQLITE_BUSY and SQLITE_LOCKED
  scheduleRetryAt = Date.now() + 2_000
  return true
}

export function reportDesktopSendFailure(error: unknown): void {
  if (!pauseForScheduleLock(error)) void writeAppLog(`Desktop send storage failure: ${error instanceof Error ? error.message : String(error)}`).catch(() => {})
}

export function promptRelay(tab: DesktopSessionTab): WslPromptRelay | undefined {
  const session = managedTabs.get(tab.id)?.session
  const relay = session && wslPromptRelays.get(session)
  if (!relay || !tab.wslDistro || relay.sessionId !== tab.lastSessionId || session?.lastSessionId !== tab.lastSessionId) return
  const location = desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.wsl
  if (location && location.guid === relay.target.guid && location.name === tab.wslDistro
    && (tab.wslWorktree?.path ?? location.root) === relay.target.root) return relay
}

export function desktopRecipient(tab: DesktopSessionTab): string | null {
  return tab.wslDistro ? promptRelay(tab)?.recipient(tab.workspaceProfileId) ?? null : tab.lastSessionId
}

export function recipientTabs(key: string): DesktopSessionTab[] {
  return tabsState.tabs.filter(tab => desktopRecipient(tab) === key)
}

/** What unattended sends are bound to: the conversation, its folder, CLI version and permissions. */
export function desktopSendSnapshot(tabId: string): string | null {
  const tab = tabsState.tabs.find(t => t.id === tabId), session = managedTabs.get(tabId)?.session
  if (tab?.wslDistro) {
    const relay = promptRelay(tab), status = relay?.status
    if (!status) return null
    return createHash('sha256').update(JSON.stringify([desktopRecipient(tab), tab.cliVersion, tab.sessionPermissionPreset, status.mode])).digest('hex')
  }
  if (!tab?.lastSessionId || !session?.sessionCwd) return null
  return createHash('sha256').update(JSON.stringify([tab.lastSessionId, session.sessionCwd, tab.cliVersion, tab.sessionPermissionPreset, tab.sessionPermissionMode])).digest('hex')
}

type DesktopSendBlock = { reason: string; kind: 'kind' | 'meeting' | 'version' | 'starting' | 'stopped' | 'unbound' | 'store' | 'paused' }
/** Why this tab cannot take keep going or scheduled prompts now; null when it can. */
export function desktopSendBlocker(tabId: string, tasks?: ReturnType<typeof workflowViews>): DesktopSendBlock | null {
  const tab = tabsState.tabs.find(t => t.id === tabId), session = managedTabs.get(tabId)?.session
  if (!tab || !session) return { kind: 'stopped', reason: 'The session is not open.' }
  if (tab.cli) return { kind: 'kind', reason: `Keep going and scheduled prompts work in Copilot sessions; this one runs ${sessionCliLabel(tab.cli)}.` }
  if (tab.remote || tab.sideChat || tab.tempReviewer || tab.reviewer) return { kind: 'kind', reason: 'This kind of session cannot take keep going or scheduled prompts.' }
  if (!tab.wslDistro && tab.lastSessionId && (tasks ?? workflowViews()).some(task => task.sessionId === tab.lastSessionId && task.origin === 'automation'))
    return { kind: 'kind', reason: 'An automatic investigation cannot take keep going or scheduled prompts.' }
  if (meetingHub.meetingOf(tabId)) return { kind: 'meeting', reason: 'This session is in a review meeting.' }
  if (tab.status === 'starting') return { kind: 'starting', reason: 'The session is still starting.' }
  if (tab.status !== 'running' && tab.status !== 'approval-needed') return { kind: 'stopped', reason: 'This session is not running. Start or resume it first.' }
  const relay = tab.wslDistro ? promptRelay(tab) : undefined
  if (tab.wslDistro && !relay?.connected) return { kind: 'stopped', reason: 'Restart this WSL Copilot session with shell access to connect its helper.' }
  if (relay && (relay.meeting || tempReviewers.activeForHost(tabId))) return { kind: 'meeting', reason: 'This session is in a review.' }
  const versionRefusal = desktopSendVersionRefusal(tab.cliVersion, relay?.status?.version ?? session.freshSessionVersion)
  if (versionRefusal) return { kind: 'version', reason: versionRefusal }
  if (relay && !relay.status) return { kind: 'stopped', reason: 'Waiting for verification of the launched Linux conversation and folder.' }
  if (!tab.lastSessionId || (!relay && !session.sessionCwd)) return { kind: 'unbound', reason: 'The session has not started a conversation yet.' }
  if (!deliveryJournal || deliveryError) return { kind: 'store', reason: 'Handoff history is unavailable.' }
  if (workflowsPaused(tab.workspaceProfileId)) return { kind: 'paused', reason: 'Automatic work is paused.' }
  return null
}
/** Positive ownership of the foreground conversation, which unattended input requires. */
export function desktopSendBound(tabId: string, sessionId: string): boolean {
  if (sessionId.startsWith('wsl:')) {
    const tabs = recipientTabs(sessionId)
    return tabs.length === 1 && tabs[0]!.id === tabId && !!promptRelay(tabs[0]!)?.status
  }
  const session = managedTabs.get(tabId)?.session, binding = session?.bindingDiagnostic
  return Boolean(session && binding?.kind === 'bound' && binding.sessionId === sessionId && binding.deliveryReady && session.sessionBindingReady
    && session.lastSessionId === sessionId && tabsState.tabs.find(t => t.id === tabId)?.lastSessionId === sessionId)
}

function desktopSendSetupRefusal(tabId: string, allowPaused: boolean, block: DesktopSendBlock | null): string | null {
  if (block && (!allowPaused || block.kind !== 'paused')) return block.reason
  const tab = tabsState.tabs.find(tab => tab.id === tabId)
  const sessionId = tab && desktopRecipient(tab)
  if (!sessionId || !desktopSendBound(tabId, sessionId)) return 'The desktop has not verified this conversation yet. Try again in a moment.'
  return null
}

function keepGoingStartRefusal(tabId: string, block = desktopSendBlocker(tabId)): string | null {
  const loop = keepGoingLoops.get(tabId)
  return desktopSendSetupRefusal(tabId, false, block)
    ?? (loop?.active || loop?.inFlight ? 'Keep going is already on, or its last nudge is still being answered.' : null)
}

export function keepGoingMoreRefusal(loop: KeepGoingLoop, block = desktopSendBlocker(loop.tabId)): string | null {
  if (keepGoingCheck(loop, block)) return block?.reason ?? 'The session changed since keep going started. Turn keep going on again.'
  return loop.canAllowMore ? null : 'No more nudges can be allowed for this run. Turn keep going on again.'
}

export function scheduleSetupRefusal(tabId: string, block = desktopSendBlocker(tabId)): string | null {
  return desktopSendSetupRefusal(tabId, true, block) ?? scheduleError
}

export function desktopSendAvailability(tasks: ReturnType<typeof workflowViews>): Record<string, DesktopSendAvailability> {
  return Object.fromEntries(tabsState.tabs.filter(tab => !tab.cli && !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer).map(tab => {
    const block = desktopSendBlocker(tab.id, tasks)
    const loop = keepGoingLoops.get(tab.id)
    const snapshot = tab.wslDistro && receiptOverdue(tab) && desktopSendSnapshot(tab.id)
    const confirmation = snapshot ? receiptToken('keep-going', tab.id, snapshot) : null
    return [tab.id, {
      start: keepGoingStartRefusal(tab.id, block),
      ...(confirmation ? { confirmation } : {}),
      allowMore: loop?.canAllowMore ? keepGoingMoreRefusal(loop, block) : null,
      schedule: scheduleSetupRefusal(tab.id, block),
    }]
  }))
}
export function wslPromptReady(tabId: string, session: PtySession, phase: 'paste' | 'enter'): boolean {
  const draft = promptDrafts.get(tabId)
  const pending = draft && wslPromptRecovery.get(draft)
  if (pending && (pending.relay !== wslPromptRelays.get(session) || !pending.recipient
    || !hasWslReceipts(pending, pending.relay.status?.userMessages))) return false
  return !!draft && !inputTransitionPending(tabId) && session.status === 'running' && session.acceptsInput
    && tabsState.tabs.find(tab => tab.id === tabId)?.status === 'running'
    && session.bracketedPaste && quoteTrust.get(session)?.blocked() === false && !sessionDialogMayBeOpen(tabId)
    && !draft.approvalPending && !draft.panelMayBeOpen && !draft.awaitingConversation && !draft.beforeFirstEnter
    && session.screenActivity === 'idle' && !session.copilotApprovalOutsidePrompt
    && (phase === 'enter' ? session.idleCopilotPrompt === 'draft'
      : session.idleCopilotPrompt === 'empty' && session.wslPasteComposer?.state === 'empty' && draft.empty && draft.quiet()
        && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS)
}

/** Nothing else types into the tab or waits to, and its prompt is positively idle, empty and quiet. */
export function desktopSendQuiet(tabId: string, sessionId: string): boolean {
  const session = managedTabs.get(tabId)?.session
  if (!session) return false
  const ready = sessionId.startsWith('wsl:')
    ? wslPromptRelays.get(session)?.status?.idle && wslPromptReady(tabId, session, 'paste')
    : session.activity === 'idle' && meetingPromptSettled(tabId) && sessionTaskAvailability(tabId, false).result === 'sent'
  return Boolean(ready && !desktopSendTurns.has(tabId) && !automaticTurns.has(tabId) && !meetingJournalTurns.has(tabId)
    && !heldInput.has(tabId) && !meetingOutbox.inTurn(tabId) && !meetingOutbox.readyTabs().includes(tabId) && !workflowDestinationBlocked(sessionId)
    && (!sessionId.startsWith('wsl:') || !workflowDestinationBlocked(session.lastSessionId))
    && !deliveryViews().some(d => d.sessionId === sessionId && d.state === 'queued'))
}

export interface DesktopSendRequest {
  kind: 'keep-going' | 'schedule'; tabId: string; sessionId: string; scope: string; revision: string; text: string; reporting: boolean
  occurrenceId?: string
  /** Still wanted by its owner (the loop is on, the occurrence is not settled); checked before paste and before Enter. */
  wanted(): boolean
  /** Runs just before the journal's begin; false stops the send (a schedule records its occurrence as begun here). */
  beforeBegin?(): boolean
  /** The journal refused to begin, so nothing was typed. */
  notBegun?(): void
  began?(deliveryId: string): void
}

export function wslPasteLanded(session: PtySession, text: string): boolean {
  const frame = session.copilotInputFrame
  return session.idleCopilotPrompt === 'draft' && !!frame
    && pasteLanded(session.wslPasteComposer, text, { requireClipEvidence: true, visibleRows: frame.body, canWrap: frame.canWrap })
}

/** A quoted question in a verified paste can trip the approval detector.
 * Never clear an approval displayed outside the composer. */
export function wslPasteReadyToEnter(tabId: string, session: PtySession, text: string, draft: PromptDraft): boolean {
  if (!wslPasteLanded(session, text)) return false
  if (session.clearEchoApproval()) draft.approvalEnded()
  return wslPromptReady(tabId, session, 'enter') && wslPasteLanded(session, text)
}

/** Hold keys across the asynchronous second Linux check. Never send even a clear to an unverified recipient. */
export function pasteWslPrompt(tabId: string, session: PtySession, relay: WslPromptRelay, offset: number,
  text: string, hooks: { beforePaste(): boolean; beforeEnter(): boolean; aborted(): void
    invitation?: { recipient: string; submitted(): void } }): SessionTaskSend {
  const draft = promptDrafts.get(tabId)
  if (!draft || !wslPromptReady(tabId, session, 'paste') || !hooks.beforePaste()) return { result: 'busy', message: 'Session changed.' }
  const held: string[] = []
  wslDeliveryHolds.add(held)
  heldInput.set(tabId, held)
  const holding = () => heldInput.get(tabId) === held
  const sequence = taskPasteSequence(text)
  // Wait for the intended paste, then check again after the async probe.
  // An unrelated draft must receive neither Enter nor Ctrl+C.
  const landed = () => wslPasteLanded(session, text)
  wslReviewIntents.get(session)?.invalidate()
  notePromptInput(tabId, sequence)
  const settle = async (): Promise<void> => {
    const result = holding() && await relay.probe({ nonce: promptFirstLine(text), fresh: true })
    const current = tabsState.tabs.find(tab => tab.id === tabId)
    if (!result || !holding() || !current || promptRelay(current) !== relay || !relay.connected
      || !result.idle || result.offset !== offset || result.recorded || result.takeover
      || !wslPasteReadyToEnter(tabId, session, text, draft)) {
      if (holding()) cancelHeldInput(tabId)
      hooks.aborted()
      return
    }
    const enter = hooks.beforeEnter()
    const key = enter ? '\r' : '\x03'
    const output = sessionOutputSequences.get(tabId) ?? 0
    session.write(key)
    if (enter) {
      draft.note(key)
      draft.commandOpensNoDialog()
      const run = desktopSendTurns.get(tabId)
      if (hooks.invitation) {
        reserveWslReceipt(draft, relay, hooks.invitation.recipient, output, result.userMessages)
        hooks.invitation.submitted()
      } else if (run?.session === session) {
        reserveWslReceipt(draft, relay, run.sessionId, output, result.userMessages, run.deliveryId)
      }
    } else {
      notePromptInput(tabId, key)
      hooks.aborted()
    }
    if (!holding()) return
    heldInput.delete(tabId)
    for (const data of held) {
      notePromptInput(tabId, data)
      quoteTrust.get(session)?.noteInput(data)
      session.write(data)
    }
  }
  const deadline = Date.now() + 1500
  const check = (): void => {
    if (holding() && Date.now() < deadline && !landed()) {
      scheduleHeldInput(held, check, 100)
      return
    }
    void settle().catch(error => {
      if (holding()) cancelHeldInput(tabId)
      hooks.aborted()
      reportDesktopSendFailure(error)
    })
  }
  try { session.write(sequence) }
  catch (error) { cancelHeldInput(tabId); hooks.aborted(); throw error }
  scheduleHeldInput(held, check, 300)
  return { result: 'sent' }
}

/** Like a meeting message, a send can be lost without an error: unrecorded in time, it is uncertain and its loop stops. */
export function confirmDesktopSend(tabId: string, deliveryId: string): void {
  clearTimeout(desktopSendChecks.get(tabId))
  const timer = setTimeout(() => {
    if (desktopSendChecks.get(tabId) === timer) desktopSendChecks.delete(tabId)
    desktopSendConfirmExpired(tabId, deliveryId)
  }, MEETING_PROMPT_CONFIRM_MS)
  timer.unref()
  desktopSendChecks.set(tabId, timer)
}
export function desktopSendConfirmExpired(tabId: string, deliveryId: string): void {
  const run = desktopSendTurns.get(tabId)
  if (run?.deliveryId !== deliveryId || run.takenOver || run.recorded || meetingReader(tabId).desktopPromptCount !== run.promptsBefore) return
  void writeAppLog(`Desktop send in session ${tabId} was not recorded within ${MEETING_PROMPT_CONFIRM_MS / 1000} s; the handoff is uncertain.`).catch(() => {})
  settleDesktopSendLost(tabId, run)
  broadcastState()
}

function forgetDesktopSendTurn(tabId: string): void {
  const draft = promptDrafts.get(tabId)
  const pending = draft && wslPromptRecovery.get(draft)
  // Drop the delivery ownership, but keep the outstanding log count. After
  // Discard, a late receipt or explicit confirmation can release the prompt.
  if (draft && pending?.deliveryId && pending.deliveryId === desktopSendTurns.get(tabId)?.deliveryId) {
    delete pending.deliveryId
  }
  desktopSendTurns.delete(tabId)
  clearTimeout(desktopSendChecks.get(tabId)); desktopSendChecks.delete(tabId)
}
/** Its prompt may have run, but nothing ties an answer to it: uncertain, for the person in Handoffs. */
function settleDesktopSendLost(tabId: string, run: DesktopSendTurn): void {
  forgetDesktopSendTurn(tabId)
  meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
  deliveryJournal?.uncertain(run.deliveryId)
  if (run.kind === 'keep-going') {
    const loop = keepGoingLoopOf(run.scope)
    if (loop?.inFlight === run.deliveryId) loop.settle({ matched: false, end: 'final', rootTool: false, finalMessage: null }, Date.now(), run.reporting)
  }
}
function keepGoingLoopOf(scope: string): KeepGoingLoop | null {
  for (const loop of keepGoingLoops.values()) if (loop.scope === scope) return loop
  return null
}
/** The person discarded it by their own action: cancelled, its occurrence settled, its scope retired once resolved. */
function discardDesktopSend(run: DesktopSendTurn): void {
  const journal = deliveryJournal
  if (!journal) return
  try {
    journal.uncertain(run.deliveryId)
    const state = journal.get(run.deliveryId)?.state
    if (state !== 'uncertain' && state !== 'queued') return
    if (run.kind === 'schedule' && run.occurrenceId) {
      const store = workflowSchedules()
      if (!store) return
      store.settle(run.occurrenceId, 'skipped', false, run.recorded)
    }
    journal.discard(run.deliveryId)
    retireDesktopSendScope(run.scope)
  } catch (error) { reportDesktopSendFailure(error) }
}
/** Retires a scope whose owner is done with it: a stopped keep-going activation or a settled occurrence. */
export function retireDesktopSendScope(scope: string): void {
  const journal = deliveryJournal
  if (!journal) return
  if (scope.startsWith('keep-going:')) {
    const loop = keepGoingLoopOf(scope)
    if (loop && (loop.active || loop.inFlight !== null)) return
    journal.cancelScope(scope)
  } else {
    const ref = parseScheduleScope(scope)
    if (!ref || workflowSchedules()?.occurrence(ref.occurrenceId)?.state !== 'settled') return
  }
  journal.retireScope(scope)
}

/** The paste was cancelled before Enter (the recipient changed, the person typed, the owner stopped wanting it). */
export function abortDesktopSend(tabId: string, deliveryId: string): void {
  const run = desktopSendTurns.get(tabId)
  if (run?.deliveryId !== deliveryId) return
  forgetDesktopSendTurn(tabId)
  meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
  const loop = run.kind === 'keep-going' ? keepGoingLoopOf(run.scope) : null
  if (loop?.inFlight === deliveryId) loop.inFlight = null
  let scheduleDeleted = false
  try { scheduleDeleted = run.occurrenceId !== undefined && workflowSchedules()?.get(parseScheduleScope(run.scope)?.scheduleId ?? '')?.endReason === 'deleted' }
  catch (error) { reportDesktopSendFailure(error) }
  const person = run.takenOver || (loop !== null && loop.stopped !== null && PERSON_STOPS.includes(loop.stopped)) || scheduleDeleted
  if (person) discardDesktopSend(run)
  else {
    try { deliveryJournal?.uncertain(deliveryId) }
    catch (error) { reportDesktopSendFailure(error) }
    if (loop) stopKeepGoing(loop, 'changed')
  }
  broadcastState()
}

/**
 * What the session's own log says about the prompt whose first line is `nonceLine`: whether the CLI received it,
 * answered or not, and whether its final answer carried the done marker.
 */
export async function sessionRecordedPrompt(sessionId: string, nonceLine: string): Promise<{ recorded: boolean; done: boolean } | 'checking-history'> {
  const none = { recorded: false, done: false }
  if (sessionId.startsWith('wsl:')) {
    const tabs = recipientTabs(sessionId)
    const relay = tabs.length === 1 && promptRelay(tabs[0]!)
    const status = relay && await relay.probe({ nonce: nonceLine, recover: true })
    if (status === 'checking-history') return status
    if (!status || !relay || promptRelay(tabs[0]!) !== relay || !relay.connected || recipientTabs(sessionId).length !== 1
      || (status.recorded && !status.end && !status.takeover && !status.interrupted)) {
      throw new Error('Reopen the original WSL conversation and wait for the prompt to finish before discarding this handoff.')
    }
    return { recorded: status.recorded, done: status.done }
  }
  if (!isValidSessionId(sessionId) || !nonceLine) return none
  let text: string
  try { text = await readFile(join(copilotSessionRoot(process.env), sessionId, 'events.jsonl'), 'utf8') } catch { return none }
  const reader = new MeetingTurnReader()
  const activity = new SessionActivityTracker()
  let recorded = false
  for (const line of text.split('\n')) {
    if (!recorded) {
      if (!line.includes('"user.message"')) continue
      reader.expectExactDesktopPrompt(nonceLine)
      const prompt = reader.consume(line)
      recorded = prompt !== null && promptFirstLine(prompt.content) === nonceLine
      continue
    }
    if (reader.consume(line)) break // The next root prompt starts a different interaction.
    if (activity.consume(line) !== 'idle') continue
    const turn = reader.finish()
    return { recorded, done: Boolean(turn?.interactionId && turn.nonce === nonceLine && turn.end === 'final' && markerInFinal(turn.finalMessage)) }
  }
  return { recorded, done: false }
}

/** The session recorded a desktop send's prompt: a scheduled one counts towards its schedule from now on. */
export function desktopSendRecorded(tabId: string, content: string): void {
  const run = desktopSendTurns.get(tabId)
  if (run?.kind !== 'schedule' || run.takenOver || !run.occurrenceId || promptFirstLine(content) !== run.nonceLine) return
  run.recorded = true
  // A failed write here is not fatal: settling the answer, or discarding the handoff (which reads the session's log),
  // counts the prompt instead.
  try { workflowSchedules()?.recorded(run.occurrenceId) } catch { /* counted when it settles */ }
}

/** A prompt of the person's own arrived while a desktop send was being answered: what follows is theirs. */
export function desktopSendTakenOver(tabId: string): void {
  const loop = keepGoingLoops.get(tabId)
  if (loop?.active) stopKeepGoing(loop, 'person-typed')
  const run = desktopSendTurns.get(tabId)
  if (!run || run.takenOver) return
  run.takenOver = true
  clearTimeout(desktopSendChecks.get(tabId)); desktopSendChecks.delete(tabId)
  const owner = run.kind === 'keep-going' ? keepGoingLoopOf(run.scope) : null
  if (owner?.inFlight === run.deliveryId) owner.inFlight = null
  discardDesktopSend(run)
  broadcastState()
}

export const approvalChoiceKey = /^(?:[1-9yYnN]|\r|\x1b[[O][AB])$/
export function wslApprovalKey(session: PtySession | undefined, data: string): boolean {
  return approvalChoiceKey.test(data) && session?.copilotApprovalVisible === true
}

/** Keys from the person's terminal. Passive input (focus, mouse moves, terminal replies) and approval answers are not. */
export function noteDesktopSendInput(tabId: string, data: string): void {
  if (isPassiveTerminalInput(data)) return
  const interrupt = data === '\x03' || data === '\x1b'
  const tab = tabsState.tabs.find(t => t.id === tabId)
  const approval = tab?.wslDistro ? wslApprovalKey(managedTabs.get(tabId)?.session, data) : tab?.status === 'approval-needed'
  const held = heldInput.get(tabId)
  // Input buffered during the second Linux check always takes over the
  // delivery. The scheduled text itself might have raised the raw badge.
  if (!interrupt && approval && !(held && wslDeliveryHolds.has(held))) return
  let changed = false
  const loop = keepGoingLoops.get(tabId)
  if (loop?.active) { stopKeepGoing(loop, interrupt ? 'interrupted' : 'person-typed'); changed = true }
  const run = desktopSendTurns.get(tabId)
  // Between the paste and its Enter: the person takes the prompt over, so Enter is not pressed.
  if (run && !run.takenOver && heldInput.has(tabId)) { run.takenOver = true; changed = true }
  if (changed) broadcastState()
}

/** The session went idle. Settles the desktop send it answered, if any; otherwise starts a loop's delay. */
export function settleDesktopSend(tabId: string, turn: Pick<CompletedTurn, 'nonce' | 'interactionId' | 'end' | 'rootTool' | 'finalMessage'> | null, bindingPending: boolean): void {
  const run = desktopSendTurns.get(tabId)
  const now = Date.now()
  if (!run) { keepGoingLoops.get(tabId)?.idle(now); return }
  // Idle before the send was recorded (nothing started yet): the confirm timer decides.
  if (turn === null && !bindingPending && meetingReader(tabId).desktopPromptCount === run.promptsBefore) return
  forgetDesktopSendTurn(tabId)
  if (run.takenOver) { keepGoingLoops.get(tabId)?.idle(now); return }
  const journal = deliveryJournal
  const matched = Boolean(turn && turn.nonce === run.nonceLine && turn.interactionId)
  const same = !bindingPending && managedTabs.get(tabId)?.session === run.session && (run.sessionId.startsWith('wsl:') ? desktopSendBound(tabId, run.sessionId)
      : tabsState.tabs.find(t => t.id === tabId)?.lastSessionId === run.sessionId && run.session.bindingDiagnostic.kind === 'bound')
  if (!journal || !turn || !matched || !same || journal.get(run.deliveryId)?.state !== 'submitted') { settleDesktopSendLost(tabId, run); return }
  // A schedule's outcome, done marker included, is saved before the journal acknowledges the answer: a crash between the
  // two leaves an uncertain row for the person, never an answered one whose marker was lost.
  // If that write fails, the handoff becomes uncertain instead: discarding it reads the answer, marker included, from the
  // session's log.
  if (run.kind === 'schedule' && run.occurrenceId) {
    try {
      const store = workflowSchedules()
      if (!store) throw new Error('Scheduled prompts are unavailable')
      store.settle(run.occurrenceId, turn.end === 'final' ? 'answered' : 'skipped', turn.end === 'final' && markerInFinal(turn.finalMessage), true)
    } catch {
      journal.uncertain(run.deliveryId)
      broadcastState()
      return
    }
  }
  if (turn.end === 'abort') { journal.uncertain(run.deliveryId); journal.discard(run.deliveryId) }
  else journal.answered(run.deliveryId)
  if (run.kind === 'keep-going') {
    const loop = keepGoingLoopOf(run.scope)
    if (loop) {
      loop.settle({ matched: true, end: turn.end, rootTool: turn.rootTool, finalMessage: turn.finalMessage }, now, run.reporting)
      if (!loop.active) finishKeepGoing(loop)
    } else retireDesktopSendScope(run.scope)
  } else if (run.occurrenceId) retireDesktopSendScope(run.scope)
}

/** The session stopped, was closed, restarted or switched: no loop goes on, and an unanswered send is uncertain. */
export function endDesktopSends(tabId: string, reason: KeepGoingStop): void {
  const loop = keepGoingLoops.get(tabId)
  const run = desktopSendTurns.get(tabId)
  // The session's reason is what the person sees; the nudge it cut short is then settled as lost.
  if (loop) { loop.stop(reason); loop.renewable = false }
  if (run && !run.takenOver) settleDesktopSendLost(tabId, run)
  else if (run) {
    // The person typed over it before Enter, which then never went out: their action discarded it. Its paste callback,
    // which would have settled it, no longer finds the run.
    forgetDesktopSendTurn(tabId)
    meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
    const owner = run.kind === 'keep-going' ? keepGoingLoopOf(run.scope) : null
    if (owner?.inFlight === run.deliveryId) owner.inFlight = null
    discardDesktopSend(run)
  }
  if (loop) stopKeepGoing(loop, reason)
}

export function stopKeepGoing(loop: KeepGoingLoop, reason: KeepGoingStop): void {
  loop.stop(reason)
  if (loop.inFlight === null) finishKeepGoing(loop)
}
/** A stopped activation with nothing in flight: its queued rows are cancelled and its resolved scope retired. */
export function finishKeepGoing(loop: KeepGoingLoop): void {
  if (loop.active || loop.inFlight !== null) return
  try { retireDesktopSendScope(loop.scope) } catch { /* retired at the next start */ }
}

/** Why a running loop must stop now, or null. Checked every second and before each nudge. */
export function keepGoingCheck(loop: KeepGoingLoop, block = desktopSendBlocker(loop.tabId)): KeepGoingStop | null {
  const tab = tabsState.tabs.find(t => t.id === loop.tabId)
  if (!tab || !managedTabs.get(loop.tabId)) return 'closed'
  if (block) return block.kind === 'paused' ? 'paused' : block.kind === 'store' ? 'store-error' : block.kind === 'stopped' ? 'closed' : block.kind === 'unbound' ? 'changed' : block.kind === 'version' ? 'changed' : 'unavailable'
  if (desktopRecipient(tab) !== loop.sessionId || desktopSendSnapshot(loop.tabId) !== loop.snapshot) return 'changed'
  if (tab.wslDistro ? !desktopSendBound(tab.id, loop.sessionId) : managedTabs.get(loop.tabId)?.session.bindingDiagnostic.kind !== 'bound') return 'changed'
  if (receiptOverdue(tab)) return 'receipt'
  if (loop.assignment) {
    const active = workflows()?.active(loop.sessionId)
    if (!active || active.id !== loop.assignment.taskId || active.assignmentId !== loop.assignment.assignmentId) return 'changed'
  }
  return null
}

export async function nudgeKeepGoing(loop: KeepGoingLoop): Promise<void> {
  const now = Date.now()
  if (!desktopSendQuiet(loop.tabId, loop.sessionId)) { loop.backOff(now); return }
  const reporting = loop.assignment !== null
  const result = await startDesktopSend({
    kind: 'keep-going', tabId: loop.tabId, sessionId: loop.sessionId, scope: loop.scope, revision: loop.nextRevision(),
    text: nudgeText(newNonce(), reporting, loop.message), reporting,
    wanted: () => loop.active && keepGoingLoops.get(loop.tabId) === loop && keepGoingCheck(loop) === null,
    began: deliveryId => loop.began(deliveryId),
  })
  if (result === 'busy') loop.backOff(Date.now())
  else if (result === 'refused' && loop.inFlight === null) stopKeepGoing(loop, deliveryError ? 'store-error' : 'unavailable')
  broadcastState()
}

function scheduleWaitsFor(block: DesktopSendBlock): boolean { return block.kind === 'paused' || block.kind === 'store' || block.kind === 'meeting' || block.kind === 'unbound' || block.kind === 'starting' }
/** Saved sessions are still being restored just after startup: a missing or changed recipient may only be late. */
const SCHEDULE_TARGET_GRACE_MS = 2 * 60_000

function scheduleTargetSettling(): boolean { return Date.now() - desktopSendsStartedAt < SCHEDULE_TARGET_GRACE_MS }

/** One occurrence that is due and not held: sent at the next safe moment, or held for the person when its session cannot take it. */
export async function sendOccurrence(store: WorkflowSchedules, occurrence: import('./workflow-schedules.js').Occurrence): Promise<void> {
  const schedule = store.get(occurrence.scheduleId)
  if (!schedule) return
  if (schedule.state !== 'active') { store.settle(occurrence.id, 'skipped'); broadcastState(); return }
  const tabs = recipientTabs(schedule.sessionId)
  const holdForPerson = (): void => { if (!scheduleTargetSettling()) { store.hold(occurrence.id, 'target'); broadcastState() } }
  if (tabs.length !== 1) { holdForPerson(); return }
  const tabId = tabs[0]!.id
  if (desktopSendsStarting.has(tabId) || desktopSendTurns.has(tabId)) return
  if (promptRelay(tabs[0]!)?.awaitingRefresh) return
  const block = desktopSendBlocker(tabId)
  if (block) { if (!scheduleWaitsFor(block)) holdForPerson(); return }
  if (desktopSendSnapshot(tabId) !== schedule.snapshot) { holdForPerson(); return }
  if (!desktopSendBound(tabId, schedule.sessionId)) return
  if (!desktopSendQuiet(tabId, schedule.sessionId)) {
    if (receiptOverdue(tabs[0]!)) {
      store.hold(occurrence.id, 'receipt')
      broadcastState()
    }
    return
  }
  const nonce = newNonce()
  await startDesktopSend({
    kind: 'schedule', tabId, sessionId: schedule.sessionId, scope: scheduleScope(schedule.id, occurrence.id), revision: nonce,
    text: scheduledText(desktopNonceLine('scheduled', nonce), schedule, KEEP_GOING_MARKER), reporting: false, occurrenceId: occurrence.id,
    wanted: () => { const current = store.occurrence(occurrence.id); return current !== null && current.state !== 'settled' && current.hold === null && store.get(schedule.id)?.state === 'active' && desktopSendSnapshot(tabId) === schedule.snapshot },
    beforeBegin: () => store.begun(occurrence.id),
    notBegun: () => store.unbegin(occurrence.id),
  })
  broadcastState()
}

// The working frame may be absent (commands) or too brief to sample (a fast reply).
// Require a redraw after the tracked input and fresh proof of the same Linux owner.
interface WslPromptRecovery {
  revision: number
  output: number
  relay: WslPromptRelay
  recipient: string | null
  requiredMessages: number
  skippable: boolean
  shellCount: number
  expectedMatchCount: number
  canCancel: boolean
  lastInputDigest: string | undefined
  confirmDigest: string | undefined
  answeredStep: string | undefined
  waitingSince?: number
  notified?: boolean
  sawWorking: boolean
  deliveryId?: string
}
export const wslPromptRecovery = new WeakMap<PromptDraft, WslPromptRecovery>()

// A dialog key may be left in the local draft even after Linux has logged
// the entire turn. Only a person can clear that disagreement, never a poll.
export function unconfirmedWslInput(tabId: string, draft: PromptDraft, pending: WslPromptRecovery): boolean {
  return draft.empty ? !hasWslReceipts(pending, pending.relay.status?.userMessages)
    : managedTabs.get(tabId)?.session.copilotInputFrame?.empty === true
}

export function receiptOverdue(tab: DesktopSessionTab): boolean {
  const draft = promptDrafts.get(tab.id)
  const pending = draft && wslPromptRecovery.get(draft)
  return !!draft && pending?.waitingSince !== undefined && Date.now() - pending.waitingSince >= 30_000
    && pending.relay === promptRelay(tab) && !!pending.relay.status?.idle
    && pending.revision === draft.revision && unconfirmedWslInput(tab.id, draft, pending)
}

// Reserve at Enter, before any poll can observe the receipt. A single poll can cover
// a Desktop prompt and several manual submissions. Each needs its own root message.
export function reserveWslReceipt(draft: PromptDraft, relay: WslPromptRelay, recipient: string | null, output: number,
  observed?: number, deliveryId?: string, speculative = false, answeredStep?: string, line?: string, shell = false): void {
  const prior = wslPromptRecovery.get(draft)
  const previous = prior?.relay === relay && (!prior.recipient || prior.recipient === recipient) ? prior : undefined
  const requiredMessages = observed === undefined ? previous?.requiredMessages ?? 0
    : Math.max(previous?.requiredMessages ?? 0, observed) + 1
  // Even a recalled, edited or slash-prefixed question owns a separate slot.
  // Never retire a gap using a working frame. A control or cancelled input
  // can be skipped only when Linux confirms a distinct later submission.
  const lastInputDigest = observed === undefined ? previous?.lastInputDigest : line ? createHash('sha256').update(line).digest('hex') : undefined
  // Only consecutive shell commands can form a longer gap. Never skip a
  // question before the commands or count one of their receipts as the reply.
  const shellCount = shell ? (previous?.shellCount ?? 0) + 1 : 0
  const expectedMatchCount = observed === undefined ? previous?.expectedMatchCount ?? 0 : observed + 1
  const confirmDigest = observed === undefined ? previous?.confirmDigest : !speculative && previous?.skippable
    && previous.requiredMessages === observed + Math.max(1, previous.shellCount)
    && previous.lastInputDigest !== lastInputDigest ? lastInputDigest : undefined
  wslPromptRecovery.set(draft, { revision: draft.revision, output, relay, recipient, requiredMessages, shellCount, expectedMatchCount,
    canCancel: observed !== undefined && !!lastInputDigest && !speculative,
    skippable: observed === undefined ? previous?.skippable ?? false : speculative,
    lastInputDigest, confirmDigest, sawWorking: false,
    answeredStep: answeredStep ?? previous?.answeredStep,
    ...(deliveryId ? { deliveryId } : {}) })
}

function hasWslReceipts(pending: WslPromptRecovery, observed: number | undefined): boolean {
  return !pending.deliveryId && (observed ?? 0) >= pending.requiredMessages
}

export async function pollWslPrompt(tab: DesktopSessionTab, relay: WslPromptRelay): Promise<void> {
  const tabId = tab.id, run = desktopSendTurns.get(tabId)
  const old = relay.status
  const draft = promptDrafts.get(tabId)
  const pending = draft && wslPromptRecovery.get(draft)
  const recover = pending && pending.revision === draft?.revision && (sessionOutputSequences.get(tabId) ?? 0) > pending.output
  const reconcile = draft && (draft.awaitingConversation || recover) && draft.empty && draft.quiet()
  // Raw output can quote an approval question. Linux sessions have no host
  // permission monitor to retire that badge when the answer finishes.
  const badge = tab.status === 'approval-needed' && !run && draft?.empty && draft.quiet()
    && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS
    ? { revision: draft.revision, output: sessionOutputSequences.get(tabId) } : null
  const launch = managedTabs.get(tabId)?.session
  const invitation = launch && wslMeetings.get(launch)?.invitation
  if (invitation?.view.state === 'sending') return
  const waiting = invitation?.view.state === 'waiting' ? invitation : undefined
  const nonce = run?.nonceLine ?? (waiting && promptFirstLine(waiting.prompt))
  const status = await relay.probe({ ...(nonce ? { nonce } : {}),
    ...(reconcile && pending?.confirmDigest ? { manualDigest: pending.confirmDigest } : {}),
    fresh: !!reconcile || !!badge || relay.awaitingRefresh })
  const current = tabsState.tabs.find(t => t.id === tabId)
  if (!current || promptRelay(current) !== relay || desktopSendTurns.get(tabId) !== run) return
  if (!old && status && current.lastSessionId && deliveryJournal && !deliveryError) {
    const recipient=desktopRecipient(current)
    if (recipient && workflowDestinationBlocked(recipient))
      deliveryJournal.bindWslTarget(recipient,current.workspaceProfileId,current.lastSessionId)
  }
  const loop = keepGoingLoops.get(tabId)
  if (relay.awaitingRefresh) return
  waiting?.observe(status)
  const session = managedTabs.get(tabId)?.session
  // The log counts from this launch's start/resume boundary, even for input
  // before its first successful read. Bind only the relay that saw that input.
  if (pending && pending.relay === relay && !pending.recipient && status) pending.recipient = desktopRecipient(current)
  const sameSubmission = () => pending && draft && wslPromptRecovery.get(draft) === pending
    && pending.relay === relay && pending.recipient && desktopSendBound(tabId, pending.recipient)
    && pending.revision === draft.revision
  if (badge && status?.idle && draft && draft === promptDrafts.get(tabId) && draft.revision === badge.revision
    && sessionOutputSequences.get(tabId) === badge.output && !heldInput.has(tabId) && !relay.meeting
    && !inputTransitionPending(tabId) && !sessionDialogMayBeOpen(tabId)
    && session?.clearStaleApproval(!!(reconcile && recover && sameSubmission() && hasWslReceipts(pending, status.userMessages)))) {
    draft.approvalEnded()
  }
  if (pending && draft && pending === wslPromptRecovery.get(draft)) {
    // A lost paste may produce no output at all. A redraw is required for
    // automatic recovery below, but not to offer a manual confirmation.
    if (pending.revision === draft.revision && draft.quiet() && status?.idle && !pending.deliveryId && unconfirmedWslInput(tabId, draft, pending)
      && !draft.approvalPending && !sessionDialogMayBeOpen(tabId) && !relay.meeting && !run
      && session?.screenActivity !== 'working') pending.waitingSince ??= Date.now()
    else { delete pending.waitingSince; delete pending.notified }
    if (!pending.notified && receiptOverdue(current)) {
      pending.notified = true
      scheduleActivityBroadcast()
    }
  }
  if (!run && reconcile && draft === promptDrafts.get(tabId) && draft.empty && draft.quiet() && status?.idle
    && (!pending || (sameSubmission()
      && (hasWslReceipts(pending, status.userMessages)
        || (recover && pending.confirmDigest && status.manualMatch === true
          && status.userMessages === pending.expectedMatchCount))))
    && session && !heldInput.has(tabId) && !sessionDialogMayBeOpen(tabId)
    && !draft.approvalPending && !inputTransitionPending(tabId) && !relay.meeting
    && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS) {
    if (recover) {
      session.confirmEmptyCopilotPrompt()
    }
    if (session.idleCopilotPrompt === 'empty') {
      wslPromptRecovery.delete(draft)
      draft.conversationIdentified()
      draft.commandOpensNoDialog()
    }
  }
  if (run && (!relay.connected || !desktopSendBound(tabId, run.sessionId))) {
    endDesktopSends(tabId, 'changed')
    broadcastState()
    return
  }
  // The schedule owns this turn. Even if the first poll sees its final
  // answer, the previous countdown cannot carry across it.
  if (run?.kind === 'schedule' && loop?.active) loop.dueAt = null
  if (run && status) {
    if (status.recorded && !run.recorded) {
      desktopSendRecorded(tabId, run.nonceLine)
      run.recorded = true
    }
    if (status.interrupted) {
      settleDesktopSendLost(tabId, run)
      broadcastState()
    } else if (status.end) {
      if (pending?.deliveryId === run.deliveryId && status.recorded) delete pending.deliveryId
      settleDesktopSend(tabId, { nonce: run.nonceLine, interactionId: run.deliveryId, end: status.end,
        rootTool: status.tool, finalMessage: status.done ? KEEP_GOING_MARKER : null }, false)
    } else if (status.takeover) {
      desktopSendTakenOver(tabId)
      forgetDesktopSendTurn(tabId)
    }
    if (status.end || status.takeover) broadcastState()
  }
  if (loop?.active && status && (!run || (run.kind === 'schedule' && status.end))) {
    // An idle sample can predate a manual Enter, and a whole turn can
    // finish between probes. Start the wait from the latest completion.
    const latest = draft && wslPromptRecovery.get(draft)
    const waiting = !status.idle || session?.screenActivity === 'working'
      || (latest && !hasWslReceipts(latest, status.userMessages))
    const before = loop.dueAt
    if (waiting || (old && old.userMessages !== status.userMessages)) loop.dueAt = null
    if (!waiting) loop.idle(Date.now())
    if (loop.dueAt !== before) scheduleActivityBroadcast()
  }
  const eligible = !!wslInviteTarget(current)
  if (!!old !== !!status || old?.mode !== status?.mode || old?.version !== status?.version
    || eligible !== !!invitationReadiness.get(relay)) scheduleActivityBroadcast()
  invitationReadiness.set(relay, eligible)
}

/** At startup, before sessions are restored: settle what the journal and the schedules recorded. */
export function startDesktopSends(): void {
  try { reconcileDesktopSends() } catch { /* stores report their own errors */ }
}

export function enableKeepGoing(tabId: string, options: { delaySeconds?: unknown; budget?: unknown; message?: unknown }): void {
  const reason = keepGoingStartRefusal(tabId)
  if (reason) throw new Error(reason)
  const tab = tabsState.tabs.find(t => t.id === tabId)!, session = managedTabs.get(tabId)!.session, sessionId = desktopRecipient(tab)!
  const current = keepGoingLoops.get(tabId)
  const snapshot = desktopSendSnapshot(tabId)
  if (!snapshot) throw new Error('The session has not started a conversation yet.')
  const task = tab.wslDistro ? null : workflows()?.active(sessionId)
  const reporting = tabSupportsTaskReporting(tab)
    && task && !task.awaitingSubmission ? { taskId: task.id, assignmentId: task.assignmentId } : null
  if (current) finishKeepGoing(current)
  const loop = new KeepGoingLoop({ tabId, sessionId, snapshot, delaySeconds: options.delaySeconds as number, budget: options.budget as number,
    message: typeof options.message === 'string' ? options.message : '', assignment: reporting, now: Date.now() })
  keepGoingLoops.set(tabId, loop)
  // Only a session seen idle after a turn has one to continue; a fresh one is never nudged.
  // WSL starts the timer on its next verified poll, never from a cached idle sample.
  if (!tab.wslDistro && session.activity === 'idle' && !desktopSendTurns.has(tabId)) loop.idle(Date.now())
}

/** A task report reached the desktop: a loop on its assignment stops (keep going only; schedules end on the marker). */
export function keepGoingTaskReported(sessionId: string, task: import('./workflow-types.js').WorkflowTask): void {
  const report = task.reports?.at(-1)
  if (!report) return
  for (const loop of keepGoingLoops.values()) {
    if (loop.sessionId !== sessionId || !loop.reported(task.assignmentId, report.outcome, report.reportedAt)) continue
    if (loop.inFlight === null) finishKeepGoing(loop)
  }
}

export function keepGoingViews(): KeepGoingView[] {
  return [...keepGoingLoops.values()].filter(loop => tabsState.tabs.some(t => t.id === loop.tabId)).map(keepGoingView)
}
