/**
 * What is typed into a session: Git cursor drafts, rule prompts and noting prompt input.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { createHash } from 'node:crypto'
import type { PtySession } from './pty-session.js'
import type { PromptDraft } from './session-name-sync.js'
import { isPassiveTerminalInput } from './session-task.js'
import type { DesktopSessionTab } from './types.js'
import type { VoiceBaseline } from './codex-voice.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  automationCloses,
} from './main.js'
import {
  tabsState,
} from './main-variables.js'
import {
  managedTabs,
  sessionOutputSequences,
} from './main-state.js'
import { ruleApprovalVisible } from './main-automation.js'
import { wslFanOutPastes } from './main-session-launch.js'
import {
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
  wslReviewIntents,
} from './main-session-names.js'
import {
  approvalChoiceKey,
  desktopRecipient,
  promptRelay,
  reserveWslReceipt,
  sameSessionRecipient,
  wslApprovalKey,
  wslPromptRecovery,
} from './main-desktop-sends.js'

export function gitCursorDraft(tab: DesktopSessionTab, session: PtySession): PromptDraft | undefined {
  if (tab.remote || tab.tempReviewer || tab.reviewer || tab.status !== 'running' || !session.acceptsInput
    || !session.bracketedPaste || inputTransitionPending(tab.id)) return
  const draft = promptDrafts.get(tab.id)
  // A footer in scrollback can predate a running turn. Only attach to the live Linux Copilot composer.
  if (tab.wslDistro) {
    if (tab.cli || tab.sideChat || !tab.lastSessionId || !sameSessionRecipient(tab.id, session, tab.lastSessionId)
      || !session.idleCopilotPrompt || draft?.panelMayBeOpen || sessionDialogMayBeOpen(tab.id)
      || quoteTrust.get(session)?.blocked() !== false) return
    return draft
  }
  if (session.activity === 'idle' || (session.activity === null && session.recentOutputText.includes('open sidebar'))) {
    return draft
  }
}

/** Only direct answers to a visible CLI prompt can keep a rule's close permission. */
function answersRulePrompt(tab: DesktopSessionTab | undefined, session: PtySession | undefined, input: string): boolean {
  if (!tab || !session || input === '\x1b' || input === '\x03') return false
  if (tab.cli ? session.screenActivity === 'approval-needed' : session.copilotQuestionStep) return true
  if (!approvalChoiceKey.test(input)) return false
  const trust = tab.cli ? otherCliInput.get(tab.id)?.trust : quoteTrust.get(session)
  return trust?.blocked() === true || (!tab.cli && ruleApprovalVisible(session))
}

