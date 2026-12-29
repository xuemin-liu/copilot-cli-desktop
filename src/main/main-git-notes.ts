/**
 * Notes on Git diffs: the notes service, who may read and write them, and questions sent to a session about a diff.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  app,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  type GitDiffContextReport,
  type GitDiffNotesChangedEvent,
  GitDiffNotesService,
} from './git-diff-notes.js'
import {
  GitCommitNotes,
  type GitCommitNotesDeps,
} from './git-commit-notes.js'
import type {
  GitCommitDetails,
  GitLogEntry,
  GitNotesDiff,
  GitProjectView,
  GitRepoStatusView,
} from './git-types.js'
import { detectApprovalPrompt } from './approval-heuristic.js'
import type { PtySession } from './pty-session.js'
import type { PromptDraft } from './session-name-sync.js'
import {
  heldKeysText,
  notesRequestChecks,
  type NotesRequestState,
  pasteLanded,
  runNotesRequestSubmit,
} from './session-task.js'
import {
  MEETING_SETTLE_MS,
  meetingJournalTurns,
  sessionDialogMayBeOpen,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import {
  projectTools,
  toolWindows,
  writeAppLog,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import { gitServiceInstance } from './main-git-service.js'
import { cancelHeldInput } from './main-tab-selection.js'
import {
  managedTabs,
  sessionOutputSequences,
} from './main-state.js'
import { noteTurn } from './main-git-runtime.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { automaticTurns } from './main-automation.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
  scheduleHeldInput,
  wslReviewIntents,
} from './main-session-names.js'
import {
  desktopSendsStarting,
  desktopSendTurns,
  sameConversation,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import {
  noteOtherCliInput,
  notePromptInput,
} from './main-prompt-input.js'
import { documentActor } from './main-ipc-helpers.js'
import {
  sessionWindows,
  writePromptPaste,
} from './main-tool-windows.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  WSL_PROMPT_FRESH_MS,
  wslGitQuestionRelays,
  type WslPromptRelay,
  wslPromptRelays,
} from './wsl-desktop-send.js'

/** The notes on uncommitted changes and on commits. Null until the first use. */
export let gitNotesStores: GitCommitNotes | null = null
let uncommittedNotes: GitDiffNotesService | null = null
const watchedGitNotesSenders = new Set<number>()

function broadcastGitNotesChanged(payload: GitDiffNotesChangedEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:git-notes-changed', payload)
  for (const [tabId, win] of sessionWindows) {
    if (win.isDestroyed()) continue
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (tab?.workspaceProfileId === payload.profileId) win.webContents.send('desktop:git-notes-changed', payload)
  }
  for (const entry of toolWindows.list()) {
    if (entry.kind === 'git' && entry.profileId === payload.profileId && !entry.window.isDestroyed()) {
      entry.window.webContents.send('desktop:git-notes-changed', payload)
    }
  }
}

export function gitNotesRepo(profileId: string, senderId: number, repoId: string): { folder: string; name: string } | null {
  const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId)
  if (profile?.wsl) {
    const folder = wsl.repoFolder(profileId, repoId)
    if (!folder) return null
    const parts = folder.split('/').filter(Boolean)
    return { folder, name: parts.at(-1) ?? profile.name }
  }
  const service = gitServiceInstance()
  if (!service) return null
  try {
    const folder = service.repoFolder(senderId, profileId, repoId)
    return { folder, name: basename(folder) || profile?.name || folder }
  } catch {
    return null
  }
}

/** The notes on uncommitted changes. */
export function gitDiffNotes(): GitDiffNotesService {
  gitCommitNotes()
  return uncommittedNotes!
}

