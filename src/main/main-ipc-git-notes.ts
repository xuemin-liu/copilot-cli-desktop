/**
 * IPC registrations for Git conflict resolution and Git notes.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { ipcMain } from 'electron'
import { isSessionTabId } from './external-targets.js'
import type {
  GitLineAskOutcome,
  GitNotesRequestOutcome,
} from './git-diff-notes.js'
import {
  composeAddDiffNotesPrompt,
  composeNoteQuestionPrompt,
} from './git-prompt.js'
import type { SessionTaskSend } from './session-task.js'
import { activeWorkspaceRegularTabId } from './main-tool-windows.js'
import {
  assertGitNotesSender,
  gitDiffNotes,
  gitNotesRepo,
  gitNotesRequests,
  hasActiveReservedTurn,
  sendWslGitNoteQuestion,
  submitGitNotesRequest,
  validGitDiffContext,
  validGitFilePath,
  validGitRepoId,
} from './main-git-notes.js'
import { managedTabs } from './main-state.js'
import { sessionStateOf } from './main-git-runtime.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  keepUnsentInput,
  ownsSessionTerminal,
} from './main-session-windows.js'
import {
  sameSessionRecipient,
  sendSessionTask,
} from './main-desktop-sends.js'
import {
  documentActor,
  ownsActiveSession,
} from './main-ipc-helpers.js'
import {
  automationCloses,
  desktopConfig,
  gitResolvers,
  multipleDocuments,
  projectTools,
  tabsState,
  toolWindows,
} from './main.js'
import { gitServiceInstance } from './main-git-service.js'

export function registerGitNoteIpc(): void {
  // Resolve with Copilot: the task goes to the session, and the repository is claimed for it in main, so the panel's writes
  // there are refused while it works, however often the panel is closed and reopened.
  ipcMain.handle('desktop:git-resolve', (event, profileId: unknown, repoId: unknown, tabId: unknown, text: unknown): SessionTaskSend => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || !/^[0-9a-f]{16}$/.test(profileId) || typeof repoId !== 'string' || !/^repo-[1-9]\d{0,8}$/.test(repoId)
      || !isSessionTabId(tabId) || typeof text !== 'string' || text.trim() === '') throw new Error('Invalid session task')
    // Only the window that shows the session's terminal may type into it, as for its keystrokes.
    if (!ownsSessionTerminal(event, tabId)) return { result: 'refused', message: 'This session is open in another window.' }
    const actor = documentActor(event.sender)
    const current = multipleDocuments
      ? actor?.sessionId === tabId && actor.profileId === profileId
      : activeWorkspaceRegularTabId() === tabId && desktopConfig.activeProfileId === profileId
    if (!current) {
      return { result: 'refused', message: 'The current session changed. Try the task again in the current session.' }
    }
    const service = gitServiceInstance()
    if (!service) return { result: 'refused', message: 'The Git panel has stopped.' }
    const folder = service.repoFolder(event.sender.id, profileId, repoId)
    const title = tabsState.tabs.find((tab) => tab.id === tabId)?.title ?? 'A session'
    const decision = gitResolvers.request(folder, tabId, title, sessionStateOf, () => sendSessionTask(tabId, text))
    if (decision.result === 'sent') automationCloses.input(tabId)
    if (decision.result !== 'refused') service.requestRefresh(profileId)
    return decision
  })


  ipcMain.handle('desktop:git-notes-request', async (event, report: unknown, tabId: unknown): Promise<GitNotesRequestOutcome> => {
    const asked = validGitDiffContext(event, report)
    if (!isSessionTabId(tabId)) throw new Error('Invalid notes request')
    const refused = (message: string): GitNotesRequestOutcome => ({ result: 'refused', message })
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === asked.profileId)
    const session = managedTabs.get(tabId)?.session
    if (!tab || !session?.acceptsInput || (tab.status !== 'running' && tab.status !== 'approval-needed')) {
      return refused('The target session is no longer running in this workspace.')
    }
    projectTools().refreshConnections()
    const ownerId = projectTools().gitNotesOwner(tabId, asked.profileId)
    if (!ownerId || !projectTools().hasGitNotesBridge(tabId)) {
      return refused('This session does not have an active Git notes bridge. Use a running local or WSL Copilot session.')
    }
    const detached = toolWindows.forSender(event.sender)?.kind === 'git'
    if (detached && tab.wslDistro) return refused('Return this Git tab to the panel to send to a WSL session.')
    if (gitNotesRequests.has(tabId)) return refused('A Git diff request is already being sent to this session.')
    const senderId = event.sender.id
    const repo = gitNotesRepo(asked.profileId, senderId, asked.repoId)
    if (!repo) return refused('This repository is no longer available. Rescan repositories and try again.')
    const diff = () => gitDiffNotes().openDiffMatches(tabId, ownerId, senderId, asked)
    if (diff() !== 'same') return refused('This session would read another open diff. Close its other Git tab, or select this file there, and try again.')
    const prompt = composeAddDiffNotesPrompt({ repoName: repo.name, folder: repo.folder, path: asked.path, staged: asked.staged, wsl: Boolean(tab.wslDistro) })
    if (detached) return { result: 'paste', reason: 'detached', prompt }
    gitNotesRequests.add(tabId)
    try {
      const outcome = await submitGitNotesRequest(tabId, session, prompt, () => ownsActiveSession(event, tabId, asked.profileId), diff)
      if (outcome.result === 'paste') return { ...outcome, prompt }
      if (outcome.result === 'sent' || !outcome.typed) return { result: outcome.result }
      // Kept here, because the Git panel and any window can move or close before this answer arrives.
      keepUnsentInput(tabId, outcome.typed)
      return { result: outcome.result, typed: true }
    } finally { gitNotesRequests.delete(tabId) }
  })

  ipcMain.handle('desktop:git-line-ask', async (event, report: unknown, tabId: unknown, anchor: unknown, question: unknown): Promise<GitLineAskOutcome> => {
    const asked = validGitDiffContext(event, report)
    if (!isSessionTabId(tabId) || typeof (report as Record<string, unknown>).staged !== 'boolean'
      || typeof (report as Record<string, unknown>).wholeFile !== 'boolean') throw new Error('Invalid line question request')
    const refused = (message: string): GitLineAskOutcome => ({ result: 'refused', message })
    const { profileId, repoId, toolTabId } = asked
    const senderId = event.sender.id
    const initialTab = tabsState.tabs.find(tab => tab.id === tabId && tab.workspaceProfileId === profileId)
    const session = managedTabs.get(tabId)?.session
    const eligible = (): boolean => {
      const tab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === profileId)
      // gitNotesOwner verifies the workspace and excludes remote, side chat and reviewer sessions without requiring a bridge.
      return !!tab && !tab.cli && tab.status === 'running' && !!projectTools().gitNotesOwner(tabId, profileId)
        && ownsActiveSession(event, tabId, profileId)
    }
    if (!initialTab || !session || !eligible()) return refused('Open an active, docked Host or WSL Copilot session to send a line question.')
    const recipient = initialTab.lastSessionId
    const panel = projectTools().resolveGitTab(profileId, toolTabId, senderId)
    const repo = gitNotesRepo(profileId, senderId, repoId)
    if (!panel || panel.detached || !repo || (panel.ownerId && panel.ownerId !== projectTools().gitNotesOwner(tabId, profileId))) {
      return refused('Open this diff in the current session’s Git panel and try again.')
    }
    if (gitNotesRequests.has(tabId)) return refused('A Git diff request is already being sent to this session.')
    gitNotesRequests.add(tabId)
    try {
      const prompt = await gitDiffNotes().prepareLineQuestion(senderId, asked, anchor, question)
      const current = projectTools().resolveGitTab(profileId, toolTabId, senderId)
      if (!eligible() || !sameSessionRecipient(tabId, session, recipient) || !current || current.detached
        || current.ownerId !== panel.ownerId || gitNotesRepo(profileId, senderId, repoId)?.folder !== repo.folder) {
        return refused('The session or Git panel changed before the question could be sent.')
      }
      const outcome = await submitGitNotesRequest(tabId, session, prompt, eligible, 'embedded', recipient)
      if (outcome.result === 'paste') {
        if (outcome.reason === 'busy') return refused('Copilot is busy. Wait for it to finish and try again.')
        if (outcome.reason === 'draft') return refused('The CLI prompt already contains text. Review it before trying again.')
        return refused('Desktop could not verify an idle, empty Copilot prompt. Check the session and try again.')
      }
      if (outcome.result === 'sent' || !outcome.typed) return { result: outcome.result }
      keepUnsentInput(tabId, outcome.typed)
      return { result: outcome.result, typed: true }
    } finally { gitNotesRequests.delete(tabId) }
  })

  ipcMain.handle('desktop:git-diff-context', (event, report: unknown, clearTarget?: unknown): void => {
    if (report === null) {
      if (!clearTarget || typeof clearTarget !== 'object' || Array.isArray(clearTarget)) return
      const target = clearTarget as { profileId?: unknown; toolTabId?: unknown }
      const profileId = assertGitNotesSender(event, target.profileId)
      if (typeof target.toolTabId !== 'string' || !/^[a-f0-9-]{36}$/.test(target.toolTabId)) return
      gitDiffNotes().reportDiffContext(event.sender.id, null, { profileId, toolTabId: target.toolTabId })
      return
    }
    gitDiffNotes().reportDiffContext(event.sender.id, validGitDiffContext(event, report))
  })

  ipcMain.handle('desktop:git-notes-get', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, wholeFile?: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid diff side')
    return gitDiffNotes().getFileNotes(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, wholeFile === true)
  })

  ipcMain.handle('desktop:git-notes-delete', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string') throw new Error('Invalid note request')
    return gitDiffNotes().deleteNoteFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, noteId)
  })

  ipcMain.handle('desktop:git-notes-clear', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid note request')
    return gitDiffNotes().clearFileNotesFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged)
  })

  ipcMain.handle('desktop:git-notes-delete-question', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown, questionId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string' || typeof questionId !== 'string') throw new Error('Invalid question request')
    return gitDiffNotes().deleteQuestionFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, noteId, questionId)
  })

  ipcMain.handle('desktop:git-notes-ask', async (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, wholeFile: unknown, noteId: unknown, tabId: unknown, question: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    const rid = validGitRepoId(repoId)
    const filePath = validGitFilePath(path)
    if (typeof staged !== 'boolean' || typeof wholeFile !== 'boolean' || typeof noteId !== 'string' || !isSessionTabId(tabId) || typeof question !== 'string' || !question.trim()) {
      throw new Error('Invalid note question request')
    }
    const initialTab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === pid)
    const initialSession = managedTabs.get(tabId)?.session
    if (!initialTab || !initialSession || !initialSession.acceptsInput || (initialTab.status !== 'running' && initialTab.status !== 'approval-needed')) {
      return { result: 'refused' as const, message: 'The target session is no longer running in this workspace.' }
    }
    const initialRecipientId = initialTab.lastSessionId
    projectTools().refreshConnections()
    if (!projectTools().hasGitNotesBridge(tabId)) {
      return { result: 'refused' as const, message: 'This session does not have an active Git notes bridge. Use a running local or WSL Copilot session.' }
    }
    const isDetachedGitWindow = Boolean(toolWindows.forSender(event.sender)?.kind === 'git')
    if (isDetachedGitWindow && initialTab.wslDistro) {
      return { result: 'refused' as const, message: 'Return this Git tab to the panel to send questions to a WSL session.' }
    }
    const created = await gitDiffNotes().createQuestionFromUi({
      profileId: pid,
      senderId: event.sender.id,
      repoId: rid,
      path: filePath,
      staged,
      wholeFile,
      noteId,
      question,
      targetSessionId: tabId,
    })
    const rollback = async (): Promise<void> => {
      await gitDiffNotes().deleteQuestionByFolder(pid, created.repoFolder, filePath, staged, noteId, created.questionId).catch(() => undefined)
    }
    // Re-validate identity, liveness, and bridge after async persistence so a switched/stopped session never receives a paste.
    const liveTab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === pid)
    const liveSession = managedTabs.get(tabId)?.session
    projectTools().refreshConnections()
    const sameInitialSession = liveSession === initialSession && sameSessionRecipient(tabId, initialSession, initialRecipientId)
    if (!liveTab || !sameInitialSession || !initialSession.acceptsInput || (liveTab.status !== 'running' && liveTab.status !== 'approval-needed')) {
      await rollback()
      return { result: 'refused' as const, message: 'The target session changed or stopped before the question could be sent.' }
    }
    if (!projectTools().hasGitNotesBridge(tabId)) {
      await rollback()
      return { result: 'refused' as const, message: 'This session lost its Git notes bridge before the question could be sent.' }
    }
    const stillDetachedGitWindow = Boolean(toolWindows.forSender(event.sender)?.kind === 'git')
    if (stillDetachedGitWindow && liveTab.wslDistro) {
      await rollback()
      return { result: 'refused' as const, message: 'Return this Git tab to the panel to send questions to a WSL session.' }
    }
    const history = created.note.thread
      .filter(m => m.id !== created.questionId)
      .map(m => ({ role: m.role, text: m.text }))
    const prompt = composeNoteQuestionPrompt({
      repoName: created.repoName,
      folder: created.repoFolder,
      path: filePath,
      staged,
      noteId,
      questionId: created.questionId,
      side: created.note.side,
      startLine: created.note.startLine,
      endLine: created.note.endLine,
      title: created.note.title,
      noteBody: created.note.body,
      excerpt: created.excerpt,
      sensitive: created.sensitive,
      withheldReason: created.withheldReason,
      history,
      question,
      wsl: Boolean(liveTab.wslDistro),
    })
    const isActiveOwner = (): boolean => ownsActiveSession(event, tabId, pid)
    if (liveTab.wslDistro) {
      const wslOutcome = await sendWslGitNoteQuestion(
        tabId,
        pid,
        initialSession,
        initialRecipientId,
        prompt,
        {
          isActiveOwner,
          canPaste: () => !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId),
          canEnter: () => !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId),
          onSubmitted: () => {
            void gitDiffNotes().markQuestionSubmitted(pid, created.repoFolder, filePath, staged, noteId, created.questionId)
          },
          onAborted: rollback,
        },
      )
      if (wslOutcome.result === 'sent') return { result: 'sent' as const, questionId: created.questionId }
      if (wslOutcome.result === 'pasted') return { result: 'pasted' as const, questionId: created.questionId }
      if (wslOutcome.result === 'refused') return { result: 'refused' as const, message: wslOutcome.message }
      return { result: 'paste' as const, questionId: created.questionId, prompt }
    }
    // Auto-send only from a terminal-owning renderer to an idle Host Copilot CLI with no active reserved turn.
    const canAutoSend = !liveTab.cli && isActiveOwner()
    if (canAutoSend && !hasActiveReservedTurn(tabId)) {
      // The synchronous 'sent' decision only starts a paste. Keep the draft until the delayed Enter actually runs.
      const ready = (): boolean => isActiveOwner() && !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId)
      const decision = await new Promise<SessionTaskSend>(resolve => {
        const started = sendSessionTask(tabId, prompt, false, {
          beforePaste: ready,
          beforeEnter: ready,
          submitted: () => {
            void gitDiffNotes().markQuestionSubmitted(pid, created.repoFolder, filePath, staged, noteId, created.questionId)
            resolve({ result: 'sent' })
          },
          aborted: () => resolve({ result: 'refused', message: 'The question was not submitted. Check the CLI prompt before trying again.' }),
        })
        // Writing the person's prompt counts as takeover even if Enter is later cancelled.
        if (started.result === 'sent') automationCloses.input(tabId)
        else resolve(started)
      })
      if (decision.result === 'sent') return { result: 'sent' as const, questionId: created.questionId }
      if (decision.result === 'refused') {
        await rollback()
        return { result: 'refused' as const, message: decision.message }
      }
    }
    return { result: 'paste' as const, questionId: created.questionId, prompt }
  })
}
