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
import type {
  GitNotesDiff,
  GitRepoStatusView,
} from './git-types.js'
import type { PtySession } from './pty-session.js'
import {
  heldKeysText,
  type NotesRequestState,
  runNotesRequestSubmit,
  runWslNoteAskSubmit,
  type WslNoteAskAutoSendState,
  type WslNoteAskEnterState,
  type WslNoteAskSubmitOutcome,
} from './session-task.js'
import {
  meetingJournalTurns,
  sessionDialogMayBeOpen,
} from './main-meeting-delivery.js'
import {
  desktopConfig,
  mainWindow,
  projectTools,
  tabsState,
  toolWindows,
  wsl,
} from './main.js'
import { gitServiceInstance } from './main-git-service.js'
import { cancelHeldInput } from './main-tab-selection.js'
import { managedTabs } from './main-state.js'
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

export let gitDiffNotesService: GitDiffNotesService | null = null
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

export function gitDiffNotes(): GitDiffNotesService {
  return gitDiffNotesService ??= new GitDiffNotesService({
    userData: app.getPath('userData'),
    resolveTab: (profileId, toolTabId, senderId) => projectTools().resolveGitTab(profileId, toolTabId, senderId),
    canAccessSharedTab: (sessionId, profileId) => projectTools().canAccessSharedTab(sessionId, profileId),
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
    onChanged: broadcastGitNotesChanged,
  })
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
    const release = () => { gitDiffNotesService?.releaseSender(senderId) }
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

export async function sendWslGitNoteQuestion(
  tabId: string,
  profileId: string,
  initialSession: PtySession,
  initialRecipientId: string | null,
  prompt: string,
  hooks: {
    isActiveOwner(): boolean
    canPaste(): boolean
    canEnter(): boolean
    onSubmitted(): void
    onAborted(): Promise<void>
  },
): Promise<WslNoteAskSubmitOutcome> {
  const readTab = () => tabsState.tabs.find(t => t.id === tabId && t.workspaceProfileId === profileId)
  const readDraft = () => promptDrafts.get(tabId)
  let held: string[] | null = null
  const holding = (): boolean => held !== null && heldInput.get(tabId) === held
  const releaseHeld = (): void => {
    if (!holding() || !held) return
    const queued = held
    held = null
    heldInput.delete(tabId)
    if (!sameSessionRecipient(tabId, initialSession, initialRecipientId)) return
    const current = managedTabs.get(tabId)?.session
    for (const data of queued) {
      if (current) quoteTrust.get(current)?.noteInput(data)
      notePromptInput(tabId, data)
      current?.write(data)
    }
  }
  const discardHeld = (): void => {
    if (!holding()) return
    held = null
    cancelHeldInput(tabId, true)
  }
  const readReady = (): WslNoteAskAutoSendState => {
    const tab = readTab()
    const draft = readDraft()
    return {
      wsl: Boolean(tab?.wslDistro),
      cli: tab?.cli,
      sideChat: tab?.sideChat === true,
      remote: tab?.remote === true,
      detached: false,
      reviewer: Boolean(tab?.reviewer),
      tempReviewer: Boolean(tab?.tempReviewer),
      activeOwner: hooks.isActiveOwner(),
      tabStatus: tab?.status ?? null,
      sessionStatus: initialSession.status,
      acceptsInput: initialSession.acceptsInput,
      bracketedPaste: initialSession.bracketedPaste,
      hasRecipient: Boolean(initialRecipientId),
      sameRecipient: sameSessionRecipient(tabId, initialSession, initialRecipientId),
      idleCopilotPrompt: initialSession.idleCopilotPrompt,
      trustBlocked: quoteTrust.get(initialSession)?.blocked() !== false,
      draftEmpty: Boolean(draft?.empty),
      draftQuiet: Boolean(draft?.quiet()),
      beforeFirstEnter: Boolean(draft?.beforeFirstEnter),
      panelMayBeOpen: Boolean(draft?.panelMayBeOpen),
      approvalPending: Boolean(draft?.approvalPending),
      awaitingConversation: Boolean(draft?.awaitingConversation),
      dialogOpen: sessionDialogMayBeOpen(tabId),
      inputTransitionPending: inputTransitionPending(tabId),
      heldInput: heldInput.has(tabId),
      reservedTurn: hasActiveReservedTurn(tabId),
      bridgeReady: projectTools().hasGitNotesBridge(tabId),
    }
  }
  const readEnterState = (): WslNoteAskEnterState => {
    const tab = readTab()
    return {
      holding: holding(),
      hasRecipient: Boolean(initialRecipientId),
      sameRecipient: sameSessionRecipient(tabId, initialSession, initialRecipientId),
      activeOwner: hooks.isActiveOwner(),
      tabStatus: tab?.status ?? null,
      sessionStatus: initialSession.status,
      acceptsInput: initialSession.acceptsInput,
      bracketedPaste: initialSession.bracketedPaste,
      inputTransitionPending: inputTransitionPending(tabId),
      trustBlocked: quoteTrust.get(initialSession)?.blocked() !== false,
      dialogOpen: sessionDialogMayBeOpen(tabId),
      screenActivity: initialSession.screenActivity,
      idleCopilotPrompt: initialSession.idleCopilotPrompt,
      canEnter: hooks.canEnter(),
    }
  }
  return runWslNoteAskSubmit(prompt, {
    readReady,
    canPaste: hooks.canPaste,
    invalidateIntent: () => wslReviewIntents.get(initialSession)?.invalidate(),
    beginHold: () => {
      held = []
      heldInput.set(tabId, held)
    },
    holding,
    scheduleStage: (action, delayMs) => {
      if (held) scheduleHeldInput(held, action, delayMs)
    },
    writePaste: sequence => writePromptPaste(tabId, initialSession, sequence),
    readEnterState,
    onSubmitted: hooks.onSubmitted,
    writeEnter: () => {
      initialSession.write('\r')
      quoteTrust.get(initialSession)?.noteInput('\r')
      notePromptInput(tabId, '\r')
      promptDrafts.get(tabId)?.commandOpensNoDialog()
    },
    releaseHeld,
    writeCtrlC: () => {
      initialSession.write('\x03')
      promptDrafts.get(tabId)?.note('\x03')
    },
    discardHeld,
    onAborted: hooks.onAborted,
  })
}

/** Add notes needs a live bridge and the CLI's current diff. Line questions carry the code in the prompt itself. */
export async function submitGitNotesRequest(
  tabId: string, session: PtySession, prompt: string, isActiveOwner: () => boolean,
  diff: (() => 'same' | 'missing' | 'different') | 'embedded',
  recipientId = tabsState.tabs.find(tab => tab.id === tabId)?.lastSessionId ?? null,
): Promise<Awaited<ReturnType<typeof runNotesRequestSubmit>>> {
  // The other CLIs' prompt boxes and trust screens are followed apart from Copilot's.
  const input = () => {
    const other = otherCliInput.get(tabId)
    return tabsState.tabs.find(tab => tab.id === tabId)?.cli
      ? other?.session === session ? { draft: other.draft, trust: other.trust } : undefined
      : { draft: promptDrafts.get(tabId), trust: quoteTrust.get(session) }
  }
  const read = (): NotesRequestState => {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const draft = input()?.draft
    return {
      turnRunning: tab?.cli || tab?.wslDistro ? session.screenActivity === 'working' || session.screenActivity === 'approval-needed'
        : session.activity !== 'idle' && session.activity !== null,
      tabStatus: tab?.status ?? null,
      sessionStatus: session.status,
      acceptsInput: session.acceptsInput,
      bracketedPaste: session.bracketedPaste,
      activeOwner: isActiveOwner(),
      sameRecipient: sameSessionRecipient(tabId, session, recipientId),
      composer: session.composer,
      trustBlocked: input()?.trust?.blocked() !== false,
      draftEmpty: draft?.empty === true,
      draftQuiet: draft?.quiet() === true,
      beforeFirstEnter: draft?.beforeFirstEnter === true,
      approvalPending: draft?.approvalPending === true,
      awaitingConversation: draft?.awaitingConversation === true,
      dialogOpen: !tab?.cli && sessionDialogMayBeOpen(tabId),
      inputTransitionPending: inputTransitionPending(tabId),
      heldInput: heldInput.has(tabId),
      reservedTurn: hasActiveReservedTurn(tabId),
      bridgeReady: diff === 'embedded' || projectTools().hasGitNotesBridge(tabId),
    }
  }
  const type = (data: string): void => {
    quoteTrust.get(session)?.noteInput(data)
    notePromptInput(tabId, data)
    noteOtherCliInput(tabId, data)
    session.write(data)
  }
  const held: string[] = []
  const holding = (): boolean => heldInput.get(tabId) === held
  let turn: object | undefined
  const outcome = await runNotesRequestSubmit(prompt, {
    read,
    diff: diff === 'embedded' ? () => 'same' : diff,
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
      promptDrafts.get(tabId)?.commandOpensNoDialog()
    },
    releaseHeld: () => {
      heldInput.delete(tabId)
      for (const data of held) type(data)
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