export function gitCommitNotes(): GitCommitNotes {
  if (gitNotesStores) return gitNotesStores
  const service = () => {
    const git = gitServiceInstance()
    if (!git) throw new Error('The Git panel is not available while the app is closing')
    return git
  }
  const deps: GitCommitNotesDeps = {
    userData: app.getPath('userData'),
    resolveTab: (profileId, toolTabId, senderId) => projectTools().resolveGitTab(profileId, toolTabId, senderId),
    tabOwner: (profileId, toolTabId) => projectTools().gitTabOwner(profileId, toolTabId),
    canAccessSharedTab: (sessionId, profileId) => projectTools().canAccessSharedTab(sessionId, profileId),
    sessionExists: sessionId => tabsState.tabs.some(tab => tab.id === sessionId),
    sessionFolder: sessionId => {
      const tab = tabsState.tabs.find(candidate => candidate.id === sessionId)
      const profile = desktopConfig.profiles.find(candidate => candidate.id === tab?.workspaceProfileId)
      return (tab?.wslDistro ? tab.wslWorktree?.path ?? profile?.wsl?.root : tab?.sessionCwd ?? tab?.launchWorktreePath ?? profile?.path) ?? null
    },
    // The session that was asked runs in this distribution, so a lost WSL connection may be started again for it.
    openReads: async (profileId, subscriberId): Promise<GitProjectView> => {
      const remote = wsl.git(profileId, subscriberId, 'open', [profileId, true])
      if (remote) return await remote as GitProjectView
      const service = gitServiceInstance()
      if (!service) throw new Error('The Git panel is not available while the app is closing')
      return service.subscribe(subscriberId, profileId)
    },
    closeReads: (profileId, subscriberId) => {
      const remote = wsl.git(profileId, subscriberId, 'close', [profileId])
      if (remote) void remote.catch(() => undefined)
      else gitServiceInstance()?.unsubscribe(subscriberId, profileId)
    },
    readRepoStatus: async (profileId, senderId, repoId): Promise<GitRepoStatusView> => {
      const remote = wsl.git(profileId, senderId, 'status', [profileId, repoId])
      if (remote) return await remote as GitRepoStatusView
      const service = gitServiceInstance()
      if (!service) throw new Error('The Git panel is not available while the app is closing')
      return service.getStatus(senderId, profileId, repoId)
    },
    readRepoDiff: async (profileId, senderId, repoId, entryId, staged, wholeFile): Promise<GitNotesDiff> => {
      const remote = wsl.git(profileId, senderId, 'notes-diff', [profileId, repoId, entryId, staged, wholeFile])
      if (remote) return await remote as GitNotesDiff
      const service = gitServiceInstance()
      if (!service) throw new Error('The Git panel is not available while the app is closing')
      return service.getNotesDiff(senderId, profileId, repoId, entryId, staged, wholeFile)
    },
    resolveRepoFolder: async (profileId, senderId, repoId) => gitNotesRepo(profileId, senderId, repoId),
    readCommits: async (profileId, senderId, repoId, limit) => {
      const entries = await (wsl.git(profileId, senderId, 'log', [profileId, repoId, limit, 0]) ?? service().getLog(senderId, profileId, repoId, limit, 0)) as GitLogEntry[]
      return entries.map(({ hash, subject }) => ({ oid: hash, subject }))
    },
    readCommitDetails: async (profileId, senderId, repoId, oid) => await (wsl.git(profileId, senderId, 'commit-details', [profileId, repoId, oid])
      ?? service().getCommitDetails(senderId, profileId, repoId, oid)) as GitCommitDetails,
    readCommitDiff: async (profileId, senderId, repoId, oid, path, wholeFile) =>
      await (wsl.git(profileId, senderId, 'commit-notes-diff', [profileId, repoId, oid, path, wholeFile])
        ?? service().getCommitNotesDiff(senderId, profileId, repoId, oid, path, wholeFile)) as GitNotesDiff,
    onChanged: broadcastGitNotesChanged,
  }
  uncommittedNotes = new GitDiffNotesService(deps)
  return gitNotesStores = new GitCommitNotes(deps, uncommittedNotes)
}

