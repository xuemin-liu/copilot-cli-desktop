/**
 * window.copilotDesktop, the git-notes part. Its calls are answered in src/main/main-ipc-git-notes.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { SessionTaskSend } from '../main/session-task.js'
import type { DesktopBridgeParts } from './parts.js'

export interface GitNotesBridge {
  gitDiffContext(report: import('../main/git-diff-notes.js').GitDiffContextReport | null, clearTarget?: { profileId: string; toolTabId: string }): Promise<void>
  gitNotesGet(profileId: string, repoId: string, path: string, staged: boolean, wholeFile?: boolean, threadDiffHash?: string, displayedHash?: string): Promise<import('../main/git-diff-notes.js').GitDiffNotesFileView>
  gitNotesDelete(profileId: string, repoId: string, path: string, staged: boolean, noteId: string): Promise<boolean>
  gitNotesClear(profileId: string, repoId: string, path: string, staged: boolean, selection?: import('../main/git-diff-notes.js').GitNoteClearSelection): Promise<boolean>
  gitNotesConversations(profileId: string): Promise<import('../main/git-diff-notes.js').GitNoteConversations[]>
  gitNotesClearConversations(profileId: string, repoFolder: string, path: string, staged: boolean, seen: import('../main/git-diff-notes.js').GitNoteRef[]): Promise<void>
  gitNotesReattach(report: import('../main/git-diff-notes.js').GitDiffContextReport, request: import('../main/git-diff-notes.js').GitNoteReattachment): Promise<void>
  gitNotesDeleteQuestion(profileId: string, repoId: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<boolean>
  gitNotesRequest(report: import('../main/git-diff-notes.js').GitDiffContextReport, tabId: string, refresh?: import('../main/git-note-refresh.js').GitNoteRefreshRequest): Promise<import('../main/git-diff-notes.js').GitNotesRequestOutcome>
  /** Ask the session to explain everything uncommitted in one repository, file by file and as a whole. */
  /** A repository named as `repo-3@<commit>` means that commit, here and in the other calls about notes. Its subject is for the prompt. */
  gitNotesExplainAll(profileId: string, repoId: string, toolTabId: string, tabId: string, subject?: string): Promise<import('../main/git-diff-notes.js').GitNotesRequestOutcome>
  /** The summary, and which changes no current note explains. Reads every changed file. */
  gitNotesOverview(profileId: string, repoId: string): Promise<import('../main/git-notes-review.js').GitNotesOverview>
  gitNotesClearSummary(profileId: string, repoId: string): Promise<void>
  gitLineAsk(report: import('../main/git-diff-notes.js').GitDiffContextReport, tabId: string, anchor: import('../main/git-diff-notes.js').GitLineAnchor, question: string): Promise<import('../main/git-diff-notes.js').GitLineAskOutcome>
  gitNotesAsk(request: import('../main/git-diff-notes.js').GitNoteAskRequest): Promise<import('../main/git-diff-notes.js').GitNoteAskOutcome>
  onGitNotesChanged(listener: (payload: import('../main/git-diff-notes.js').GitDiffNotesChangedEvent) => void): () => void
  /** Give the session the task of resolving a pull in the repository, and claim the repository for it until it has finished.
   * Typed and sent when that is safe; otherwise `busy`, and the caller pastes it. */
  gitResolve(profileId: string, repoId: string, tabId: string, text: string): Promise<SessionTaskSend>
}

export const gitNotesBridge = ({ ipcRenderer, listen }: DesktopBridgeParts): GitNotesBridge => ({
  gitDiffContext: (report, clearTarget) => ipcRenderer.invoke('desktop:git-diff-context', report, clearTarget),
  gitNotesGet: (profileId, repoId, path, staged, wholeFile, threadDiffHash, displayedHash) => ipcRenderer.invoke('desktop:git-notes-get', profileId, repoId, path, staged, wholeFile, threadDiffHash, displayedHash),
  gitNotesDelete: (profileId, repoId, path, staged, noteId) => ipcRenderer.invoke('desktop:git-notes-delete', profileId, repoId, path, staged, noteId),
  gitNotesClear: (profileId, repoId, path, staged, selection) => ipcRenderer.invoke('desktop:git-notes-clear', profileId, repoId, path, staged, selection),
  gitNotesConversations: profileId => ipcRenderer.invoke('desktop:git-notes-conversations', profileId),
  gitNotesClearConversations: (profileId, repoFolder, path, staged, seen) => ipcRenderer.invoke('desktop:git-notes-clear-conversations', profileId, repoFolder, path, staged, seen),
  gitNotesReattach: (report, request) => ipcRenderer.invoke('desktop:git-notes-reattach', report, request),
  gitNotesDeleteQuestion: (profileId, repoId, path, staged, noteId, questionId) => ipcRenderer.invoke('desktop:git-notes-delete-question', profileId, repoId, path, staged, noteId, questionId),
  gitNotesRequest: (report, tabId, refresh) => ipcRenderer.invoke('desktop:git-notes-request', report, tabId, refresh),
  gitNotesExplainAll: (profileId, repoId, toolTabId, tabId, subject) => ipcRenderer.invoke('desktop:git-notes-explain-all', profileId, repoId, toolTabId, tabId, subject),
  gitNotesOverview: (profileId, repoId) => ipcRenderer.invoke('desktop:git-notes-overview', profileId, repoId),
  gitNotesClearSummary: (profileId, repoId) => ipcRenderer.invoke('desktop:git-notes-clear-summary', profileId, repoId),
  gitLineAsk: (report, tabId, anchor, question) => ipcRenderer.invoke('desktop:git-line-ask', report, tabId, anchor, question),
  gitNotesAsk: request => ipcRenderer.invoke('desktop:git-notes-ask', request),
  onGitNotesChanged: (listener) => listen('desktop:git-notes-changed', listener),
  gitResolve: (profileId, repoId, tabId, text) => ipcRenderer.invoke('desktop:git-resolve', profileId, repoId, tabId, text),
})
