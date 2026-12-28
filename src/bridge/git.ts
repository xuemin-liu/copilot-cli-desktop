/**
 * window.copilotDesktop, the git part. Its calls are answered in src/main/git-ipc.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  GitBranchView,
  GitCommitDetails,
  GitCommitHead,
  GitDiffView,
  GitHeadCommitView,
  GitLogEntry,
  GitLogPage,
  GitOperationResult,
  GitProgressEvent,
  GitProjectChange,
  GitProjectView,
  GitRepoStatusView,
  GitWorktreeView,
} from '../main/git-types.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface GitBridge {
  gitOpen(profileId: string, rescan?: boolean): Promise<GitProjectView>
  gitClose(profileId: string): Promise<void>
  gitRescan(profileId: string): Promise<GitProjectView>
  gitTrust(profileId: string, repoId: string, configHash: string): Promise<GitProjectView>
  gitStage(profileId: string, repoId: string, entryIds: string[], generation: number): Promise<GitOperationResult>
  gitUnstage(profileId: string, repoId: string, entryIds: string[], generation: number): Promise<GitOperationResult>
  gitCommit(profileId: string, repoId: string, message: string, generation: number, approvedHooksHash: string | null, expected?: GitCommitHead): Promise<GitOperationResult>
  gitCommitSelected(profileId: string, repoId: string, entryIds: readonly string[], message: string, generation: number, approvedHooksHash: string | null, expected: GitCommitHead): Promise<GitOperationResult>
  gitSync(profileId: string, repoId: string, operation: 'fetch' | 'pull' | 'push', remote: string | null, expected: { branch: string; headOid: string; upstream: string | null } | null): Promise<GitOperationResult>
  gitHeadCommit(profileId: string, repoId: string): Promise<GitHeadCommitView>
  gitAmend(profileId: string, repoId: string, message: string, generation: number, approvedHooksHash: string | null, expected: { branch: string | null; headOid: string }): Promise<GitOperationResult>
  gitDiscard(profileId: string, repoId: string, entryIds: string[], generation: number): Promise<GitOperationResult>
  gitBranches(profileId: string, repoId: string): Promise<GitBranchView[]>
  gitWorktrees(profileId: string, repoId: string, priorityPath?: string, request?: string): Promise<GitWorktreeView[]>
  gitWorktreeStorage(profileId: string, repoId: string, request: string, path: string, expected: { branch: string | null; headOid: string }): Promise<import('../main/git-types.js').WorktreeStorageReport>
  gitWorktreeStorageCancel(profileId: string, repoId: string, request: string): Promise<void>
  gitWorktreeStorageRecover(profileId: string, repoId: string, request: string, ids: string[]): Promise<import('../main/git-types.js').GitOperationResult>
  gitWorktreeRemove(profileId: string, repoId: string, path: string, expected: { branch: string | null; headOid: string }): Promise<GitOperationResult>
  gitBranch(profileId: string, repoId: string, action: 'create' | 'switch', name: string, expected: { branch: string | null; headOid: string }): Promise<GitOperationResult>
  gitCancel(profileId: string, repoId: string): Promise<void>
  onGitProgress(listener: (payload: { profileId: string; event: GitProgressEvent }) => void): () => void
  gitStatus(profileId: string, repoId: string): Promise<GitRepoStatusView>
  gitDiff(profileId: string, repoId: string, entryId: string, staged: boolean, wholeFile?: boolean): Promise<GitDiffView>
  gitCommitDetails(profileId: string, repoId: string, oid: string): Promise<GitCommitDetails>
  gitCommitDiff(profileId: string, repoId: string, oid: string, path: string): Promise<{ text: string; truncated: boolean }>
  gitLogPage(profileId: string, repoId: string, revision: string, limit: number, skip: number, cursor: string | null): Promise<GitLogPage>
  gitLog(profileId: string, repoId: string, limit: number, skip: number): Promise<GitLogEntry[]>
  gitTurns(profileId: string, repoId: string): Promise<import('../main/git-ipc.js').GitTurnsView>
  gitTurnFiles(profileId: string, repoId: string, sessionId: string, turn: number): Promise<import('../main/checkpoint-store.js').TurnFiles>
  gitTurnDiff(profileId: string, repoId: string, sessionId: string, turn: number, path: string): Promise<{ text: string; truncated: boolean; leftOut: boolean }>
  onGitToggle(listener: () => void): () => void
  onGitChanged(listener: (payload: GitProjectChange) => void): () => void
}

export const gitBridge = ({ ipcRenderer }: DesktopBridgeParts): GitBridge => ({
  gitOpen: (profileId, rescan) => ipcRenderer.invoke('desktop:git-open', profileId, rescan === true),
  gitClose: (profileId) => ipcRenderer.invoke('desktop:git-close', profileId),
  gitRescan: (profileId) => ipcRenderer.invoke('desktop:git-rescan', profileId),
  gitTrust: (profileId, repoId, configHash) => ipcRenderer.invoke('desktop:git-trust', profileId, repoId, configHash),
  gitStage: (profileId, repoId, entryIds, generation) => ipcRenderer.invoke('desktop:git-stage', profileId, repoId, entryIds, generation),
  gitUnstage: (profileId, repoId, entryIds, generation) => ipcRenderer.invoke('desktop:git-unstage', profileId, repoId, entryIds, generation),
  gitCommit: (profileId, repoId, message, generation, approvedHooksHash, expected) => ipcRenderer.invoke('desktop:git-commit', profileId, repoId, message, generation, approvedHooksHash ?? null, expected),
  gitCommitSelected: (profileId, repoId, entryIds, message, generation, approvedHooksHash, expected) => ipcRenderer.invoke('desktop:git-commit-selected', profileId, repoId, entryIds, message, generation, approvedHooksHash ?? null, expected),
  gitSync: (profileId, repoId, operation, remote, expected) => ipcRenderer.invoke('desktop:git-sync', profileId, repoId, operation, remote ?? null, expected ?? null),
  gitHeadCommit: (profileId, repoId) => ipcRenderer.invoke('desktop:git-head-commit', profileId, repoId),
  gitAmend: (profileId, repoId, message, generation, approvedHooksHash, expected) => ipcRenderer.invoke('desktop:git-amend', profileId, repoId, message, generation, approvedHooksHash ?? null, expected),
  gitDiscard: (profileId, repoId, entryIds, generation) => ipcRenderer.invoke('desktop:git-discard', profileId, repoId, entryIds, generation),
  gitBranches: (profileId, repoId) => ipcRenderer.invoke('desktop:git-branches', profileId, repoId),
  gitWorktrees: (profileId, repoId, priorityPath, request) => ipcRenderer.invoke('desktop:git-worktrees', profileId, repoId, priorityPath, request),
  gitWorktreeStorage: (profileId, repoId, request, path, expected) => ipcRenderer.invoke('desktop:git-worktree-storage', profileId, repoId, request, path, expected),
  gitWorktreeStorageCancel: (profileId, repoId, request) => ipcRenderer.invoke('desktop:git-worktree-storage-cancel', profileId, repoId, request),
  gitWorktreeStorageRecover: (profileId, repoId, request, ids) => ipcRenderer.invoke('desktop:git-worktree-storage-recover', profileId, repoId, request, ids),
  gitWorktreeRemove: (profileId, repoId, path, expected) => ipcRenderer.invoke('desktop:git-worktree-remove', profileId, repoId, path, expected),
  gitBranch: (profileId, repoId, action, name, expected) => ipcRenderer.invoke('desktop:git-branch', profileId, repoId, action, name, expected),
  gitCancel: (profileId, repoId) => ipcRenderer.invoke('desktop:git-cancel', profileId, repoId),
  onGitProgress: (listener) => {
    const handler: IpcListener = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:git-progress', handler)
    return () => ipcRenderer.removeListener('desktop:git-progress', handler)
  },
  gitStatus: (profileId, repoId) => ipcRenderer.invoke('desktop:git-status', profileId, repoId),
  gitDiff: (profileId, repoId, entryId, staged, wholeFile) => ipcRenderer.invoke('desktop:git-diff', profileId, repoId, entryId, staged, wholeFile),
  gitCommitDetails: (profileId, repoId, oid) => ipcRenderer.invoke('desktop:git-commit-details', profileId, repoId, oid),
  gitCommitDiff: (profileId, repoId, oid, path) => ipcRenderer.invoke('desktop:git-commit-diff', profileId, repoId, oid, path),
  gitLogPage: (profileId, repoId, revision, limit, skip, cursor) => ipcRenderer.invoke('desktop:git-log-page', profileId, repoId, revision, limit, skip, cursor),
  gitLog: (profileId, repoId, limit, skip) => ipcRenderer.invoke('desktop:git-log', profileId, repoId, limit, skip),
  gitTurns: (profileId, repoId) => ipcRenderer.invoke('desktop:git-turns', profileId, repoId),
  gitTurnFiles: (profileId, repoId, sessionId, turn) => ipcRenderer.invoke('desktop:git-turn-files', profileId, repoId, sessionId, turn),
  gitTurnDiff: (profileId, repoId, sessionId, turn, path) => ipcRenderer.invoke('desktop:git-turn-diff', profileId, repoId, sessionId, turn, path),
  onGitToggle: (listener) => {
    const handler: IpcListener = () => listener()
    ipcRenderer.on('desktop:git-toggle', handler)
    return () => ipcRenderer.removeListener('desktop:git-toggle', handler)
  },
  onGitChanged: (listener) => {
    const handler: IpcListener = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:git-changed', handler)
    return () => ipcRenderer.removeListener('desktop:git-changed', handler)
  },
})