/** The panel names a commit as `repo-3@<commit>`. Everything after that works as for uncommitted changes. */
export function gitNotesAt(profileId: string, repo: unknown): { notes: GitDiffNotesService; repoId: string; oid: string | null } {
  const [, repoId, oid] = (typeof repo === 'string' && /^([^@]*)@([0-9a-f]{40}|[0-9a-f]{64})$/.exec(repo)) || [null, repo, null]
  return { repoId: validGitRepoId(repoId), oid: oid ?? null, notes: oid ? gitCommitNotes().at(profileId, oid) : gitDiffNotes() }
}

export function assertGitNotesSender(event: IpcMainInvokeEvent, profileId: unknown): string {
  assertTrustedIpcSender(event)
  if (typeof profileId !== 'string' || !/^[0-9a-f]{16}$/.test(profileId)) throw new Error('Invalid workspace')
  const isMain = mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.webContents.id === event.sender.id
  const entry = toolWindows.forSender(event.sender)
  const isGitWin = documentActor(event.sender)?.profileId === profileId || Boolean(entry && entry.kind === 'git' && entry.profileId === profileId)
  if (!isMain && !isGitWin) throw new Error('The Git panel is only available in the main window')
  const senderId = event.sender.id
  if (!watchedGitNotesSenders.has(senderId)) {
    watchedGitNotesSenders.add(senderId)
    const release = () => { gitNotesStores?.releaseSender(senderId) }
    event.sender.on('render-process-gone', release)
    event.sender.on('did-navigate', release)
    event.sender.on('destroyed', () => { release(); watchedGitNotesSenders.delete(senderId) })
  }
  return profileId
}

export function validGitRepoId(repoId: unknown): string {
  if (typeof repoId !== 'string' || !/^repo-[1-9]\d{0,8}$/.test(repoId)) throw new Error('Invalid repository')
  return repoId
}

export function validGitFilePath(path: unknown): string {
  if (typeof path !== 'string' || !path || path.includes('\0') || path.length > 32_767) throw new Error('Invalid file path')
  return path
}

export function hasActiveReservedTurn(tabId: string): boolean {
  return automaticTurns.has(tabId) || meetingJournalTurns.has(tabId) || desktopSendTurns.has(tabId) || desktopSendsStarting.has(tabId)
}

