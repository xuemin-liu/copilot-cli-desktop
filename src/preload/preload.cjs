const { contextBridge, ipcRenderer, webUtils } = require('electron')

const listen = (channel, listener) => {
  const handler = (_event, ...args) => listener(...args)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

// MyTerminal preload's capture-phase File -> native path bridge. Paths cannot be supplied by renderer JavaScript.
const terminalDropPaths = []
window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('drop', event => {
    terminalDropPaths.length = 0
    if (!event.isTrusted) return
    for (const file of event.dataTransfer?.files || []) {
      try { const path = webUtils.getPathForFile(file); if (path) terminalDropPaths.push(path) } catch { /* Not a native file. */ }
    }
  }, true)
})

contextBridge.exposeInMainWorld('copilotDesktop', {
  createTask: (tabId,title,replace) => ipcRenderer.invoke('desktop:task-create',tabId,title,replace),
  taskAction: (id, action) => ipcRenderer.invoke('desktop:task-action', id, action),
  enrollFollowup: (taskId, url, reviewers, checks,completeOnMerge=false,options={}) => ipcRenderer.invoke('desktop:followup-enroll', taskId, url, reviewers, checks,completeOnMerge,options),
  confirmFollowupApproval: (id, shown) => ipcRenderer.invoke('desktop:followup-confirm-approval', id, shown),
  extendFollowup: (id) => ipcRenderer.invoke('desktop:followup-extend', id),
  dismissPrPost: (id) => ipcRenderer.invoke('desktop:pr-post-dismiss', id),
  startPrReview: (url, consent, profileId, tier) => ipcRenderer.invoke('desktop:pr-review-start', url, consent, profileId, tier),
  cancelTieredReview: (id) => ipcRenderer.invoke('desktop:tiered-review-cancel', id),
  readTestEvidence: (id, head) => ipcRenderer.invoke('desktop:pr-test-evidence', id, head),
  tempReviewerAction: (groupId, action, payload) => ipcRenderer.invoke('desktop:temp-reviewer-action', groupId, action, payload),
  saveFollowupDefault:(projectId,url,reviewers,checks,complete)=>ipcRenderer.invoke('desktop:followup-default-save',projectId,url,reviewers,checks,complete),
  removeFollowupDefault:projectId=>ipcRenderer.invoke('desktop:followup-default-remove',projectId),
  pauseFollowup: (id) => ipcRenderer.invoke('desktop:followup-pause', id),
  automationModels: (cli) => ipcRenderer.invoke('desktop:automation-models', cli),
  configureAutomation: (projectId, repository, template, actors, id, delivery, pullReview) => ipcRenderer.invoke('desktop:automation-configure', projectId, repository, template, actors, id, delivery, pullReview),
  setAutomationLimits: (id, revision, version, daily, concurrency, confirmed) => ipcRenderer.invoke('desktop:automation-limits', id, revision, version, daily, concurrency, confirmed),
  inspectIssueLaunch: id => ipcRenderer.invoke('desktop:inspect-issue-launch', id),
  retryIssueLaunch: (id, confirmation) => ipcRenderer.invoke('desktop:retry-issue-launch', id, confirmation),
  automationAction: (id, action, revision, version, confirmed) => ipcRenderer.invoke('desktop:automation-action', id, action, revision, version, confirmed),
  pauseAutomatic: (paused, projectId) => ipcRenderer.invoke('desktop:automation-pause', paused, projectId),
  deliveryAction: (id, action) => ipcRenderer.invoke('desktop:delivery-action', id, action),
  setKeepGoing: (tabId, enabled, options) => ipcRenderer.invoke('desktop:keep-going-set', tabId, enabled, options),
  keepGoingAction: (tabId, action) => ipcRenderer.invoke('desktop:keep-going-action', tabId, action),
  createProjectSchedule: input => ipcRenderer.invoke('desktop:project-schedule-create', input),
  projectScheduleAction: (id, action) => ipcRenderer.invoke('desktop:project-schedule-action', id, action),
  scheduleEdit: (tabId, id) => ipcRenderer.invoke('desktop:schedule-edit', tabId, id),
  createSchedule: (tabId, input) => ipcRenderer.invoke('desktop:schedule-create', tabId, input),
  deleteSchedule: (id) => ipcRenderer.invoke('desktop:schedule-delete', id),
  scheduleOccurrenceAction: (id, action, token) => ipcRenderer.invoke('desktop:schedule-occurrence', id, action, token),
  scheduleRecipient: (id) => ipcRenderer.invoke('desktop:schedule-recipient', id),
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  toolsState: (width) => ipcRenderer.invoke('desktop:tools-state', width),
  toolsAction: (profileId, action) => ipcRenderer.invoke('desktop:tools-action', profileId, action),
  toolTerminal: (profileId, request) => ipcRenderer.invoke('desktop:tool-terminal', profileId, request),
  onToolTerminalOutput: listener => { const handler = (_event, profileId, state) => listener(profileId, state); ipcRenderer.on('desktop:tool-terminal-output', handler); return () => ipcRenderer.removeListener('desktop:tool-terminal-output', handler) },
  onToolTunnelsChanged: listener => listen('desktop:tool-tunnels-changed', listener),
  toolTerminalHandoff: (profileId, tabId, frames) => ipcRenderer.invoke('desktop:tool-terminal-handoff', profileId, tabId, frames),
  toolTerminalHandoffRead: (profileId, tabId) => ipcRenderer.invoke('desktop:tool-terminal-handoff-read', profileId, tabId),
  myTerminal: (profileId, method, args) => ipcRenderer.invoke('desktop:myterminal', profileId, method, args),
  myTerminalDrop: async (profileId) => {
    const paths = terminalDropPaths.splice(0)
    if (paths.length) await ipcRenderer.invoke('desktop:myterminal-drop', profileId, paths)
    return paths
  },
  showBrowserInMain: (tabId) => ipcRenderer.invoke('desktop:browser-show-main', tabId),
  onToolsChanged: (listener) => { const handler = (_event, state) => listener(state); ipcRenderer.on('desktop:tools-changed', handler); return () => ipcRenderer.removeListener('desktop:tools-changed', handler) },
  toolWindowState: () => ipcRenderer.invoke('desktop:tool-window-state'),
  onToolWindowChanged: (listener) => { const handler = (_event, state) => listener(state); ipcRenderer.on('desktop:tool-window-changed', handler); return () => ipcRenderer.removeListener('desktop:tool-window-changed', handler) },
  onToolWindowNotice: (listener) => { const handler = (_event, message) => listener(message); ipcRenderer.on('desktop:tool-window-notice', handler); return () => ipcRenderer.removeListener('desktop:tool-window-notice', handler) },
  onToolWindowFlush: (listener) => { const handler = (_event, requestId) => listener(requestId); ipcRenderer.on('desktop:tool-window-flush', handler); return () => ipcRenderer.removeListener('desktop:tool-window-flush', handler) },
  toolWindowFlushed: (requestId) => ipcRenderer.invoke('desktop:tool-window-flushed', requestId),
  insertToolPrompt: request => ipcRenderer.invoke('desktop:tool-prompt-insert', request),
  onToolPromptRequest: listener => listen('desktop:tool-prompt-request', listener),
  acceptToolPrompt: (requestId, tabId) => ipcRenderer.invoke('desktop:tool-prompt-accept', requestId, tabId),
  gitDrafts: (profileId, tabId, drafts) => ipcRenderer.invoke('desktop:git-drafts', profileId, tabId, drafts),
  gitDraftsRead: (profileId, tabId) => ipcRenderer.invoke('desktop:git-drafts-read', profileId, tabId),
  browserOpen: (tabId) => ipcRenderer.invoke('desktop:browser-open', tabId),
  browserState: (tabId) => ipcRenderer.invoke('desktop:browser-state', tabId),
  browserNavigate: (tabId, url) => ipcRenderer.invoke('desktop:browser-navigate', tabId, url),
  browserAction: (tabId, action) => ipcRenderer.invoke('desktop:browser-action', tabId, action),
  browserPick: (tabId) => ipcRenderer.invoke('desktop:browser-pick', tabId),
  browserPickMany: (tabId) => ipcRenderer.invoke('desktop:browser-pick-many', tabId),
  onBrowserPicked: (listener) => {
    const handler = (_event, tabId, text) => listener(tabId, text)
    ipcRenderer.on('desktop:browser-picked', handler)
    return () => ipcRenderer.removeListener('desktop:browser-picked', handler)
  },
  browserDialog: (tabId, accept, pageId) => ipcRenderer.invoke('desktop:browser-dialog', tabId, accept, pageId),
  browserScreenshot: (tabId) => ipcRenderer.invoke('desktop:browser-screenshot', tabId),
  browserFind: (tabId, text, forward, next) => ipcRenderer.invoke('desktop:browser-find', tabId, text, forward, next),
  browserFindStop: (tabId) => ipcRenderer.invoke('desktop:browser-find-stop', tabId),
  onBrowserShortcut: (listener) => {
    const handler = (_event, tabId, name) => listener(tabId, name)
    ipcRenderer.on('desktop:browser-shortcut', handler)
    return () => ipcRenderer.removeListener('desktop:browser-shortcut', handler)
  },
  browserPickCancel: (tabId) => ipcRenderer.invoke('desktop:browser-pick-cancel', tabId),
  browserExport: (tabId, kind) => ipcRenderer.invoke('desktop:browser-export', tabId, kind),
  browserRecordStart: (tabId, options) => ipcRenderer.invoke('desktop:browser-record-start', tabId, options),
  browserRecordPause: (tabId, pause) => ipcRenderer.invoke('desktop:browser-record-pause', tabId, pause),
  browserRecordStop: (tabId) => ipcRenderer.invoke('desktop:browser-record-stop', tabId),
  browserRecordReview: (tabId, id, labels) => ipcRenderer.invoke('desktop:browser-record-review', tabId, id, labels),
  browserRecordRename: (tabId, id, name) => ipcRenderer.invoke('desktop:browser-record-rename', tabId, id, name),
  browserRecordPrompt: (tabId, id, target, labels) => ipcRenderer.invoke('desktop:browser-record-prompt', tabId, id, target, labels),
  browserRecordShare: (tabId, id, target, labels) => ipcRenderer.invoke('desktop:browser-record-share', tabId, id, target, labels),
  browserRecordSave: (tabId, id, labels) => ipcRenderer.invoke('desktop:browser-record-save', tabId, id, labels),
  browserRecordClose: (tabId, id, discard) => ipcRenderer.invoke('desktop:browser-record-close', tabId, id, discard),
  browserBounds: (tabId, bounds) => ipcRenderer.invoke('desktop:browser-bounds', tabId, bounds),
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
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:git-progress', handler)
    return () => ipcRenderer.removeListener('desktop:git-progress', handler)
  },
  gitStatus: (profileId, repoId) => ipcRenderer.invoke('desktop:git-status', profileId, repoId),
  gitDiff: (profileId, repoId, entryId, staged, wholeFile) => ipcRenderer.invoke('desktop:git-diff', profileId, repoId, entryId, staged, wholeFile),
  gitDiffContext: (report, clearTarget) => ipcRenderer.invoke('desktop:git-diff-context', report, clearTarget),
  gitNotesGet: (profileId, repoId, path, staged, wholeFile, threadDiffHash, displayedHash) => ipcRenderer.invoke('desktop:git-notes-get', profileId, repoId, path, staged, wholeFile, threadDiffHash, displayedHash),
  gitNotesDelete: (profileId, repoId, path, staged, noteId) => ipcRenderer.invoke('desktop:git-notes-delete', profileId, repoId, path, staged, noteId),
  gitNotesClear: (profileId, repoId, path, staged, selection) => ipcRenderer.invoke('desktop:git-notes-clear', profileId, repoId, path, staged, selection),
  gitNotesReattach: (report, request) => ipcRenderer.invoke('desktop:git-notes-reattach', report, request),
  gitNotesDeleteQuestion: (profileId, repoId, path, staged, noteId, questionId) => ipcRenderer.invoke('desktop:git-notes-delete-question', profileId, repoId, path, staged, noteId, questionId),
  gitNotesRequest: (report, tabId, refresh) => ipcRenderer.invoke('desktop:git-notes-request', report, tabId, refresh),
  gitLineAsk: (report, tabId, anchor, question) => ipcRenderer.invoke('desktop:git-line-ask', report, tabId, anchor, question),
  gitNotesAsk: request => ipcRenderer.invoke('desktop:git-notes-ask', request),
  onGitNotesChanged: (listener) => listen('desktop:git-notes-changed', listener),
  gitCommitDetails: (profileId, repoId, oid) => ipcRenderer.invoke('desktop:git-commit-details', profileId, repoId, oid),
  gitCommitDiff: (profileId, repoId, oid, path) => ipcRenderer.invoke('desktop:git-commit-diff', profileId, repoId, oid, path),
  gitLogPage: (profileId, repoId, revision, limit, skip, cursor) => ipcRenderer.invoke('desktop:git-log-page', profileId, repoId, revision, limit, skip, cursor),
  gitLog: (profileId, repoId, limit, skip) => ipcRenderer.invoke('desktop:git-log', profileId, repoId, limit, skip),
  gitTurns: (profileId, repoId) => ipcRenderer.invoke('desktop:git-turns', profileId, repoId),
  gitTurnFiles: (profileId, repoId, sessionId, turn) => ipcRenderer.invoke('desktop:git-turn-files', profileId, repoId, sessionId, turn),
  gitTurnDiff: (profileId, repoId, sessionId, turn, path) => ipcRenderer.invoke('desktop:git-turn-diff', profileId, repoId, sessionId, turn, path),
  onGitToggle: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('desktop:git-toggle', handler)
    return () => ipcRenderer.removeListener('desktop:git-toggle', handler)
  },
  onGitChanged: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:git-changed', handler)
    return () => ipcRenderer.removeListener('desktop:git-changed', handler)
  },
  wslDistributions: () => ipcRenderer.invoke('desktop:wsl-distributions'),
  wslToolPreferences: distro => ipcRenderer.invoke('desktop:wsl-tool-preferences', distro),
  saveWslToolPaths: (distro, directories) => ipcRenderer.invoke('desktop:wsl-save-tool-paths', distro, directories),
  inspectWslTools: distro => ipcRenderer.invoke('desktop:wsl-inspect-tools', distro),
  recheckWslCli: tabId => ipcRenderer.invoke('desktop:wsl-recheck-cli', tabId),
  browseWsl: (distro, path) => ipcRenderer.invoke('desktop:wsl-browse', distro, path),
  openWsl: (distro, path) => ipcRenderer.invoke('desktop:wsl-open', distro, path),
  selectWorkspace: () => ipcRenderer.invoke('desktop:select-workspace'),
  createGeneralWorkspace: (name) => ipcRenderer.invoke('desktop:create-general-workspace', name),
  activateProfile: (profileId) => ipcRenderer.invoke('desktop:activate-profile', profileId),
  removeProfile: (profileId) => ipcRenderer.invoke('desktop:remove-profile', profileId),
  createTab: (resumeMode, profileId, title, options) => ipcRenderer.invoke('desktop:create-tab', resumeMode ?? null, profileId, title ?? null, options ?? null),
  listSessionWorktrees: (profileId) => ipcRenderer.invoke('desktop:list-session-worktrees', profileId),
  listSessionClis: profileId => ipcRenderer.invoke('desktop:list-session-clis', profileId),
  createTabWithAttachments: (title, options) => ipcRenderer.invoke('desktop:create-tab-with-attachments', title ?? null, options ?? null),
  wslFiles: target => ipcRenderer.invoke('desktop:wsl-files', target),
  wslFileAction: (token, action) => ipcRenderer.invoke('desktop:wsl-file-action', token, action),
  newSessionFromWindow: () => ipcRenderer.invoke('desktop:new-session-from-window'),
  onNewSessionRequest: (listener) => {
    const handler = (_event, attachments) => listener(attachments === true)
    ipcRenderer.on('desktop:new-session-request', handler)
    return () => ipcRenderer.removeListener('desktop:new-session-request', handler)
  },
  onTabShortcutRequest: (listener) => {
    const handler = (_event, key) => { if (key === 'w' || key === 't') listener(key) }
    ipcRenderer.on('desktop:tab-shortcut-request', handler)
    return () => ipcRenderer.removeListener('desktop:tab-shortcut-request', handler)
  },
  onSettingsShortcutRequest: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('desktop:settings-shortcut-request', handler)
    return () => ipcRenderer.removeListener('desktop:settings-shortcut-request', handler)
  },
  listSessionHistory: () => ipcRenderer.invoke('desktop:list-session-history'),
  openSessionHistory: (sessionId) => ipcRenderer.invoke('desktop:open-session-history', sessionId),
  previewSessionTransfer: (id) => ipcRenderer.invoke('desktop:preview-session-transfer', id),
  previewAgentSwitch: (tabId) => ipcRenderer.invoke('desktop:preview-agent-switch', tabId),
  cancelAgentSwitch: (token) => ipcRenderer.invoke('desktop:cancel-agent-switch', token),
  switchSessionAgent: (token, cli, title) => ipcRenderer.invoke('desktop:switch-session-agent', token, cli, title),
  saveSessionTransfer: (data) => ipcRenderer.invoke('desktop:save-session-transfer', data),
  importSessionTransfer: () => ipcRenderer.invoke('desktop:import-session-transfer'),
  startSessionTransfer: (profileId, cli, data, target) => ipcRenderer.invoke('desktop:start-session-transfer', profileId, cli, data, target),
  pasteSessionTransfer: (tabId, data, promptConfirmed) => ipcRenderer.invoke('desktop:paste-session-transfer', tabId, data, promptConfirmed),
  unsentInput: (tabId) => ipcRenderer.invoke('desktop:unsent-input', tabId),
  dismissUnsentInput: (tabId, revision) => ipcRenderer.invoke('desktop:dismiss-unsent-input', tabId, revision),
  dismissSessionTransfer: (tabId) => ipcRenderer.invoke('desktop:dismiss-session-transfer', tabId),
  listDesktopSessions: (filter) => ipcRenderer.invoke('desktop:list-desktop-sessions', filter),
  editSessionCollection: (action) => ipcRenderer.invoke('desktop:edit-session-collection', action),
  continueWslSession: (filter) => ipcRenderer.invoke('desktop:continue-wsl-session', filter),
  openDesktopSession: (id, collectionId) => ipcRenderer.invoke('desktop:open-desktop-session', id, collectionId),
  saveSessionSummary: (id, summary) => ipcRenderer.invoke('desktop:save-session-summary', id, summary),
  reopenSession: () => ipcRenderer.invoke('desktop:reopen-session'),
  onReopenSessionRequest: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('desktop:reopen-session-request', handler)
    return () => ipcRenderer.removeListener('desktop:reopen-session-request', handler)
  },
  onSessionHistoryRequest: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('desktop:session-history-request', handler)
    return () => ipcRenderer.removeListener('desktop:session-history-request', handler)
  },
  onSidebarViewRequest: (listener) => {
    const handler = (_event, change) => listener(change)
    ipcRenderer.on('desktop:sidebar-view-request', handler)
    return () => ipcRenderer.removeListener('desktop:sidebar-view-request', handler)
  },
  reportSidebarView: (view) => ipcRenderer.invoke('desktop:sidebar-view-changed', view),
  fanOut: (profileId, label, count, wsl) => ipcRenderer.invoke('desktop:fan-out', profileId, label, count, wsl),
  stopWslFanOut: runId => ipcRenderer.invoke('desktop:stop-wsl-fan-out', runId),
  pasteWslFanOut: (runId, tabId, prompt) => ipcRenderer.invoke('desktop:paste-wsl-fan-out', runId, tabId, prompt),
  connectRemoteSession: (sessionId, workspace) => ipcRenderer.invoke('desktop:connect-remote-session', sessionId, workspace),
  activateTab: (tabId) => ipcRenderer.invoke('desktop:activate-tab', tabId),
  documentPeek: (tabId, action) => ipcRenderer.invoke('desktop:document-peek', tabId, action),
  setFocusedPeekTab: (tabId) => ipcRenderer.invoke('desktop:focused-peek-tab', tabId ?? null),
  onPeekReviewerRequest: (listener) => {
    const handler = (_event, payload) => {
      if (payload && typeof payload.tabId === 'string' && typeof payload.peekKey === 'string') {
        listener({ tabId: payload.tabId, peekKey: payload.peekKey })
      }
    }
    ipcRenderer.on('desktop:peek-reviewer-request', handler)
    return () => ipcRenderer.removeListener('desktop:peek-reviewer-request', handler)
  },
  onHidePeekRequest: (listener) => {
    const handler = () => listener()
    ipcRenderer.on('desktop:hide-peek-request', handler)
    return () => ipcRenderer.removeListener('desktop:hide-peek-request', handler)
  },
  onClearPeekFocusRequest: (listener) => {
    const handler = (_event, tabId) => listener(typeof tabId === 'string' ? tabId : null)
    ipcRenderer.on('desktop:clear-peek-focus-request', handler)
    return () => ipcRenderer.removeListener('desktop:clear-peek-focus-request', handler)
  },
  navigateSession: (direction) => ipcRenderer.invoke('desktop:navigate-session', direction),
  popOutTab: (tabId) => ipcRenderer.invoke('desktop:pop-out-tab', tabId),
  dockTab: (tabId) => ipcRenderer.invoke('desktop:dock-tab', tabId),
  setCodexTerminalAccess: (id, enabled) => ipcRenderer.invoke('desktop:codex-terminal-access', id, enabled),
  desktopControlSet: (tabId, enabled) => ipcRenderer.invoke('desktop:desktop-control-set', tabId, enabled),
  desktopControlResume: (tabId) => ipcRenderer.invoke('desktop:desktop-control-resume', tabId),
  desktopControlPause: (tabId) => ipcRenderer.invoke('desktop:desktop-control-pause', tabId),
  desktopControlPreview: (tabId, frame) => ipcRenderer.invoke('desktop:desktop-control-preview', tabId, frame),
  desktopControlRevoke: (tabId, key) => ipcRenderer.invoke('desktop:desktop-control-revoke', tabId, key),
  desktopControlFullScreen: (tabId, allowed) => ipcRenderer.invoke('desktop:desktop-control-full-screen', tabId, allowed),
  renameFromHistory: tabId => ipcRenderer.invoke('desktop:rename-from-history', tabId),
  renameTab: (tabId, title) => ipcRenderer.invoke('desktop:rename-tab', tabId, title),
  closeTab: (tabId, summaryToken) => ipcRenderer.invoke('desktop:close-tab', tabId, summaryToken),
  prepareCloseSummary: (tabId, requestId) => ipcRenderer.invoke('desktop:prepare-close-summary', tabId, requestId),
  cancelCloseSummary: (requestId) => ipcRenderer.invoke('desktop:cancel-close-summary', requestId),
  restartTab: (tabId) => ipcRenderer.invoke('desktop:restart-tab', tabId),
  useCliSettings: (tabId, keys) => ipcRenderer.invoke('desktop:use-cli-settings', tabId, keys),
  chooseTabFolder: (tabId) => ipcRenderer.invoke('desktop:choose-tab-folder', tabId),
  unloadTab: (tabId) => ipcRenderer.invoke('desktop:unload-tab', tabId),
  forkAntigravityTab: (tabId, sourceId, title) => ipcRenderer.invoke('desktop:fork-antigravity-tab', tabId, sourceId, title),
  forkSideChat: (tabId, sourceSessionId, title) => ipcRenderer.invoke('desktop:fork-side-chat', tabId, sourceSessionId, title),
  writeTab: (tabId, data, gitCursorContext) => ipcRenderer.invoke('desktop:write-tab', tabId, data, gitCursorContext),
  retryCodexVoice: (tabId, processId, sequence) => ipcRenderer.invoke('desktop:retry-codex-voice', tabId, processId, sequence),
  copyWslSkills: tabId => ipcRenderer.invoke('desktop:copy-wsl-skills', tabId),
  skillPacks: tabId => ipcRenderer.invoke('desktop:skill-packs', tabId),
  previewSkillPack: (tabId, key) => ipcRenderer.invoke('desktop:preview-skill-pack', tabId, key),
  changeSkillPack: (tabId, action, token, key) => ipcRenderer.invoke('desktop:change-skill-pack', tabId, action, token, key),
  insertSkill: (tabId, skill, promptConfirmed) => ipcRenderer.invoke('desktop:insert-skill', tabId, skill, promptConfirmed === true),
  gitResolve: (profileId, repoId, tabId, text) => ipcRenderer.invoke('desktop:git-resolve', profileId, repoId, tabId, text),
  meetingAction: (meetingId, action, tabId, role, target) => ipcRenderer.invoke('desktop:meeting-action', meetingId, action, tabId, role, target),
  hideStripItems: (request) => ipcRenderer.invoke('desktop:hide-strip-items', request),
  sessionChatAction: (tabId, action) => ipcRenderer.invoke('desktop:session-chat-action', tabId, action),
  meetingInvite: (meetingId, name, role, short) => ipcRenderer.invoke('desktop:meeting-invite', meetingId, name, role, short),
  meetingHostInvite: (folder, short) => ipcRenderer.invoke('desktop:meeting-host-invite', folder, short),
  resizeTab: (tabId, cols, rows) => ipcRenderer.invoke('desktop:resize-tab', tabId, cols, rows),
  getTabBacklog: (tabId) => ipcRenderer.invoke('desktop:get-tab-backlog', tabId),
  fanOutPaste: (tabId, prompt) => ipcRenderer.invoke('desktop:fan-out-paste', tabId, prompt),
  fanOutReadiness: (tabId) => ipcRenderer.invoke('desktop:fan-out-readiness', tabId),
  getTabSnapshot: (tabId) => ipcRenderer.invoke('desktop:get-tab-snapshot', tabId),
  openSettings: () => ipcRenderer.invoke('desktop:open-settings'),
  showSessionLog: (tabId) => ipcRenderer.invoke('desktop:show-session-log', tabId),
  setConversationOnly: (tabId, enabled) => ipcRenderer.invoke('desktop:set-conversation-only', tabId, enabled),
  readConversation: tabId => ipcRenderer.invoke('desktop:read-conversation', tabId),
  readClipboardText: () => ipcRenderer.invoke('desktop:read-clipboard-text'),
  copyText: (text) => ipcRenderer.invoke('desktop:copy-text', text),
  showTerminalContextMenu: (text) => ipcRenderer.invoke('desktop:show-terminal-context-menu', text),
  listTerminalPulls: (tabId, id, page, processId) => ipcRenderer.invoke('desktop:terminal-pr-list', tabId, id, page, processId),
  previewTerminalPull: (tabId, id, url, processId) => ipcRenderer.invoke('desktop:terminal-pr-preview', tabId, id, url, processId),
  cancelTerminalPullPreview: (tabId, id) => ipcRenderer.invoke('desktop:cancel-terminal-pr-preview', tabId, id),
  openExternalUrl: (url) => ipcRenderer.invoke('desktop:open-external-url', url),
  revealPath: (tabId, path) => ipcRenderer.invoke('desktop:reveal-path', tabId, path),
  openFile: (source, path, location) => ipcRenderer.invoke('desktop:open-file', source, path, location ?? null),
  listWorkspaceFolder: (profileId, tabId, path, refresh, root) => ipcRenderer.invoke('desktop:workspace-folder-list', profileId, tabId, path, refresh === true, root),
  openWorkspaceFolderFile: (profileId, tabId, path, root) => ipcRenderer.invoke('desktop:workspace-folder-open', profileId, tabId, path, root),
  fileQuote: (profileId, tabId, quote) => ipcRenderer.invoke('desktop:file-quote', profileId, tabId, quote),
  fileRead: (profileId, tabId, known, reload, poll) => ipcRenderer.invoke('desktop:file-read', profileId, tabId, known ?? null, reload === true, poll === true),
  fileOpenEmailAttachment: (profileId, tabId, digest, index) => ipcRenderer.invoke('desktop:file-open-email-attachment', profileId, tabId, digest, index),
  fileAsset: (profileId, tabId, href) => ipcRenderer.invoke('desktop:file-asset', profileId, tabId, href),
  viewerAsset: (kind, filename) => ipcRenderer.invoke('desktop:viewer-asset', kind, filename),
  fileWatch: (profileId, tabId, on) => ipcRenderer.invoke('desktop:file-watch', profileId, tabId, on),
  fileCommand: (profileId, tabId, command, revision) => ipcRenderer.invoke('desktop:file-command', profileId, tabId, command, revision),
  onFileChanged: (listener) => { const handler = (_event, tabId) => listener(tabId); ipcRenderer.on('desktop:file-changed', handler); return () => ipcRenderer.removeListener('desktop:file-changed', handler) },
  copyDiagnostics: () => ipcRenderer.invoke('desktop:copy-diagnostics'),
  retryResolution: () => ipcRenderer.invoke('desktop:retry-resolution'),
  installCopilot: () => ipcRenderer.invoke('desktop:install-copilot'),
  getCliQuotas: () => ipcRenderer.invoke('desktop:cli-quotas'),
  refreshCliQuotas: (cli, guid) => ipcRenderer.invoke('desktop:refresh-cli-quotas', cli ?? null, guid),
  onCliQuotasChanged: (listener) => {
    const handler = (_event, state) => listener(state)
    ipcRenderer.on('desktop:cli-quotas-changed', handler)
    return () => ipcRenderer.removeListener('desktop:cli-quotas-changed', handler)
  },
  onStateChanged: (listener) => {
    const handler = (_event, state) => listener(state)
    ipcRenderer.on('desktop:state-changed', handler)
    return () => ipcRenderer.removeListener('desktop:state-changed', handler)
  },
  onTabOutput: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:tab-output', handler)
    return () => ipcRenderer.removeListener('desktop:tab-output', handler)
  },
  onTabExit: (listener) => {
    const handler = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:tab-exit', handler)
    return () => ipcRenderer.removeListener('desktop:tab-exit', handler)
  },
})
