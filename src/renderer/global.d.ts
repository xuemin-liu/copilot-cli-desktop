import type { SkillPackList, SkillPackPreview } from '../main/skill-pack-format.js'
import type { DefaultsEdit, WorkspaceChanges, WorkspaceDefaults } from '../main/workspace-defaults.js'
import type { SessionTransfer, TransferDestination } from '../main/session-transfer-format.js'
import type { AgentSwitchPreview, AgentSwitchResult } from '../main/session-agent-switch.js'
import type { DesktopState, RevealPathResult, FanOutResult, SessionHistoryEntry, SessionWorktreeInfo, SidebarView } from '../main/types.js'
import type { BrowserBounds, BrowserCaptureSetting, BrowserDebugState, BrowserViewMode } from '../main/browser-debug-types.js'
import type { PermissionPreset } from '../main/permission-presets.js'
import type { ResumeMode } from '../main/resume-args.js'
import type { NewSessionOptions } from '../main/session-name.js'
import type { ReviewerEntry } from '../main/reviewer-settings.js'
import type { ReviewerUsage } from '../main/reviewer-slots.js'
import type { ReviewTier, TieredReviewSettings } from '../main/tiered-review-settings.js'
import type { WslDirectory, WslDistribution } from '../main/wsl-location.js'
import type { WslToolInfo, WslToolPreferences } from '../main/wsl-tools.js'
import type { SessionCli, SessionCliChoice } from '../main/session-cli.js'
import type { DesktopSessionQuery, DesktopSessionsPage } from '../main/desktop-session-catalog.js'
import type { PrWorkflowSkillName, SkillInsertDecision } from '../main/bundled-skills.js'
import type { CliModelOption } from '../main/cli-model-catalog.js'
import type { CredentialName } from '../main/secure-credentials.js'
import type { AccessStatus } from '../main/access-status.js'
import type { CopilotProviderConfig } from '../main/provider-config.js'
import type { SessionLaunchConfig } from '../main/session-launch.js'
import type { OtherCliConfig } from '../main/agent-cli-settings.js'
import type { CopilotCapabilities } from '../main/copilot-command.js'
import type { CopilotMaintenanceState } from '../main/copilot-maintenance.js'
import type { CopilotResourceAction, CopilotResourceKind, CopilotResourcesState } from '../main/copilot-resources.js'
import type { DesktopPreferences } from '../main/desktop-config.js'
import type { CopilotAutoUpdateState, CopilotUpdateChannel } from '../main/copilot-auto-update.js'
import type { CodexUpdateState } from '../main/codex-npm-update.js'
import type { SessionTaskSend } from '../main/session-task.js'
import type { SessionNavigationDirection } from '../main/session-navigation.js'
import type { GitBranchView, GitCommitDetails, GitCommitHead, GitDiffView, GitHeadCommitView, GitLogEntry, GitLogPage, GitOperationResult, GitProjectChange, GitProgressEvent, GitProjectView, GitRepoStatusView, GitWorktreeView } from '../main/git-types.js'
import type { MigrationChoices, MigrationInventory, MigrationPreview, MigrationProgress, MigrationResult, MigrationSelection, MigrationStatus, OpenMigrationArchive, WslRepair } from '../main/migration-types.js'

export interface TabOutputPayload {
  sequence: number
  tabId: string
  data: string
}

export interface TabExitPayload {
  tabId: string
  exit: { exitCode: number; signal: number | undefined; expected: boolean }
}