/** Capture the conversation before any async Git reads and recheck the very same one through Enter. */
export function gitNotesReadiness(
  tabId: string, session: PtySession, isActiveOwner: () => boolean, mode: 'notes' | 'inline' | 'cli-only' = 'notes',
) {
  const question = mode !== 'notes'
  const recipientId = tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId ?? null
  let clearedTranscript = false
  let recallSettled = false
  // The other CLIs' prompt boxes and trust screens are followed apart from Copilot's.
  const input = () => {
    const other = otherCliInput.get(tabId)
    return tabsState.tabs.find(tab => tab.id === tabId)?.cli
      ? other?.session === session ? { draft: other.draft, trust: other.trust } : undefined
      : { draft: promptDrafts.get(tabId), trust: quoteTrust.get(session) }
  }
  return (pasted?: string, proof?: NotesRequestState['wslProof']): NotesRequestState => {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const draft = input()?.draft
    const linuxQuestion = question && !!tab?.wslDistro && !tab.cli
    const inline = linuxQuestion && mode === 'inline'
    const verified = inline && proof === 'idle'
    const sameRecipient = sameConversation(tabId, session, recipientId)
    // Only rely on the WSL reader's more permissive transcript handling with the Linux idle log guard.
    const status = linuxQuestion ? wslPromptRelays.get(session)?.status : null
    const blocked = linuxQuestion && (status?.idle === false || session.settledCopilotPrompt !== (pasted ? 'draft' : 'empty'))
    // The extra proof requires a fully idle frame. Ordinary questions also accept known local-command redraws.
    const composer = blocked ? null : verified ? session.wslPasteComposer
      : (status?.idle ? session.wslPasteComposer : null) ?? session.composer
    const activeOwner = isActiveOwner()
    const turnRunning = tab?.cli || tab?.wslDistro ? session.screenActivity === 'working' || session.screenActivity === 'approval-needed'
      : session.activity !== 'idle' && session.activity !== null
    const dialogOpen = !tab?.cli && (sessionDialogMayBeOpen(tabId) || (linuxQuestion && !!draft?.panelStillPossible) ||
      (question && (session.copilotApprovalOutsidePrompt || session.copilotApprovalVisible)))
    const trustBlocked = input()?.trust?.blocked() !== false
    const transitioning = inputTransitionPending(tabId)
    const reservedTurn = hasActiveReservedTurn(tabId)
    if (question && !tab?.cli && session.status === 'approval-needed' && activeOwner && sameRecipient && !turnRunning
      && !dialogOpen && !trustBlocked && !transitioning && !reservedTurn) {
      // The raw PTY detector can see a question before the terminal finishes painting its prompt box.
      if (pasted && pasteLanded(composer, pasted) && session.clearEchoApproval(pasted)) draft?.approvalEnded()
      // A later repaint can quote the last question. On the host require the idle event log AND a settled empty box.
      if (!pasted && !linuxQuestion && session.activity === 'idle' && composer?.state === 'empty' && draft?.empty
        && draft.quiet() && !draft.beforeFirstEnter && !draft.awaitingConversation && !heldInput.has(tabId)
        && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS && session.clearStaleApproval()) {
        clearedTranscript = true
        draft.approvalEnded()
      }
    }
    if (tab?.cli) {
      const usable = activeOwner && sameRecipient && !turnRunning && !trustBlocked && !transitioning && !reservedTurn
      const settled = usable && !pasted && composer?.state === 'empty' && draft?.quiet() === true && !heldInput.has(tabId)
        && Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) >= MEETING_SETTLE_MS
      // Enter on a recalled prompt can have been a /resume. An empty prompt box shows that its picker is gone. These CLIs report no
      // new ID after their first one, so the request then goes to the conversation on screen. A typed /resume still blocks.
      if (!pasted) recallSettled = settled && !draft?.explicitResumePending
      if (settled || (usable && pasted && pasteLanded(composer, pasted))) session.clearQuotedApproval()
    }
    return {
      turnRunning,
      // Clearing a verified echo can replace the tab's status synchronously.
      tabStatus: tabsState.tabs.find(candidate => candidate.id === tabId)?.status ?? null,
      sessionStatus: session.status,
      acceptsInput: session.acceptsInput,
      bracketedPaste: session.bracketedPaste,
      activeOwner,
      sameRecipient,
      composer,
      trustBlocked,
      draftEmpty: draft?.empty === true,
      draftQuiet: draft?.quiet() === true,
      beforeFirstEnter: draft?.beforeFirstEnter === true,
      approvalPending: draft?.approvalPending === true,
      // This check belongs to one click. Do not clear the draft's guard for other consumers.
      awaitingConversation: draft?.awaitingConversation === true && (!(verified || recallSettled) || draft.explicitResumePending),
      approvalEchoPending: question && !!pasted && session.status === 'approval-needed'
        && (clearedTranscript || detectApprovalPrompt(pasted) || session.copilotApprovalEchoPending),
      dialogOpen,
      inputTransitionPending: transitioning,
      heldInput: heldInput.has(tabId),
      reservedTurn,
      bridgeReady: mode === 'cli-only' || projectTools().hasGitNotesBridge(tabId),
      ...(proof && { wslProof: proof }),
    }
  }
}

const REDRAW_WAIT_MS = 1_000

/**
 * A click in the panel takes the focus from the terminal, and a CLI then draws its screen again. For some 60 ms, longer on a busy
 * computer, no prompt box can be read. Wait for it when nothing else speaks against sending. The caller checks everything after.
 * A Copilot box that is drawn, but not accepted yet, needs the Linux check instead. That check expires, so never wait then.
 */
