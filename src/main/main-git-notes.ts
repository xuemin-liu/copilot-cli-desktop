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
import {
  heldKeysText,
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
): (pasted?: string) => NotesRequestState {
  const question = mode !== 'notes'
  const recipientId = tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId ?? null
  let clearedTranscript = false
  // The other CLIs' prompt boxes and trust screens are followed apart from Copilot's.
  const input = () => {
    const other = otherCliInput.get(tabId)
    return tabsState.tabs.find(tab => tab.id === tabId)?.cli
      ? other?.session === session ? { draft: other.draft, trust: other.trust } : undefined
      : { draft: promptDrafts.get(tabId), trust: quoteTrust.get(session) }
  }
  return (pasted?: string): NotesRequestState => {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const draft = input()?.draft
    const linuxQuestion = question && !!tab?.wslDistro
    const sameRecipient = sameSessionRecipient(tabId, session, recipientId)
    // Only rely on the WSL reader's more permissive transcript handling with the Linux idle log guard.
    const status = linuxQuestion ? wslPromptRelays.get(session)?.status : null
    const composer = linuxQuestion && (status?.idle === false || session.settledCopilotPrompt !== (pasted ? 'draft' : 'empty'))
      ? null : (status?.idle ? session.wslPasteComposer : null) ?? session.composer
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
      awaitingConversation: draft?.awaitingConversation === true,
      approvalEchoPending: question && !!pasted && session.status === 'approval-needed'
        && (clearedTranscript || detectApprovalPrompt(pasted) || session.copilotApprovalEchoPending),
      dialogOpen,
      inputTransitionPending: transitioning,
      heldInput: heldInput.has(tabId),
      reservedTurn,
      bridgeReady: mode === 'cli-only' || projectTools().hasGitNotesBridge(tabId),
    }
  }
}

export const wslQuestionEchoes = new WeakMap<PtySession, {
  digest: string; relay: WslPromptRelay; revision: number; output: number; expires: number
}>()

/** Outside workflow polling, retire a transcript badge only for the exact question that just finished. */
export async function checkWslGitQuestionEcho(id: string): Promise<void> {
  const session = managedTabs.get(id)?.session
  const draft = promptDrafts.get(id)
  const pending = session && wslQuestionEchoes.get(session)
  if (!session || !draft || !pending || pending.relay.busy || Date.now() > pending.expires) return
  const { relay } = pending
  const output = sessionOutputSequences.get(id)
  if (output === undefined || output <= pending.output || Date.now() - (sessionLastOutputAt.get(id) ?? 0) < MEETING_SETTLE_MS) return
  const unchanged = () => {
    const tab = tabsState.tabs.find(t => t.id === id)
    const location = desktopConfig.profiles.find(p => p.id === tab?.workspaceProfileId)?.wsl
    return tab?.status === 'approval-needed' && !tab.cli && location && tab.wslDistro === location.name
      && relay.target.guid === location.guid && relay.target.root === (tab.wslWorktree?.path ?? location.root)
      && wslGitQuestionRelays.get(session) === relay && relay.connected && sameSessionRecipient(id, session, relay.sessionId)
      && wslQuestionEchoes.get(session) === pending && Date.now() <= pending.expires && sessionOutputSequences.get(id) === output
      && promptDrafts.get(id) === draft && draft.revision === pending.revision && draft.empty && draft.quiet()
      && !draft.beforeFirstEnter && !draft.awaitingConversation && !draft.panelMayBeOpen && !sessionDialogMayBeOpen(id)
      && !heldInput.has(id) && !inputTransitionPending(id) && !hasActiveReservedTurn(id) && !wslPromptRelays.get(session)?.meeting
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
): Promise<Awaited<ReturnType<typeof runNotesRequestSubmit>>> {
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
  const outcome = await runNotesRequestSubmit(prompt, {
    read,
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
      type('\r')
      const draft = promptDrafts.get(tabId)
      draft?.commandOpensNoDialog()
      const relay = digest && wslGitQuestionRelays.get(session)
      if (draft && digest && relay) {
        wslQuestionEchoes.set(session, { digest, relay, revision: draft.revision,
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
