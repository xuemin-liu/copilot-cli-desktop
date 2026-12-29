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
  GitNoteAskOutcome,
  GitNoteAskRequest,
  GitNoteClearSelection,
  GitNoteRef,
  GitNotesRequestOutcome,
} from './git-diff-notes.js'
import {
  composeAddDiffNotesPrompt,
  composeExplainAllPrompt,
  composeNoteQuestionPrompt,
} from './git-prompt.js'
import {
  fixBlocker,
  notesRequestBlocker,
  type NotesRequestPasteReason,
  type SessionTaskSend,
} from './session-task.js'
import { activeWorkspaceRegularTabId } from './main-tool-windows.js'
import {
  assertGitNotesSender,
  gitCommitNotes,
  gitDiffContextAt,
  gitDiffNotes,
  gitNotesAt,
  gitNotesReadiness,
  gitNotesRepo,
  gitNotesRequests,
  promptRedrawn,
  submitGitNotesRequest,
  validGitDiffContext,
  validGitFilePath,
  validGitRepoId,
  wslNoteAskReadiness,
} from './main-git-notes.js'
import { sessionCliLabel } from './session-cli.js'
import { managedTabs } from './main-state.js'
import { sessionStateOf } from './main-git-runtime.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  keepUnsentInput,
  ownsSessionTerminal,
} from './main-session-windows.js'
import {
  firstConversations,
  sameConversation,
  sendSessionTask,
} from './main-desktop-sends.js'
import {
  documentActor,
  ownsActiveSession,
} from './main-ipc-helpers.js'
import {
  automationCloses,
  gitResolvers,
  projectTools,
  toolWindows,
} from './main.js'
import {
  desktopConfig,
  multipleDocuments,
  tabsState,
} from './main-variables.js'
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


  ipcMain.handle('desktop:git-notes-request', async (event, report: unknown, tabId: unknown, refresh?: unknown): Promise<GitNotesRequestOutcome> => {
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
      return refused('This session does not have an active Git notes bridge. Use a running session that can edit files, or restart this one.')
    }
    const detached = toolWindows.forSender(event.sender)?.kind === 'git'
    if (detached && tab.wslDistro) return refused('Return this Git tab to the panel to send to a WSL session.')
    if (gitNotesRequests.has(tabId)) return refused('A Git diff request is already being sent to this session.')
    const senderId = event.sender.id
    const repo = gitNotesRepo(asked.profileId, senderId, asked.repoId)
    if (!repo) return refused('This repository is no longer available. Rescan repositories and try again.')
    const notes = gitDiffNotes()
    if (!notes.tabShows(tabId, ownerId, senderId, asked, detached)) return refused('This Git tab changed. Check the displayed diff and try again.')
    gitNotesRequests.add(tabId)
    let revoke: (() => void) | undefined
    try {
      const refreshed = refresh === undefined ? undefined : await notes.prepareRefresh(senderId, asked, tabId, ownerId, refresh)
      const prepared = refreshed ?? notes.prepareAdd(senderId, asked, tabId, ownerId, repo)
      revoke = prepared.revoke
      if (refreshed && (managedTabs.get(tabId)?.session !== session || !projectTools().hasGitNotesBridge(tabId) ||
        projectTools().gitNotesOwner(tabId, asked.profileId) !== ownerId)) return refused('The session changed. Check it and refresh again.')
      const prompt = composeAddDiffNotesPrompt({ repoName: repo.name, folder: repo.folder, path: asked.path,
        staged: asked.staged, wsl: Boolean(tab.wslDistro), tools: projectTools().codexNotesTools(tabId), contextId: prepared.contextId, refresh: refreshed?.scope })
      if (detached) {
        revoke = undefined
        return { result: 'paste', reason: 'detached', prompt }
      }
      const read = gitNotesReadiness(tabId, session, () => ownsActiveSession(event, tabId, asked.profileId))
      // The request names its own diff, so the person can already open another file or hide the panel.
      const outcome = await submitGitNotesRequest(tabId, session, prompt, read, () => prepared.pending() ? 'same' : 'different')
      if (outcome.result !== 'changed') revoke = undefined
      if (outcome.result === 'paste') return { ...outcome, prompt }
      if (!outcome.typed) return { result: outcome.result }
      // Kept here, because the Git panel and any window can move or close before this answer arrives.
      keepUnsentInput(tabId, outcome.typed)
      return { result: outcome.result, typed: true }
    } finally {
      revoke?.()
      gitNotesRequests.delete(tabId)
    }
  })

  // Everything uncommitted in one repository, or everything in one commit. Nothing has to be selected or open in the panel.
  ipcMain.handle('desktop:git-notes-explain-all', async (event, profileId: unknown, repoId: unknown, toolTabId: unknown, tabId: unknown, subject?: unknown): Promise<GitNotesRequestOutcome> => {
    const pid = assertGitNotesSender(event, profileId)
    const { repoId: rid, oid } = gitNotesAt(pid, repoId)
    if (oid !== null && (typeof subject !== 'string' || subject.length > 10_000)) throw new Error('Invalid notes request')
    if (!isSessionTabId(tabId) || typeof toolTabId !== 'string' || !/^[a-f0-9-]{36}$/.test(toolTabId)) throw new Error('Invalid notes request')
    const refused = (message: string): GitNotesRequestOutcome => ({ result: 'refused', message })
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === pid)
    const session = managedTabs.get(tabId)?.session
    if (!tab || !session?.acceptsInput || (tab.status !== 'running' && tab.status !== 'approval-needed')) {
      return refused('The target session is no longer running in this workspace.')
    }
    projectTools().refreshConnections()
    const ownerId = projectTools().gitNotesOwner(tabId, pid)
    if (!ownerId || !projectTools().hasGitNotesBridge(tabId)) {
      return refused('This session does not have an active Git notes bridge. Use a running session that can edit files, or restart this one.')
    }
    const panel = projectTools().resolveGitTab(pid, toolTabId, event.sender.id)
    if (!panel || (panel.ownerId !== undefined ? panel.ownerId !== ownerId : !projectTools().canAccessSharedTab(tabId, pid))) {
      return refused('This Git tab belongs to another session.')
    }
    const detached = toolWindows.forSender(event.sender)?.kind === 'git'
    if (detached && tab.wslDistro) return refused('Return this Git tab to the panel to send to a WSL session.')
    if (gitNotesRequests.has(tabId)) return refused('A Git diff request is already being sent to this session.')
    const repo = gitNotesRepo(pid, event.sender.id, rid)
    if (!repo) return refused('This repository is no longer available. Rescan repositories and try again.')
    gitNotesRequests.add(tabId)
    let revoke: (() => void) | undefined
    try {
      const about = { repoFolder: repo.folder, repoName: repo.name }
      const commit = oid === null ? undefined : { oid, subject: subject as string }
      const notes = commit ? await gitCommitNotes().prepare(pid, event.sender.id, rid, commit.oid) : gitDiffNotes()
      // Bringing earlier notes along reads Git, so the session can be another one by now.
      if (commit && (managedTabs.get(tabId)?.session !== session || !projectTools().hasGitNotesBridge(tabId) ||
        projectTools().gitNotesOwner(tabId, pid) !== ownerId)) return refused('The session changed. Check it and try again.')
      const prepared = notes.prepareReview({ sessionId: tabId, ownerId, profileId: pid, toolTabId,
        target: commit ? { kind: 'commit', ...commit, ...about } : { kind: 'uncommitted', ...about } })
      revoke = prepared.revoke
      const prompt = composeExplainAllPrompt({ reviewId: prepared.contextId, repoName: repo.name, folder: repo.folder, commit, wsl: Boolean(tab.wslDistro), tools: projectTools().codexNotesTools(tabId) })
      if (detached) {
        revoke = undefined
        return { result: 'paste', reason: 'detached', prompt }
      }
      const outcome = await submitGitNotesRequest(tabId, session, prompt,
        gitNotesReadiness(tabId, session, () => ownsActiveSession(event, tabId, pid)), () => prepared.pending() ? 'same' : 'different')
      if (outcome.result !== 'changed') revoke = undefined
      if (outcome.result === 'paste') return { ...outcome, prompt }
      if (!outcome.typed) return { result: outcome.result }
      keepUnsentInput(tabId, outcome.typed)
      return { result: outcome.result, typed: true }
    } finally {
      revoke?.()
      gitNotesRequests.delete(tabId)
    }
  })

  ipcMain.handle('desktop:git-notes-overview', async (event, profileId: unknown, repoId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    const at = gitNotesAt(pid, repoId)
    // Opening a commit is the moment when notes from before the commit come along.
    const notes = at.oid ? await gitCommitNotes().prepare(pid, event.sender.id, at.repoId, at.oid) : at.notes
    return notes.overview(pid, event.sender.id, at.repoId)
  })

  ipcMain.handle('desktop:git-notes-clear-summary', (event, profileId: unknown, repoId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    const at = gitNotesAt(pid, repoId)
    return at.notes.clearSummary(pid, event.sender.id, at.repoId)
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
      return !!tab && !!projectTools().gitNotesOwner(tabId, profileId)
        && ownsActiveSession(event, tabId, profileId)
    }
    if (initialTab?.status !== 'running' || !session || !eligible()) return refused('Open an active, docked session on this computer or in WSL to send a line question.')
    const recipient = initialTab.lastSessionId
    const cliName = sessionCliLabel(initialTab.cli ?? 'copilot')
    // Enter may explicitly target the CLI when the tab lacks a reply helper. Never fall back here from an inline Ask.
    const read = gitNotesReadiness(tabId, session, eligible, 'cli-only')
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
      if (!eligible() || !sameConversation(tabId, session, recipient) || !current || current.detached
        || current.ownerId !== panel.ownerId || gitNotesRepo(profileId, senderId, repoId)?.folder !== repo.folder) {
        return refused('The session or Git panel changed before the question could be sent.')
      }
      const outcome = await submitGitNotesRequest(tabId, session, prompt, read, () => 'same', !!initialTab.wslDistro && !initialTab.cli)
      if (outcome.result === 'paste') {
        if (outcome.reason === 'busy') return refused(`${cliName} is busy. Wait for it to finish and try again.`)
        if (outcome.reason === 'draft') return refused('The CLI prompt already contains text. Review it before trying again.')
        return refused(`Desktop could not verify an idle, empty ${cliName} prompt. Check the session and try again.`)
      }
      if (!outcome.typed) return { result: outcome.result }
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
      gitCommitNotes().reportDiffContext(event.sender.id, null, { profileId, toolTabId: target.toolTabId }, null)
      return
    }
    const { asked, oid } = gitDiffContextAt(event, report)
    gitCommitNotes().reportDiffContext(event.sender.id, asked, asked, oid)
  })

  ipcMain.handle('desktop:git-notes-get', async (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, wholeFile?: unknown, threadDiffHash?: unknown, displayedHash?: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid diff side')
    const at = gitNotesAt(pid, repoId), file = validGitFilePath(path)
    // The files of a large commit are only counted on request, so its overview may not have brought the earlier notes along.
    if (at.oid && threadDiffHash === undefined) await gitCommitNotes().prepare(pid, event.sender.id, at.repoId, at.oid, file)
    return at.notes.getFileNotes(pid, event.sender.id, at.repoId, file, staged, wholeFile === true,
      typeof threadDiffHash === 'string' && /^[0-9a-f]{64}$/.test(threadDiffHash) ? threadDiffHash : undefined,
      typeof displayedHash === 'string' ? displayedHash : undefined)
  })

  ipcMain.handle('desktop:git-notes-delete', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string') throw new Error('Invalid note request')
    const at = gitNotesAt(pid, repoId)
    return at.notes.deleteNoteFromUi(pid, event.sender.id, at.repoId, validGitFilePath(path), staged, noteId)
  })

  ipcMain.handle('desktop:git-notes-reattach', (event, report: unknown, request: unknown) =>
    gitDiffNotes().reattachFromUi(event.sender.id, validGitDiffContext(event, report), request))

  ipcMain.handle('desktop:git-notes-clear', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, selection?: GitNoteClearSelection) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid note request')
    return gitDiffNotes().clearFileNotesFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, selection)
  })

  ipcMain.handle('desktop:git-notes-conversations', (event, profileId: unknown) =>
    gitDiffNotes().listConversations(assertGitNotesSender(event, profileId)))

  ipcMain.handle('desktop:git-notes-clear-conversations', (event, profileId: unknown, repoFolder: unknown, path: unknown, staged: unknown, seen: GitNoteRef[]) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof repoFolder !== 'string' || typeof path !== 'string' || typeof staged !== 'boolean') throw new Error('Invalid note request')
    return gitDiffNotes().clearConversations(pid, repoFolder, path, staged, seen)
  })

  ipcMain.handle('desktop:git-notes-delete-question', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown, questionId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string' || typeof questionId !== 'string') throw new Error('Invalid question request')
    const at = gitNotesAt(pid, repoId)
    return at.notes.deleteQuestionFromUi(pid, event.sender.id, at.repoId, validGitFilePath(path), staged, noteId, questionId)
  })

  ipcMain.handle('desktop:git-notes-ask', async (event, request: unknown): Promise<GitNoteAskOutcome> => {
    const { asked, notes } = gitDiffContextAt(event, request)
    const { tabId, question, target, diffHash, staged, wholeFile, fix } = request as GitNoteAskRequest
    if (!isSessionTabId(tabId) || typeof staged !== 'boolean' || (fix !== undefined && typeof fix !== 'boolean') || typeof wholeFile !== 'boolean' ||
      typeof diffHash !== 'string' || !/^[0-9a-f]{64}$/.test(diffHash)) throw new Error('Invalid note question request')
    const { profileId, path } = asked
    const senderId = event.sender.id
    const refuse = (message: string): GitNoteAskOutcome => ({ result: 'refused', message })
    const tab = tabsState.tabs.find(t => t.id === tabId && t.workspaceProfileId === profileId)
    const cliName = sessionCliLabel(tab?.cli ?? 'copilot')
    const blocked = (reason: NotesRequestPasteReason) => refuse(reason === 'busy'
      ? `${cliName} is busy. Retry when it is idle.`
      : reason === 'draft' ? `The ${cliName} prompt already has text. Retry when it is empty.`
        : `Could not verify an empty ${cliName} prompt. Check the session and retry.`)
    const session = managedTabs.get(tabId)?.session
    if (!tab || !session?.acceptsInput) return refuse('Open or resume a session in this workspace first.')
    // A retry keeps what the first request asked for, and that session has not become read-only since.
    const readsOnly = fix ? fixBlocker(tab) : undefined
    if (readsOnly) return refuse(readsOnly)
    const recipientId = tab.lastSessionId
    const detached = toolWindows.forSender(event.sender)?.kind === 'git'
    const manual = target?.kind === 'note' && target.manual === true
    // Only the explicit Add to prompt action for existing AI notes can request manual insertion.
    if (manual ? tab.cli ? detached && tab.wslDistro : tab.wslDistro || !detached
      : detached || tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer || (tab.wslDistro && !tab.cli && !recipientId)) {
      return refuse('Use a docked Git panel with a session on this computer or in WSL to ask a question.')
    }
    projectTools().refreshConnections()
    const ownerId = projectTools().gitNotesOwner(tabId, profileId)
    if (!ownerId || !projectTools().hasGitNotesBridge(tabId)) return refuse('This session has no active Git notes bridge.')
    const sameTab = () => notes.tabShows(tabId, ownerId, senderId, asked, detached)
    const sameOwner = () => ownsActiveSession(event, tabId, profileId) && projectTools().gitNotesOwner(tabId, profileId) === ownerId
    if (!sameTab()) return refuse('This Git tab changed. Check the displayed diff and retry.')
    if (gitNotesRequests.has(tabId)) return refuse('A request is already being sent to this session.')
    gitNotesRequests.add(tabId)
    try {
      const read = gitNotesReadiness(tabId, session, sameOwner, 'inline')
      if (!manual) await promptRedrawn(session, read)
      const wslAsk = !manual && tab.wslDistro && !tab.cli ? wslNoteAskReadiness(tabId, session, read) : undefined
      if (wslAsk) {
        const refusal = await wslAsk.initial()
        if (refusal) return refuse(refusal)
        if (!sameTab()) {
          wslAsk.changed('gitTab')
          return refuse('This Git tab changed. Check the displayed diff and retry.')
        }
      } else if (!manual) {
        const reason = notesRequestBlocker(read())
        if (reason) return blocked(reason)
      }
      const created = await notes.createQuestionFromUi({ ...asked, tabId, target, question, diffHash, senderId, recipientId, ...(fix && { fix }),
        ...(tab.cli && (!recipientId || firstConversations.get(session) === recipientId) && { process: session }) })
      const { note, questionId, repoFolder } = created
      let keep = target.kind === 'retry'
      try {
        try { await created.revalidate() } catch (error) {
          wslAsk?.changed('revalidation')
          throw error
        }
        projectTools().refreshConnections()
        const change = !sameTab() ? 'gitTab'
          : !session.acceptsInput || !sameConversation(tabId, session, recipientId) ? 'session'
          : !projectTools().hasGitNotesBridge(tabId) ? 'bridge'
          : projectTools().gitNotesOwner(tabId, profileId) !== ownerId ? 'owner'
          : !created.pending() ? 'question' : null
        if (change) {
          wslAsk?.changed(change)
          return refuse('The session, question or diff changed. Check the selection and retry.')
        }
        const prompt = composeNoteQuestionPrompt({
          repoName: created.repoName, folder: repoFolder, path, staged, commit: notes.commitId, fix: created.fix, noteId: note.id, questionId,
          side: note.side, startLine: note.startLine, endLine: note.endLine, title: note.title, noteBody: note.body,
          excerpt: created.excerpt, sensitive: created.sensitive, withheldReason: created.withheldReason,
          question: created.question, wsl: !!tab.wslDistro, tools: projectTools().codexNotesTools(tabId),
          history: note.thread.filter(m => m.id !== questionId).map(m => ({ role: m.role, text: m.text })),
        })
        if (manual) {
          keep = true
          return { result: 'paste', questionId, prompt }
        }
        // writePromptPaste records the person's takeover via notePromptInput before waiting for Enter.
        // Once typed, this self-contained question can still be answered if the person browses to another file.
        const outcome = await submitGitNotesRequest(tabId, session, prompt, read,
          () => created.pending() ? 'same' : 'different', !!tab.wslDistro && !tab.cli, wslAsk)
        if (outcome.result === 'paste') return wslAsk?.refusal ? refuse(wslAsk.refusal) : blocked(outcome.reason)
        keep = true
        if (outcome.typed) keepUnsentInput(tabId, outcome.typed)
        if (outcome.result !== 'sent') {
          return { result: 'unconfirmed', questionId, ...(outcome.typed && { typed: true as const }) }
        }
        const keys = outcome.typed ? ' Your unsent keys are shown above the terminal.' : ''
        try {
          await notes.markQuestionSubmitted(profileId, repoFolder, path, staged, note.id, questionId)
          return { result: 'sent', questionId, ...(keys && { warning: 'Question sent.' + keys }) }
        } catch {
          return { result: 'sent', questionId, warning: 'Question sent, but the delivery status could not be saved. Do not resend it.' + keys }
        }
      } finally {
        try {
          if (!keep) await notes.deleteQuestionByFolder(profileId, repoFolder, path, staged, note.id, questionId)
        } finally { created.release() }
      }
    } finally { gitNotesRequests.delete(tabId) }
  })
}