export async function promptRedrawn(session: PtySession, read: ReturnType<typeof gitNotesReadiness>): Promise<void> {
  const end = performance.now() + REDRAW_WAIT_MS
  for (let state = read(); state.composer === null && !session.wslPasteComposer && performance.now() < end; state = read()) {
    if (notesRequestChecks(state).failed.some(name => name !== 'composer' && name !== 'awaitingConversation')) return
    await delay(50)
  }
}

type AskChecks = ReturnType<typeof notesRequestChecks>
type AskProof = NonNullable<NotesRequestState['wslProof']>
type AskChange = 'gitTab' | 'session' | 'bridge' | 'owner' | 'question' | 'revalidation'

function sameWslQuestionRelay(tabId: string, session: PtySession, relay: WslPromptRelay): boolean {
  const tab = tabsState.tabs.find(t => t.id === tabId)
  const location = desktopConfig.profiles.find(p => p.id === tab?.workspaceProfileId)?.wsl
  return !!tab && !tab.cli && !!location && tab.wslDistro === location.name && relay.target.guid === location.guid
    && relay.target.root === (tab.wslWorktree?.path ?? location.root) && sameSessionRecipient(tabId, session, relay.sessionId)
    && wslGitQuestionRelays.get(session) === relay && relay.connected && !wslPromptRelays.get(session)?.meeting
}

/** Check the tools relay only for two ambiguous states. A fresh log cannot retire an unconfirmed Enter. */
async function verifyWslQuestion(tabId: string, session: PtySession): Promise<(pasted: boolean) => AskProof> {
  const relay = wslGitQuestionRelays.get(session)
  const draft = promptDrafts.get(tabId)
  const output = sessionOutputSequences.get(tabId)
  if (wslPromptRelays.get(session)?.status?.idle === false) return () => 'active'
  if (!relay || !draft || output === undefined || relay.busy) return () => 'unavailable'
  const revision = draft.revision
  const started = Date.now()
  // Arrows in a dismissed approval can leave a possible recall. Only the extra Linux check needs that guard.
  const current = (pasted: boolean) => sameWslQuestionRelay(tabId, session, relay)
    && wslPromptRelays.get(session)?.status?.idle !== false && promptDrafts.get(tabId) === draft
    && !draft.explicitResumePending && !draft.panelMayBeOpen && !draft.mayHaveRecalled
    && (pasted || (draft.revision === revision && sessionOutputSequences.get(tabId) === output))
  if (!current(false)) return () => 'changed'
  const idle = await relay.gitQuestionReadiness()
  return pasted => {
    if (idle === null) return 'unavailable'
    if (!idle) return 'active'
    const age = Date.now() - started
    if (age < 0 || age >= WSL_PROMPT_FRESH_MS) return 'expired'
    // The paste itself changes the draft and output. The input hold and matching echo take over then.
    return current(pasted) ? 'idle' : 'changed'
  }
}