export interface CopilotDesktopBridge {
  toolsState(initialWidth?: number): Promise<import('../main/tool-tabs.js').ToolsState>
  toolsAction(profileId: string, action: import('../main/tool-tabs.js').ToolsAction): Promise<import('../main/tool-tabs.js').ToolsState>
  onToolTerminalOutput(listener: (profileId: string, state: import('../main/tool-terminal.js').TerminalSnapshot) => void): () => void
  onToolTunnelsChanged(listener: (profileId: string, channelId: string) => void): () => void
  toolTerminalHandoff(profileId: string, tabId: string, frames: import('../main/tool-terminal.js').TerminalViewHandoff[]): Promise<void>
  toolTerminalHandoffRead(profileId: string, tabId: string): Promise<import('../main/tool-terminal.js').TerminalViewHandoff[]>
  toolTerminal(profileId: string, request: Record<string, unknown>): Promise<unknown>
  myTerminal(profileId: string, method: string, args: unknown[]): Promise<unknown>
  myTerminalDrop(profileId: string): Promise<string[]>
  onToolsChanged(listener: (state: import('../main/tool-tabs.js').ToolsState) => void): () => void
  /** In a window that shows one tool tab: that tab and what its panel needs; null in any other window. */
  toolWindowState(): Promise<import('./tool-window-state.js').ToolWindowState | null>
  insertToolPrompt(request: import('./tool-window-state.js').ToolPromptInsert): Promise<import('./tool-window-state.js').ToolPromptResult>
  onToolPromptRequest(listener: (requestId: string, tabId: string) => void): () => void
  acceptToolPrompt(requestId: string, tabId: string): Promise<boolean>
  onToolWindowChanged(listener: (state: import('./tool-window-state.js').ToolWindowState) => void): () => void
  onToolWindowNotice(listener: (message: string) => void): () => void
  /** Main asks a Git tab's window for its drafts before the window closes; answer with toolWindowFlushed. */
  onToolWindowFlush(listener: (requestId: string) => void): () => void
  toolWindowFlushed(requestId: string): Promise<void>
  /** Keep a Git tab's commit message drafts (by repository) in main, so a move between windows keeps them. */
  gitDrafts(profileId: string, tabId: string, drafts: import('../main/tool-tabs.js').GitHandoff): Promise<void>
  gitDraftsRead(profileId: string, tabId: string): Promise<import('../main/tool-tabs.js').GitHandoff | null>
  showBrowserInMain(tabId: string): Promise<void>
  browserOpen(tabId: string): Promise<BrowserDebugState>
  browserState(tabId: string): Promise<BrowserDebugState>
  browserNavigate(tabId: string, url: string): Promise<BrowserDebugState>
  browserAction(tabId: string, action: 'new-page' | 'back' | 'forward' | 'reload' | 'hard-reload' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'clear' | 'clear-console' | 'clear-network' | 'devtools' | `testing:${'on' | 'off'}` | `view:${BrowserViewMode}` | `${BrowserCaptureSetting}:${'on' | 'off'}` | `select-page:${number}` | `close-page:${number}` | 'forget-permissions' | `forget-permission:${number}` | `certificate-${'proceed' | 'back'}:${number}`): Promise<BrowserDebugState>
  browserPick(tabId: string): Promise<string | null>
  browserPickCancel(tabId: string): Promise<void>
  browserPickMany(tabId: string): Promise<void>
  onBrowserPicked(listener: (tabId: string, text: string) => void): () => void
  browserScreenshot(tabId: string): Promise<{ redacted: boolean }>
  browserDialog(tabId: string, accept: boolean, pageId: number): Promise<BrowserDebugState>
  browserFind(tabId: string, text: string, forward: boolean, next: boolean): Promise<BrowserDebugState>
  browserFindStop(tabId: string): Promise<BrowserDebugState>
  onBrowserShortcut(listener: (tabId: string, name: 'find' | 'find-close') => void): () => void
  browserExport(tabId: string, kind: 'console' | 'network'): Promise<void>
  browserRecordStart(tabId: string, options: { includeText: boolean; labels: boolean }): Promise<import('../main/browser-recording.js').RecordingSummary>
  browserRecordPause(tabId: string, pause: boolean): Promise<void>
  browserRecordStop(tabId: string): Promise<import('../main/browser-recording.js').RecordingSummary>
  browserRecordReview(tabId: string, id: string, labels: boolean): Promise<{ recording: import('../main/browser-recording.js').RecordingExport; lines: string[] }>
  browserRecordRename(tabId: string, id: string, name: string): Promise<void>
  browserRecordPrompt(tabId: string, id: string, target: string, labels: boolean): Promise<string>
  browserRecordShare(tabId: string, id: string, target: string, labels: boolean): Promise<void>
  browserRecordSave(tabId: string, id: string, labels: boolean): Promise<boolean>
  browserRecordClose(tabId: string, id: string, discard: boolean): Promise<void>
  browserBounds(tabId: string, bounds: BrowserBounds | null): Promise<void>
  gitOpen(profileId: string, rescan?: boolean): Promise<GitProjectView>
  gitClose(profileId: string): Promise<void>
  gitRescan(profileId: string): Promise<GitProjectView>
  gitTrust(profileId: string, repoId: string, configHash: string): Promise<GitProjectView>
  gitStatus(profileId: string, repoId: string): Promise<GitRepoStatusView>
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
  gitDiff(profileId: string, repoId: string, entryId: string, staged: boolean, wholeFile?: boolean): Promise<GitDiffView>
  gitDiffContext(report: import('../main/git-diff-notes.js').GitDiffContextReport | null, clearTarget?: { profileId: string; toolTabId: string }): Promise<void>
  gitNotesGet(profileId: string, repoId: string, path: string, staged: boolean, wholeFile?: boolean, threadDiffHash?: string, displayedHash?: string): Promise<import('../main/git-diff-notes.js').GitDiffNotesFileView>
  gitNotesDelete(profileId: string, repoId: string, path: string, staged: boolean, noteId: string): Promise<boolean>
  gitNotesClear(profileId: string, repoId: string, path: string, staged: boolean, selection?: import('../main/git-diff-notes.js').GitNoteClearSelection): Promise<boolean>
  gitNotesReattach(report: import('../main/git-diff-notes.js').GitDiffContextReport, request: import('../main/git-diff-notes.js').GitNoteReattachment): Promise<void>
  gitNotesDeleteQuestion(profileId: string, repoId: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<boolean>
  gitNotesRequest(report: import('../main/git-diff-notes.js').GitDiffContextReport, tabId: string, refresh?: import('../main/git-note-refresh.js').GitNoteRefreshRequest): Promise<import('../main/git-diff-notes.js').GitNotesRequestOutcome>
  gitLineAsk(report: import('../main/git-diff-notes.js').GitDiffContextReport, tabId: string, anchor: import('../main/git-diff-notes.js').GitLineAnchor, question: string): Promise<import('../main/git-diff-notes.js').GitLineAskOutcome>
  gitNotesAsk(request: import('../main/git-diff-notes.js').GitNoteAskRequest): Promise<import('../main/git-diff-notes.js').GitNoteAskOutcome>
  onGitNotesChanged(listener: (payload: import('../main/git-diff-notes.js').GitDiffNotesChangedEvent) => void): () => void
  gitCommitDetails(profileId: string, repoId: string, oid: string): Promise<GitCommitDetails>
  gitCommitDiff(profileId: string, repoId: string, oid: string, path: string): Promise<{ text: string; truncated: boolean }>
  gitLogPage(profileId: string, repoId: string, revision: string, limit: number, skip: number, cursor: string | null): Promise<GitLogPage>
  gitLog(profileId: string, repoId: string, limit: number, skip: number): Promise<GitLogEntry[]>
  gitTurns(profileId: string, repoId: string): Promise<import('../main/git-ipc.js').GitTurnsView>
  gitTurnFiles(profileId: string, repoId: string, sessionId: string, turn: number): Promise<import('../main/checkpoint-store.js').TurnFiles>
  gitTurnDiff(profileId: string, repoId: string, sessionId: string, turn: number, path: string): Promise<{ text: string; truncated: boolean; leftOut: boolean }>
  onGitToggle(listener: () => void): () => void
  onGitChanged(listener: (payload: GitProjectChange) => void): () => void
  getState(): Promise<DesktopState>
  wslDistributions(): Promise<WslDistribution[]>
  wslToolPreferences(distro: WslDistribution): Promise<WslToolPreferences>
  saveWslToolPaths(distro: WslDistribution, directories: string[]): Promise<WslToolPreferences>
  inspectWslTools(distro: WslDistribution): Promise<WslToolInfo[]>
  recheckWslCli(tabId: string): Promise<void>
  browseWsl(distro: WslDistribution, path: string | null): Promise<WslDirectory>
  openWsl(distro: WslDistribution, path: string): Promise<DesktopState>
  selectWorkspace(): Promise<DesktopState>
  createGeneralWorkspace(name: string): Promise<DesktopState>
  activateProfile(profileId: string): Promise<DesktopState>
  removeProfile(profileId: string): Promise<DesktopState>
  /** `title` names the session; empty or absent uses the project's name. */
  createTab(resumeMode?: ResumeMode | null, profileId?: string, title?: string | null, options?: NewSessionOptions | null): Promise<DesktopState>
  forkAntigravityTab(tabId: string, sourceId: string, title: string): Promise<DesktopState>
  forkSideChat(tabId: string, sourceSessionId: string, title: string): Promise<DesktopState>
  createTabWithAttachments(title?: string | null, options?: NewSessionOptions | null): Promise<DesktopState>
  wslFiles(target: import('../main/wsl-attachments.js').FileTarget): Promise<import('../main/wsl-attachments.js').FilePicker>
  wslFileAction(token: string, action: import('../main/wsl-attachments.js').FileAction): Promise<unknown>
  /** The project's existing linked worktrees a new session can start in, read from the filesystem. */
  listSessionWorktrees(profileId: string): Promise<SessionWorktreeInfo[]>
  /** The CLIs a new session tab can run, and whether each was found on this computer. */
  listSessionClis(profileId?: string): Promise<SessionCliChoice[]>
  newSessionFromWindow(): Promise<void>
  /** The menu or tray asked for a new session; the renderer names it in its dialog first. */
  onNewSessionRequest(listener: (attachments: boolean) => void): () => void
  /** Ctrl/Cmd+W or Ctrl/Cmd+T arrived as a menu accelerator; the page decides what has focus. */
  onTabShortcutRequest(listener: (key: 'w' | 't') => void): () => void
  /** Ctrl/Cmd+, arrived as a menu accelerator in the main window; the page opens Settings unless a dialog is open. */
  onSettingsShortcutRequest(listener: () => void): () => void
  listSessionHistory(): Promise<SessionHistoryEntry[]>
  openSessionHistory(sessionId: string): Promise<DesktopState>
  previewSessionTransfer(id: string): Promise<SessionTransfer>
  previewAgentSwitch(tabId: string): Promise<AgentSwitchPreview>
  cancelAgentSwitch(token: string): Promise<void>
  switchSessionAgent(token: string, cli: SessionCli, title: string): Promise<AgentSwitchResult>
  saveSessionTransfer(data: SessionTransfer): Promise<boolean>
  importSessionTransfer(): Promise<SessionTransfer | null>
  startSessionTransfer(profileId: string, cli: SessionCli, data: SessionTransfer, target: TransferDestination): Promise<string>
  pasteSessionTransfer(tabId: string, data: SessionTransfer, promptConfirmed: boolean): Promise<void>
  dismissSessionTransfer(tabId: string): Promise<void>
  /** Typed text that was held back and not passed on to this session. */
  unsentInput(tabId: string): Promise<string>
  /** Forgets it, unless more was added after `revision`. */
  dismissUnsentInput(tabId: string, revision: number): Promise<void>
  listDesktopSessions(filter: DesktopSessionQuery): Promise<DesktopSessionsPage>
  editSessionCollection(action: import('../main/session-collections.js').CollectionAction): Promise<void>
  continueWslSession(filter: DesktopSessionQuery): Promise<DesktopState>
  openDesktopSession(id: string, collectionId?: string | null): Promise<DesktopState>
  saveSessionSummary(id: string, summary: string): Promise<void>
  reopenSession(): Promise<void>
  onReopenSessionRequest(listener: () => void): () => void
  onSessionHistoryRequest(listener: () => void): () => void
  /** The View menu picked a sidebar grouping or order. */
  onSidebarViewRequest(listener: (change: Partial<SidebarView>) => void): () => void
  /** Tells the main process the sidebar's current view so the View menu shows it checked. */
  reportSidebarView(view: SidebarView): Promise<void>
  fanOut(profileId: string, label: string, count: number, wsl?: import('../main/types.js').WslFanOutRequest): Promise<FanOutResult>
  stopWslFanOut(runId: string): Promise<void>
  pasteWslFanOut(runId: string, tabId: string, prompt: string): Promise<import('../main/types.js').WslFanOutPaste>
  connectRemoteSession(sessionId: string, workspace: string): Promise<DesktopState>
  activateTab(tabId: string): Promise<DesktopState>
  documentPeek(tabId: string, action: 'show' | 'hide' | 'focus' | 'blur'): Promise<void>
  setFocusedPeekTab(tabId: string | null): Promise<void>
  onPeekReviewerRequest(listener: (payload: { tabId: string; peekKey: string }) => void): () => void
  onHidePeekRequest(listener: () => void): () => void
  onClearPeekFocusRequest(listener: (tabId: string | null) => void): () => void
  navigateSession(direction: SessionNavigationDirection): Promise<DesktopState>
  popOutTab(tabId: string): Promise<DesktopState>
  dockTab(tabId: string): Promise<DesktopState>
  setCodexTerminalAccess(id: string, enabled: boolean): Promise<void>
  /** Turn desktop control on or off for a session; only the person can, from this window. */
  desktopControlSet(tabId: string, enabled: boolean): Promise<DesktopState>
  desktopControlResume(tabId: string): Promise<DesktopState>
  desktopControlPause(tabId: string): Promise<DesktopState>
  desktopControlPreview(tabId: string, frame: string): Promise<string | null>
  desktopControlRevoke(tabId: string, appKey: string): Promise<DesktopState>
  desktopControlFullScreen(tabId: string, allowed: boolean): Promise<DesktopState>
  /** From a session's browser window: paste into that session's prompt box in the window that shows its terminal. */
  /** Answer whether a terminal pane in this window took the insert. */
  renameFromHistory(tabId: string): Promise<string | null>
  renameTab(tabId: string, title: string): Promise<DesktopState>
  closeTab(tabId: string, summaryToken?: string): Promise<DesktopState>
  prepareCloseSummary(tabId: string, requestId: string): Promise<import('../main/session-close-summary.js').CloseSummaryPreview | null>
  cancelCloseSummary(requestId: string): Promise<void>
  restartTab(tabId: string): Promise<DesktopState>
  useCliSettings(tabId: string, keys: string[]): Promise<DesktopState>
  /** For a tab whose folder is missing: pick a replacement folder, confirm what it changes, and start the tab there. */
  chooseTabFolder(tabId: string): Promise<DesktopState>
  unloadTab(tabId: string): Promise<DesktopState>
  writeTab(tabId: string, data: string, gitCursorContext?: string): Promise<{ gitCursorContextAttached: boolean; voiceArmed?: boolean }>
  retryCodexVoice(tabId: string, processId: number, sequence: number): Promise<boolean>
  /** Put a bundled skill's invocation in the session's prompt box, never submitting it; or say why not. */
  /** `promptConfirmed`: the person saw the CLI's prompt showing, so a refusal that is `overridable` is set aside. */
  copyWslSkills(tabId: string): Promise<string | null>
  skillPacks(tabId: string): Promise<SkillPackList & { key: string }>
  previewSkillPack(tabId: string, key: string): Promise<SkillPackPreview | null>
  changeSkillPack(tabId: string, action: 'install' | 'remove' | 'forget', token: string, key: string): Promise<boolean>
  insertSkill(tabId: string, skill: PrWorkflowSkillName, promptConfirmed?: boolean): Promise<SkillInsertDecision>
  /** Give the session the task of resolving a pull in the repository, and claim the repository for it until it has finished.
   * Typed and sent when that is safe; otherwise `busy`, and the caller pastes it. */
  gitResolve(profileId: string, repoId: string, tabId: string, text: string): Promise<SessionTaskSend>
  /** The person's controls for a review meeting between sessions. `join` adds the session `tabId` to it, reviewing as `role`;
   * `remove` takes out the outside agent whose seat id is `tabId`, joined or only invited. */
  createTask(tabId:string,title:string,replace:boolean):Promise<void>
  taskAction(id: string, action: import('../main/workflow-types.js').TaskAction): Promise<void>
  enrollFollowup(taskId:string,url:string,reviewers:string[],failedChecks:boolean,completeOnMerge?:boolean,options?:{role?:'author'|'follow-up';includeExisting?:boolean}):Promise<void>
  confirmFollowupApproval(id:string,shown:import('../main/pr-loop-rules.js').ApprovalEvidence):Promise<void>
  extendFollowup(id:string):Promise<void>
  dismissPrPost(id:string):Promise<void>
  startPrReview(url: string, consent: boolean, profileId?: string, tier?: ReviewTier): Promise<void>
  cancelTieredReview(id: string): Promise<void>
  saveFollowupDefault(projectId:string,url:string,reviewers:string[],checks:boolean,completeOnMerge:boolean):Promise<void>
  removeFollowupDefault(projectId:string):Promise<void>
  pauseFollowup(id:string):Promise<void>
  readTestEvidence(id: string, head: string): Promise<import('../main/pr-test-evidence.js').TestEvidence | null>
  tempReviewerAction(
    groupId: string,
    action: 'stop' | 'retry' | 'dismiss' | 'dismiss-ended',
    payload?: string,
  ): Promise<DesktopState>
  automationModels(cli: SessionCli): Promise<CliModelOption[]>
  configureAutomation(projectId:string,repository:string,template:import('../main/workflow-automation-source.js').AutomationTemplate,actors:string[],id?:string,delivery?:import('../main/automation-delivery.js').IssueDelivery,pullReview?:import('../main/automation-delivery.js').PullReview):Promise<void>
  setAutomationLimits(id:string,revision:string,version:string,daily:number|null,concurrency:number,confirmed:boolean):Promise<void>
  inspectIssueLaunch(id:string):Promise<import('../main/issue-launch-inspection.js').IssueInspection>
  retryIssueLaunch(id:string,confirmation:string):Promise<void>
  automationAction(id:string,action:'off'|'preview'|'automatic'|'start'|'delete',revision?:string,version?:string,confirmed?:boolean):Promise<void>
  pauseAutomatic(paused:boolean,projectId?:string):Promise<void>
  deliveryAction(id: string, action: 'retry' | 'discard'): Promise<void | 'checking-history'>
  /** Keep going for one Copilot tab (docs/keep-going.md). */
  setKeepGoing(tabId: string, enabled: boolean, options?: { recipient?: string | null | undefined; delaySeconds?: number; budget?: number; message?: string; confirmation?: string }): Promise<void>
  keepGoingAction(tabId: string, action: 'more' | 'dismiss'): Promise<void>
  createProjectSchedule(input: import('../main/project-schedules.js').ProjectScheduleInput): Promise<void>
  projectScheduleAction(id: string, action: import('../main/project-schedules.js').ScheduleAction): Promise<void>
  /** Scheduled prompts (docs/scheduled-prompts.md). `at`: epoch ms of the one shot or the first repeat. */
  scheduleEdit(tabId: string, id: string): Promise<import('../main/workflow-schedules.js').ScheduleEdit>
  createSchedule(tabId: string, input: { recipient?: string | null | undefined; editId?: string; revision?: string; text: string; kind: 'once' | 'every'; at: number; everyMinutes?: number; end?: import('../main/workflow-schedules.js').ScheduleEnd }): Promise<void>
  deleteSchedule(id: string): Promise<void>
  /** `send-now-here`: the person confirmed sending it, and the later repeats, to the session they saw (`token`). */
  scheduleOccurrenceAction(id: string, action: 'send-now' | 'send-now-here' | 'discard', token?: string): Promise<void>
  /** How the session of a held prompt changed since it was scheduled (folder, CLI, permissions), with the token that
   * confirms exactly that recipient; null when it did not change. */
  scheduleRecipient(id: string): Promise<{ change: string; token: string; unconfirmed?: boolean } | null>
  meetingAction(meetingId: string, action: 'stop' | 'resume' | 'join' | 'invite-wsl' | 'remove' | 'transcript' | 'use-answer', tabId?: string, role?: string, target?: string): Promise<void>
  /** Remove finished items from the meeting strip: a closed meeting with all its runs, or finished runs. Display only. */
  hideStripItems(request: { meetings: string[]; groups: string[] }): Promise<void>
  sessionChatAction(tabId: string, action: import('../main/session-chat-types.js').SessionChatAction): Promise<void>
  /** Invite an outside agent to review: returns the invitation to paste into it, also put on the clipboard. `short`: the
   * agent has the meeting tools, so the invitation names only them (refused when the tools are not served). */
  meetingInvite(meetingId: string, name: string, role?: string, short?: boolean): Promise<string>
  /** Let an outside agent host a meeting: returns the host invitation, also put on the clipboard. `folder`: its project, or null. */
  meetingHostInvite(folder: string | null, short?: boolean): Promise<string>
  resizeTab(tabId: string, cols: number, rows: number): Promise<void>
  getTabBacklog(tabId: string): Promise<string>
  /** Whether a fan-out session can take the task in its prompt box yet. */
  fanOutPaste(tabId: string, prompt: string): Promise<boolean>
  fanOutReadiness(tabId: string): Promise<import('../main/fan-out-readiness.js').FanOutReadiness>
  getTabSnapshot(tabId: string): Promise<{ data: string; sequence: number }>
  openSettings(): Promise<void>
  showSessionLog(tabId: string): Promise<void>
  setConversationOnly(tabId: string, enabled: boolean): Promise<void>
  readConversation(tabId: string): Promise<import('../main/conversation-view.js').ConversationView>
  readClipboardText(): Promise<string>
  copyText(text: string): Promise<void>
  showTerminalContextMenu(text: string): Promise<void>
  listTerminalPulls(tabId: string, id: string, page: import('../main/terminal-pr-preview-types.js').TerminalPullPage | null, processId: number | null): Promise<import('../main/terminal-pr-preview-types.js').TerminalPullDiscovery>
  previewTerminalPull(tabId: string, id: string, url: string, processId: number | null): Promise<import('../main/terminal-pr-preview-types.js').TerminalPullPreview>
  cancelTerminalPullPreview(tabId: string, id: string): Promise<void>
  openExternalUrl(url: string): Promise<void>
  revealPath(tabId: string, path: string): Promise<RevealPathResult>
  /** Show a clicked path in a File tab. `source` is where the click was: a session terminal, a File tab (a link in its
   * Markdown) or a Git repository folder. `reveal` shows it in the file manager instead, as a folder always is. */
  openFile(source: { tabId: string } | { profileId: string; fileTabId: string } | { profileId: string; folder: string }, path: string,
    location?: { line?: number; column?: number; reveal?: boolean } | null): Promise<import('../main/file-view.js').OpenFileResult>
  fileQuote(profileId: string, tabId: string, quote: import('../main/source-selection.js').FileQuote): Promise<string>
  fileRead(profileId: string, tabId: string, known?: string | null, reload?: boolean, poll?: boolean): Promise<import('../main/file-view.js').FileViewResult>
  listWorkspaceFolder(profileId: string, tabId: string, path: string, refresh?: boolean, root?: string): Promise<import('../main/workspace-folder.js').WorkspaceFolderListing | null>
  openWorkspaceFolderFile(profileId: string, tabId: string, path: string, root?: string): Promise<import('../main/workspace-folder.js').WorkspaceFolderOpenResult>
  fileOpenEmailAttachment(profileId: string, tabId: string, digest: string, index: number): Promise<void>
  /** A picture a Markdown file refers to, as a data URL; null when it is not a local picture under the same root. */
  fileAsset(profileId: string, tabId: string, href: string): Promise<string | null>
  /** A data file shipped with the app that the PDF viewer needs for some documents (character maps, standard fonts, image decoders). */
  viewerAsset(kind: 'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl', filename: string): Promise<Uint8Array>
  fileWatch(profileId: string, tabId: string, on: boolean): Promise<void>
  fileCommand(profileId: string, tabId: string, command: 'reveal' | 'open' | 'copy-path' | 'copy-file', revision?: string): Promise<void>
  onFileChanged(listener: (tabId: string) => void): () => void
  copyDiagnostics(): Promise<void>
  retryResolution(): Promise<DesktopState>
  installCopilot(): Promise<DesktopState>
  getCliQuotas(): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  refreshCliQuotas(cli?: SessionCli | null, guid?: string): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  onCliQuotasChanged(listener: (state: import('../main/cli-quota-types.js').CliQuotasState) => void): () => void
  onStateChanged(listener: (state: DesktopState) => void): () => void
  onTabOutput(listener: (payload: TabOutputPayload) => void): () => void
  onTabExit(listener: (payload: TabExitPayload) => void): () => void
}

export interface DesktopSettingsSnapshot extends DesktopPreferences, ReviewerUsage {
  workspaceDefaults: WorkspaceDefaults
  workspaceRevision: string
  settingsWarning?: string
  settingsReadOnly: boolean
  tieredReview?: TieredReviewSettings
  copilotModelCatalogRevision: number
  launchAtLogin: boolean
  launchAtLoginAvailable: boolean
  globalShortcutRegistered: boolean
  globalShortcutAccelerator: string
  credentials: {
    available: boolean
    storeError: boolean
    entries: Array<{ name: CredentialName; configured: boolean; source: 'environment' | 'protected-store' | 'none' }>
  } | null
  update: import('../main/update-controller.js').DesktopUpdateState
  profiles: DesktopState['profiles']
  activeProfileId: string | null
  rollbackVersion: string | null
  access: AccessStatus
  provider: CopilotProviderConfig
  cliVersion: string | null
  cliCapabilities: CopilotCapabilities
  cliMaintenance: CopilotMaintenanceState
  cliAutoUpdate: CopilotAutoUpdateState
  codexUpdate: CodexUpdateState
  prReviewerTimeoutOverrideMs: number | null
  meetingSeatJoinOverrideMs: import('../main/meeting-settings.js').MeetingSeatOverride
  meetingSeatDeliveryOverrideMs: import('../main/meeting-settings.js').MeetingSeatOverride
  nativeCliUpdatesBlocked: OtherCli[]
  resources: CopilotResourcesState
}

export interface CopilotDesktopSettingsBridge {
  migrationInventory(selection: MigrationSelection): Promise<MigrationInventory>
  migrationExport(selection: MigrationSelection): Promise<boolean>
  migrationOpen(): Promise<OpenMigrationArchive | null>
  migrationWslDistributions(): Promise<WslDistribution[]>
  migrationPreviewRepair(repair: WslRepair): Promise<MigrationPreview>
  migrationApplyRepair(id: string): Promise<MigrationResult>
  migrationMap(id: string): Promise<string | null>
  migrationPreview(choices: MigrationChoices): Promise<MigrationPreview>
  migrationApply(id: string): Promise<MigrationResult>
  migrationCancel(): Promise<void>
  migrationStatus(): Promise<MigrationStatus>
  migrationRecover(): Promise<MigrationStatus>
  migrationDismissRecovery(id: string, sha256: string): Promise<MigrationStatus>
  migrationBackups(): Promise<MigrationStatus>
  migrationDeleteBackup(id: string, token: string): Promise<MigrationStatus>
  onMigrationProgress(listener: (progress: MigrationProgress) => void): () => void
  usageReport(month: string, scope: import('../main/usage-types.js').UsageScope, timezone?: string): Promise<import('../main/usage-types.js').UsageReport>
  refreshUsage(): Promise<void>
  exportUsage(): Promise<boolean>
  restoreUsage(): Promise<boolean>
  getCliQuotas(): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  refreshCliQuotas(cli?: SessionCli | null, guid?: string): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  onCliQuotasChanged(listener: (state: import('../main/cli-quota-types.js').CliQuotasState) => void): () => void
  get(): Promise<DesktopSettingsSnapshot>
  measureLocalStorage(): Promise<import('../main/local-storage.js').LocalStorageResult>
  getModelCatalog(cli: SessionCli, reload: boolean, profileId?: string): Promise<CliModelOption[]>
  updatePreferences(preferences: Partial<DesktopPreferences>): Promise<DesktopSettingsSnapshot>
  saveTieredReview(profileId: string | null, settings: TieredReviewSettings | null): Promise<DesktopSettingsSnapshot>
  setLaunchAtLogin(enabled: boolean): Promise<DesktopSettingsSnapshot>
  clearSharedBrowserData(): Promise<void>
  clearBrowserHistory(): Promise<void>
  clearMeetingPermissions(): Promise<void>
  updateWorkspaceDefaults(edit: DefaultsEdit): Promise<DesktopSettingsSnapshot>
  updateWorkspaceProfile(
    profileId: string,
    name: string,
    permissionPreset: PermissionPreset,
    defaultResumeMode: ResumeMode,
    launch: SessionLaunchConfig,
    otherCli: OtherCliConfig | undefined,
    /** The workspace's own list (empty allowed with the switch); undefined keeps the saved one. */
    reviewerEntries?: ReviewerEntry[] | null,
    /** Whether the workspace uses its own list instead of the global one. */
    reviewerOverride?: boolean,
    changes?: WorkspaceChanges,
    useDesktopDefaults?: boolean,
    /** Omitted preserves the setting. Null restores inheritance. */
    prVerificationMode?: DesktopPreferences['prVerificationMode'] | null,
  ): Promise<DesktopSettingsSnapshot>
  removeWorkspaceProfile(profileId: string): Promise<DesktopSettingsSnapshot>
  updateProvider(provider: CopilotProviderConfig): Promise<DesktopSettingsSnapshot>
  checkForUpdates(): Promise<DesktopSettingsSnapshot>
  downloadUpdate(): Promise<DesktopSettingsSnapshot>
  installUpdate(): Promise<void>
  openReleases(): Promise<void>
  openRollbackRelease(): Promise<void>
  saveCredential(name: CredentialName, secret: string): Promise<DesktopSettingsSnapshot>
  deleteCredential(name: CredentialName): Promise<DesktopSettingsSnapshot>
  installCopilot(): Promise<DesktopSettingsSnapshot>
  updateCopilot(): Promise<DesktopSettingsSnapshot>
  setCopilotAutoUpdate(enabled: boolean, channel: CopilotUpdateChannel): Promise<DesktopSettingsSnapshot>
  recheckCopilotCapabilities(): Promise<DesktopSettingsSnapshot>
  linuxPlugins(id: string, key: string): Promise<import('../main/wsl-protocol.js').PluginList>
  /** False when the person cancelled, otherwise the CLI's warning, which is empty when it had none. */
  changeLinuxPlugin(id: string, key: string, target: string, action: 'install' | CopilotResourceAction, value: string): Promise<string | false>
  refreshCopilotResources(): Promise<DesktopSettingsSnapshot>
  mutateCopilotResource(action: CopilotResourceAction, kind: CopilotResourceKind, name: string): Promise<DesktopSettingsSnapshot>
  installCopilotPlugin(source: string): Promise<DesktopSettingsSnapshot>
  installCopilotSkill(source: string, project: boolean): Promise<DesktopSettingsSnapshot>
  addCopilotMcp(name: string, url: string, transport: 'http' | 'sse'): Promise<DesktopSettingsSnapshot>
  openCopilotConfig(): Promise<void>
  onUpdateStateChanged(listener: (state: DesktopSettingsSnapshot['update']) => void): () => void
  onReviewerUsageChanged(listener: (usage: ReviewerUsage) => void): () => void
  onPreferencesChanged(listener: (preferences: DesktopPreferences) => void): () => void
  onCodexUpdateChanged(listener: (state: CodexUpdateState) => void): () => void
  onCopilotStateChanged(
    listener: (state: Pick<DesktopSettingsSnapshot, 'cliVersion' | 'cliCapabilities' | 'cliMaintenance' | 'copilotModelCatalogRevision'>) => void,
  ): () => void
}

declare global {
  interface Window {
    copilotDesktop: CopilotDesktopBridge
    copilotDesktopSettings: CopilotDesktopSettingsBridge
  }
}

export {}