/** Record manual input at the point it actually reaches the PTY, including buffered keys. */
export function notePromptInput(tabId: string, input: string, dialogShown = sessionDialogMayBeOpen(tabId), direct = false): void {
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  const session = managedTabs.get(tabId)?.session
  if (!isPassiveTerminalInput(input)) automationCloses.input(tabId, () => direct && answersRulePrompt(tab, session, input))
  const prompt = promptDrafts.get(tabId)
  if (!prompt) return
  // A quoted question can raise the raw badge mid-redraw. Only a visible
  // approval menu can exempt Enter from reserving a manual receipt.
  if (tab?.wslDistro && input.endsWith('\r') && !input.endsWith('\x1b\r')) {
    if (wslApprovalKey(session, input)) prompt.suppressContext()
    else if (prompt.approvalPending) prompt.approvalEnded()
  }
  const track = tab?.wslDistro && !prompt.approvalPending && !prompt.beforeFirstEnter
  const pending = tab?.wslDistro ? wslPromptRecovery.get(prompt) : undefined
  const relay = track && promptRelay(tab)
  const status = relay && relay.status
  const seen = status ? status.userMessages ?? 0 : relay ? relay.observedMessages ?? 0 : 0
  const turn = Math.max(seen, pending?.requiredMessages ?? 0)
  const step = relay && session?.copilotQuestionStep
  const question = step && turn > 0 && ((status && !status.idle) || pending?.sawWorking || (pending?.requiredMessages ?? 0) > seen)
    ? turn + '/' + createHash('sha256').update(step).digest('hex') : undefined
  const answering = question && pending?.answeredStep !== question
  // A number selects an answer immediately. Typed answers use Ctrl+Enter
  // (or Ctrl+S); plain Enter in that dialog inserts a newline.
  if (track && relay && answering && step && (
    step.startsWith('text:') || (step.startsWith('choices:') && /^(?:[1-9]|\r|\x1b(?:[[O][AB])?)$/.test(input)))) {
    const finished = input === '\x1b' || input === '\x03' || (step.startsWith('choices:')
      ? /^[1-9\r]$/.test(input) : ['\x1b[13;5u', '\x1b[27;5;13~', '\x13'].includes(input))
    prompt.noteDialogKey()
    const output = sessionOutputSequences.get(tabId) ?? 0
    if (finished) {
      reserveWslReceipt(prompt, relay, desktopRecipient(tab), output, undefined, undefined, false, question)
      if (session) wslReviewIntents.get(session)?.invalidate()
    } else if (pending) {
      pending.revision = prompt.revision
      pending.output = output
    }
    return
  }
  const empty = prompt.empty && !(track && input === '\r'
    && (prompt.mayHaveRecalled || session?.copilotInputFrame?.empty === false))
  // PromptDraft tracks edits and picker navigation. Recovery still requires a known
  // empty composer, and a nonempty submission must earn new log evidence.
  const editing = pending && pending.revision === prompt.revision
    && (prompt.approvalPending || !input.endsWith('\r') || input.endsWith('\x1b\r') || (input === '\r' && empty))
  const emptyEnter = track && input === '\r' && empty && !prompt.panelMayBeOpen
    && (session?.idleCopilotPrompt === 'empty' || session?.emptyCopilotInput || session?.screenActivity === 'working')
  const panelKey = track && prompt.panelCommand && ((input === '\x1b' && (!prompt.awaitingConversation || prompt.panelCommand === '/resume'))
    || (input === '\r' && empty && !prompt.awaitingConversation))
  const picker = track && prompt.modelSelection(input)
  if (track && prompt.completingCommand && input === '\r') {
    const composer = session?.composer
    if (composer?.state === 'text') prompt.confirmCompletion(composer.text)
  }
  const completing = prompt.completingCommand
  const line = track ? prompt.manualLine(input) : undefined
  const cancelSubmission = prompt.empty && (input === '\x1b' || input === '\x03')
  const submission = prompt.note(input, Date.now(), dialogShown)
  // A developer may already have typed, cleared or sent a draft while the next checkout was starting.
  if (session && wslFanOutPastes.has(session) && (!prompt.empty || submission)) {
    wslFanOutPastes.delete(session)
  }
  // Cursor movement and history recall can make the text unknowable without
  // making the Enter any less real. Only the log can confirm these submissions.
  const manual = track && input.endsWith('\r') && !input.endsWith('\x1b\r') && !emptyEnter && !panelKey
    && !editing && !prompt.panelCommand
  if (track && relay && (manual || emptyEnter || panelKey || (input.endsWith('\r') && prompt.panelCommand
    && (!prompt.awaitingConversation || /^\/sessions?(?:\s|$)/i.test(prompt.panelCommand))))) {
    const recipient = desktopRecipient(tab)
    const observed = manual && !answering ? seen : undefined
    const speculative = !!completing || !!picker || submission?.startsWith('!') === true
    reserveWslReceipt(prompt, relay, recipient, sessionOutputSequences.get(tabId) ?? 0, observed, undefined, speculative,
      answering ? question : undefined, line, submission?.startsWith('!') === true)
  } else if (editing && prompt.revision !== pending.revision) {
    if (track && cancelSubmission && pending.canCancel) {
      pending.skippable = true
      pending.confirmDigest = undefined
    }
    pending.canCancel = false
    pending.revision = prompt.revision
    pending.output = sessionOutputSequences.get(tabId) ?? 0
  } else if (track && relay && !pending && !prompt.empty) {
    // Caret movement can make the local length unknowable. Track a later
    // empty redraw even when the previous turn has already been reconciled.
    reserveWslReceipt(prompt, relay, desktopRecipient(tab), sessionOutputSequences.get(tabId) ?? 0)
  }
  if (submission !== undefined && session) wslReviewIntents.get(session)?.invalidate()
}

// Only a manual bare /voice submission creates a new budget. The main process
// owns the counter and checks its independent PTY frame before each toggle.
export const voiceStarts = new WeakMap<PtySession, {
  revision: number; sequence: number; baseline: VoiceBaseline; retries: number; expires: number
}>()

/** Keys for another CLI's tab, for the skills picker's view of its prompt box and trust screen. Copilot's dialog hints mean
 * nothing there. */
export function noteOtherCliInput(tabId: string, data: string, wslApproval = false): void {
  const input = otherCliInput.get(tabId)
  if (!input || managedTabs.get(tabId)?.session !== input.session) return
  // The approval owns its whole response, including free-form feedback and editing keys.
  // Keep the underlying prompt intact until the CLI leaves the approval screen.
  if (!wslApproval) input.draft.note(data, Date.now(), false)
  input.trust.noteInput(data)
}