/** Only the inline Ask action can request a one-shot Linux check. The reader for other Git actions stays synchronous. */
export function wslNoteAskReadiness(tabId: string, session: PtySession, read: ReturnType<typeof gitNotesReadiness>) {
  let proof: Awaited<ReturnType<typeof verifyWslQuestion>> | undefined
  let latest: NotesRequestState
  let refusal: string | undefined
  const sample = (pasted?: string) => latest = read(pasted, proof?.(pasted !== undefined))
  const outputQuiet = () => {
    const lastOutput = sessionLastOutputAt.get(tabId)
    return lastOutput !== undefined && Date.now() - lastOutput >= MEETING_SETTLE_MS
  }
  const record = (stage: 'initial' | 'before-paste' | 'changed' | 'pasted', state: NotesRequestState,
    checks?: AskChecks, initialFailures?: AskChecks['failed'], change?: AskChange) => {
    const draft = promptDrafts.get(tabId)
    const relay = wslPromptRelays.get(session)
    // Explicit allowlist. In particular never spread a state, frame, relay response or composer into the log.
    const diagnostic = {
      stage, failed: change ? [...(checks?.failed ?? []), change] : checks?.failed, initialFailures,
      screen: session.screenDiagnostic, prompt: session.idleCopilotPrompt, settled: session.settledCopilotPrompt,
      frameEmpty: session.copilotInputFrame?.empty === true, outputQuiet: outputQuiet(),
      strict: session.composer?.state ?? null, wsl: session.wslPasteComposer?.state ?? null,
      workflow: !relay ? 'absent' : !relay.connected ? 'disconnected' : relay.status?.idle === true ? 'idle'
        : relay.status?.idle === false ? 'active' : relay.awaitingRefresh ? 'stale' : 'unknown',
      tools: wslGitQuestionRelays.get(session)?.connected === true, proof: state.wslProof ?? 'unused',
      conversation: draft?.explicitResumePending ? 'explicit' : draft?.awaitingConversation ? 'possible' : 'stable',
      panel: draft?.panelMayBeOpen === true, panelStillPossible: draft?.panelStillPossible === true,
      dialog: sessionDialogMayBeOpen(tabId), recalled: draft?.mayHaveRecalled === true,
      approvalVisible: session.copilotApprovalVisible, approvalOutside: session.copilotApprovalOutsidePrompt,
      approvalPending: state.approvalPending, draftEmpty: state.draftEmpty, draftQuiet: state.draftQuiet,
      activeOwner: state.activeOwner, sameRecipient: state.sameRecipient, bridgeReady: state.bridgeReady,
      reservedTurn: state.reservedTurn, turnRunning: state.turnRunning, heldInput: state.heldInput,
    }
    void writeAppLog(`WSL Git note Ask ${JSON.stringify(diagnostic)}`).catch(() => {})
    if (checks?.reason) refusal = wslQuestionRefusal(state, diagnostic.screen, diagnostic.conversation === 'explicit')
  }
  return {
    read: sample,
    async initial() {
      const state = sample()
      const checks = notesRequestChecks(state)
      const draft = promptDrafts.get(tabId)
      if (checks.reason === 'unverified' && checks.failed.every(key => key === 'composer' || key === 'awaitingConversation')
        && draft && !draft.explicitResumePending && session.idleCopilotPrompt === 'empty'
        && session.wslPasteComposer?.state === 'empty' && session.copilotInputFrame?.empty && outputQuiet()) {
        proof = await verifyWslQuestion(tabId, session)
        const verified = sample()
        record('initial', verified, notesRequestChecks(verified), checks.failed)
      } else record('initial', state, checks)
      return refusal
    },
    beforePaste(state: NotesRequestState, checks: AskChecks) { record('before-paste', state, checks) },
    changed(change: AskChange) {
      const state = sample()
      record('before-paste', state, notesRequestChecks(state), undefined, change)
    },
    withheld(result: 'changed' | 'pasted') { record(result, latest) },
    get verifiedDraft() { return latest.wslProof === 'idle' ? promptDrafts.get(tabId) : undefined },
    get refusal() { return refusal },
  }
}

function wslQuestionRefusal(state: NotesRequestState, screen: string, explicit: boolean): string {
  if (!state.activeOwner || !state.sameRecipient || !state.bridgeReady || !state.acceptsInput)
    return 'Return to the original Copilot session and its docked Git panel, then retry.'
  if (state.approvalPending || state.tabStatus === 'approval-needed' || state.sessionStatus === 'approval-needed')
    return 'Review the pending Copilot approval before retrying.'
  if (state.turnRunning || state.reservedTurn || state.wslProof === 'active')
    return 'Copilot is still working. Wait for the turn to finish, then retry.'
  if (state.inputTransitionPending || state.heldInput) return 'Wait for the current input to reach Copilot, then retry.'
  if (explicit || state.beforeFirstEnter) return 'Finish selecting the Copilot conversation and check the active session before retrying.'
  if (state.trustBlocked) return 'Review the folder trust prompt in Copilot before retrying.'
  if (state.dialogOpen) return 'Close the Copilot menu or dialog with Esc, then retry.'
  if (!state.draftEmpty || state.composer?.state === 'text') return 'Review the existing Copilot draft. Retry when the prompt is empty.'
  if (screen === 'activity=submitted') return 'Desktop could not confirm the last Enter. Check that Copilot finished the previous command before retrying.'
  if (state.wslProof === 'unavailable') return 'Desktop could not verify the WSL conversation. Check the session connection and retry.'
  if (state.wslProof === 'changed' || state.wslProof === 'expired') return 'The WSL prompt changed or the check expired. Check the active conversation and retry.'
  if (!state.bracketedPaste) return 'Wait for Copilot to enable multiline paste before retrying.'
  return 'Wait for an idle, empty Copilot prompt and pause typing for a moment, then retry.'
}

export const wslQuestionEchoes = new WeakMap<PtySession, {
  digest: string; relay: WslPromptRelay; revision: number; output: number; expires: number
  verifiedDraft: PromptDraft | undefined
}>()

/** Outside workflow polling, retire a transcript badge only for the exact question that just finished. */
export async function checkWslGitQuestionEcho(id: string): Promise<void> {
  const session = managedTabs.get(id)?.session
  const draft = promptDrafts.get(id)
  const pending = session && wslQuestionEchoes.get(session)
  if (!session || !draft || !pending || pending.relay.busy || gitNotesRequests.has(id) || Date.now() > pending.expires) return
  const { relay } = pending
  const output = sessionOutputSequences.get(id)
  if (output === undefined || output <= pending.output || Date.now() - (sessionLastOutputAt.get(id) ?? 0) < MEETING_SETTLE_MS) return
  const unchanged = () => {
    const tab = tabsState.tabs.find(t => t.id === id)
    return tab?.status === 'approval-needed' && sameWslQuestionRelay(id, session, relay)
      && wslQuestionEchoes.get(session) === pending && Date.now() <= pending.expires && sessionOutputSequences.get(id) === output
      && promptDrafts.get(id) === draft && draft.revision === pending.revision && draft.empty && draft.quiet()
      // An Ask verified on this draft leaves a possible conversation change set for other consumers.
      // Only the original receipt can clear its badge. Explicit switches still block the check.
      && (!draft.awaitingConversation || (pending.verifiedDraft === draft && !draft.explicitResumePending))
      && !draft.beforeFirstEnter && !draft.panelMayBeOpen && !sessionDialogMayBeOpen(id)
      && !heldInput.has(id) && !inputTransitionPending(id) && !hasActiveReservedTurn(id)
      && quoteTrust.get(session)?.blocked() === false && projectTools().hasGitNotesBridge(id)
      && session.status === 'approval-needed' && session.screenActivity !== 'working' && session.copilotInputFrame?.empty
      && !session.copilotApprovalVisible && !session.copilotApprovalOutsidePrompt
  }
  if (!unchanged()) return
  const status = await relay.probe({ fresh: true, manualDigest: pending.digest })
  // A fast reply can skip the working frame. This proof can remove a badge but never writes to the terminal.
  if (status?.idle && status.manualMatch === true && unchanged() && session.clearStaleApproval(true)) {
    wslQuestionEchoes.delete(session)
    draft.approvalEnded()
  }
}

/** Type one request and press Enter only once the prompt box is seen holding it. */
export async function submitGitNotesRequest(
  tabId: string, session: PtySession, prompt: string, read: ReturnType<typeof gitNotesReadiness>,
  diff: () => 'same' | 'different', wslQuestion = false,
  ask?: ReturnType<typeof wslNoteAskReadiness>,
): Promise<Awaited<ReturnType<typeof runNotesRequestSubmit>>> {
  await promptRedrawn(session, ask?.read ?? read)
  // The request can have ended meanwhile. Nothing was typed yet.
  if (diff() === 'different') return { result: 'changed' }
  const type = (data: string): void => {
    quoteTrust.get(session)?.noteInput(data)
    notePromptInput(tabId, data)
    noteOtherCliInput(tabId, data)
    session.write(data)
  }
  const digest = wslQuestion && detectApprovalPrompt(prompt) ? createHash('sha256').update(prompt.trim()).digest('hex') : null
  const held: string[] = []
  const holding = (): boolean => heldInput.get(tabId) === held
  let turn: object | undefined
  let refused: AskChecks['failed'] = []
  const outcome = await runNotesRequestSubmit(prompt, {
    read: ask?.read ?? read,
    beforePaste: (state, checks) => { refused = checks.failed; ask?.beforePaste(state, checks) },
    diff,
    beginHold: () => { heldInput.set(tabId, held) },
    holding,
    schedule: (action, delayMs) => scheduleHeldInput(held, action, delayMs),
    writePaste: sequence => {
      wslReviewIntents.get(session)?.invalidate()
      noteTurn(turns => { turn = turns.preSend(tabId) })
      writePromptPaste(tabId, session, sequence)
    },
    writeEnter: () => {
      const verifiedDraft = ask?.verifiedDraft
      type('\r')
      const draft = promptDrafts.get(tabId)
      draft?.commandOpensNoDialog()
      const relay = digest && wslGitQuestionRelays.get(session)
      if (draft && digest && relay) {
        wslQuestionEchoes.set(session, { digest, relay, revision: draft.revision, verifiedDraft,
          output: sessionOutputSequences.get(tabId) ?? 0, expires: Date.now() + 5 * 60_000 })
      }
    },
    releaseHeld: () => {
      heldInput.delete(tabId)
      let replayed = 0
      try {
        for (const data of held) { type(data); replayed++ }
      } finally {
        held.splice(0, replayed)
      }
    },
    discardHeld: () => {
      // A hold that began after this one was cancelled is not ours to end.
      if (holding()) cancelHeldInput(tabId)
      return heldKeysText(held)
    },
  })
  if (outcome.result === 'changed' || outcome.result === 'pasted') ask?.withheld(outcome.result)
  // A question in WSL Copilot has its own, longer entry. Names of checks only, never what the prompt box holds.
  if (outcome.result !== 'sent' && !ask) {
    void writeAppLog(`Git notes request not sent ${JSON.stringify({ result: outcome.result, failed: refused, screen: session.screenDiagnostic })}`).catch(() => {})
  }
  if (outcome.result !== 'sent') noteTurn(turns => turns.sendWithheld(tabId, turn))
  return outcome
}

export const gitNotesRequests = new Set<string>()

/** The diff that the panel names, with the notes that belong to it. */
export function gitDiffContextAt(event: IpcMainInvokeEvent, report: unknown): { asked: GitDiffContextReport; notes: GitDiffNotesService; oid: string | null } {
  const repo = (report as { repoId?: unknown } | null)?.repoId
  const at = gitNotesAt(assertGitNotesSender(event, (report as { profileId?: unknown } | null)?.profileId), repo)
  return { asked: validGitDiffContext(event, { ...report as object, repoId: at.repoId }), notes: at.notes, oid: at.oid }
}

export function validGitDiffContext(event: IpcMainInvokeEvent, report: unknown): GitDiffContextReport {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Invalid diff context')
  const r = report as Record<string, unknown>
  const profileId = assertGitNotesSender(event, r.profileId)
  if (typeof r.toolTabId !== 'string' || !/^[a-f0-9-]{36}$/.test(r.toolTabId)) throw new Error('Invalid Git tab')
  return {
    profileId,
    toolTabId: r.toolTabId,
    repoId: validGitRepoId(r.repoId),
    path: validGitFilePath(r.path),
    staged: r.staged === true,
    wholeFile: r.wholeFile === true,
  }
}
