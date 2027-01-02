// The harness of the main lifecycle tests: it bundles the built main.js with test-only exports and inert OS boundaries.
// The tests are in main-lifecycle-*.suite.ts, one file per area, and main-lifecycle.suite.ts lists them.
import assert from 'node:assert/strict'
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import {
  dirname,
  join,
} from 'node:path'
import {
  fileURLToPath,
  pathToFileURL,
} from 'node:url'
import { build } from 'esbuild'
import type { DesktopConfig } from './desktop-config.js'
import type { CopilotCapabilities } from './copilot-command.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { MigrationService } from './migration-service.js'
import type {
  MeetingCommand,
  MeetingRequest,
  MeetingResponse,
  MeetingStartReceipt,
} from './meeting-session.js'
import type { SessionBindingReader } from './session-binding.js'
import type { AgentCliResolution } from './agent-cli.js'
import type { CodexUpdateState } from './codex-npm-update.js'
import type { SessionCli } from './session-cli.js'
import { RecordingLog } from './browser-recording.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import type { CompletedTurn } from './meeting-turns.js'
import { resetTestClock } from './fixtures/test-clock.js'

export const FORK = '22222222-2222-4222-8222-222222222222'
export interface Harness {
  shellCalls: { action: string; target: string }[]
  beforeTrash(callback: () => void): void
  createTestWindow(): void
  setTestWindowVisible(visible: boolean): void
  prepareMcpSession: typeof import('./main-mcp-sessions.js').prepareMcpSession
  mcpLaunchRegistry: import('./mcp-session-launch.js').SessionLaunchRegistry
  testMcpServer(): import('./meeting-guest-mcp.js').GuestMcpServer
  restoredMcpWorktree(projectId: string): { saved: boolean | undefined; restored: boolean | undefined; slots: number }
  decideMcpLaunch(allow: boolean): string
  startupWindow(hidden: boolean, platform: NodeJS.Platform): void
  secondInstance(args: string[]): void
  startTestDesktopControl(): Promise<void>
  flushToolPersistence(): Promise<boolean>
  /** Answer every native message box with this button, and collect what each one asked. */
  /** Message boxes that stay open until `answer`, or until their signal closes them as the cancel button would. */
  holdMessageBoxes(): { message: string; closed: boolean; answer(response: number): void }[]
  /** The WSL workspaces with a Git change running. */
  setWslBusy(ids: string[]): void
  answerMessageBoxes(response: number, beforeAnswer?: () => void | Promise<void>): {
    title: string; message: string; detail: string; buttons: string[]; defaultId?: number; cancelId?: number; signal?: AbortSignal
  }[]
  /** Settles once every worktree cleanup started by a tab close has finished. */
  worktreeCleanups(): Promise<void>
  observeWslCleanups(): string[]
  gitSessionFolders(): Array<string | null>
  gitShouldPause(): boolean
  failMeetingSetup(): void
  refreshAppMenu(): void
  /** The folder path a File tab is watched for, or null. */
  watchedFile(id: string): string | null
  folderRevision(profileId: string, id: string, owner: string): number
  simulateDocumentGit(): { writing: boolean; writeDuringFlush: boolean; flushes: string[] }
  mockDocumentRepo(tabId: string): void
  /** The Git panel's repository is in `folder`. A WSL session also gets its notes bridge, as its launch opens it. */
  notesRepo(tabId: string, folder: string): void
  promptRedrawWaits(): number
  setQuestionDiff(text: string, beforeRead?: () => Promise<void>): void
  replyToQuestion(tabId: string, profileId: string, noteId: string, questionId: string): Promise<unknown>
  gitNotesAction(tabId: string, profileId: string, request: unknown): Promise<unknown>
  seedNote(tabId: string, profileId: string): Promise<string>
  observeGitRefresh(): string[]
  hasLiveTab(id: string): boolean
  /** Make the next Settings page loads fail, or succeed again. */
  failSettingsLoad(fail: boolean): void
  openSettings(platform: NodeJS.Platform): Promise<void>
  settingsWindow(): ReturnType<Harness['windowFor']> | null
  /** Which window the system reports as focused: the main one, or none. */
  focusMainWindow(focused: boolean): void
  focusDocument(id: string): void
  voiceFrame(id: string): { command: boolean; failed: boolean; failures: number } | null
  screenRows(id: string): string[] | null
  sessionIsFocused(id: string): boolean
  quitCalls(): number
  windowFor(tabId?: string): { destroyed: boolean; focused: number; initialTitle: string; title: string; url: string; menu: unknown; messages: { channel: string; payload: any }[]; loads: number; close(): void; emit(name: string, ...args: unknown[]): void; webContents: { emit(name: string, ...args: unknown[]): void } }
  /** Wait for every application log line written so far. */
  flushAppLog(): Promise<void>
  requestIn(tabId: string, name: string, ...args: unknown[]): Promise<any>
  /** A request from the window a tool tab was moved to. */
  requestTool(toolTabId: string, name: string, ...args: unknown[]): Promise<any>
  /** Whether the Linux Git panel of a tool window still shows its repository through the same connection. */
  wslGitSelection(holds: () => boolean): void
  configureMigration(busy: boolean, exclusive: boolean): void
  configureMigrationExport(service: MigrationService, path: string, senderDestroyed?: boolean): void
  reloadMigration(config: DesktopConfig): void
  assertWslRepairIdle(id: string): Promise<void>
  configureBrowserExportDialog(result: { canceled: boolean; filePath?: string }): void
  blockSpawnPlan(work: Promise<void>): void
  /** Report a change of a tab's activity line, as its session does when a tool starts or finishes. */
  activityChanged(tabId: string): void
  /** Use the app's own delay of the activity broadcast from here on. Tests otherwise get a short one. */
  realActivityDelay(): void
  /** How many times the whole state is sent to the windows from here on. */
  countBroadcasts(): { count: number }
  /** Keep the usage flush that comes before a CLI install or update waiting until `work` settles. */
  holdUsageFlush(work: Promise<void>): void
  /** Keep the next config write waiting until `work` settles. */
  holdConfigWrite(work: Promise<void>): void
  /** Keep the next CLI install or update command running until `work` settles. */
  holdMaintenance(work: Promise<void>): void
  startTestCodexUpdate(work: Promise<CodexUpdateState>, installing?: boolean): {
    calls: number; probes: number; version: string; signal: AbortSignal
  }
  codexLaunchResolution(): Promise<AgentCliResolution>
  codexBackgroundResolution(): Promise<AgentCliResolution>
  /** Run the startup settings save with every save failing; resolves with what was written to the app log. */
  startupSaveWithFailingDisk(): Promise<string[]>
  /** The folder the next "choose a workspace" dialog answers with. */
  chooseFolder(path: string): void
  /** The projects whose tools were cleaned up, as they happen. */
  watchProjectRemovals(): string[]
  refuseNextBrowserClose(): void
  /** How many times the browser state of a tool tab is copied from here on. */
  countBrowserSnapshots(resource: string): { count: number }
  /** What the next capability recheck finds, in place of asking a real CLI. Returns how many rechecks ran. */
  recheckFinds(capabilities: CopilotCapabilities): { count: number }
  holdDiscovery(tabId: string, wait: Promise<void>): void
  blockSessionStop(tabId:string,work:Promise<void>,started:()=>void):void
  mockOtherCliForQuotaRestart(options: { holdQuotaSetup: Promise<void>; onQuotaSetupEntered: () => void }): void
  mockSwitchClis(): { writes: string[]; ids: string[]; text: string; owned: boolean }
  releaseLinuxTyping(held:string[], replay?:(text:string)=>void):Promise<void>
  mockFileClipboard(): { writes: number; ignore: boolean; uri: string }
  /** Claude Code and Codex resolve to an inert PTY. `folders` says where a session
   * ran (`claude:<id>` or `codex:<id>`); `codex` records the Codex probe and fork and answers the fork's id. */
  mockOtherCliSideChat(inlineHelp?: 'supported' | 'missing' | 'unavailable'): {
    agy: { stored: Set<string>; copy: (cwd: string, source: string) => Promise<string> }
    folders: Map<string, string | null>
    codex: { calls: { kind: 'probe' | 'fork'; configArgs?: string[]; rootArgs?: string[]; cwd: string; source?: string; model?: string; prTools?: string }[]; fork: (source: string) => Promise<string> }
  }
  mockDormantCliQuotaResolution(): string[]
  /** Give tabs of other CLIs a fixed meeting tools address, and count how often one is prepared. */
  mockMeetingArgs(args: string[], finalArgs?: string[]): { count: number }
  allowTerminalMcp(enabled: boolean): void
  /** The `--help` text of every other CLI from now on; null when it cannot be read. */
  mockOtherCliHelp(help: string | null): void
  /** Like blockSpawnPlan, but only plans for a profile the predicate accepts wait; the others run at once. */
  blockSpawnPlanWhen(accept: (profile: WorkspaceProfile) => boolean, work: Promise<void>): void
  /** Dormant tabs' reads of their saved session's folder wait for `work`. */
  blockDormantFolderReads(work: Promise<void>): void
  /** Hold the linked-worktree lookup or the first verification after the launcher has resolved it. */
  blockWorktreeLookups(work: Promise<void>, started: () => void, holdRecheck?: boolean): void
  setNextSpawn(work: (options: { signal: AbortSignal }) => Promise<void>): void
  onToolRelease(release: () => Promise<(() => void) | null>): void
  onBridgeDisposal(dispose: () => Promise<void>): void
  transitionsPending(): boolean
  failNextSessionToolPreparation(): void
  flushConfig(): Promise<void>
  registerAndSaveTab(profileId: string): void
  checkMigrationIdle(): void
  refreshCodexCatalog(): Promise<unknown>
  configure(config: DesktopConfig, capabilities: CopilotCapabilities): void
  createMain(): Promise<DesktopState>
  createUnnamedAutomation(): Promise<DesktopState>
  /** `worktree`: the tab runs in that Linux worktree, as one Linux has just confirmed. */
  createWslCopilot(profileId: string, intent?: WslReviewIntent, worktree?: { path: string; name: string; branch: string | null }, browserProfileId?: string): Promise<string>
  createWslCli(profileId: string, cli: SessionCli, intent?: WslReviewIntent, worktree?: { path: string; name: string; branch: string | null }, browserProfileId?: string): Promise<string>
  connectWslMeeting(tabId: string, policy?: 'read-only' | 'delivery' | 'review'): import('./wsl-meeting.js').WslMeeting
  startInvitationHost(tabId: string, reserved: number): string
  mockChatReviewers(reply?: string): { root: string; op: string; turn?: import('./wsl-protocol.js').LinuxReviewTurn; code?: { head: string } }[]
  /** The browser and terminal connection that a launch of this tab opens, with fake panes. Null when it gets none. */
  wslTools(tabId: string, launch?: { config?: Record<string, string>; sessionId?: string | null; cli?: SessionCli; root?: string; rule?: 'review' | 'delivery' }): {
    ask(tool: object, caller?: string): Promise<{ ok: boolean; message: string; rejected?: true }>
    terminal: boolean; writes: string[]; during: (() => void) | undefined
    desktop?: import('./desktop-control.js').WslDesktopEndpoint
    codexTools(ready: boolean): void; close(): void; replaceProcess(): void
    record(log: RecordingLog): { prompt(): string; share(): void }
  } | null
  wslAttachmentDraft(id: string): { empty: boolean; confirmRecipient: boolean }
  /** Answers in place of a Linux worker and the WSL folder picker, which no test machine is asked to have. `root` is
   * set when the request went through a session's connection rooted in a worktree. */
  stubWsl(call: (profileId: string, request: { op: string; path?: string }, root?: string) => unknown, browse: (path: string) => string, connected?: () => boolean, options?: { existing?: () => boolean; opened?: () => void }): void
  /** Answers in place of the connection that clones in Linux. */
  stubWslClone(clone: (parent: string, request: { input: string; folder: string; address: string; target: string }, signal: AbortSignal,
    progress: (phase: 'checking' | 'cloning' | 'resolving' | 'checkout' | 'verifying', percent?: number) => void) => Promise<unknown>): void
  /** After `stubWsl`: sessions can start, on an inert terminal, and nothing here ever runs wsl.exe. */
  startableWsl(connected?: boolean): void
  /** The app's own rules, without their timer. */
  beforeNextReviewGitLookup(change: () => Promise<void>): void
  reviewRules(investigation?:boolean): Promise<import('./workflow-automations.js').WorkflowAutomations>
  reviewDelivery(tabId: string, head: string): Promise<void>
  /** Track a live delivery and signal closure of its issue and PR. */
  trackRuleDelivery(tabId: string): { tracked(): boolean; reportClosed(): void }
  advanceRuleClock(ms: number): void
  endInvestigation(id: string): void
  stubDeliveryHelpers(): void
  /** Project slots that automatic work uses now. */
  reviewSlots(projectId: string): number
  holdLinuxReviewer(): {
    jobs: import('./wsl-workflow-reviews.js').LinuxReviewJobs
    calls: { op: string; slots: number }[]
    finish(): void
  }
  linuxStopFixture(tabId:string,projectId:string,working:boolean):{id:string;canStart:()=>boolean;manualInterrupts:()=>number;loseProof():void;observe(activity?:'idle'|'working'):void}
  checkLinuxDelivery(tabId:string,scenario:string):Promise<string>
  linuxFollowupFixture(tabId:string,projectId:string):Promise<ReturnType<Harness['linuxStopFixture']> & {authorized():boolean;block():void;outcome():string;relaunch():void;sends():number;tick():Promise<void>}>
  linuxChatFixture(tabId:string,kind:'scheduled'|'delivery'|'fix'):Promise<{ok:boolean;message:string}>
  linuxQueueFixture(projectId:string,kind:'hidden'|'follow-up',open:()=>void):Promise<{waiting:number[];started:string[]}>
  linuxDiscovery(): Promise<import('./pr-review-queue.js').PrReviewQueue>
  linuxTrackedFix(tabId:string,blocked:boolean):Promise<{message:string;same:boolean;authorized:boolean;outcome:string;waiting:boolean}>
  changeLinuxPermissions(projectId:string):void
  /** Whether the CLI's installed review-pr skill is the bundled one. */
  setReviewSkillBundled(bundled: boolean): void
  /** The CLI of a tab reports what it is doing. */
  sessionActivity(tabId: string, activity: 'working' | 'idle' | null): void
  sessionScreen(tabId: string, activity: 'working' | 'idle' | 'approval-needed' | null): void
  /** A WSL shell of a WSL workspace starts without asking Windows for the distribution, which no test machine is asked to have. */
  skipWslDistributionCheck(): void
  wslToolFolders(profileId: string): { terminals: string[]; files: string[] }
  reserveWslRemoval(guid: string, path: string): () => void
  /** What main holds for a WSL workspace: the worktrees its tabs are confirmed to run in, and whether a discard there must wait. */
  wslFacts(profileId: string): { worktrees: string[]; busy: boolean }
  /** The meeting host of a WSL session, as its launch builds it. `root`: the worktree the session runs in. */
  wslHost(profileId: string, tabId: string, root?: string, intent?: WslReviewIntent): import('./wsl-meeting.js').WslHost
  reviewerTrust(prompt: string, active: boolean): Promise<number>
  startWslReviewer(profileId: string, tabId: string, snapshot?: string, worker?: 'dirty-checkout' | (() => Promise<void>)): Promise<{
    id: string; close(): void; join(): void; state(): { stage: string; lifecycle: string; tabId: string | null; error: string | null; notice: string | null; roundTimeoutMinutes?: number }
  }>
  /** Resolves to what Auto chose. */
  scheduleBeforeRestore(projectId: string, cli: 'codex' | 'copilot' | 'auto', cancel?: boolean): Promise<string | undefined>
  /** The percentage each CLI reports, and which are asked for it. */
  mockLimits(left: Partial<Record<SessionCli, number>>): SessionCli[]
  runOnceSchedule(projectId:string):Promise<{status:string;history:{result:string;sessionId?:string}[]}>
  addBackgroundReviewer(profileId: string, hostTabId: string | null, id?: string, cli?: 'claude' | 'antigravity'): Promise<string>
  setUnresolvedCopilot(): void
  enableTasks(tabId: string,supported?:boolean | string): void
  workflowNotice(message: string): void
  failNextTaskSave(): void
  setTemporaryReviewer(tabId: string): void
  invalidateWslWorktree(tabId: string): void
  canFollowUp(sessionId: string): boolean
  captureWorkflowNotifications():{title:string;body:string}[]
  flushWorkflowNotifications():void
  seedWorkflowHistory(count:number):void
  workflowBroadcastReads(active:boolean):number
  automaticPaste(tabId:string,authorized:()=>boolean): {result:string}
  checkDeliverySlots(projectId:string,legacy:import('./workflow-automations.js').WorkflowAutomations,recover?:boolean):{active:number;canStart:boolean;stopped:number;canRestart:boolean}
  checkDeliverySlots(projectId:string):{active:number;canStart:boolean;sameTab:boolean;otherTab:boolean;stopped:number;restored:number}
  issueController():Promise<import('./workflow-automations.js').WorkflowAutomations>
  trustIssueRepo(root:string):Promise<void>
  launchIssue(projectId:string,cli:'copilot'|'codex'|'antigravity'|'auto',head:string):Promise<{deliveryBranch:string;autoChoice?:string}>
  launchInvestigation(projectId:string,head:string,authorized:()=>boolean):Promise<{sessionId:string;taskId:string}>
  /** Sends a rule's fetch from github.com/owner/repo to this folder instead. `fetching` runs first, once per fetch. */
  serveRuleFetch(folder:string,fetching?:(timeoutMs:number)=>void):Promise<void>
  checkoutFailure:typeof import('./checkout-failure.js').checkoutFailure
  launchRuleEvent(rule:{id:string;revision:string;projectId:string;repository:string;scopeKey?:string},eventKey:string,version:string,title:string,head:string,authorized:()=>boolean):Promise<{sessionId:string;taskId:string}>
  interruptAutomaticTurn(tabId:string):void
  pauseAutomaticProject(projectId?:string):void
  setGithubApi(fn:((path:string,paged?:boolean)=>Promise<unknown>)|null):void
  setProjectOriginOverride(origin:string|null):void
  startPrReviewForTest(url:string,profileId?:string):Promise<{profileId:string}>
  sweepReviewerAreasForTest():Promise<void>
  /** Holds the next save of the review reservations until the returned function is called. */
  holdReservationSaveForTest(fail?:boolean):() => void
  reviewReservationIdsForTest():string[]
  reviewLaunchIdsForTest():{ live:string[]; run:string[] }
  openFollowupsForTest():Promise<import('./workflow-followups.js').WorkflowFollowups>
  seedHeldInputForTest(tabId:string,items:string[]):void
  setDesktopSendStarting(tabId: string, starting: boolean): void
  prepareLinuxTab(tabId: string): void
  readHeldInputForTest(tabId:string):string[]|undefined
  /** One pass of the keep-going and schedule timer, which the app runs every second. */
  desktopSendTick():void
  reopenSchedules(): void
  expireReceiptWait(tabId: string): void
  insertDesktopText(tabId: string, text: string): void
  refuseNextDesktopJournalBegin(beforeRefusal: () => void): void
  /** The tab's keep-going loop is due now instead of after its wait. */
  keepGoingDue(tabId:string):void
  simulateLinuxPrompt(tabId: string, read: (options: { op?: string; fresh?: boolean; manualDigest?: string }) => Promise<import('./wsl-protocol.js').WslPromptStatus | null>,
    realScreen?: boolean, Relay?: typeof import('./wsl-desktop-send.js').WslPromptRelay, toolsOnlyVersion?: string): {
      screen: string; connected: boolean; recipient: string; partial: boolean; expired: boolean; root: string
    }
  /** The tab's desktop send waited its full confirmation time without being recorded. */
  expireDesktopSend(tabId:string):void
  /** Each time the journal acknowledges an answer: how each schedule had ended by then. */
  watchJournalAnswers():(string|null)[][]
  reviewerTaskHas(taskId:string):boolean
  reservationList():import('./pr-review-reservations.js').ReviewReservation[]
  setupHiddenMeetingReviewerForTest(options: { profileId: string; projectPath: string; commit: string | null; cli?: 'claude' | 'codex' }): Promise<{
    meetingId: string
    groupId: string
    seatId: string
    guestSeatId: string
    tabId: string | null
    checkoutPath: string | null
  }>
  waitForReviewerTimeout(groupId: string, exited: boolean): Promise<string>
  startLinuxPrForTest(profileId: string, mode: 'never-sent' | 'turn-failed' | 'active', onClose: () => Promise<'cleanup-error' | void>): Promise<string>
  holdLinuxPrHandover(groupId: string): { locked: Promise<void>; unlock(): void; advance(): Promise<MeetingResponse> }
  setupTempReviewerForTest(options: { profileId: string; projectPath: string; commit: string; base?: string; cli?: 'claude' | 'codex' | 'copilot'; secondApproved?: boolean; starting?: boolean }): Promise<{
    groupId: string
    seatId: string
    tabId: string
    checkoutPath: string
  }>
  seedUnboundReviewReservationForTest(options: { number: number; projectPath: string; isolatedSessionId?: string | null; boundTaskSessionId?: string | null; profileId?: string }): Promise<string>
  resetRuntimeForColdStartForTest(): Promise<void>
  runStartupConfigAndSweepForTest(options?: { failSave?: boolean; earlySweepBeforeConfigRead?: boolean; betweenReadAndRecovery?: () => Promise<void>; afterRecoveryRevalidation?: () => Promise<void>; afterBackupRename?: () => Promise<void>; beforeFallbackCopy?: () => Promise<void>; betweenLoadAndStartupSave?: () => Promise<void> }): Promise<{ hold: string | null; writesBlocked: boolean; newlyPreserved: boolean }>
  meetingIsGathering(meetingId: string): boolean
  interruptOwnedTurn(tabId:string,foreign:boolean):void
  meetingWriteTime(now: number): void
  meetingWrite(meetingId:string,path:string,text:string):Promise<boolean>
  holdMeetingWrite(predicate:(path:string)=>boolean,work:()=>Promise<void>,started?:()=>void):void
  flushMeetingWrites(meetingId:string):Promise<void>
  setCloseSummaryGenerator(generate: (signal: AbortSignal, cli: string, id: string, automatic?: boolean) => Promise<import('./session-close-summary.js').CloseSummaryResult | null>): void
  ownedCloseSummarySessions(): Set<string>
  closeSummaryOwnerReasons(): Map<string, string>
  setCloseSummaryOwnershipHook(hook: ((id: string, signal?: AbortSignal) => Promise<boolean> | boolean) | null): void
  blockCloseSummaryConfigWrites(): void
  waitForCloseSummaryWrite(): Promise<void>
  holdDesktopConfigWrite(predicate: (config: DesktopConfig) => boolean, work: () => Promise<void>, started?: () => void): void
  waitForCloseArchiveEnqueue(tabId: string): Promise<void>
  queueLegacyMeeting(tabId:string):void
  queueRejectedMeeting(tabId:string):void
  deferTaskEnter():void
  flushTaskEnter():void
  composedPaste(tabId:string):{result:string}
  composedCommand(tabId:string):boolean
  makeBindingUnreadable(tabId:string):void
  corruptHandoff(tabId:string,corrupt?:boolean):void
  followupReadyFor(tabId:string):boolean
  meetingStartFailures: Record<string, string>
  meetingCommand(tabId: string, command: MeetingCommand, sessionId?: string, text?: string,
    options?: Partial<Pick<MeetingRequest, 'action' | 'pr' | 'head' | 'base' | 'changesRoot' | 'topic' | 'changes' | 'reviewers' | 'coWork' | 'seatId' | 'show' | 'localReview'>> & { signal?: AbortSignal; startReceipt?: MeetingStartReceipt }): Promise<MeetingResponse>
  seedFailedReviewer(tabId: string, profileId: string, projectPath: string): void
  localReviewForTest(): {
    /** Saved meeting seats count as loaded, as they are once startup finishes. */
    ready(): void
    hostSeat(tabId: string): { id: string; meetingId: string; closed: string | null; folder: string | null; native: boolean } | null
    hosting(tabId: string): boolean
    savedSeats(): string
    /** A hidden Copilot reviewer of the meeting, as a joined seat of this tab. */
    seedCopilotReviewer(meetingId: string, hostTabId: string, reviewerTabId: string, profileId: string, projectPath: string, commit: string): void
    /** The reviewer's turn ends with this answer, as the idle handler completes it. */
    answer(tabId: string, text: string, turn: (delivery: { id?: string; meetingId: string; round: number }) => CompletedTurn | null): void
    meetingOpen(meetingId: string): boolean
    /** The hidden reviewer's session ended while it was in the meeting. */
    failReviewer(meetingId: string, seatId: string): void
  }
  guestMeetingForTest(): {
    tagTab(tabId: string, tag: string): void
    startHost(name: string, folder: string | null, coWork: boolean, topic: string, post: string): { seatId: string; meetingId: string }
    joinGuest(meetingId: string, name: string, tag: string | null): { seatId: string; failure: string | null }
    rebindTag(seatId: string, tag: string): void
    nextGuestMessage(seatId: string): { id?: string; round: number; kind: string; text: string } | null
    postGuestReply(seatId: string, delivery: { id?: string; round: number; kind: string; text: string }, text: string): void
    postHostRound(seatId: string, text: string): MeetingResponse
    endHost(seatId: string): MeetingResponse
    meetingFolder(meetingId: string): string | null
    applyTabCwd(tabId: string, cwd: string | null): Promise<void>
    pendingNativeDelivery(tabId: string): string | null
    answerNativeDelivery(tabId: string, text: string): void
  }
  concurrentReviewerHelpersForTest(): {
    canStartReview(tag: string | null, folder: string, reviewerOverrides?: import('./reviewer-settings.js').ReviewerOverrides): Promise<boolean>
    resolveMcp(desktopTag: string | null, folder?: string, purpose?: 'pr'): Promise<{ ok: boolean; hostTabId: string | null; checkoutFolder?: string; profileId?: string }>
    roundFromParent(groupId: string, tag: string, parent: string): Promise<MeetingResponse>
    consentGranted(id: string): boolean
    onNextForgeRead(action: () => Promise<void>): void
    startMeeting(meetingId: string, hostTabId: string, reviewerOverrides?: import('./reviewer-settings.js').ReviewerOverrides): Promise<string>
    slotsInUse(): number
    reviewerContact(id: string, state: 'quiet' | 'connected' | 'left'): void
    reviewerOutcome(groupId: string, outcome: 'failed' | 'approved'): void
    setMeetingGroupHostTab(groupId: string, hostTabId: string | null): void
    makeTempSeatTablessFailed(groupId: string, seatId: string): void
    fillHiddenSlots(profileId: string, projectPath: string, count: number): string[]
    releaseHiddenSlots(groups: string[]): void
    settleTempRound(groupId: string): Promise<void>
    reconcileIdleSeat(groupId: string, seatId: string): Promise<MeetingResponse>
    finishTempGroup(groupId: string, outcome?: 'approved' | 'stopped'): Promise<MeetingResponse>
    advanceTempRound(groupId: string, head: string, base?: string, options?: { force: boolean }): Promise<{ ok: boolean; message: string }>
    writeCopilotBrief(groupId: string, nextRound: boolean): Promise<number>
    startUrlOnlyPrOnHost(hostTabId: string | null, profileId: string, projectPath: string, prUrl: string, head: string, base: string, reviewerOverrides?: import('./reviewer-settings.js').ReviewerOverrides): Promise<{ ok: boolean; message: string }>
  }
  meetingGitRunner(): Promise<import('./git-runner.js').GitRunner | null>
  captureMeetingStart(tabId: string, sessionHint?: string): MeetingStartReceipt
  configureBinding(tabId: string, rootPid: number, ownedPids: number[], envOverride?: NodeJS.ProcessEnv): void
  /** Like configureBinding, but listing the session store fails, as a transient file-system error would. */
  configureBindingWithoutInventory(tabId: string, rootPid: number, ownedPids: number[]): void
  meetingBlockReason(tabId: string): string | null
  bindingReader(tabId: string): Pick<SessionBindingReader, 'read'>
  refreshRecords(tabId: string): Promise<void>
  queueMeetingDelivery(tabId: string, kind: 'post' | 'add-dir',text?:string): void
  pumpMeetingDelivery(): Promise<void>
  /** One pass of the session-name poll, which the app runs every few seconds once ready. */
  refreshNames(): Promise<void>
  promptDraft(tabId: string): import('./session-name-sync.js').PromptDraft
  createSide(profile: WorkspaceProfile, parentId: string): Promise<DesktopState>
  restore(): Promise<void>
  restoreSaved(): Promise<void>
  beginQuit(): boolean
  waitForQuit(): Promise<void>
  configureGitHelperStop(stop: () => Promise<void>): void
  configureGitPanelStop(stop: () => Promise<void>): void
  configureUsageStop(stop: () => Promise<void>): void
  updateSession(id: string, mode: 'idle' | 'busy' | 'fail' | 'stuck' | 'refuse' | 'blocked' | 'write'
    | 'retained' | 'pending' | 'picker' | 'approval' | 'omit'): void
  updateSessionId(id: string, sessionId: string | null, atStop?: boolean): void
  configureUpdate(stop: () => Promise<void>, install: () => void, deb?: string, openError?: string, duringStage?: () => void): void
  mockSessionTerminals(profileId: string, tabId: string): string[]
  savedWslTerminals(profileId: string): (ownerId: string, request: object) => Promise<unknown>
  mockToolTerminalPids(): void
  mockWslTerminalProbes(): { calls: number; blockAt: number }
  reloadToolPanels(): Promise<void>
  wslPaneRequest(profileId: string, ownerId: string, request: object): Promise<unknown>
  updateTerminals(): {
    probes: number; blockProbe: number; changed: boolean; closed: string[]; splitOpen(): boolean
    transition(mode: 'starting' | 'retry' | 'none'): void
    holdCleanup(kind: 'exit' | 'bridge', waiting: Promise<void>, closing: () => void): void
  }
  configureUsageUnavailable(phase: 'pause' | 'flush'): void
  updateError(): void
  updateBusy(): boolean
  configureClosePrompt(): void
  closePromptDismissed(): boolean
  promptClose(window: { isDestroyed(): boolean }, result: Promise<{ response: number }>): Promise<void>
  dismissClosePrompt(): void
  quitPendingOnPrompt(): boolean
  configureBlockedConfig(work: Promise<void>): void
  configureMaintenance(): void
  maintenanceCalls: string[]
  maintain(operation: 'install' | 'update'): Promise<void>
  maintenanceStatus(): string
  requestSettings(name: string, ...args: unknown[]): Promise<unknown>
  setPackagedForTest(packaged: boolean): void
  allowSettingsMcp(httpEnabled: boolean, stdioEnabled?: boolean): void
  emitSessionIdForTest(tabId: string, sessionId: string): void
  settingsServiceForTest(): {
    currentRevision(): number
    saveDesktopPreferences(values: Record<string, unknown>, options?: { preCommitCheck?: () => void; onCommitted?: () => void }): Promise<unknown>
    saveWorkspaceProfile(profileId: string, name: string, permissionPreset: unknown, defaultResumeMode: unknown, launch: unknown, otherCli: unknown, reviewerEntries?: unknown, reviewerOverride?: unknown, changes?: unknown, useDesktopDefaults?: unknown, prVerificationMode?: unknown, wslHistoryModel?: unknown, options?: { preserveName?: boolean; preCommitCheck?: () => void; onCommitted?: () => void }): Promise<unknown>
    saveTieredReview(profileId: string | null, value: unknown, options?: { preCommitCheck?: () => void; onCommitted?: () => void }): Promise<unknown>
    saveLaunchAtLogin(enabled: boolean, options?: { preCommitCheck?: () => void; onCommitted?: () => void }): Promise<unknown>
  }
  requestWithFrame(name: string, frameUrl: string): Promise<unknown>
  browserBounds(): unknown
  browserConfigs: { settings: string; options: { partition: string; endpointPath: string; devtoolsPartition?: string } }[]
  browserStorageClears: { partition: string; operation: string }[]
  blockBrowserDispose(work: Promise<void>, started: () => void): void
  request<T = DesktopState>(name: string, ...args: unknown[]): Promise<T>
  cleanup(): Promise<void>
  readSessionLog(tabId: string): Promise<string>
  spawns: { pid?: number; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number; worktreeTimeoutMinutes?: number; worktreeStart?: string; stopped: boolean; onKill?(): void; written: string[]; resized: number[][]; emitData(data: string): void; emitExit(exitCode?: number): void }[]
}

// Compile once per test process. Each fixture still imports its own copy from a
// unique URL, so Electron mocks, module globals and registered handlers stay isolated.
let lifecycleBundle: Uint8Array | undefined
async function lifecycleBundleBytes(): Promise<Uint8Array> {
  if (!lifecycleBundle) {
    const mainPath = fileURLToPath(new URL('./main.js', import.meta.url))
    const mocks: Record<string, string> = {
      // Count the real promptRedrawn waits in this fixture alone, leaving all other timers untouched.
      'prompt-delay': `
        import { setTimeout as delay } from 'node:timers/promises';
        let waits = 0;
        export function promptRedrawWaits() { return waits; }
        export function setTimeout(...args) { waits++; return delay(...args); }
      `,
      './browser-debug.js': `
        export let lastBounds;
        export const browserConfigs = [];
        let disposeWork, disposeStarted, refuseClose = false;
        export function blockBrowserDispose(work, started) { disposeWork = work; disposeStarted = started; }
        export function refuseNextBrowserClose() { refuseClose = true; }
        export class BrowserDebug {
          constructor(owner, settings, options) { this.options=options; browserConfigs.push({ settings, options }); }
          pages = [{id:12,title:"Browser",url:""}];
          get pageCount(){return this.pages.length;}
          pageList(){return this.pages;}
          openerOf(){return null;}
          hasPage(id){return this.pages.some(p=>p.id===id);}
          popOutPage(id){this.pages.find(page=>page.id===id).window=true;}
          selectUiPage(id){this.snapshot.activePageId=id;}
          createPage(){const id=this.pages.length+12;this.pages.push({id,title:"Browser",url:""});return id;}
          async closePage(id){if (refuseClose) { refuseClose = false; return false; } this.pages=this.pages.filter(p=>p.id!==id);this.options.changed?.();return true;}
          snapshot = { activePageId:12, url: '', console: [], network: [] };
          async open() { return this.snapshot; }
          async navigate(url) { this.snapshot.url = url; return this.snapshot; }
          action() { return this.snapshot; }
          setBounds(bounds) { lastBounds = bounds; }
          setOwner() {}
          get activeRecording() { return null; }
          get testActivity() { return null; }
          sweepRecording() { return null; }
          syncWindows() {}
          followRecording() {}
          async discardRecording() { return null; }
          async dispose() { const work = disposeWork; disposeWork = null; disposeStarted?.(); disposeStarted = null; await work; }
        }
      `,
      // Under Node, electron-store sees no app or IPC. With our normal mock it would call the missing ipcMain.on.
      'store-electron': 'module.exports = {}',
      electron: `
        import { EventEmitter } from 'node:events';
        import { dirname } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const fixtureDirectory = dirname(fileURLToPath(import.meta.url));
        export const app = Object.assign(new EventEmitter(), { isPackaged: false, openAtLogin: false, quitCalls: 0, requestSingleInstanceLock: () => false, quit() { this.quitCalls++; }, getPath: () => fixtureDirectory, getAppPath: () => fixtureDirectory, getVersion: () => '0.1.44', getLoginItemSettings() { return { openAtLogin: this.openAtLogin }; }, setLoginItemSettings(options) { this.openAtLogin = Boolean(options?.openAtLogin); } });
        const handlers = new Map();
        export const ipcMain = { handle: (name, handler) => handlers.set(name, handler), invoke: (name, ...args) => handlers.get(name)(...args) };
        const allWindows = []; let applicationMenu = null;
        export const Menu = {
          getApplicationMenu: () => applicationMenu,
          buildFromTemplate: template => template,
          setApplicationMenu(menu) { applicationMenu = menu; for (const window of allWindows) if (!window.destroyed) window.setMenu(menu); },
        };
        export const BrowserWindow = class extends EventEmitter {
          destroyed = false; focused = 0; title = ''; messages = []; loads = 0;
          constructor(options = {}) { super(); this.initialTitle = this.title = options.title || ''; allWindows.push(this); }
          static focusedWindow = null; static failLoad = null; static mcpConsent = null;
          async loadURL(url) {
            if (!url.startsWith('data:text/html;charset=utf-8,')) throw new Error('Unexpected launch dialog');
            BrowserWindow.mcpConsent = this;
            this.page = decodeURIComponent(url.slice(url.indexOf(',') + 1));
          }
          static getFocusedWindow() { return this.focusedWindow; }
          static fromWebContents(contents) { return allWindows.find(window => window.webContents === contents && !window.destroyed) || null; }
          webContents = Object.assign(new EventEmitter(), {
            id: allWindows.length + 1, isLoading: () => true,
            isDestroyed: () => this.destroyed,
            getURL: () => this.url || '',
            send: (channel, payload) => this.messages.push({ channel, payload }),
            setWindowOpenHandler() {},
            session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
          });
          setMenu(menu) { this.menu = menu; } setTitle(title) { this.title = title; }
          isDestroyed() { return this.destroyed; } isMinimized() { return false; } isFocused() { return false; } isVisible() { return true; }
          showInactive() {} show() {} focus() { this.focused++; this.emit('focus'); } restore() {} flashFrame() {}
          async loadFile(path) {
            if (BrowserWindow.failLoad?.(path)) throw new Error('page load failed');
            this.loads++;
            this.url = (await import('node:url')).pathToFileURL(path).href;
            let prevented = false;
            this.emit('page-title-updated', { preventDefault() { prevented = true; } }, 'Copilot CLI Desktop');
            if (!prevented) this.title = 'Copilot CLI Desktop';
          }
          close() { this.destroy(); }
          destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
        };
        export class ClipboardItem {
          constructor(data) { this.data = data; this.types = Object.keys(data) }
          async getType(type) { return new Blob([this.data[type]]) }
        }
        export const clipboard = {}, dialog = {}, globalShortcut = { isRegistered: () => false, register: () => true, unregister() {} }, nativeImage = {}, safeStorage = {}, Tray = {};
        export class Notification extends EventEmitter { static enabled=false;static shown=[];static isSupported(){return this.enabled} constructor(options){super();this.options=options}show(){Notification.shown.push(this.options)} }
        // Desktop control starts only on Windows and is exercised by its own tests and desktop-control-check.mjs.
        export const powerMonitor = { on() {} }, screen = { on() {}, off() {} }, desktopCapturer = {};
        export const browserStorageClears = [];
        export const session = { fromPartition(partition) {
          return Object.fromEntries(['closeAllConnections', 'clearData', 'clearCache', 'clearAuthCache'].map(operation =>
            [operation, async () => { browserStorageClears.push({ partition, operation }); }]));
        } };
        // Browser rendering is exercised by browser-debug-check.mjs in real
        // Electron; existing session lifecycle tests never instantiate this view.
        export const WebContentsView = class {};
        export const shell = {
          calls: [],
          showItemInFolder(target) { this.calls.push({ action: 'reveal', target }); },
          async openExternal(target) { this.calls.push({ action: 'open', target }); },
          async trashItem(target) { await this.beforeTrash?.(); this.calls.push({ action: 'trash', target }); (await import('node:fs')).rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); },
        };
      `,
      'electron-updater': 'export default { autoUpdater: null };',
      // Migration is exercised through its own integration tests. Keep new archive
      // dependencies out of this temporary, dependency-free lifecycle bundle.
      './migration-service.js': 'export class MigrationService {}',
      './migration-import.js': 'export async function recoverMigrationReport() { return { issues: [], journals: [] } }',
      './migration-writers.js': 'export async function assertMigrationWritersStopped() {}',
      // Exercise the real MCP config logic only inside the disposable fixture.
      './antigravity-fork.js': `
        export const agyFork = { stored: new Set(), copy: async () => { throw new Error('Unexpected fork') } }
        export function assertAntigravityForkVersion() {}
        export async function checkAntigravityForkStore(id) {
          if (!agyFork.stored.has(id)) throw new Error('Missing Antigravity child')
        }
        export async function forkAntigravitySession(resolution, cwd, env, source, check) {
          await check()
          return agyFork.copy(cwd, source)
        }
      `,
      './antigravity-mcp.js': `
        import { fileURLToPath } from 'node:url';
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'antigravity-mcp.js'))};
        export function configureAntigravityMeetingMcp(url) {
          return real.configureAntigravityMeetingMcp(url, fileURLToPath(new URL('.', import.meta.url)));
        }
      `,
      './codex-npm-update.js': `
        export let codexUpdateFixture = null;
        export function holdCodexUpdate(work, installing) { codexUpdateFixture = { work, installing, calls: 0, probes: 0, version: '0.171.0' }; return codexUpdateFixture; }
        export async function checkCodexNpmUpdate({ signal, status }) {
          codexUpdateFixture.calls++;
          codexUpdateFixture.signal = signal;
          if (codexUpdateFixture.installing) status({ status: 'updating', message: 'Installing fixture' });
          return codexUpdateFixture.work;
        }
      `,
      './agent-cli.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'agent-cli.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'agent-cli.js'))};
        import { codexUpdateFixture } from './codex-npm-update.js';
        export const installedForSwitch = new Set();
        let terminalMcpEnabled = false;
        let settingsMcpHttpEnabled = true;
        let settingsMcpStdioEnabled = true;
        export function allowTerminalMcp(enabled) { terminalMcpEnabled = enabled; }
        export function allowSettingsMcp(httpEnabled, stdioEnabled = true) { settingsMcpHttpEnabled = httpEnabled; settingsMcpStdioEnabled = stdioEnabled; }
        export async function codexAcceptsMcpOverride(resolution, args, name, cwd, options) {
          if (name.startsWith('desktop-terminal-')) return terminalMcpEnabled;
          if (name.startsWith('desktop-settings-')) return options?.requiredSettingsServer ? settingsMcpHttpEnabled : settingsMcpStdioEnabled;
          return real.codexAcceptsMcpOverride(resolution, args, name, cwd, options);
        }
        export function resolveAgentCli(cli, options) {
          if (installedForSwitch.has(cli)) return Promise.resolve({ cli, command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '9.9.9', error: null });
          if (cli !== 'codex' || !codexUpdateFixture) return real.resolveAgentCli(cli, options);
          codexUpdateFixture.probes++;
          return Promise.resolve({ cli, command: 'fixture', prefixArgs: [], resolvedPath: null, version: codexUpdateFixture.version, error: null });
        }
        // Where a session ran, by 'claude:<id>' or 'codex:<id>': never read from this computer's real session stores.
        export const sessionFolders = new Map();
        export async function claudeSessionCwd(id) { return sessionFolders.has('claude:' + id) ? sessionFolders.get('claude:' + id) : undefined; }
        export async function codexSessionCwd(id) { return sessionFolders.has('codex:' + id) ? sessionFolders.get('codex:' + id) : undefined; }
      `,
      // The probe and the fork run Codex; their own tests cover them. Here they record what they were given.
      './codex-side-chat.js': `
        export const codexSideChatFixture = { calls: [], fork: async () => '33333333-3333-4333-8333-333333333333' };
        export async function codexWithoutMcp(resolution, args) {
          return [...args, '-c', 'mcp_servers.codex_tui.enabled=false'];
        }
        export async function codexSideChatRootArgs(resolution, configArgs, cwd, env) {
          codexSideChatFixture.calls.push({ kind: 'probe', configArgs: [...configArgs], cwd, prTools: env.COPILOT_DESKTOP_PR_TOOLS });
          return [...configArgs, '--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'never', '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks', '-c', 'mcp_servers.fixture.enabled=false'];
        }
        export async function forkCodexThread(resolution, rootArgs, cwd, env, source, model) {
          codexSideChatFixture.calls.push({ kind: 'fork', rootArgs: [...rootArgs], cwd, source, model, prTools: env.COPILOT_DESKTOP_PR_TOOLS });
          return codexSideChatFixture.fork(source);
        }
      `,
      './pr-workflow-skills.js': `
        export const reviewSkill = { bundled: true };
        export async function bundledSkillInstalled(cli, tools, name) { return name === 'review-pr' && reviewSkill.bundled; }
        export { cliSkillsLocations, managedSkillMarker, MANAGED_SKILL_MARKER_FILE, withSkillsLock } from ${JSON.stringify(join(dirname(mainPath), 'pr-workflow-skills.js'))};
        export function cliHasExplicitEnvOverride() { return false; }
        export async function provisionPrWorkflowSkillsForCli() {}
        export async function provisionExistingCliPrWorkflowSkills() {}
      `,
      './copilot-maintenance.js': `
        export const maintenanceCalls = [];
        export const DEFAULT_COPILOT_MAINTENANCE_STATE = { status: 'idle', operation: null, message: '' };
        let held = null;
        export function holdCopilotCommand(work) { held = work; }
        export async function installCopilotCli() { maintenanceCalls.push('install'); const work = held; held = null; await work; return ''; }
        export async function updateCopilotCli() { maintenanceCalls.push('update'); const work = held; held = null; await work; return ''; }
      `,
      // The helper itself is covered by background-exec-git.test.ts. Here git runs in this process and a test sees the stop.
      './background-exec-git.js': `
        export const runGitInHelper = undefined;
        export const gitHelper = { stop: null };
        export function stopBackgroundGit() { return gitHelper.stop?.(); }
      `,
      './node-pty-backend.js': `
        export const spawns = [];
        let nextSpawn;
        export function setNextSpawn(work) { nextSpawn = work; }
        export async function spawnNodePty(file, args, options, initialArgs) {
          if (initialArgs) args = [...args, ...initialArgs()];
          const work = nextSpawn; nextSpawn = null; if (work) await work(options);
          options.signal?.throwIfAborted();
          const exits = new Set();
          const dataListeners = new Set();
          const record = { args, cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows, worktreeTimeoutMinutes: options.worktreeTimeoutMinutes, worktreeStart: options.worktreeStart, stopped: false, written: [], resized: [], emitExit(exitCode = 0) { for (const fn of exits) fn({ exitCode }); }, emitData(data) { for (const fn of dataListeners) fn(data); } };
          spawns.push(record);
          return { get pid() { return record.pid }, onData(fn) { dataListeners.add(fn); }, onExit(fn) { exits.add(fn); if (args.includes('--fixture-early-exit')) fn({ exitCode: 1 }); }, write(data) { record.written.push(data); }, resize(cols, rows) { record.resized.push([cols, rows]); },
            kill() { record.stopped = true; record.onKill?.(); record.emitExit(); } };
        }
      `,
      // The real one starts Windows PowerShell for every fixture. browser-session.test.ts checks the permissions it sets.
      './browser-session-root.js': `
        import { mkdir } from 'node:fs/promises';
        export async function protectBrowserSessionsRoot(root) { await mkdir(root, { recursive: true, mode: 0o700 }); }
      `,
      // The real module until a test takes wsl.exe away: then no program of this computer's WSL is ever started.
      './wsl-process.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'wsl-process.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'wsl-process.js'))};
        let absent = false;
        export function removeWsl() { absent = true; }
        export async function checkDistribution(target) { if (!absent) await real.checkDistribution(target); }
        export async function checkWslToolDirectories(target, paths) {
          if (!absent) return real.checkWslToolDirectories(target, paths);
          if (paths.includes('/missing')) throw new Error('Missing directory');
        }
        export async function distributionRunning(target) { return absent || real.distributionRunning(target); }
        export function wslLaunch(target, program, args = [], ...rest) {
          if (!absent) return real.wslLaunch(target, program, args, ...rest);
          const paths = (rest[0]?.directories ?? []).flatMap(directory => ['tool-dir', directory]);
          return { file: 'desktop-test-no-wsl', args: [...paths, program, ...args], cwd: process.cwd(), env: {} };
        }
      `,
      // The real module, with linked-worktree lookups a test can hold after they resolve.
      './git-discovery.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'git-discovery.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'git-discovery.js'))};
        let gate = null;
        export function blockWorktreeLookups(work, started, holdRecheck = false) { gate = { work, started, holdRecheck }; }
        export async function resolveLinkedWorktree(...args) {
          const result = await real.resolveLinkedWorktree(...args);
          if (gate?.holdRecheck) gate.resolved = true;
          else if (gate) { gate.started(); await gate.work; }
          return result;
        }
        export async function resolveProjectWorktree(...args) {
          if (gate?.resolved) { gate.started(); await gate.work; }
          return real.resolveProjectWorktree(...args);
        }
      `,
      './meeting-session.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'meeting-session.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'meeting-session.js'))};
        let gate = null;
        export function holdMeetingWrite(predicate, work, started) { gate = { predicate, work, started }; }
        export async function writeMeetingFile(root, meetingId, path, text) {
          if (gate && gate.predicate(path)) {
            const current = gate;
            gate = null;
            current.started?.();
            await current.work();
          }
          return real.writeMeetingFile(root, meetingId, path, text);
        }
      `,
      './desktop-config.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'desktop-config.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'desktop-config.js'))};
        let gate = null;
        export function holdDesktopConfigWrite(predicate, work, started) { gate = { predicate, work, started }; }
        export async function writeDesktopConfig(filePath, config, upgradeSource) {
          if (gate && gate.predicate(config)) {
            const current = gate;
            gate = null;
            current.started?.();
            await current.work();
          }
          return real.writeDesktopConfig(filePath, config, upgradeSource);
        }
      `,
      './workflow-github.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'workflow-github.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'workflow-github.js'))};
        let customApi = null;
        export function setTestGithubApi(fn) { customApi = fn; }
        export async function githubCliApi(dir) {
          if (customApi) return customApi;
          return real.githubCliApi(dir);
        }
        export async function githubCliWrite(dir) {
          if (customApi) return async (_method, path) => ({ id: 9001, html_url: 'https://github.com/owner/repo/pull/1#r9001', path });
          return real.githubCliWrite(dir);
        }
      `,
      './pr-review-launch.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'pr-review-launch.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'pr-review-launch.js'))};
        let originOverride = null;
        export function setTestProjectOrigin(value) { originOverride = value; }
        export async function projectOrigin(runner, project, repository) {
          if (originOverride !== null) return originOverride;
          return real.projectOrigin(runner, project, repository);
        }
      `,
      './session-close-summary-owner.js': `
        export const closeSummaryOwners = new Set();
        export const closeSummaryOwnerReasons = new Map();
        let ownershipHook = null;
        export function setCloseSummaryOwnershipHook(fn) { ownershipHook = fn; }
        export async function ownsDiscoveredCloseSummary(_cli, id, _pid, _env, signal, onDiagnostic) {
          const owned = ownershipHook ? await ownershipHook(id, signal) : closeSummaryOwners.has(id);
          if (!owned && !signal?.aborted) {
            const reason = closeSummaryOwnerReasons.get(id);
            if (reason) onDiagnostic?.(reason);
          }
          return owned;
        }
      `,
      './switch-destination.js': `
        import {randomUUID} from 'node:crypto'
        export const nativeSwitch = { writes: [], ids: [], text: 'Bluebird', owned: true }
        export async function createContinuation(program, history, destination, check, remember) {
          await check()
          if (history.transfer.text !== nativeSwitch.text) throw new Error('Unexpected context')
          const id = randomUUID()
          nativeSwitch.ids.push(id)
          remember(id)
          return id
        }
        export async function verifyContinuation(program, history, destination, id) {
          if (!nativeSwitch.ids.includes(id)) throw new Error('Wrong destination')
        }
      `,
      './session-close-summary.js': `
        let generate = async () => null;
        export function setCloseSummaryGenerator(fn) { generate = fn; }
        export async function generateSessionTitle(cli, id, launch, signal, automatic) { return (await generate(signal, cli, id, automatic))?.text ?? null; }
        export function generateCloseSummary(_cli, _id, _launch, signal) { return generate(signal, _cli, _id); }
      `,
      './resolve-copilot.js': `
        export async function resolveCopilotBinary() {
          return { kind: 'direct', command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '1.0.82', error: null, pathAdditions: ['C:/Program Files/nodejs'] };
        }
        export function withCopilotPathAdditions(environment, additions = []) {
          const key = Object.keys(environment).find((name) => name.toLowerCase() === 'path') || 'Path';
          return { ...environment, [key]: [...additions, environment[key]].filter(Boolean).join(';') };
        }
        export function windowsSystemDirectory() { return 'C:/Windows/System32'; }
        export function windowsSystemExecutable(name) { return 'C:/Windows/System32/' + name; }
        export async function findWindowsExecutable() { return null; }
        // Other CLIs (agent-cli.js) resolve through these; inert here, so no real program is ever looked up or run.
        export const defaultExecFile = async () => { throw new Error('inert'); };
        export async function resolveWindowsCommand() { return { paths: [], error: new Error('inert') }; }
        export async function tryVersion() { return { ok: false, error: new Error('inert') }; }
        export async function unwrapNpmShim() { return null; }
      `,
    }
    const source = await readFile(mainPath, 'utf8')
    assert.ok(source.includes('void withShutdownDeadline(stopAllSessions()'))
    const testSource = source.replace('void withShutdownDeadline(stopAllSessions()', 'quitCleanupForTest = withShutdownDeadline(quitWorkForTest = stopAllSessions()')
    const harnessSource = testSource + `
        import { promptRedrawWaits } from 'prompt-delay';
        let quitCleanupForTest, quitWorkForTest, deferredTaskEnter;
        import {
          copilotMaintenance,
          activityBroadcastMs,
          quitAfterClosePrompt,
          setActivityBroadcastMs,
          setClosePromptAbort,
          setClosePromptWindow,
          setConfigRecoveryHold,
          setDesktopConfig,
          setGitService,
          setGuestsReady,
          setLinuxReviews,
          setMultipleDocuments,
          setReservations,
          workflowNotice,
          worktreeCleanupQueue,
        } from './main-variables.js';
        import {
          setNextSpawn,
          spawns,
        } from './node-pty-backend.js';
        import { readAutomationEvents } from './workflow-automation-source.js';
        import { scanRepoConfig } from './git-trust.js';
        import {
          holdCopilotCommand,
          maintenanceCalls,
        } from './copilot-maintenance.js';
        import { holdCodexUpdate } from './codex-npm-update.js';
        import {
          allowSettingsMcp,
          allowTerminalMcp,
          installedForSwitch,
          sessionFolders,
        } from './agent-cli.js';
        import { codexSideChatFixture } from './codex-side-chat.js';
        import {
          blockBrowserDispose,
          browserConfigs,
          lastBounds,
          refuseNextBrowserClose,
        } from './browser-debug.js';
        import { blockWorktreeLookups } from './git-discovery.js';
        import { holdMeetingWrite } from './meeting-session.js';
        import { holdDesktopConfigWrite } from './desktop-config.js';
        import { setTestGithubApi } from './workflow-github.js';
        import { removeWsl } from './wsl-process.js';
        import {
          WslClient as TestRelay,
          WslReviewerCleanupError as TestCleanupError,
        } from './wsl-client.js';
        import { gitHelper } from './background-exec-git.js';
        import { reviewSkill } from './pr-workflow-skills.js';
        import { setTestProjectOrigin } from './pr-review-launch.js';
        import { setCloseSummaryGenerator } from './session-close-summary.js';
        import {
          closeSummaryOwnerReasons,
          closeSummaryOwners,
          setCloseSummaryOwnershipHook,
        } from './session-close-summary-owner.js';
        import { agyFork } from './antigravity-fork.js';
        import { nativeSwitch } from './switch-destination.js';
        import { browserStorageClears } from 'electron';
        import { SessionBindingReader as BindingReaderForTest } from './session-binding.js';
        // Names this code uses that main.ts no longer holds as values: parts of main.ts now in main-*.ts, and imports
        // only those parts still use. If main.ts imports one of them again, drop it here: the bundle fails on a duplicate.
        import {
          linuxPulls as testLinuxPulls,
          wslHostFor,
          wslMeetingFor,
          wslMeetings,
          wslToolsFor,
        } from './main-wsl-meetings.js';
        import {
          advanceGroupTempReviewers,
          finishGroupTempReviewers as finishTestReviewers,
          launchTempReviewerSeat as launchTestReviewer,
          reconcileTempReviewerSeatEvidence,
          resolveMcpWorkspaceAndTab,
          settleTempSeatLaunch,
          startTempReviewersFlow,
          startTempSeatRoundTimer,
          waitGroupTempReviewers,
          withTempSeatArea,
          writeTempReviewerBrief,
        } from './main-pr-reviewers.js';
        import { completeMeetingTurn } from './main-meeting-commands.js';
        import { WslMeeting } from './wsl-meeting.js';
        import { submitSeatReceipt } from './pr-temp-reviewers.js';
        import {
          hiddenReviewerSlotsInUse,
          reviewerPty,
        } from './main-reviewer-capacity.js';
        import { OTHER_CLIS } from './session-cli.js';
        import {
          BrowserWindow,
          clipboard,
          Notification,
          screen,
          shell,
        } from 'electron';
        import { linuxChatRequest } from './main-review-launch.js';
        import { scheduledProfile } from './project-schedule-policy.js';
        import { deliveryProfile } from './automation-delivery.js';
        import {
          endAutomatic,
          followupPermission,
          followupReady,
          holdLinuxTurn,
        } from './main-followups.js';
        import { attachmentDraft } from './wsl-attachments.js';
        import {
          desktopSendChecks,
          desktopSendConfirmExpired,
          desktopSendQuiet,
          keepGoingLoops,
          reserveWslReceipt,
          wslPromptRecovery,
        } from './main-desktop-sends.js';
        import { DEFAULT_PR_MARKER } from './pr-loop-rules.js';
        import {
          currentRunReviewLaunchIds,
          knownUnboundReviewerReservations,
          reviewerTasks,
          reviewLaunches,
          unverifiedProvenanceLaunchIds,
        } from './main-reviewer-tasks.js';
        import {
          currentSettingsRevision,
          revealOnStartup,
        } from './main-settings-windows.js';
        import {
          saveDesktopPreferences,
          saveLaunchAtLogin,
          saveTieredReview,
          saveWorkspaceProfile,
        } from './main-settings-service.js';
        import { reconcileDesktopSends } from './main-send-timer.js';
        import { refreshMenus } from './main-window-tray.js';
        import {
          emptyCliQuotaSnapshot,
          emptyCliQuotasState,
        } from './cli-quota-types.js';
        import {
          releaseLinuxTyping,
          sendLinuxFollowup,
          sweeping,
        } from './main-workflow-stores.js';
        import {
          queueTabTransition,
          sessionCwdGenerations,
          sessionOutputSequences,
          tabTransitionQueue,
        } from './main-state.js';
        import { worktreeCloses } from './main-session-close.js';
        import {
          createSessionTab,
          registerNewProfileTab,
          settleEndedTempSeat,
          wslTabWorktrees,
        } from './main-session-start.js';
        import { WorkflowAutomations } from './workflow-automations.js';
        import { checkoutFailure } from './checkout-failure.js';
        import {
          automaticProjectReady,
          automaticSlots,
          automationScope,
          interruptAutomaticProject,
          launchAutomationTask,
          pendingAutomaticLaunches,
          reviewRuns,
          taskContext,
        } from './main-automation.js';
        import {
          meetingParty,
          pumpMeetingOutbox,
          sessionLastOutputAt,
        } from './main-meeting-delivery.js';
        import { WorkflowFollowups } from './workflow-followups.js';
        import {
          wslGitQuestionRelays,
          wslPromptRelays,
        } from './wsl-desktop-send.js';
        import {
          heldInput,
          otherCliInput,
          promptDrafts,
          wslReviewIntents,
        } from './main-session-names.js';
        import {
          settleMeetingReviewerGate,
          trustReviewerFolderOnce,
        } from './main-meeting-reviewers.js';
        import { PtySession } from './pty-session.js';
        import {
          createBackgroundTab,
          createTab,
        } from './session-tab-machine.js';
        import { wireSessionEvents } from './main-session-events.js';
        import { projectTarget } from './main-schedules.js';
        import { addDormantSessionTab } from './main-dormant-tabs.js';
        import { writePromptPaste } from './main-tool-windows.js';
        import {
          makeReviewerArea,
          planReviewerArea,
          prepareMeetingReviewWorktree,
        } from './pr-review-launch.js';
        import { setTabSessionId } from './main-close-summary.js';
        import { applySessionCwd } from './main-fan-out.js';
        import { PromptDraft } from './session-name-sync.js';
        import { UsageServiceUnavailableError } from './usage-service.js';
        import { promptForWindowClose } from './main-window-close.js';
        import { maintainCopilotCli } from './main-copilot-cli.js';
        const diagnosticWrites = [];
        // Many tests wait for a tab's activity to reach the state. A second each time adds up to minutes.
        const realActivityBroadcastMs = activityBroadcastMs;
        setActivityBroadcastMs(30);
        let settingsSenderDestroyed = false;
        const originalWriteAppLog = writeAppLog;
        writeAppLog = (...args) => { const work = originalWriteAppLog(...args); diagnosticWrites.push(work); return work; };
        export const lifecycleTest = {
          allowTerminalMcp,
          setCloseSummaryGenerator,
          ownedCloseSummarySessions: () => closeSummaryOwners,
          closeSummaryOwnerReasons: () => closeSummaryOwnerReasons,
          setCloseSummaryOwnershipHook,
          blockCloseSummaryConfigWrites() { setConfigWritesBlocked(true); },
          waitForCloseSummaryWrite() {
            return new Promise(resolve => {
              const save = saveClosedSessionPreview;
              saveClosedSessionPreview = (...args) => { saveClosedSessionPreview = save; resolve(); return save(...args); };
            });
          },
          holdDesktopConfigWrite,
          waitForCloseArchiveEnqueue(tabId) {
            return new Promise(resolve => {
              const original = persistConfig;
              persistConfig = (...args) => {
                const result = original(...args);
                if (typeof args[0] === 'function' || !tabsState.tabs.some(tab => tab.id === tabId)) {
                  persistConfig = original;
                  resolve();
                }
                return result;
              };
            });
          },
          shellCalls: shell.calls,
          beforeTrash(callback) { shell.beforeTrash = callback; },
          watchedFile: (id) => projectTools().watchedFile(id),
          folderRevision: (profileId, id, owner) => projectTools().workspaceFolderSelection(profileId, id, 'folder', owner).openRevision,
          hasLiveTab: id => tabsState.tabs.some(tab => tab.id === id),
          observeGitRefresh() {
            const calls = []
            gitServiceInstance().requestRefresh = id => calls.push(id)
            return calls
          },
          mockDocumentRepo(tabId) {
            gitServiceInstance().repoFolder = sender => {
              if (sender !== sessionWindows.get(tabId).webContents.id) throw new Error('Unknown Git subscriber')
              return app.getPath('userData')
            }
          },
          notesRepo(tabId, folder) {
            const tab = tabsState.tabs.find(t => t.id === tabId);
            const deps = gitCommitNotes().deps;
            deps.openReads = async () => ({ repos: [{ id: 'repo-1', folder }] });
            deps.closeReads = () => {};
            if (!tab.wslDistro) { gitServiceInstance().repoFolder = () => folder; return; }
            wsl.repoFolder = () => folder;
            wslToolsFor(desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId), tab.cli ?? 'copilot')(managedTabs.get(tabId).session);
          },
          promptRedrawWaits,
          setQuestionDiff(text, beforeRead) {
            const entry = { id: 'entry-1', kind: 'changed', path: 'src/a.ts', originalPath: null };
            const deps = gitCommitNotes().deps;
            deps.readRepoStatus = async (profileId, senderId, repoId) => {
              await beforeRead?.()
              const summary = await deps.resolveRepoFolder(profileId, senderId, repoId)
              return { summary, truncated: false, unstaged: [entry], staged: [], untracked: [], conflicted: [] }
            };
            deps.readRepoDiff = async () => ({ entryId: entry.id, kind: 'text', path: entry.path, truncated: false, text,
                withheldReason: null, redactedKeys: [] });
          },
          replyToQuestion(tabId, profileId, noteId, questionId) {
            return gitCommitNotes().handleCliRequest(tabId, profileId, projectTools().gitNotesOwner(tabId, profileId),
              { action: 'reply', noteId, questionId, text: 'A reply from the CLI' });
          },
          gitNotesAction(tabId, profileId, request) {
            return gitCommitNotes().handleCliRequest(tabId, profileId, projectTools().gitNotesOwner(tabId, profileId) ?? tabId, request)
          },
          async seedNote(tabId, profileId) {
            const send = request => this.gitNotesAction(tabId, profileId, request)
            const { contextId } = await send({ action: 'current' })
            const { added } = await send({ action: 'add', contextId, notes: [{ side: 'new', startLine: 1, body: 'Test note' }] })
            return added[0].id
          },
          simulateDocumentGit() {
            const state = { writing: false, writeDuringFlush: false, flushes: [] }
            const options = projectTools().options
            options.gitBusy = () => state.writing
            options.flushDocument = async id => {
              state.flushes.push(id)
              state.writing = state.writeDuringFlush
            }
            return state
          },
          createTestWindow() { setMainWindow(createWindow(false)); mainWindow.url = shellUrl(); },
          setTestWindowVisible(visible) { mainWindow.isVisible = () => visible; },
          prepareMcpSession,
          mcpLaunchRegistry: guestMcp.sessions.launches,
          testMcpServer() {
            return new GuestMcpServer(guestMailbox, { ...guestDeps, ready: () => true }, undefined, antigravityMeetingTabTag)
          },
          restoredMcpWorktree(projectId) {
            const before = tabsState
            try {
              writeProfileTabsIntoConfig()
              const profile = desktopConfig.profiles.find(item => item.id === projectId)
              const tab = profile.tabs.find(item => item.ownsLaunchWorktree)
              const saved = tab.issueDelivery
              restoreDeliveryMarkers(null)
              setTabsState({ ...before, tabs: [] })
              addDormantSessionTab(profile, tab)
              tabsState.tabs[0].status = 'running'
              return { saved, restored: tabsState.tabs[0].issueDelivery, slots: automaticSlots(projectId).size }
            } finally {
              setTabsState(before)
            }
          },
          decideMcpLaunch(allow) {
            const window = BrowserWindow.mcpConsent;
            if (!window || window.destroyed) throw new Error('Missing consent window');
            window.isFocused = () => true;
            const url = window.page.split('href="')[allow ? 2 : 1].split('"')[0];
            window.webContents.emit('will-navigate', { preventDefault() {} }, url);
            return window.page;
          },
          startupWindow(hidden, platform) {
            setMainWindow(createWindow(false));
            if (consumeStartupVisibility(hidden)) revealOnStartup(mainWindow, platform);
          },
          secondInstance(args) { handleSecondInstance(args, 'linux'); },
          async flushAppLog() { await Promise.allSettled(diagnosticWrites); await appLogWriteQueue; },
          async startTestDesktopControl() {
            await startDesktopControl();
            desktopControl.ticket = () => ({ position: () => 1, close() {} });
            desktopControl.native.desktopAvailable = async () => true;
            desktopControl.native.foreground = async () => null;
            desktopControl.native.windows = async () => [{ id: '42', pid: 42, programPath: 'C:\\\\Apps\\\\Notes.exe',
              title: 'Document\\n\\u202Euntrusted', className: 'Notes', processCreated: '1', elevated: false }];
            desktopControl.host.overlay = () => {};
            desktopControl.monitor.start = async () => {};
            desktopControl.monitor.stop = async () => {};
          },
          async flushToolPersistence() { await projectToolService?.writing; return projectToolService?.profileRecoveryRequired; },
          refreshAppMenu: installApplicationMenu,
          failSettingsLoad(fail) { BrowserWindow.failLoad = fail ? path => path.endsWith('settings.html') : null; },
          openSettings: showSettingsWindow,
          settingsWindow: () => settingsWindow,
          focusMainWindow(focused) { BrowserWindow.focusedWindow = focused ? mainWindow : null; },
          focusDocument(id) {
            const window = sessionWindows.get(id);
            BrowserWindow.focusedWindow = window;
            window.isFocused = () => BrowserWindow.focusedWindow === window;
            window.focus();
            refreshMenus();
          },
          voiceFrame: id => managedTabs.get(id).session.codexVoiceFrame,
          screenRows: id => managedTabs.get(id).session.currentScreenRows,
          sessionIsFocused,
          quitCalls: () => app.quitCalls,
          windowFor: (tabId) => tabId ? sessionWindows.get(tabId) : mainWindow,
          requestIn: (tabId, name, ...args) => ipcMain.invoke(name, { senderFrame: { url: shellUrl() }, sender: sessionWindows.get(tabId).webContents }, ...args),
          requestTool: (toolTabId, name, ...args) => ipcMain.invoke(name, { senderFrame: { url: shellUrl() }, sender: toolWindows.window(toolTabId).webContents }, ...args),
          wslGitSelection(holds) { wsl.gitSelection = () => holds; },
          configureMigration(busy, exclusive) { setMigrationService({ busy, exclusive }); },
          reloadMigration(config) { const previous = desktopConfig; setDesktopConfig(config); reconcileMigratedWorkspaces(previous); syncWorkspaceState(); },
          assertWslRepairIdle,
          configureMigrationExport(service, path, senderDestroyed = false) { setMigrationService(service); settingsSenderDestroyed = senderDestroyed; dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }); dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); },
          configureBrowserExportDialog(result) { dialog.showSaveDialog = async (owner) => { if (!owner || owner.isDestroyed()) throw new Error('Missing live export owner'); return result; }; },
          holdMaintenance(work) { usageService.noteSourceChanged ??= () => {}; holdCopilotCommand(work); },
          startTestCodexUpdate(work, installing) { const fixture = holdCodexUpdate(work, installing); desktopConfig.autoUpdateCodex = true; startCodexStartupUpdate(); return fixture; },
          codexLaunchResolution: () => otherCliLaunchResolution('codex'),
          codexBackgroundResolution: () => otherCliResolution('codex'),
          holdUsageFlush(work) { usageService.noteSourceChanged ??= () => {}; usageService.flush = async () => { await work; }; },
          holdConfigWrite(work) { const original = persistConfig; persistConfig = async (...args) => { persistConfig = original; await work; return original(...args); }; },
          async startupSaveWithFailingDisk() { const logged = []; const save = persistConfig, log = writeAppLog; persistConfig = async () => { throw new Error('ENOSPC: no space left on device'); }; writeAppLog = async (message) => { logged.push(message); };
            try { await saveSettingsAtStartup(true); await Promise.resolve(); } finally { persistConfig = save; writeAppLog = log; } return logged; },
          chooseFolder(path) { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); },
          watchProjectRemovals() { const service = projectTools(), original = service.removeProject.bind(service), seen = []; service.removeProject = async (id) => { seen.push(id); return original(id); }; return seen; },
          refuseNextBrowserClose,
          countBrowserSnapshots(resource) { const browser = projectTools().resource(resource).browser, state = browser.snapshot, calls = { count: 0 }; Object.defineProperty(browser, 'snapshot', { configurable: true, get() { calls.count++; return state; } }); return calls; },
          recheckFinds(capabilities) { const calls = { count: 0 }; recheckCopilotCapabilities = async () => { calls.count++; setCopilotCapabilities(capabilities); }; return calls; },
          activityChanged(tabId) { managedTabs.get(tabId).session.emit('activity-detail', null); },
          realActivityDelay() { setActivityBroadcastMs(realActivityBroadcastMs); },
          countBroadcasts() { const original = broadcastState, calls = { count: 0 }; broadcastState = (...args) => { calls.count++; return original(...args); }; return calls; },
          blockSpawnPlan(work) { const original = buildSessionSpawnPlan; buildSessionSpawnPlan = async (...args) => { await work; return original(...args); }; },
          holdDiscovery(tabId, wait) {
            const discovery = managedTabs.get(tabId).session.storeDiscovery
            const original = discovery.check.bind(discovery)
            discovery.check = async (...args) => { await wait; return original(...args) }
          },
          async readSessionLog(tabId) { await sessionLogs.settled(tabId); return readFile(sessionLogPath(tabId), 'utf8'); },
          blockSessionStop(tabId,work,started) { const session=managedTabs.get(tabId).session; const original=session.stop.bind(session);session.stop=async()=>{started();await work;return original()}; },
          mockOtherCliForQuotaRestart({ holdQuotaSetup, onQuotaSetupEntered }) {
            otherCliLaunchResolution = async () => ({ kind: 'direct', command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '2.1.0', error: null, pathAdditions: [] });
            otherCliHelp = async () => '--settings';
            let calls = 0;
            setCliQuotaService({
              bridge: { retireTabTokens: () => {} },
              prepareStatusLineSpawn: async () => {
                calls++;
                if (calls >= 2) {
                  onQuotaSetupEntered();
                  await holdQuotaSetup;
                }
                return { prepared: null, skipReason: null };
              },
              noteRegularTabOpened: () => {},
              noteRegularTabExited: () => {},
              noteTabActivityCompleted: () => {},
              noteWindowVisibility: () => {},
              noteSettingsOpen: () => {},
              snapshot: () => emptyCliQuotasState(desktopConfig.showCliUsage),
              setEnabled: async () => {},
              invalidateCopilotContext: async () => {},
              stop: async () => {},
            });
          },
          mockFileClipboard() {
            const state = { writes: 0, ignore: false, uri: 'file:///sentinel' }
            clipboard.write = async items => {
              state.writes++
              if (!state.ignore) state.uri = await (await items[0].getType('text/uri-list')).text()
            }
            clipboard.read = async () => [{ types: ['text/uri-list'], getType: async () => new Blob([state.uri]) }]
            return state
          },
          releaseLinuxTyping,
          mockSwitchClis() {
            copilotCapabilities.supportedOptions.push('--model', '--effort')
            for (const cli of OTHER_CLIS) installedForSwitch.add(cli)
            clipboard.writeText = text => nativeSwitch.writes.push(text)
            readSwitch = async ({ tab }) => {
              if (!nativeSwitch.owned) throw new Error('Ownership lost')
              return { revision: nativeSwitch.text, transfer: { cli: tab.cli ?? 'copilot', text: nativeSwitch.text, partial: false },
                turns: [{role:'user',text:nativeSwitch.text},{role:'assistant',text:'Done'}], linux: null }
            }
            const stored = copilotSessionStored
            copilotSessionStored = async id => nativeSwitch.ids.includes(id) || stored(id)
            return nativeSwitch
          },
          mockOtherCliSideChat(inlineHelp = 'supported') {
            otherCliLaunchResolution = async (cli) => ({ cli, command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '9.9.9', error: null, pathAdditions: [] });
            otherCliHelp = async (resolution) => {
              const help = 'Commands:\\n  mcp\\n  resume\\n  app-server\\nOptions:\\n  --model --effort --config --permission-mode --dangerously-skip-permissions --dangerously-bypass-approvals-and-sandbox --settings --mcp-config\\n  --tools --strict-mcp-config --resume --fork-session --session-id\\n  --no-daemon --sandbox --ask-for-approval --disable';
              if (resolution.cli === 'antigravity') return help + ' --no-server --conversation';
              if (resolution.cli !== 'codex') return help;
              if (inlineHelp === 'unavailable') return null;
              return inlineHelp === 'supported' ? help + '\\n  --no-alt-screen' : help;
            };
            setCliQuotaService(null);
            return { folders: sessionFolders, codex: codexSideChatFixture, agy: agyFork };
          },
          mockMeetingArgs(args, finalArgs = args) { const calls = { count: 0 }; otherCliMeetingArgs = async () => [...(calls.count++ ? finalArgs : args)]; return calls; },
          mockOtherCliHelp(help) { otherCliHelp = async () => help; },
          mockDormantCliQuotaResolution() {
            const lookedUp = [];
            setCliQuotaService(new CliQuotaService({
              userDataDir: app.getPath('userData'),
              initialEnabled: true,
              getCopilotResolution: () => null,
              getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
              getOtherCliResolution: async (cli) => {
                lookedUp.push(cli);
                return { cli, command: 'agy', prefixArgs: [], resolvedPath: 'agy', version: '1.5.20', error: null };
              },
              hasOpenRegularTab: (cli) => tabsState.tabs.some((tab) => tab.cli === cli),
              onChange: broadcastCliQuotas,
            }));
            return lookedUp;
          },
          blockSpawnPlanWhen(accept, work) { const original = buildSessionSpawnPlan; buildSessionSpawnPlan = async (...args) => { if (accept(args[0])) await work; return original(...args); }; },
          blockDormantFolderReads(work) { const original = applyDormantSessionCwd; applyDormantSessionCwd = async (...args) => { await work; return original(...args); }; },
          blockWorktreeLookups,
          checkMigrationIdle,
          spawns,
          setNextSpawn,
          onToolRelease(release) { projectTools().releaseSession = release },
          onBridgeDisposal(dispose) {
            const service = projectTools()
            const original = service.prepareBridge.bind(service)
            service.prepareBridge = async (...args) => {
              const bridge = await original(...args)
              return { ...bridge, dispose: async () => { await dispose(); await bridge.dispose() } }
            }
          },
          transitionsPending: () => tabTransitionQueue.size > 0 || worktreeCloses.size > 0,
          flushConfig: () => configWriteQueue,
          registerAndSaveTab(profileId) { registerNewProfileTab(profileId); persistProfileTabs(); },
          failNextSessionToolPreparation() {
            const tools = projectTools(), prepare = tools.prepareBridge.bind(tools);
            tools.prepareBridge = async () => { tools.prepareBridge = prepare; throw new Error('Session tool endpoint unavailable'); };
          },
          maintenanceCalls,
          refreshCodexCatalog() {
            return modelCatalogs.get('codex', '', true, async () => [{ id: 'small', label: 'Small', efforts: ['low'] }])
          },
          configure(config, capabilities) { setDesktopConfig(config); setMultipleDocuments(config.multipleDocuments); setCopilotCapabilities(capabilities);
            deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite')));
            state.resolution = { kind: 'direct', command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '1.0.82', error: null, pathAdditions: ['C:/Program Files/nodejs'] }; syncWorkspaceState(); },
          createMain: () => createSessionTab(),
          createUnnamedAutomation: () => createSessionTab(undefined, 'new', null, [], null, null, { authorizeAutomatic: () => true }),
          stubWsl(call, browse, connected = () => true, { existing = connected, opened = () => {} } = {}) {
            const rootOf = id => desktopConfig.profiles.find(profile => profile.id === id)?.wsl?.root;
            wsl.forProfile = id => ({ open: async () => opened(), call: async (request, beforeSend) => { beforeSend?.(); return call(id, request); } });
            wsl.forSession = (id, root) => ({ open: async () => opened(), call: async (request, beforeSend) => { beforeSend?.(); return call(id, request, root == null || root === rootOf(id) ? undefined : root); } });
            const clients = new Map();
            wsl.existingSession = (id, root) => {
              const target = desktopConfig.profiles.find(profile => profile.id === id)?.wsl;
              const key = JSON.stringify([id, root, target]);
              if (!existing() || !target) { clients.delete(key); return; }
              if (!clients.has(key)) clients.set(key, { ...wsl.forSession(id, root), started: true, target: { ...target, root: root ?? target.root } });
              return clients.get(key);
            };
            wsl.passive = async (id, root) => {
              if (!connected()) throw new Error('WSL disconnected');
              return wsl.forSession(id, root);
            };
            wsl.browse = async (distribution, path) => { const folder = browse(path); return { path: folder, folders: [], truncated: false, target: { ...distribution, root: folder } }; };
          },
          stubWslClone(clone) { wsl.clone = (_distribution, parent, request, signal, progress) => clone(parent, request, signal, progress); },
          startableWsl(connected = false) {
            removeWsl();
            // The fixture's app folder has no resources: these are the repository's own skills.
            wslWorkflows = () => ({ tools: ${JSON.stringify(join(process.cwd(), 'resources', 'pr-workflows'))}, explicitOnly: false });
            const forSession = wsl.forSession;
            wsl.forSession = (id, root) => {
              const target = desktopConfig.profiles.find(profile => profile.id === id).wsl;
              return { ...forSession(id, root), closed: false, started: connected, retainSession: () => () => {},
                toolSelection: wsl.tools.selection(target), target: { ...target, root: root ?? target.root }, discovery: async () => null };
            };
            wsl.discoverySource = (id, taken, root) => ({ current: () => wsl.forSession(id, root), existing: () => undefined, taken, claims: new Set() });
          },
          setReviewSkillBundled(bundled) { reviewSkill.bundled = bundled; },
          stubDeliveryHelpers() {
            guestMcp.url = () => 'http://127.0.0.1:10000/mcp';
            // Only in this fixture's bundle. No actual Linux helper processes are started.
            TestRelay.prototype.call = async request => {
              if (request.op === 'meeting') return '/tmp/copilot-meeting-ABC123';
              throw new Error('No other Linux helpers');
            };
          },
          beforeNextReviewGitLookup(change) {
            const lookup = meetingGitRunner;
            meetingGitRunner = async (...args) => {
              meetingGitRunner = lookup;
              await change();
              return lookup(...args);
            };
          },
          async reviewRules(investigation=false) {
            if (investigation) state.resolution.version='1.0.129'
            app.isReady = () => true; refreshCopilotResolutionIfChanged = async () => {};
            workflows(); deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite')));
            getModelCatalog = async () => [{ id: 'model', label: 'Model', efforts: ['high'] }];
            prepareIssueSkills = async () => {};
            copilotCapabilities.supportedOptions.push('--interactive');
            // Suppress only the startup pass. Tests can still start the real scheduler explicitly.
            const start = WorkflowAutomations.prototype.start;
            WorkflowAutomations.prototype.start = () => {};
            try { return openAutomations(); }
            finally { WorkflowAutomations.prototype.start = start; }
          },
          async reviewDelivery(tabId, head) {
            const tab = tabsState.tabs.find(t => t.id === tabId);
            const profile = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId);
            const origin = 'https://github.com/owner/repo', url = origin + '/pull/42';
            const checked = {
              pin: { identity: 'a'.repeat(64), repository: origin, head, base: head },
              snapshot: { open: true, merged: false, sameRepo: true, forge: 'github', actorId: 8, items: [], head, base: head,
                pull: { number: 42, headRef: 'task', baseRef: 'main', headRepo: 'owner/repo', baseRepo: 'owner/repo' } },
              inspection: { complete: true, modifiedAgentConfigs: [], presentAgentConfigs: [], presentAgentConfigObjects: {} },
            };
            // Exercise the shared production start path without launching any reviewer CLIs.
            const create = tempReviewers.createGroup;
            tempReviewers.createGroup = options => {
              const created = create.call(tempReviewers, options);
              tempReviewers.endGroup(created.group.id, 'stopped');
              return created;
            };
            try {
              const result = await startTempReviewersFlow({
                profile, hostTabId: tabId, hostSessionId: tab.lastSessionId,
                checkoutFolder: tab.wslWorktree?.path ?? tab.launchWorktreePath,
                prInput: url, headInput: head, baseInput: head, includeHostKey: !!tab.cli || !!profile.wsl,
                wsl: profile.wsl && { origin, pull: { url, head, base: head }, checked, current: () => true,
                  client: async () => ({ call: async () => checked }), bind() {} },
              });
              if (!result.ok) throw new Error(result.message);
            } finally { tempReviewers.createGroup = create; }
          },
          reviewSlots: projectId => automaticSlots(projectId).size,
          trackRuleDelivery(tabId) {
            const tab = tabsState.tabs.find(t => t.id === tabId)
            const { session } = managedTabs.get(tabId)
            automationCloses.started(tabId, session, { id: 'rule', projectId: tab.workspaceProfileId }, { kind: 'delivery' })
            automationCloses.bindDeliveryPull(session, {
              hostTabId: tabId, profileId: tab.workspaceProfileId, hostSessionId: tab.lastSessionId, prNumber: 42,
            }, 'owner/repo')
            return {
              tracked: () => automationCloses.runs.has(tabId),
              reportClosed: () => automationCloses.delivered({ tab, session }, {
                closedAt: automationCloses.now(), sawOpen: true,
                verify: async (current, pull) => current() && pull.repository === 'owner/repo' && pull.number === 42,
              }),
            }
          },
          advanceRuleClock(ms) {
            const now = automationCloses.now() + ms;
            automationCloses.now = () => now;
            for (const [id, time] of sessionLastOutputAt) sessionLastOutputAt.set(id, time - ms);
          },
          endInvestigation: id => endAutomatic(id, true),
          prepareLinuxTab(tabId) {
            const session=managedTabs.get(tabId).session,tab=tabsState.tabs.find(t=>t.id===tabId)
            tab.cliVersion='1.0.129'
            wslLaunchIds.set(session,randomUUID())
            return {session,tab}
          },
          changeLinuxPermissions(projectId) {
            desktopConfig.profiles.find(p=>p.id===projectId).permissionPreset='default'
          },
          linuxDiscovery:()=>openReviewQueue(),
          async linuxTrackedFix(tabId,blocked) {
            const {session,tab}=this.prepareLinuxTab(tabId)
            const project=linuxTabProfile(tab,session)
            const store=workflows()
            const task=store.manual(tab.lastSessionId,project.id,'Tracked task',false,taskContext(tab))
            if (blocked) store.manualOutcome(task.id,'blocked')
            linuxProof=async()=>({offset:1})
            WorkflowFollowups.prototype.start=()=>{}
            const response=await linuxChatRequest(tab,project,session,{command:'pr-start',loop:{kind:'fix',number:1},offset:1},()=>true)
            const next=store.active(tab.lastSessionId)
            const grant=followups?.list().find(g=>g.taskId===task.id)
            return {message:response.message,same:task.id===next.id && task.assignmentId===next.assignmentId && task.scopeRevision===next.scopeRevision,
              authorized:!!grant&&followups.authorized(grant),outcome:next.outcome,waiting:!!next.awaitingSubmission}
          },
          async linuxQueueFixture(projectId,kind,open) {
            const started=[]
            const queue=new PrReviewQueue(join(app.getPath('userData'),'test-queue.json'),{
              candidates:reviewCandidates,start:async url=>{started.push(url)}
            })
            const original=followups,active=tempReviewers.activeForPull
            try {
              tempReviewers.activeForPull=(repo,n)=>kind==='hidden'&&n===1?{}:null
              setFollowups({list:()=>kind==='follow-up'?[{repository:'owner/repo',number:1,enabled:true,role:'follow-up'}]:[]})
              await queue.enable(projectId)
              open()
              await queue.tick()
              await queue.tick()
              return {waiting:queue.views()[projectId].waiting,started}
            } finally {setFollowups(original);tempReviewers.activeForPull=active}
          },
          linuxChatFixture(tabId,kind) {
            const {session,tab}=this.prepareLinuxTab(tabId)
            const project=linuxTabProfile(tab,session)
            const launch=kind!=='delivery'?scheduledProfile(project,'copilot'):deliveryProfile(project,{cli:'copilot',model:'model',reasoningEffort:'high'})
            if(launch.permissionPreset==='full-access')throw new Error('Unattended launch retained full access')
            linuxProof=async()=>{throw new Error('Reached post-confirmation verification')}
            if(kind==='fix')setLinuxReviews({has:()=>true,slots:()=>[],count:()=>1,close(){},interrupt(){}})
            const loop=kind==='fix'?{kind:'fix',number:null}:{kind:'review',number:1}
            return linuxChatRequest(tab,launch,session,{command:'pr-start',loop,offset:1},()=>true)
          },
          holdLinuxReviewer() {
            const jobs = openLinuxReviews();
            const calls = [];
            let turn;
            wsl.reviewer = () => ({
              async call({ op }, beforeSend) {
                beforeSend?.();
                calls.push({ op, slots: jobs.slots().length });
                if (op === 'reviewer-open') return '/tmp/copilot-local-review-abcdef';
                if (op === 'reviewer-turn') {
                  turn = Promise.withResolvers();
                  return turn.promise;
                }
                if (op !== 'reviewer-close') throw new Error('Unexpected reviewer request ' + op);
              },
              close() { turn?.reject(new Error('Reviewer stopped')); },
            });
            return { jobs, calls, finish() {
              turn.resolve(JSON.stringify({ verdict: 'approved', summary: 'Looks good', findings: [], followUps: [] }));
            } };
          },
          async checkLinuxDelivery(tabId,scenario) {
            const {session,tab}=this.prepareLinuxTab(tabId)
            const status={idle:true,offset:1,userMessages:2}
            const control=this.simulateLinuxPrompt(tabId,async()=>status,true)
            const relay=wslPromptRelays.get(session)
            await relay.probe({fresh:true})
            const task=workflows().submitted(tab.lastSessionId,tab.workspaceProfileId,'inspect',{...taskContext(tab),origin:'automation'})
            const grant={id:randomUUID(),taskId:task.id,projectId:task.projectId,sessionId:tab.lastSessionId,owner:'a'.repeat(64)}
            const question=scenario==='quoted'||scenario==='approval'
            const text='Continue the existing task\\n'+(question?'The dialog says "Do you want to continue?"':'Review the last comment')
            const make=(sessionId,source)=>deliveryJournal.enqueue({sessionId,source,scope:randomUUID(),revision:'a'.repeat(64),text})
            const hold=item=>{
              deliveryJournal.begin(item.id,()=>true)
              deliveryJournal.submitted(item.id)
              deliveryJournal.uncertain(item.id)
            }
            let echo=''
            const draft=promptDrafts.get(tabId)
            draft.note('hello')
            draft.note('\\r')
            draft.commandOpensNoDialog()
            draft.quiet=()=>true
            Object.defineProperties(session,{
              bracketedPaste:{get:()=>true},screenActivity:{get:()=>'idle'},
              idleCopilotPrompt:{get:()=>echo?'draft':'empty'},settledCopilotPrompt:{get:()=>echo?'draft':'empty'},
              copilotInputFrame:{get:()=>echo?{body:echo.split('\\n'),empty:false,controls:'',outside:scenario==='approval'?'Allow this command?':''}:null},
              wslPasteComposer:{get:()=>echo?{state:'text',cursorAtEnd:true,text:echo.replace(/\\s+/g,'')}:{state:'empty'}}
            })
            const write=session.write.bind(session)
            session.write=data=>{
              write(data)
              if(data.includes(text.split('\\n')[0]))echo=scenario==='other'?'Unrelated unsent draft':scenario==='partial'?text.split('\\n')[0]:text
              if(question && data.includes('Continue the existing task'))session.setStatus('approval-needed')
            }
            linuxProof=async()=>({owner:'test',offset:1,activity:'idle'})
            const pr={open:true,head:'a',base:'b'}
            let calls=0
            const controller={authorized:()=>true,linuxPullMetadata:async()=>{
              if(++calls===2 && scenario==='changed') echo='A different draft'
              if(calls===2 && scenario==='buffered')heldInput.get(tabId).push('next question','\\r')
              return pr
            }}
            if(scenario==='replace'||scenario==='delete'){
              const earlier=make(control.recipient,'keep-going')
              hold(earlier)
              status.userMessages++
              await relay.probe({fresh:true})
              if(scenario==='delete'){
                await this.request('desktop:task-action',task.id,'completed')
                deliveryJournal.bindWslTarget(control.recipient,task.projectId,task.sessionId)
                wslPromptRelays.delete(session)
              }
              const act=()=>scenario==='delete'?this.request('desktop:task-action',task.id,'delete')
                :this.request('desktop:task-create',tabId,'Another task',true)
              let refused=false
              try {await act()}catch(error){if(!/reconcile/i.test(error.message))throw error;refused=true}
              if(!refused||!workflows().list().some(t=>t.id===task.id))throw new Error('Lost unreconciled task')
              deliveryJournal.discard(earlier.id)
              await act()
              return 'reconciled'
            }
            if(scenario==='handoff'){
              const earlier=make(control.recipient,'keep-going')
              hold(earlier)
              status.userMessages++
              await relay.probe({fresh:true})
              if(followupReady(grant))throw new Error('Uncertain scoped delivery allowed a follow-up')
              deliveryJournal.discard(earlier.id)
              if(!followupReady(grant))throw new Error('Follow-up still held after reconciliation')
              if(!desktopSendQuiet(tabId,control.recipient))throw new Error('Expected idle desktop recipient')
              const raw=make(tab.lastSessionId,'follow-up')
              hold(raw)
              if(desktopSendQuiet(tabId,control.recipient))throw new Error('Desktop send ignored uncertain follow-up')
              deliveryJournal.discard(raw.id)
              if(!desktopSendQuiet(tabId,control.recipient))throw new Error('Desktop send still held after reconciliation')
            }
            const delivery=make(tab.lastSessionId,'github/owner/repo/issue/1')
            if(scenario==='receipts'){
              // Both manual prompts were entered before the first receipt appeared.
              reserveWslReceipt(draft,relay,control.recipient,0,1)
              reserveWslReceipt(draft,relay,control.recipient,1,1)
              const held=await sendLinuxFollowup(controller,delivery,grant,pr,tab,session)
              if(held!=='busy'||deliveryJournal.get(delivery.id).state!=='queued'||echo||calls)
                throw new Error('Follow-up started with a missing manual receipt')
              status.userMessages=3
              await relay.probe({fresh:true})
            }
            try {
              const sent=await sendLinuxFollowup(controller,delivery,grant,pr,tab,session)
              if(sent==='sent' && ['buffered','immediate','alone','refreshed'].includes(scenario)){
                deliveryJournal.submitted(delivery.id)
                echo=''
                if(scenario==='refreshed'){
                  status.userMessages=3
                  await relay.probe({fresh:true})
                }
                if(scenario==='immediate'||scenario==='refreshed'){
                  await this.request('desktop:write-tab',tabId,'next question')
                  await this.request('desktop:write-tab',tabId,'\\r')
                }
                endAutomatic(tabId,true,session)
                if(deliveryJournal.get(delivery.id).state!=='answered')throw new Error('Follow-up still active')
                status.userMessages=3
                await relay.probe({fresh:true})
                const check=ready=>{
                  if(followupReady(grant)!==ready||desktopSendQuiet(tabId,control.recipient)!==ready)
                    throw new Error('Unexpected readiness at count '+status.userMessages+' in '+scenario)
                }
                check(scenario==='alone')
                status.userMessages=4
                await relay.probe({fresh:true})
                check(true)
              }
              return sent
            } catch(error) {
              if(deliveryJournal.get(delivery.id).state!=='uncertain')throw error
              return 'uncertain'
            } finally {if(automaticTurns.has(tabId))endAutomatic(tabId,false)}
          },
          async linuxFollowupFixture(tabId,projectId) {
            const {tab}=this.prepareLinuxTab(tabId)
            let comment=null,sends=0,deliveryId
            const task=workflows().submitted(tab.lastSessionId,projectId,'inspect',{...taskContext(tab),origin:'automation'})
            if(task.origin!=='automation')throw new Error('Expected an issue delivery task')
            const controller=new WorkflowFollowups(join(app.getPath('userData'),'test-hold.sqlite'),{
              journal:deliveryJournal,task:()=>workflows().active(tab.lastSessionId),permissionKey:followupPermission,
              verifyRepository:async()=>{},interrupt:interruptAutomatic,changed(){},
              send:async(delivery,grant)=>{
                deliveryJournal.begin(delivery.id,()=>controller.authorized(grant))
                deliveryId=delivery.id
                sends++
                return 'sent'
              },
              api:async path=>{
                if(path==='users/reviewer')return {id:7,login:'reviewer'}
                if(path==='repos/owner/repo/pulls/1')return {state:'open',head:{sha:'a'.repeat(40),ref:'feature',repo:{full_name:'owner/repo'}},base:{sha:'b'.repeat(40)}}
                if(path.includes('/issues/1/comments?') && comment)return [[comment]]
                return path.includes('/check-runs?')?[{check_runs:[]}]:[[]]
              }
            })
            setFollowups(controller)
            const grant=await controller.enroll(task.id,'https://github.com/owner/repo/pull/1',['reviewer'],false)
            comment={id:1,user:{id:7},body:'Please check this',updated_at:new Date().toISOString()}
            await controller.tick()
            if(!deliveryId)throw new Error('Expected the initial feedback batch')
            const slot=this.linuxStopFixture(tabId,projectId,false,deliveryId)
            const run=automaticTurns.get(tabId)
            delete run.ruleId
            run.grant=grant
            run.authorized=()=>controller.authorized(grant)
            return {...slot,authorized:run.authorized,block:()=>workflows().manualOutcome(task.id,'blocked'),
              relaunch:()=>wslLaunchIds.set(run.session,randomUUID()),
              outcome:()=>workflows().active(tab.lastSessionId).outcome,sends:()=>sends,tick:()=>controller.tick()}
          },
          linuxStopFixture(tabId,projectId,working,submittedId) {
            const session=managedTabs.get(tabId).session
            const sessionId=tabsState.tabs.find(t=>t.id===tabId).lastSessionId
            const item=submittedId?deliveryJournal.get(submittedId):deliveryJournal.enqueue({sessionId,source:'github/owner/repo/issue/1',scope:randomUUID(),revision:'a'.repeat(64),text:'inspect'})
            if(!submittedId){deliveryJournal.begin(item.id,()=>true);deliveryJournal.submitted(item.id)}
            let activity='working'
            linuxProof=async()=>working?{digest:'test',activity,offset:1,owner:'fixture'}:null
            let interrupts=0
            setLinuxReviews({slots:()=>[],count:()=>0,has:()=>false,interrupt:()=>{interrupts++},close:()=>{}})
            const grant={id:item.id,projectId,sessionId,taskId:randomUUID()}
            const timer=setTimeout(()=>interruptAutomatic(grant),600000)
            timer.unref()
            automaticTurns.set(tabId,{session,ruleId:'owner',deliveryId:item.id,grant,timer,digest:'test',stopping:false,authorized:()=>true})
            interruptAutomaticProject(projectId,'unrelated')
            if(automaticTurns.get(tabId).stopping)throw new Error('Unrelated rule interrupted investigation')
            return {id:item.id,canStart:()=>automaticProjectReady(projectId),manualInterrupts:()=>interrupts,
              loseProof:()=>holdLinuxTurn(tabId,false),
              observe:(state='working')=>{activity=state;working=true;automaticTurns.get(tabId)?.checkHeld?.()}}
          },
          sessionActivity(tabId, activity) {
            const { session } = managedTabs.get(tabId);
            Object.defineProperty(session, 'activity', { value: activity, configurable: true });
            session.emit('activity');
          },
          sessionScreen(tabId, activity) {
            const { session } = managedTabs.get(tabId);
            Object.defineProperty(session, 'screenActivity', { value: activity, configurable: true });
            session.emit('screen-activity');
          },
          skipWslDistributionCheck() { projectTools().distributionCheck = async () => {}; },
          wslToolFolders(id) { return projectTools().wslToolFolders(id); },
          reserveWslRemoval(guid, path) { return wsl.reservations.reserve(guid, path, true); },
          wslFacts: profileId => ({ worktrees: wslSessionWorktrees(profileId), busy: wslFolderActivity(profileId) }),
          async startWslReviewer(profileId, tabId, snapshot, worker) {
            let openReviewer, roundTimeoutMinutes;
            if (!snapshot) wsl.reviewer = () => ({
              closed: false,
              async call(request, beforeSend) {
                beforeSend?.();
                if (request.op === 'reviewer-turn') roundTimeoutMinutes = request.roundTimeoutMinutes;
                if (worker && request.op === 'reviewer-open') return '/tmp/copilot-local-review-abcdef';
                if (worker === 'dirty-checkout' && request.op === 'reviewer-turn') throw new Error('The private Linux checkout was modified.');
                if (worker && request.op === 'reviewer-close') {
                  if (worker === 'dirty-checkout') throw new TestCleanupError('Could not safely remove the private Linux reviewer checkout.');
                  try { await worker(); } catch (error) { this.closed = true; throw error; }
                }
                if (request.op === 'reviewer-open') return new Promise(resolve => { openReviewer = () => resolve('/tmp/copilot-local-review-abcdef') });
                if (request.op === 'reviewer-close') openReviewer?.();
                return 'reviewed';
              }, close() {},
            });
            if (snapshot) wsl.reviewer = (_target, disconnected) => ({
              call: async () => { disconnected(); throw new Error('Install Linux Node.js in Ubuntu.') },
              close: disconnected,
            });
            setGuestsReady(true);
            app.isReady = () => true;
            const host = wslHostFor(desktopConfig.profiles.find(p => p.id === profileId), () => tabsState.tabs.find(t => t.id === tabId));
            const relay = new WslMeeting(guestMailbox, guestDeps, () => ({ title: 'Linux', tag: 'WSL' }), host);
            const response = await relay.request({ command: 'start', topic: 'Review', text: 'Plan', changes: false,
              ...(snapshot ? { requireCode: true, localReview: { snapshot, untracked: [] } } : {}),
              coWork: false, reviewers: true, prompt: { intent: 'confirm', offset: 0 } }, new AbortController().signal);
            const id = /Meeting ([A-Z0-9]+) is open/.exec(response.message)?.[1];
            const group = id && meetingReviewers.forMeeting(id);
            if (!group) throw new Error(response.message);
            const seat = group.seats.get('one');
            return {
              id: group.id, close: () => relay.close(),
              state() {
                const current = group.seats.get('one') ?? seat;
                return { stage: group.stage, lifecycle: current.lifecycle, tabId: current.tabId, error: current.error, notice: group.notice, roundTimeoutMinutes };
              },
              join() { openReviewer() },
            };
          },
          reviewerTrust: async (prompt, active) => {
            let accepted = 0;
            await trustReviewerFolderOnce({ settledMeetingFolderTrust: async () => prompt,
              acceptMeetingFolderOnce: () => ++accepted === 1 }, () => active);
            return accepted;
          },
          wslHost: (profileId, tabId, root, intent) => wslHostFor(desktopConfig.profiles.find(profile => profile.id === profileId),
            () => tabsState.tabs.find(tab => tab.id === tabId), intent, root),
          wslAttachmentDraft: id => attachmentDraft(otherCliInput.get(id)?.draft ?? promptDrafts.get(id), sessionOutputSequences.get(id)),
          connectWslMeeting(tabId, policy) {
            setGuestsReady(true);
            const tab = tabsState.tabs.find(candidate => candidate.id === tabId);
            const { session } = managedTabs.get(tabId);
            const profile = desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId);
            setTabsState({ ...tabsState, tabs: tabsState.tabs.map(t => t.id !== tabId ? t : {
              ...t, sessionPermissionPreset: t.cli ? null : policy === 'read-only' ? 'read-only' : 'default',
              issueDelivery: policy === 'delivery',
            }) });
            if (policy === 'review') reviewRuns.set(tabId, { session, projectId: profile.id, worked: false, finished: false });
            syncTabState();
            return wslMeetingFor(profile, tab.cli ?? 'copilot', tab.wslWorktree?.path)(session);
          },
          startInvitationHost(tabId, reserved) {
            const { id } = meetingHub.start(meetingParty(tabId), { topic: 'Linux sessions', post: 'Check this change', changes: null });
            for (let index = 0; index < reserved; index++) guestMailbox.invite(id, 'Guest ' + index, null);
            return id;
          },
          mockChatReviewers(reply) {
            const calls = [];
            wsl.reviewer = target => ({
              call: async (request, beforeSend) => {
                beforeSend?.();
                calls.push({ root: target.root, ...request });
                if (request.op === 'reviewer-open') return '/tmp/copilot-local-review-abcdef';
                if (request.op === 'reviewer-turn') return reply ?? 'Linux answer ' + request.turn.round;
              }, close() {},
            });
            return calls;
          },
          createWslCopilot(profileId, intent, worktree, browserProfileId) { return this.createWslCli(profileId, 'copilot', intent, worktree, browserProfileId) },
          async createWslCli(profileId, cli, intent, worktree, browserProfileId) {
            const id = 'tab-' + nextTabSequence++, sessionId = randomUUID();
            const session = new PtySession({ file: 'inert-pty', args: [], cwd: app.getPath('userData'), spawnPty: spawnNodePty,
              sessionId, screenCli: cli, monitorSessionPermissions: false, detectApprovals: true });
            setTabsState(createTab(tabsState, { id, title: 'WSL ' + (cli === 'copilot' ? 'Copilot' : cli),
              cli: cli === 'copilot' ? undefined : cli, wslDistro: desktopConfig.profiles.find(p => p.id === profileId)?.wsl?.name ?? 'Ubuntu', workspaceProfileId: profileId,
              remote: false, lastSessionId: sessionId, sessionPermissionPreset: 'default', sessionPermissionMode: null,
              permissionWarning: null, cliVersion: '1.0.104', canFork: false, launchWorktree: false, autoTitle: false,
              ...(browserProfileId ? { browserProfileId } : {}), ...(worktree ? { wslWorktree: worktree } : {}) }, desktopConfig.maxSessionTabs));
            managedTabs.set(id, { session });
            if (worktree) wslTabWorktrees.set(id, { profileId, root: worktree.path });
            wslLaunchIds.set(session, randomUUID());
            if (intent) wslReviewIntents.set(session, intent);
            wireSessionEvents(id, session);
            await session.start();
            return id;
          },
          wslTools(tabId, { config, sessionId, cli, root, rule } = {}) {
            const found = tabsState.tabs.find(t => t.id === tabId), { session } = managedTabs.get(tabId), own = found.cli ?? 'copilot';
            if (sessionId !== undefined) session.lastKnownSessionId = sessionId;
            setTabsState({ ...tabsState, tabs: tabsState.tabs.map(t => t.id !== tabId ? t : { ...t, lastSessionId: session.lastSessionId,
              ...(t.cli ? { sessionPermissionPreset: null } : {}), ...(config ? { otherCliConfig: config } : {}) }) });
            syncTabState();
            const profile = desktopConfig.profiles.find(p => p.id === found.workspaceProfileId), tools = projectTools();
            const endpoint = wslToolsFor(profile, cli ?? own, root, rule && { action: rule })(session);
            if (!endpoint) return null;
            const ownerId = tools.ownerFor(tabId, profile.id), pane = { kind: 'wsl', terminal: { distro: 'Ubuntu' } }, writes = [];
            tools.project(profile.id).tabs.push({ ...pane, id: 'own', ownerId }, { ...pane, id: 'shared' }, { ...pane, id: 'foreign', ownerId: 'other' },
              { id: 'ssh', kind: 'ssh', ownerId }, { id: 'windows', kind: 'local', ownerId }, { ...pane, id: 'rocky', terminal: { distro: 'Rocky10' }, ownerId });
            tools.splits.set('pane', { profileId: profile.id, parentId: 'own', tab: { ...pane, id: 'pane', ownerId } });
            const state = { writes, during: undefined, terminal: endpoint.terminal, desktop: endpoint.desktop, codexTools: endpoint.codexTools, close: endpoint.close,
              ask: (tool, caller) => endpoint.request({ tool, ...(caller ? { caller } : {}) }, new AbortController().signal),
              replaceProcess() { managedTabs.set(tabId, { session: Object.create(session) }); },
              record(log) {
                tools.recordingOwner = () => ({ profileId: profile.id, owner: ownerId });
                tools.recordings.add(profile.id, ownerId, log);
                return { prompt: () => tools.recordingPromptFor('tool:page', log.id, tabId, true), share: () => tools.shareRecording('tool:page', log.id, tabId, true) };
              } };
            tools.terminals.read = (_, id) => { state.during?.(); return { id, output: 'ready', status: 'running' }; };
            tools.terminals.write = (_, id, text) => writes.push(id + ':' + text);
            broadcastState();
            return state;
          },
          async runOnceSchedule(projectId) {
            const {snapshot}=projectTarget(projectId,'copilot')
            const schedules=new ProjectSchedules(':memory:',{paused:()=>false,busy:()=>false,launch:launchProjectSchedule,changed(){}})
            try {
              const at=Date.now()
              schedules.create({projectId,cli:'copilot',text:'inspect CI',timing:{kind:'once',at}},snapshot,'',at-1)
              await schedules.tick(at)
              await schedules.tick(at+1)
              return schedules.list()[0]
            } finally {schedules.close()}
          },
          async scheduleBeforeRestore(projectId, cli, cancel) {
            if (cli === 'codex') state.resolution.version = null;
            const { snapshot } = projectTarget(projectId, cli);
            let checks = 0, choice;
            await launchProjectSchedule({ id: 'timer', projectId, cli, text: 'inspect CI', snapshot, history: [{ at: Date.now() }] },
              'run', () => !cancel || ++checks < 3, text => { choice = text });
            return choice;
          },
          mockLimits(left) {
            const asked = [], reading = cli => ({ ...emptyCliQuotaSnapshot(cli, true), source: 'check', staleReason: null, updatedAt: new Date().toISOString(),
              windows: left[cli] === undefined ? [] : [{ id: 'five_hour', label: '5h', usedPercent: 100 - left[cli], remainingPercent: left[cli], windowMinutes: 300, resetsAt: null }] });
            const read = new Set();
            desktopConfig.showCliUsage = true;
            setCliQuotaService({
              ...Object.fromEntries(['noteRegularTabOpened', 'noteRegularTabExited', 'noteTabActivityCompleted', 'noteWindowVisibility', 'noteSettingsOpen'].map(name => [name, () => {}])),
              bridge: { retireTabTokens: () => {} }, prepareStatusLineSpawn: async () => ({ prepared: null, skipReason: null }),
              snapshot: () => emptyCliQuotasState(desktopConfig.showCliUsage), setEnabled: async () => {}, invalidateCopilotContext: async () => {}, stop: async () => {},
              reading: cli => read.has(cli) ? reading(cli) : null, asked: cli => read.has(cli) ? { at: Date.now(), answered: true } : undefined,
              readLimits: async cli => { asked.push(cli); read.add(cli) } });
            return asked;
          },
          async addBackgroundReviewer(profileId, hostTabId, id = 'tab-' + nextTabSequence++, cli = 'claude') {
            const session = new PtySession({ file: 'inert-pty', args: [], cwd: app.getPath('userData'), env: process.env, spawnPty: spawnNodePty, sessionId: null, discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            managedTabs.set(id, { session });
            setTabsState(createBackgroundTab(tabsState, {
              id, title: 'Review · Claude Code', cli, workspaceProfileId: profileId,
              sessionPermissionPreset: null, sessionPermissionMode: null, permissionWarning: null,
              remote: false, cliVersion: '2.1.0', lastSessionId: null, canFork: false, launchWorktree: false, autoTitle: false,
              tempReviewer: { groupId: 'g-test', hostTabId, seatId: cli, cli, repository: 'o/r', prLabel: 'Meeting T1', prNumber: null, prUrl: null, meetingId: 'T1' },
            }));
            syncTabState();
            broadcastState();
            refreshMenus();
            wireSessionEvents(id, session);
            await session.start();
            return id;
          },
          setUnresolvedCopilot() { state.resolution = { ...state.resolution, version: null }; },
          enableTasks: (tabId,supported=true) => {
            app.isReady = () => true;
            tabsState.tabs.find(t => t.id === tabId).cliVersion = typeof supported === 'string' ? supported : supported ? '1.0.129' : null;
            workflows();deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite')));
          },
          workflowNotice: operationNotice,
          failNextTaskSave() {
            const store = workflows(), original = store.submitted;
            store.submitted = function() { store.submitted = original; throw new Error('private-write-error') }
          },
          setTemporaryReviewer(tabId) { tabsState.tabs.find(t=>t.id===tabId).tempReviewer = {groupId:'test',seatId:'hidden'} },
          invalidateWslWorktree(tabId) { tabsState.tabs.find(t => t.id === tabId).invalidWslWorktree = true },
          canFollowUp(sessionId) { return !!followupPermission(workflows().active(sessionId)) },
          captureWorkflowNotifications:()=>{Notification.enabled=true;desktopConfig.notifications=true;workflowNotifications.prime(attentionItems());setWorkflowAttentionReady(true);return Notification.shown},
          flushWorkflowNotifications:()=>workflowNotifications.flush(),
          seedWorkflowHistory:count=>{const store=workflows();for(let n=0;n<count;n++){const task=store.submitted('history-'+n,'project','R'.repeat(3800));store.report(task.sessionId,{taskId:task.id,assignmentId:task.assignmentId,scopeRevision:1,outcome:'ready',summary:'S'.repeat(1000)});if(n<Math.floor(count*0.9))store.finish(task.id,'completed')}},
          workflowBroadcastReads:active=>{setWorkflowAttentionReady(active);const store=workflows(),original=store.list;let calls=0;store.list=function(){calls++;return original.call(this)};try{broadcastState()}finally{store.list=original}return calls},
          automaticPaste: (tabId,authorized) => sendSessionTask(tabId,'bounded automatic continuation',true,{
            beforePaste:authorized,beforeEnter:authorized,aborted:()=>meetingReader(tabId).cancelExpectedDesktopPrompt(),
          }),
          checkDeliverySlots(projectId,legacy,recover) {
            const tab=tabsState.tabs.find(t=>t.workspaceProfileId===projectId&&t.issueDelivery);
            if(!tab)throw new Error('Delivery tab not marked');
            const before=tabsState,previous=automations;
            try{
              setAutomations({paused:()=>false,projectLimits:()=>({limit:1}),reviewerCapacityChanged:()=>{}});
              const other={...tab,id:'ordinary',cli:'codex',issueDelivery:undefined,ownsLaunchWorktree:true,launchWorktreePath:tab.launchWorktreePath+'-other'};
              setTabsState({...before,tabs:[{...tab,status:'running'},other]});
              writeProfileTabsIntoConfig();
              const profile=desktopConfig.profiles.find(p=>p.id===projectId);
              let saved=profile.tabs.find(t=>t.issueDelivery);
              if(legacy){
                delete saved.issueDelivery;
                const ordinary=profile.tabs.find(t=>t!==saved);
                if(!ordinary)throw new Error('Missing ordinary tab');
                delete ordinary.issueDelivery;
                // A new ordinary tab may share the old naming convention but has an explicit marker.
                profile.tabs.push({...ordinary,launchWorktreePath:saved.launchWorktreePath,issueDelivery:false});
                if(recover){
                  // First boot has no controller. Persist the restored tabs and reload the saved values.
                  restoreDeliveryMarkers(null);
                  setTabsState({...before,tabs:[]});
                  for(const candidate of profile.tabs)addDormantSessionTab(profile,candidate);
                  writeProfileTabsIntoConfig();
                  profile.tabs=JSON.parse(JSON.stringify(profile.tabs));
                  saved=profile.tabs[0];
                  if(saved.issueDelivery!==true||profile.tabs[1].issueDelivery!==undefined||profile.tabs[2].issueDelivery!==false)
                    throw new Error('Lost delivery, unknown or ordinary identity during failed open');
                }
                restoreDeliveryMarkers(legacy);
                if(profile.tabs.some(t=>t!==saved&&t.issueDelivery))throw new Error('Marked unrelated worktree');
                setTabsState({...before,tabs:[]});
                addDormantSessionTab(profile,saved);
                tabsState.tabs[0].status='running';
                const active=automaticSlots(projectId).size,canStart=automaticProjectReady(projectId);
                tabsState.tabs[0].status='completed';
                return {active,canStart,stopped:automaticSlots(projectId).size,canRestart:automaticProjectReady(projectId)};
              }
              const pending={projectId,tabId:tab.id};
              pendingAutomaticLaunches.add(pending);
              automaticTurns.set(tab.id,{grant:{projectId}});
              const active=automaticSlots(projectId).size;
              automaticTurns.delete(tab.id);pendingAutomaticLaunches.delete(pending);
              const canStart=automaticProjectReady(projectId),sameTab=automaticProjectReady(projectId,tab.id),otherTab=automaticProjectReady(projectId,other.id);
              setTabsState({...before,tabs:[{...tab,status:'completed'},other]});
              const stopped=automaticSlots(projectId).size;
              setTabsState({...before,tabs:[]});
              addDormantSessionTab(profile,saved);
              tabsState.tabs[0].status='approval-needed';
              return {active,canStart,sameTab,otherTab,stopped,restored:automaticSlots(projectId).size};
            }finally{setTabsState(before);setAutomations(previous)}
          },
          issueController: async () => new WorkflowAutomations(join(app.getPath('userData'),'fixture-issue.sqlite'),{
            api:await githubCliApi(app.getPath('userData')), changed:()=>{}, interrupt:()=>{},
            scopeKey:automationScope, ready:automaticProjectReady, launch:launchAutomationTask,
          }),
          trustIssueRepo: async root => {
            const scan = await scanRepoConfig(await meetingGitRunner(), root);
            if(!scan.items.length) throw new Error('Expected reviewable settings');
            await gitTrustStore().trust(root, scan.hash);
          },
          launchIssue: async (projectId, cli, head) => {
            app.isReady=()=>true; refreshCopilotResolutionIfChanged=async()=>{};
            workflows(); deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite')));
            getModelCatalog=async()=>[{id:'model',label:'Model',efforts:['high']}];
            prepareIssueSkills=async()=>{};
            guestMcp.url=()=>'http://127.0.0.1:10000/mcp';
            copilotCapabilities.supportedOptions.push('--interactive');
            if(cli==='antigravity')otherCliHelp=async()=> 'Options: --model --prompt-interactive';
            const delivery=cli==='auto'?{cli,model:'',reasoningEffort:''}:{cli,model:'model',reasoningEffort:cli==='antigravity'?'':'high'};
            const rule={id:randomUUID(),revision:randomUUID(),projectId,repository:'owner/repo',template:'assigned-issue',delivery};
            const api=await githubCliApi(app.getPath('userData'));
            const [event]=await readAutomationEvents(api,rule.repository,rule.template);
            return launchAutomationTask(rule,{...event,head},()=>true);
          },
          checkoutFailure,
          serveRuleFetch: async (folder, fetching) => {
            const runner = await meetingGitRunner(), instead = 'url.' + folder.replaceAll(String.fromCharCode(92), '/') + '.insteadOf=https://github.com/owner/repo.git';
            const redirected = Object.create(runner, { run: { value: options => {
              if (options.args[0] !== 'fetch') return runner.run(options);
              fetching?.(options.timeoutMs);
              return runner.run({ ...options, args: ['-c', instead, ...options.args] });
            } } });
            meetingGitRunner = async () => redirected;
          },
          launchInvestigation: (projectId,head,authorized) => {
            app.isReady=()=>true;state.resolution.version='1.0.129';refreshCopilotResolutionIfChanged=async()=>{};workflows();deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite')));
            const rule={id:randomUUID(),revision:randomUUID(),projectId,repository:'owner/repo',scopeKey:automationScope(projectId)};
            return launchAutomationTask(rule,{key:'github/owner/repo/issue/1',version:'a'.repeat(64),actorId:7,at:Date.now(),title:'Investigate issue',body:'Investigate token=fixture-secret',head,branch:'main'},authorized);
          },
          launchRuleEvent: (rule,eventKey,version,title,head,authorized) => {
            app.isReady=()=>true;state.resolution.version='1.0.129';refreshCopilotResolutionIfChanged=async()=>{};workflows();deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite')));
            return launchAutomationTask({...rule,scopeKey:rule.scopeKey??automationScope(rule.projectId)},{key:eventKey,version,actorId:7,at:Date.now(),title,body:'Investigate concurrent run',head,branch:'main'},authorized);
          },
          interruptAutomaticTurn: (tabId) => {
            const run = automaticTurns.get(tabId);
            if (run) interruptAutomatic(run.grant);
          },
          pauseAutomaticProject: (projectId) => interruptAutomaticProject(projectId),
          setGithubApi: (fn) => setTestGithubApi(fn),
          setProjectOriginOverride: (origin) => setTestProjectOrigin(origin),
          startPrReviewForTest: (url, profileId) => {
            app.isReady = () => true;
            state.resolution.version = '1.0.129';
            refreshCopilotResolutionIfChanged = async () => {};
            workflows();
            deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite')));
            return startPrReview(url, profileId);
          },
          sweepReviewerAreasForTest: () => { app.isReady = () => true; return sweepReviewerAreas(); },
          holdReservationSaveForTest: (fail = false) => {
            const store = reviewReservations();
            const original = store.save;
            let release;
            const held = new Promise((resolve) => { release = resolve; });
            store.save = async function () { store.save = original; await held; if (fail) throw new Error('The disk is full'); return original.call(store); };
            return () => release();
          },
          reviewReservationIdsForTest: () => (reviewReservations()?.list() ?? []).map((record) => record.launchId),
          reviewLaunchIdsForTest: () => ({ live: [...reviewLaunches], run: [...currentRunReviewLaunchIds] }),
          openFollowupsForTest: () => {
            app.isReady = () => true;
            workflows();
            deliveryJournal ?? setDeliveryJournal(new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite')));
            return openFollowups();
          },
          seedHeldInputForTest: (tabId, items) => { heldInput.set(tabId, [...items]); },
          setDesktopSendStarting: (id, starting) => { if (starting) desktopSendsStarting.add(id); else desktopSendsStarting.delete(id); },
          readHeldInputForTest: (tabId) => heldInput.get(tabId),
          desktopSendTick: () => desktopSendTick(),
          reopenSchedules() {
            scheduleStore?.close();
            setScheduleStore(null);
            reconcileDesktopSends();
          },
          insertDesktopText(tabId, text) {
            writePromptPaste(tabId, managedTabs.get(tabId).session, taskPasteSequence(text));
          },
          expireReceiptWait(tabId) {
            const pending = wslPromptRecovery.get(promptDrafts.get(tabId));
            if (pending?.waitingSince === undefined) throw new Error('Missing receipt wait');
            pending.waitingSince -= 31000;
          },
          refuseNextDesktopJournalBegin: (beforeRefusal) => {
            const journal = deliveryJournal, begin = journal.begin;
            journal.begin = () => { journal.begin = begin; beforeRefusal(); return null; };
          },
          simulateLinuxPrompt(tabId, read, realScreen = false, Relay, toolsOnlyVersion) {
            app.isReady = () => true;
            const session = managedTabs.get(tabId).session;
            const tab = tabsState.tabs.find(t => t.id === tabId);
            const location = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId).wsl;
            const control = { screen: 'empty', connected: true, partial: false, expired: false, recipient: 'wsl:' + 'a'.repeat(64),
              root: tab.wslWorktree?.path ?? location.root };
            const relay = {
              sessionId: tab.lastSessionId, target: { ...location, get root() { return control.root } },
              get connected() { return control.connected; },
              get partial() { return control.partial; },
              get awaitingRefresh() { return control.connected && (control.partial || control.expired); },
              get status() { return control.expired ? null : this.last; },
              recipient: () => control.recipient,
              async probe(options) {
                if (options.fresh) control.expired = false;
                return this.last = control.partial ? null : await read(options);
              }
            };
            const relays = toolsOnlyVersion ? wslGitQuestionRelays : wslPromptRelays;
            if (Relay) {
              const live = new Relay({ get started() { return control.connected }, target: relay.target, call: read }, wslMeetings.get(session) ?? {}, tab.lastSessionId);
              relays.set(session, live);
              Object.defineProperty(control, 'recipient', { get: () => live.recipient(tab.workspaceProfileId) });
            } else relays.set(session, relay);
            const displayed = () => {
              const text = spawns.at(-1).written.findLast(data => data.startsWith('/rename ') || data.includes('Copilot CLI Desktop'));
              return text?.startsWith('/rename ') ? text : text?.slice(6, -6);
            };
            if (!realScreen) Object.defineProperties(session, {
              bracketedPaste: { get: () => true },
              screenActivity: { get: () => control.screen === 'approval' ? 'approval-needed' : 'idle' },
              idleCopilotPrompt: { get: () => control.screen }, settledCopilotPrompt: { get: () => control.screen },
              wslPasteComposer: { get: () => control.screen === 'empty' ? { state: 'empty' } : session.composer },
              copilotInputFrame: { get: () => control.screen === 'draft' ? { empty: false, controls: '', outside: '',
                body: displayed()?.split('\\n') ?? [] } : null },
              composer: { get: () => control.screen === 'draft' ? { state: 'text', cursorAtEnd: true,
                text: displayed()?.replace(/\\s+/g, '') ?? '' } : null }
            });
            setTabsState({ ...tabsState, tabs: tabsState.tabs.map(t => t.id === tabId ? { ...t, cliVersion: toolsOnlyVersion ?? '1.0.129', wslSkills: ['review-pr'] } : t) });
            syncTabState();
            sessionLastOutputAt.delete(tabId);
            return control;
          },
          keepGoingDue: (tabId) => { const loop = keepGoingLoops.get(tabId); if (loop) loop.dueAt = Date.now(); },
          expireDesktopSend: (tabId) => { const run = desktopSendTurns.get(tabId); if (run) desktopSendConfirmExpired(tabId, run.deliveryId); },
          watchJournalAnswers: () => { const seen = []; const journal = deliveryJournal, answered = journal.answered.bind(journal); journal.answered = (id) => { seen.push(scheduleStore?.list().map(s => s.endReason) ?? []); return answered(id); }; return seen; },
          reviewerTaskHas: (taskId) => reviewerTasks.has(taskId),
          reservationList: () => { app.isReady = () => true; return reviewReservations()?.list() ?? []; },
          meetingIsGathering: (meetingId) => meetingHub.isGathering(meetingId),
          setupHiddenMeetingReviewerForTest: async ({ profileId, projectPath, commit, cli = 'claude' }) => {
            app.isReady = () => true;
            setGuestsReady(true);
            const hostInvite = guestMailbox.invite('', 'Outside Host', null, { kind: 'host', folder: projectPath });
            const started = meetingHub.start({ tabId: hostInvite.seat.id, title: 'Outside Host (guest)', folder: projectPath }, { topic: 'audit', post: 'Plan v1', changes: null });
            guestMailbox.started(hostInvite.seat, started.id);
            meetingHub.hold(started.id);
            const group = meetingReviewers.create({
              meetingId: started.id,
              hostTabId: null,
              profileId,
              projectPath,
              reviewers: [{ id: cli, name: cli, label: 'Claude Code', cli, config: {} }],
              allowAll: false,
            });
            const seat = group.seats.get(cli);
            if (!commit) {
              return { meetingId: started.id, groupId: group.id, seatId: seat.id, guestSeatId: '', tabId: null, checkoutPath: null };
            }
            group.stage = 'starting';
            group.commit = commit;
            const store = reviewReservations();
            const runner = await meetingGitRunner();
            const area = planReviewerArea(reviewerAreaBase());
            const launchId = basename(area.root);
            seat.launchId = launchId;
            seat.area = area;
            await store.reserve({ launchId, repository: 'meeting/' + started.id, number: 1, reviewer: 'meeting:' + group.id + ':' + seat.id + ':' + seat.generation, project: projectPath, root: area.root, checkout: area.checkout, ref: area.ref });
            await makeReviewerArea(area);
            await prepareMeetingReviewWorktree(runner, projectPath, area, commit);
            const { seat: guest } = guestMailbox.invite(started.id, 'Claude Code', null, { managed: true });
            seat.guestSeatId = guest.id;
            guestMailbox.joined(guest);
            meetingHub.join({ tabId: guest.id, title: 'Claude Code (guest)', folder: null }, started.id, { role: null });
            meetingReviewers.seatJoined(guest.id);
            const tabId = 'tab-' + (nextTabSequence++);
            const session = new PtySession({ file: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: area.checkout, env: process.env, spawnPty: reviewerPty(tabId), discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            setTabsState(createBackgroundTab(tabsState, {
              id: tabId,
              title: 'Meeting ' + started.id + ' · Claude Code',
              cli,
              workspaceProfileId: profileId,
              sessionPermissionPreset: null,
              sessionPermissionMode: null,
              permissionWarning: null,
              remote: false,
              cliVersion: '1.0.0',
              lastSessionId: null,
              privateOverrides: true,
              canFork: false,
              launchWorktree: false,
              autoTitle: false,
              tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: null, cli, repository: 'local', prLabel: 'Meeting ' + started.id, prNumber: null, prUrl: null, meetingId: started.id },
            }));
            managedTabs.set(tabId, { session });
            seat.tabId = tabId;
            wireSessionEvents(tabId, session);
            await queueTabTransition(tabId, () => session.start());
            settleMeetingReviewerGate(group);
            syncTabState();
            broadcastState();
            return { meetingId: started.id, groupId: group.id, seatId: seat.id, guestSeatId: guest.id, tabId, checkoutPath: area.checkout };
          },
          waitForReviewerTimeout: async (groupId, exited) => {
            const group = tempReviewers.group(groupId);
            const seat = group.requiredSeats.values().next().value;
            const stalled = Promise.withResolvers();
            let reads = 0;
            loadForgeEvidenceForGroup = async () => ++reads === 1 ? stalled.promise : { supported: false };
            startTempSeatRoundTimer(group, seat, 100);
            if (exited) {
              spawns.at(-1).emitExit();
            } else {
              // An idle read owns the queue. A sibling receipt and the deadline check both queue behind it.
              const sibling = { ...seat, id: 'second', tag: '[Second]', tabId: null, area: null, launchId: '' };
              group.requiredSeats.set(sibling.id, sibling);
              seat.submittedReceipt = { kind: 'approved', itemType: 'review', remoteId: 1 };
              void reconcileTempReviewerSeatEvidence(group, seat, 'idle');
              void submitSeatReceipt(sibling, { kind: 'approved', itemType: 'review', remoteId: 2 },
                () => reconcileTempReviewerSeatEvidence(group, sibling, 'receipt'));
            }
            const slotsDuringVerification = hiddenReviewerSlotsInUse();
            const first = JSON.parse((await waitGroupTempReviewers(group, 3)).message);
            const settled = first.allSeatsSettledForRound ? first : JSON.parse((await waitGroupTempReviewers(group, 3)).message);
            stalled.resolve({ supported: false });
            await new Promise(resolve => setImmediate(resolve));
            return JSON.stringify({ first, settled, reads, slotsDuringVerification, claims: [...group.claimedEvidenceKeys], verdict: seat.lifecycle });
          },
          async startLinuxPrForTest(profileId, mode, onClose) {
            const profile = desktopConfig.profiles.find(p => p.id === profileId);
            const head = 'a'.repeat(40), base = 'b'.repeat(40), url = 'https://github.com/owner/repo/pull/1';
            const { group } = tempReviewers.createGroup({
              hostTabId: null, hostSessionId: null, profileId, projectPath: profile.wsl.root, head, base,
              repository: 'owner/repo', prLabel: 'PR #1', prNumber: 1, prUrl: url, marker: DEFAULT_PR_MARKER,
              reviewers: [{ id: 'one', name: 'Claude', label: 'Claude Code', tag: '[Claude Code]', cli: 'claude', config: {} }],
              allowAll: false, origin: 'https://github.com/owner/repo.git',
            });
            const checked = {
              inspection: { complete: true, modifiedAgentConfigs: [], presentAgentConfigObjects: [] },
              pin: { head, base, identity: 'c'.repeat(64), repository: 'https://github.com/owner/repo' },
              snapshot: { head, base, sameRepo: true, actorId: 77, forge: 'github', open: true, merged: false, items: [],
                pull: { number: 1, headRef: 'task', baseRef: 'main', headRepo: 'owner/repo', baseRepo: 'owner/repo' } },
            };
            testLinuxPulls.set(group, { pull: { head, base, url }, checked, current: () => true,
              client: async () => ({ call: async () => checked }) });
            wsl.reviewer = () => ({
              closed: false,
              async call(request, beforeSend) {
                if (request.op === 'reviewer-close') {
                  beforeSend?.();
                  this.interrupt?.();
                  let result;
                  try { result = await onClose(); } catch (error) { this.closed = true; throw error; }
                  if (result === 'cleanup-error') throw new TestCleanupError('Could not safely remove the private Linux reviewer checkout.');
                  return;
                }
                if (mode === 'never-sent') throw new Error('Not connected');
                beforeSend?.();
                if (request.op === 'reviewer-open') return '/tmp/copilot-local-review-abcdef';
                if (mode === 'active') return new Promise((_, reject) => { this.interrupt = () => reject(new Error('Interrupted')); });
                throw new Error('Reviewer turn interrupted');
              }, close() {},
            });
            group.consentGranted = true;
            group.stage = 'active';
            broadcastState();
            await launchTestReviewer(group, group.requiredSeats.get('one'), profile);
            return group.id;
          },
          holdLinuxPrHandover(groupId) {
            const group = tempReviewers.group(groupId);
            const gate = Promise.withResolvers(), locked = Promise.withResolvers();
            void withTempSeatArea(group.requiredSeats.get('one'), async () => { locked.resolve(); await gate.promise; });
            return { locked: locked.promise, unlock: gate.resolve, advance: () => advanceGroupTempReviewers(
              group, group.projectPath, group.head, group.base, 'Superseding round', { force: true, wsl: testLinuxPulls.get(group) }) };
          },
          setupTempReviewerForTest: async ({ profileId, projectPath, commit, base = commit, cli = 'claude', secondApproved = false, starting = false }) => {
            app.isReady = () => true;
            const created = tempReviewers.createGroup({
              hostTabId: null,
              hostSessionId: null,
              profileId,
              projectPath,
              repository: 'owner/repo',
              prLabel: 'PR #1',
              prNumber: 1,
              prUrl: 'https://github.com/owner/repo/pull/1',
              marker: DEFAULT_PR_MARKER,
              head: commit,
              base,
              reviewers: [{ id: cli, name: cli, label: 'Claude Code', tag: '[Claude Code]', cli, config: {} },
                ...(secondApproved ? [{ id: 'other', name: 'Codex CLI', label: 'Codex CLI', cli: 'codex', config: {} }] : [])],
              ...(base !== commit && { refs: { headRef: 'feature', baseRef: 'main' } }),
              allowAll: false,
              origin: 'https://github.com/owner/repo.git',
            });
            const { group } = created;
            group.consentGranted = true;
            group.stage = starting ? 'starting' : 'active';
            const seat = group.requiredSeats.get(cli);
            if (secondApproved) {
              const other = group.requiredSeats.get('other');
              other.checkedOut = commit;
              other.checkedOutBase = base;
              tempReviewers.recordSeatOutcome(other, 'approved');
            }
            const store = reviewReservations();
            const runner = await meetingGitRunner();
            const area = planReviewerArea(reviewerAreaBase());
            const launchId = basename(area.root);
            seat.launchId = launchId;
            seat.area = area;
            seat.checkedOut = commit;
            seat.checkedOutBase = base;
            await store.reserve({ launchId, repository: 'owner/repo', number: 1, reviewer: 'temp:' + group.id + ':' + seat.id, project: projectPath, root: area.root, checkout: area.checkout, ref: area.ref });
            await makeReviewerArea(area);
            await prepareMeetingReviewWorktree(runner, projectPath, area, commit);
            const tabId = 'tab-' + (nextTabSequence++);
            const session = new PtySession({ file: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: area.checkout, env: process.env, spawnPty: reviewerPty(tabId), discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            setTabsState(createBackgroundTab(tabsState, {
              id: tabId,
              title: 'Review PR #1 · Claude Code',
              cli,
              workspaceProfileId: profileId,
              sessionPermissionPreset: null,
              sessionPermissionMode: null,
              permissionWarning: null,
              remote: false,
              cliVersion: '1.0.0',
              lastSessionId: null,
              privateOverrides: true,
              canFork: false,
              launchWorktree: false,
              autoTitle: false,
              tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: null, cli, repository: 'owner/repo', prLabel: 'PR #1', prNumber: 1, prUrl: 'https://github.com/owner/repo/pull/1' },
            }));
            managedTabs.set(tabId, { session });
            seat.tabId = tabId;
            seat.lifecycle = 'running';
            wireSessionEvents(tabId, session);
            await queueTabTransition(tabId, () => session.start());
            syncTabState();
            broadcastState();
            return { groupId: group.id, seatId: seat.id, tabId, checkoutPath: area.checkout };
          },
          seedUnboundReviewReservationForTest: async ({ number, projectPath, isolatedSessionId = null, boundTaskSessionId = null, profileId = 'profile' }) => {
            app.isReady = () => true;
            const store = reviewReservations();
            const area = planReviewerArea(reviewerAreaBase());
            const launchId = basename(area.root);
            await store.reserve({ launchId, repository: 'owner/repo', number, reviewer: '77', project: projectPath, root: area.root, checkout: area.checkout, ref: area.ref });
            await makeReviewerArea(area);
            if (isolatedSessionId) {
              await mkdir(join(area.root, 'home', 'session-state', isolatedSessionId), { recursive: true });
            }
            if (boundTaskSessionId) {
              const task = workflows().submitted(boundTaskSessionId, profileId, 'Review #' + number);
              await store.bind(launchId, task.id);
            }
            collectKnownReviewerSessionIds();
            return launchId;
          },
          resetRuntimeForColdStartForTest: async () => {
            await stopAllSessions();
            await configWriteQueue.catch(() => {});
            setTabsState({ tabs: [], activeTabId: null });
            profilesWithSessionTabs.clear();
            unrestoredProfileTabs.clear();
            lastFocusedWorkspaceTab.clear();
            knownReviewerSessionIds.clear();
            knownUnboundReviewerReservations.clear();
            unverifiedProvenanceLaunchIds.clear();
            currentRunReviewLaunchIds.clear();
            setStartupConfigPending(false);
            setLegacyTabSanitizationUnflushed(false);
            setConfigRecoveryHold(false);
            setConfigWritesBlocked(false);
            pendingFallbackExclusiveCreate = false;
            workflowStore?.close();
            setWorkflowStore(null);
            setWorkflowError(null);
            setReservations(null);
            syncTabState();
          },
          runStartupConfigAndSweepForTest: async (options = {}) => {
            app.isReady = () => true;
            setStartupConfigPending(true);
            collectKnownReviewerSessionIds();
            if (options.earlySweepBeforeConfigRead) {
              await sweepReviewerAreas();
            }
            const recoveryOps = (options.afterRecoveryRevalidation || options.afterBackupRename || options.beforeFallbackCopy) ? (() => {
              let statFired = false;
              let renameFired = false;
              let copyFired = false;
              return {
                ...(options.afterRecoveryRevalidation ? {
                  stat: async (targetPath, ...rest) => {
                    if (!statFired && String(targetPath).includes('desktop.json.corrupt-') && !existsSync(String(targetPath))) {
                      statFired = true;
                      await options.afterRecoveryRevalidation();
                    }
                    return stat(targetPath, ...rest);
                  },
                } : {}),
                ...(options.afterBackupRename ? {
                  rename: async (oldPath, newPath) => {
                    const { rename: fsRename } = await import('node:fs/promises');
                    await fsRename(oldPath, newPath);
                    if (!renameFired && String(oldPath) === configPath()) {
                      renameFired = true;
                      await options.afterBackupRename();
                    }
                  },
                } : {}),
                ...(options.beforeFallbackCopy ? {
                  rename: async () => {
                    throw Object.assign(new Error('transient share lock'), { code: 'EBUSY' });
                  },
                  copyFile: async (srcPath, destPath, mode) => {
                    if (!copyFired && String(srcPath) === configPath()) {
                      copyFired = true;
                      await options.beforeFallbackCopy();
                    }
                    const { copyFile: fsCopyFile } = await import('node:fs/promises');
                    await fsCopyFile(srcPath, destPath, mode);
                  },
                } : {}),
              };
            })() : undefined;
            const { migrated, recovery } = await loadDesktopConfigWithRecovery(undefined, options.betweenReadAndRecovery, recoveryOps);
            const sanitized = sanitizeLegacyReviewerTabsInConfig(desktopConfig);
            if (sanitized) setLegacyTabSanitizationUnflushed(true);
            syncWorkspaceState();
            if (options.betweenLoadAndStartupSave) {
              await options.betweenLoadAndStartupSave();
            }
            const originalPersist = persistConfig;
            if (options.failSave) {
              persistConfig = async () => { throw new Error('ENOSPC: simulated settings write failure'); };
            }
            try {
              await saveSettingsAtStartup(migrated || sanitized);
            } finally {
              persistConfig = originalPersist;
              setStartupConfigPending(false);
            }
            await sweepReviewerAreas();
            return { ...recovery, writesBlocked: configWritesBlocked };
          },
          interruptOwnedTurn: (tabId,foreign) => {
            const tab=tabsState.tabs.find(t=>t.id===tabId),session=managedTabs.get(tabId).session;
            const grant={id:randomUUID(),sessionId:tab.lastSessionId,projectId:tab.workspaceProfileId};
            const delivery=deliveryJournal.enqueue({sessionId:grant.sessionId,source:'github/interrupt',revision:'v1',scope:grant.id,text:'Automatic work'});
            deliveryJournal.begin(delivery.id,()=>true);deliveryJournal.submitted(delivery.id);
            const current=foreign?'${FORK}':grant.sessionId;
            setTabsState(setTabSessionId(tabsState,tabId,current));session.lastKnownSessionId=current;session.bindingState={kind:'bound',sessionId:current,deliveryReady:true};
            const timer=setTimeout(()=>{},100000);timer.unref();automaticTurns.set(tabId,{deliveryId:delivery.id,grant,session,timer,stopping:false,authorized:()=>false});
            interruptAutomatic(grant);endAutomatic(tabId,false);
          },
          meetingWriteTime: now => { meetingWrites.now = () => now },
          meetingWrite: async(id,path,text)=>{meetingHub.effects.write(id,path,text);await meetingWrites.get(id);return meetingWrites.hasFailure(id)},
          holdMeetingWrite,
          flushMeetingWrites: async id => { await meetingWrites.get(id) },
          composedPaste: tabId=>sendSessionTask(tabId,'Person-composed task'),
          composedCommand: tabId=>sendSessionCommand(tabId,'/add-dir example'),
          makeBindingUnreadable: tabId=>{managedTabs.get(tabId).session.bindingReader.read=async()=>{throw new Error('Temporary inventory failure')}},
          corruptHandoff: (tabId,corrupt=true)=>{
            const sessionId=tabsState.tabs.find(t=>t.id===tabId).lastSessionId;
            const d=deliveryJournal.enqueue({sessionId,source:'fixture/read-failure',revision:'v1',scope:'fixture',text:'Safe body'});
            deliveryJournal.begin(d.id,()=>true);deliveryJournal.submitted(d.id);
            if(corrupt)deliveryJournal.db.prepare('UPDATE deliveries SET body=? WHERE id=?').run('token=fixture-secret',d.id);
          },
          followupReadyFor: tabId=>{app.isReady=()=>true;const tab=tabsState.tabs.find(t=>t.id===tabId),task=workflows().submitted(tab.lastSessionId,tab.workspaceProfileId,'Readiness fixture');return followupReady({taskId:task.id,sessionId:task.sessionId,projectId:task.projectId})},
          seedFailedReviewer: (tabId, profileId, projectPath) => {
            const group = meetingReviewers.create({
              meetingId: meetingHub.meetingOf(tabId).id, hostTabId: tabId, profileId, projectPath,
              reviewers: [{ id: 'seat-a', name: 'Claude', label: 'Claude Code', cli: 'claude', config: {} }], allowAll: false,
            });
            group.stage = 'active';
            const seat = group.seats.get('seat-a');
            meetingReviewers.failSeat(seat, seat.generation, 'Did not join.');
          },
          localReviewForTest: () => ({
            ready() { setGuestsReady(true); nativeHosts.options.startReviewers = async () => 'Fixture reviewer'; },
            hostSeat(tabId) {
              const seat = nativeHosts.seatOf(tabId);
              return seat ? { id: seat.id, meetingId: seat.meetingId, closed: seat.closed, folder: seat.folder, native: seat.native === true } : null;
            },
            hosting: tabId => nativeHosts.hosting(tabId),
            savedSeats: () => guestMailbox.serialize(),
            seedCopilotReviewer(meetingId, hostTabId, reviewerTabId, profileId, projectPath, commit) {
              const group = meetingReviewers.create({ meetingId, hostTabId, profileId, projectPath, allowAll: false,
                reviewers: [{ id: 'seat-copilot', name: 'Copilot', label: 'Copilot CLI', cli: 'copilot', launch: {}, permissionPreset: 'read-only' }] });
              group.stage = 'active';
              group.commit = commit;
              Object.assign(group.seats.get('seat-copilot'), { tabId: reviewerTabId, lifecycle: 'joined' });
              meetingHub.join({ tabId: reviewerTabId, title: 'Copilot CLI', folder: null }, meetingId, {});
            },
            answer(tabId, text, turn) {
              const items = meetingOutbox['queues']?.get(tabId)?.items ?? [];
              const item = items.filter((entry) => entry.kind !== 'add-dir').at(-1);
              if (!item) throw new Error('No pending delivery');
              meetingOutbox.cancel(item.meetingId, tabId);
              completeMeetingTurn(tabId, item, text, turn(item));
            },
            meetingOpen: meetingId => meetingHub.isOpen(meetingId),
            failReviewer(meetingId, seatId) {
              const seat = meetingReviewers.forMeeting(meetingId).seats.get(seatId);
              meetingReviewers.seatExited(seat, seat.generation, 'The session ended.');
            },
          }),
          meetingStartFailures,
          meetingCommand: (tabId, command, sessionId, text = 'Test proposal body', options = {}) => {
            const { signal, startReceipt, ...details } = options;
            return handleMeetingCommand(tabId, command, { topic: 'Test proposal', text, changes: null, ...details,
              ...(sessionId === undefined ? {} : { sessionId }) }, signal, startReceipt);
          },
          guestMeetingForTest: () => ({
            tagTab(tabId, tag) { meetingTabTags.set(tag, tabId); },
            startHost(name, folder, coWork, topic, post) {
              setGuestsReady(true);
              const { seat } = guestMailbox.invite('', name, null, { kind: 'host', folder });
              const started = guestDeps.start(seat, topic, post, null, coWork);
              if ('error' in started) throw new Error(started.error);
              guestMailbox.started(seat, started.meetingId);
              return { seatId: seat.id, meetingId: started.meetingId };
            },
            joinGuest(meetingId, name, tag) {
              setGuestsReady(true);
              const { seat } = guestMailbox.invite(meetingId, name, null);
              if (tag !== null) guestMailbox.setDesktopTag(seat, tag);
              const failure = guestDeps.join(seat);
              if (!failure) guestMailbox.joined(seat);
              return { seatId: seat.id, failure };
            },
            rebindTag(seatId, tag) {
              const seat = guestMailbox.seat(seatId);
              if (!seat) throw new Error('Unknown seat');
              if (guestMailbox.setDesktopTag(seat, tag)) guestDeps.onDesktopTag?.(seat);
            },
            nextGuestMessage(seatId) {
              const seat = guestMailbox.seat(seatId);
              if (!seat) return null;
              const item = guestMailbox.take(seat.id);
              return item ? { ...item, text: guestDeliveryText(seat, item, meetingHub.folderOf(item.meetingId), guestRoot()) } : null;
            },
            postGuestReply(seatId, delivery, text) {
              const seat = guestMailbox.seat(seatId);
              if (!seat) throw new Error('Unknown seat');
              guestMailbox.answer(seat.id);
              guestDeps.turnCompleted(seat, delivery, text);
            },
            postHostRound(seatId, text) {
              const seat = guestMailbox.seat(seatId);
              if (!seat) throw new Error('Unknown seat');
              return guestDeps.post(seat, 'round', text, null);
            },
            endHost(seatId) {
              const seat = guestMailbox.seat(seatId);
              if (!seat) throw new Error('Unknown seat');
              return guestDeps.end(seat);
            },
            meetingFolder(meetingId) {
              return meetingHub.folderOf(meetingId);
            },
            async applyTabCwd(tabId, cwd) {
              const entry = managedTabs.get(tabId);
              if (!entry) throw new Error('Unknown tab');
              const generation = (sessionCwdGenerations.get(tabId) ?? 0) + 1;
              sessionCwdGenerations.set(tabId, generation);
              await applySessionCwd(tabId, entry.session, cwd, generation);
            },
            pendingNativeDelivery(tabId) {
              const items = meetingOutbox['queues']?.get(tabId)?.items ?? [];
              return items.filter((item) => item.kind !== 'add-dir').at(-1)?.text ?? null;
            },
            answerNativeDelivery(tabId, text) {
              const items = meetingOutbox['queues']?.get(tabId)?.items ?? [];
              const item = items.filter((entry) => entry.kind !== 'add-dir').at(-1);
              if (!item) throw new Error('No pending delivery');
              meetingOutbox.cancel(item.meetingId, tabId);
              meetingHub.turnCompleted(tabId, item, text);
            },
          }),
          concurrentReviewerHelpersForTest: () => ({
            async canStartReview(tag, folder, reviewerOverrides) { return typeof await prepareMcpReview(tag, folder, false, reviewerOverrides) !== 'string'; },
            async resolveMcp(desktopTag, folder, purpose) {
              const result = await resolveMcpWorkspaceAndTab(desktopTag, folder, purpose);
              return result.ok
                ? { ok: true, hostTabId: result.hostTab?.id ?? null, checkoutFolder: result.checkoutFolder, profileId: result.profile.id }
                : { ok: false, hostTabId: null };
            },
            roundFromParent(groupId, tag, parent) {
              const hostId = meetingTabTags.get(tag);
              tempReviewers.group(groupId).hostTabId = hostId;
              managedTabs.get(hostId).session.sessionCwdValue = parent;
              return roundMcpTempReviewers(null, tag, { head: 'HEAD', base: 'missing-base', summary: 'Round 2' });
            },
            consentGranted(id) { return tempReviewers.group(id)?.consentGranted; },
            onNextForgeRead(action) {
              const read = loadForgeEvidenceForGroup;
              loadForgeEvidenceForGroup = async (...args) => {
                loadForgeEvidenceForGroup = read;
                await action();
                return read(...args);
              };
            },
            startMeeting(meetingId, hostTabId, reviewerOverrides) {
              return startMeetingReviewers({ reviewerOverrides, meetingId, hostTabId, folder: null, desktopTag: null });
            },
            slotsInUse() {
              return hiddenReviewerSlotsInUse();
            },
            reviewerContact(id, state) {
              const guest = guestMailbox.seat(id);
              if (state === 'left') onMeetingReviewerSeatGone(id, 'It left the meeting.');
              else if (state === 'connected') guestMailbox.seen(guest);
              broadcastState();
            },
            reviewerOutcome(groupId, outcome) {
              const group = tempReviewers.group(groupId);
              tempReviewers.recordSeatOutcome(group.requiredSeats.values().next().value, outcome);
              broadcastState();
            },
            setMeetingGroupHostTab(groupId, hostTabId) {
              const group = meetingReviewers.group(groupId);
              if (group) group.hostTabId = hostTabId;
            },
            makeTempSeatTablessFailed(groupId, seatId) {
              const group = tempReviewers.group(groupId);
              const seat = group?.requiredSeats.get(seatId);
              if (!group || !seat) throw new Error('Unknown seat');
              if (seat.tabId && tabsState.tabs.some((t) => t.id === seat.tabId)) {
                setTabsState(closeTab(tabsState, seat.tabId));
              }
              seat.tabId = null;
              tempReviewers.revokeSeat(seat, 'failed', 'failed before launch');
              group.stage = 'active';
              group.consentGranted = true;
            },
            fillHiddenSlots(profileId, projectPath, count) {
              const ids = [];
              for (let i = 0; i < count; i += 1) {
                const meetingId = 'Z' + String(200 + i);
                const group = meetingReviewers.create({
                  meetingId,
                  hostTabId: null,
                  profileId,
                  projectPath,
                  reviewers: [{ id: 'claude', name: 'Claude Code', label: 'Claude Code', cli: 'claude', config: {} }],
                  allowAll: false,
                });
                ids.push(group.id);
              }
              return ids;
            },
            releaseHiddenSlots(groups) {
              for (const id of groups) meetingReviewers.end(id, 'closed');
              broadcastState();
            },
            reconcileIdleSeat(groupId, seatId) {
              const group = tempReviewers.group(groupId);
              return reconcileTempReviewerSeatEvidence(group, group.requiredSeats.get(seatId), 'idle');
            },
            async settleTempRound(groupId) {
              const group = tempReviewers.group(groupId);
              for (const seat of group.requiredSeats.values()) {
                await settleTempSeatLaunch(seat);
                tempReviewers.recordSeatOutcome(seat, 'findings');
              }
              group.stage = 'active';
            },
            finishTempGroup(groupId, outcome = 'approved') {
              return finishTestReviewers(tempReviewers.group(groupId), outcome);
            },
            advanceTempRound(groupId, head, base, options) {
              const group = tempReviewers.group(groupId);
              if (!group) throw new Error('Unknown group');
              return advanceGroupTempReviewers(group, group.projectPath, head, base, '🤖 Round 2', options);
            },
            async writeCopilotBrief(groupId, nextRound) {
              const group = tempReviewers.group(groupId);
              const seat = group.requiredSeats.get('copilot');
              if (nextRound) tempReviewers.advanceRound(groupId, group.head, group.base, 'Recheck', { force: true });
              const brief = await withTempSeatArea(seat, () => writeTempReviewerBrief(group, seat, seat.area, group.round));
              return brief.timeoutMs;
            },
            startUrlOnlyPrOnHost(hostTabId, profileId, projectPath, prUrl, head, base, reviewerOverrides) {
              const profile = desktopConfig.profiles.find((p) => p.id === profileId);
              if (!profile) throw new Error('Unknown profile');
              return startTempReviewersFlow({
                reviewerOverrides,
                hostTabId,
                hostSessionId: null,
                profile,
                checkoutFolder: projectPath,
                prInput: prUrl,
                prUrl,
                headInput: head,
                baseInput: base,
                includeHostKey: hostTabId === null,
              });
            },
          }),
          meetingGitRunner,
          captureMeetingStart,
          configureBinding: (tabId, rootPid, pids, envOverride) => { managedTabs.get(tabId).session.bindingReader = new BindingReaderForTest(
            copilotSessionRoot(envOverride ?? process.env), rootPid, async () => new Set(pids), () => true); },
          meetingBlockReason: (tabId) => meetingBlockReason(tabId),
          configureBindingWithoutInventory: (tabId, rootPid, pids) => { managedTabs.get(tabId).session.bindingReader = new BindingReaderForTest(
            copilotSessionRoot(process.env), rootPid, async () => new Set(pids), () => true, { list: async () => { throw new Error("store unavailable") } }); },
          bindingReader: (tabId) => managedTabs.get(tabId).session.bindingReader,
          refreshRecords: (tabId) => managedTabs.get(tabId).session.refreshSessionRecords(),
          queueMeetingDelivery: (tabId, kind,text='automatic meeting material') => { meetingOutbox.forget(tabId); meetingOutbox.enqueue(tabId, { meetingId: 'TEST', round: 1, kind, text }); },
          queueLegacyMeeting: tabId=>{meetingOutbox.enqueue(tabId,{meetingId:'K7QF',id:randomUUID(),recovered:true,round:1,kind:'post',text:'Legacy outstanding material'})},
          queueRejectedMeeting: tabId=>{meetingOutbox.enqueue(tabId,{meetingId:'K7QF',id:'invalid?delivery',round:1,kind:'post',text:'Invalid intake fixture'})},
          deferTaskEnter:()=>{scheduleTaskEnter=action=>{deferredTaskEnter=action}},
          flushTaskEnter:()=>{const action=deferredTaskEnter;deferredTaskEnter=null;action?.()},
          pumpMeetingDelivery: () => pumpMeetingOutbox(),
          refreshNames: () => refreshSessionNames(),
          promptDraft: id => promptDrafts.get(id),
          createSide: (profile, parentId) => createSessionTab(profile, 'auto-resume', '${FORK}', [], null, 'Side', { sideChat: true, sideParentTabId: parentId }),
          restore: restoreTabsForProfile,
          restoreSaved: restoreSavedWorkspaceTabs,
          beginQuit() { let prevented = false; app.emit('before-quit', { preventDefault() { prevented = true; } }); return prevented; },
          waitForQuit: async () => { await quitCleanupForTest; },
          configureGitHelperStop(stop) { gitHelper.stop = stop; },
          configureGitPanelStop(dispose) { setGitService({ dispose }); },
          configureUsageStop(stop) { setUsageService({ stop, abort: async () => {} }); },
          configureBlockedConfig(work) { setConfigWriteQueue(work); },
          updateSessionId(id, sessionId, atStop = false) {
            const { session } = managedTabs.get(id)
            if (atStop) {
              session.storeDiscovery?.cancel()
              session.storeDiscovery = { cancel() {}, check: async () => sessionId }
            } else {
              session.lastKnownSessionId = sessionId
              session.emit('session-id', sessionId)
            }
          },
          updateSession(id, mode) {
            const { session } = managedTabs.get(id)
            if (mode === 'retained') session.bindingState = { kind: 'bound', sessionId: session.lastSessionId, deliveryReady: false, retained: true }
            if (mode === 'pending') session.pendingSessionId = session.lastSessionId
            if (mode === 'picker') promptDrafts.set(id, new PromptDraft({ awaitingFirstEnter: true }))
            if (mode === 'approval') session.setStatus('approval-needed')
            if (mode === 'omit') {
              const save = writeProfileTabsIntoConfig
              writeProfileTabsIntoConfig = () => {
                save()
                const tab = tabsState.tabs.find(t => t.id === id)
                const profile = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)
                profile.tabs = profile.tabs.filter(t => t.browserProfileId !== tab.browserProfileId)
              }
            }
            if (mode === 'blocked') setConfigWritesBlocked(true)
            if (mode === 'write') persistConfig = async () => { throw new Error('ENOSPC') }
            if (mode === 'refuse') projectTools().releaseSession = async () => null
            if (mode === 'fail') session.stop = async () => { throw new Error('stop failed') }
            if (mode === 'stuck') {
              session.stop = async () => {}
              Object.defineProperty(session, 'processId', { get: () => 42 })
            }
            if (mode === 'idle' || mode === 'busy') {
              session.activityValue = mode === 'idle' ? 'idle' : 'working'
              sessionLastOutputAt.delete(id)
            }
          },
          savedWslTerminals(profileId) {
            const tools = projectTools()
            const tab = { kind: 'wsl', terminal: { distro: 'Rocky10' } }
            tools.project(profileId).tabs.push(
              { ...tab, id: 'shared' },
              { ...tab, id: 'other', ownerId: 'second' },
              { ...tab, id: 'different', ownerId: 'first', terminal: { distro: 'Ubuntu' } })
            return (ownerId, request) => tools.terminalAction(profileId, request, { ownerId, ownWslDistro: 'Rocky10' })
          },
          mockSessionTerminals(profileId, tabId) {
            const tools = projectTools(), ownerId = tools.ownerFor(tabId, profileId), writes = []
            tools.project(profileId).tabs.push(
              { id: 'own', kind: 'local', ownerId }, { id: 'shared', kind: 'local' },
              { id: 'foreign', kind: 'local', ownerId: 'other' }, { id: 'remote', kind: 'ssh', ownerId },
              { id: 'rocky', kind: 'wsl', terminal: { distro: 'Rocky10' }, ownerId })
            tools.splits.set('pane', { profileId, parentId: 'own', tab: { id: 'pane', kind: 'local', ownerId } })
            tools.terminals.read = (_, id) => ({ id, output: 'ready', status: 'running' })
            tools.terminals.write = (_, id, text) => writes.push(id + ':' + text)
            return writes
          },
          mockToolTerminalPids() {
            // Only ToolTerminals needs a PID for the consent snapshot. CLI
            // sessions must remain PID-less to avoid real OS process cleanup.
            projectTools().terminals.spawn = async (...args) => ({ ...await spawnNodePty(...args), pid: 10000 + spawns.length })
          },
          mockWslTerminalProbes() {
            const probes = { calls: 0, blockAt: 0 }
            projectTools().terminals.wsl.verify = async prompts => ++probes.calls === probes.blockAt
              ? new Map([[prompts.at(-1), 'WSL job still running']]) : new Map()
            return probes
          },
          async reloadToolPanels() {
            await projectToolService.dispose()
            setProjectToolService(null)
            projectTools().showProject(desktopConfig.activeProfileId)
          },
          wslPaneRequest(profileId, ownerId, request) {
            return projectTools().terminalAction(profileId, request, { ownerId, ownWslDistro: 'Ubuntu' })
          },
          updateTerminals() {
            const tools = projectTools(), profileId = desktopConfig.activeProfileId
            let exited = Promise.resolve(), onClose = () => {}
            const state = { probes: 0, blockProbe: 0, changed: false, closed: [], splitOpen: () => tools.splits.has('split'),
              holdCleanup(kind, waiting, closing) {
                if (kind === 'exit') exited = waiting
                else {
                  tools.terminalBridges.set('root', {})
                  tools.stopTerminalBridge = () => { tools.terminalBridges.delete('root'); return waiting }
                }
                onClose = closing
              },
              transition(mode) {
                tools.terminalStarts.delete('pending')
                tools.terminalLifecycles.delete('retry')
                if (mode === 'starting') tools.terminalStarts.set('pending', Promise.resolve())
                if (mode === 'retry') tools.terminalLifecycles.set('retry', { retry: { remaining: 3 } })
              },
            }
            tools.project(profileId).tabs.push({ id: 'root', kind: 'local', title: 'Local terminal' })
            tools.splits.set('split', { profileId, parentId: 'root', tab: { id: 'split', kind: 'local' } })
            tools.terminals.hasActive = () => state.closed.length < 2
            tools.terminals.updateTargets = describe => ({
              mode: 'bash', targets: ['root', 'split'].filter(id => !state.closed.includes(id)).map(id => ({ profileId, id, exited, label: describe(profileId, id) })),
              check() { if (state.changed) throw new Error('Terminal activity changed') },
              async verify() { if (++state.probes === state.blockProbe) throw new Error('Terminal job running') },
            })
            tools.terminals.close = (_, id) => { state.closed.push(id); onClose() }
            return state
          },
          configureUpdate(flush, install, deb = null, openError = '', duringStage) {
            shell.openPath = async target => { shell.calls.push({ action: 'installer', target }); return openError; };
            setUsageService({ flush, stop: flush, abort: async () => {}, pauseCollection() {}, resumeCollection() {}, noteSourceChanged() {}, associate() {}, collect: async () => {} }); setUpdateController({ snapshot: { canInstall: true }, prepareInstall: async () => { duringStage?.(); return deb; }, install, installationDidNotQuit() {} }); },
          configureUsageUnavailable(phase) {
            const error = new UsageServiceUnavailableError('Usage worker repeatedly failed');
            if (phase === 'pause') usageService.pauseCollection = () => { throw error; };
            else usageService.flush = async () => { throw error; };
          },
          configureClosePrompt() { setClosePromptWindow({ isDestroyed: () => false }); setClosePromptAbort(new AbortController()); },
          closePromptDismissed: () => closePromptWindow === null,
          promptClose(window, result) { dialog.showMessageBox = () => result; return promptForWindowClose(window); },
          answerMessageBoxes(response, beforeAnswer) { const asked = []; dialog.showMessageBox = async (owner, options) => { asked.push(options ?? owner); await beforeAnswer?.(); return { response }; }; return asked; },
          holdMessageBoxes() {
            const asked = [];
            dialog.showMessageBox = (owner, options) => new Promise(resolve => {
              const box = { message: options.message, closed: false, answer: response => resolve({ response }) };
              asked.push(box);
              options.signal?.addEventListener('abort', () => { box.closed = true; resolve({ response: options.cancelId }); });
            });
            return asked;
          },
          setWslBusy(ids) { wsl.busy = id => ids.includes(id); },
          worktreeCleanups: () => worktreeCleanupQueue,
          observeWslCleanups() {
            const calls = [];
            const closed = linuxWorktrees.closed.bind(linuxWorktrees);
            linuxWorktrees.closed = tab => { calls.push(tab.id); return closed(tab) };
            return calls;
          },
          gitSessionFolders: () => gitServiceInstance().options.liveSessionFolders(),
          gitShouldPause: () => gitServiceInstance().options.shouldPause(),
          failMeetingSetup() { otherCliMeetingArgs = async () => { throw new Error('Meeting setup failed') } },
          dismissClosePrompt: dismissClosePromptForUpdate,
          quitPendingOnPrompt: () => quitAfterClosePrompt,
          updateError: recoverUpdateAttempt,
          updateBusy: () => installInProgress,
          configureMaintenance() {
            setUsageService({ associate() {}, flush: async () => { throw new Error('usage unavailable'); }, collect: async () => { throw new Error('backup disk full'); } });
            state.resolution = { kind: 'direct', command: 'inert', prefixArgs: [], resolvedPath: null, version: '1.0.82', error: null };
            retryResolution = async () => { maintenanceCalls.push('retry-resolution'); return snapshot(); };
          },
          maintain: maintainCopilotCli,
          maintenanceStatus: () => copilotMaintenance.status,
          requestSettings: (name, ...args) => ipcMain.invoke(name, {
            senderFrame: { url: settingsUrl() },
            sender: (!settingsSenderDestroyed && settingsWindow && !settingsWindow.isDestroyed())
              ? settingsWindow.webContents
              : { isDestroyed: () => settingsSenderDestroyed },
          }, ...args),
          setPackagedForTest(packaged) { app.isPackaged = packaged; },
          allowSettingsMcp,
          emitSessionIdForTest(tabId, sessionId) {
            const entry = managedTabs.get(tabId);
            if (!entry) throw new Error('No managed tab: ' + tabId);
            entry.session.emit('session-id', sessionId);
          },
          settingsServiceForTest: () => ({
            currentRevision: currentSettingsRevision,
            saveDesktopPreferences,
            saveWorkspaceProfile,
            saveTieredReview,
            saveLaunchAtLogin,
          }),
          requestWithFrame: async (name, frameUrl) => ipcMain.invoke(name, { senderFrame: { url: frameUrl }, sender: mainWindow?.webContents }),
          browserBounds: () => lastBounds,
          browserConfigs,
          browserStorageClears,
          blockBrowserDispose,
          request: (name, ...args) => ipcMain.invoke(name, { senderFrame: { url: shellUrl() }, sender: mainWindow?.webContents }, ...args),
          async cleanup() {
            linuxReviews?.close(); setLinuxReviews(undefined);
            setWorkflowAttentionReady(false);workflowNotifications.close();workflowResources.close();setWorkflowError('test cleanup'); for(const run of automaticTurns.values())clearTimeout(run.timer);automaticTurns.clear();if(prPostTimer){clearInterval(prPostTimer);prPostTimer=null;}if(reviewQueueTimer){clearInterval(reviewQueueTimer);reviewQueueTimer=null;}setReviewQueue(null);followups?.close();setFollowups(null);prPosts?.close();setPrPosts(null);while(sweeping)await new Promise(r=>setTimeout(r,20));automations?.close();setAutomations(null);workflowStore?.close(); setWorkflowStore(null); clearTimeout(updateQuitTimer);
            // Stopping a session ends the real process tree of its id on Windows. An id that a test made up can be the user's.
            for (const spawn of spawns) spawn.pid = undefined;
            await stopAllSessions();if (activityBroadcastTimer) { clearTimeout(activityBroadcastTimer); setActivityBroadcastTimer(null); }await desktopControl?.dispose();await projectToolService?.dispose();deliveryJournal?.close();setDeliveryJournal(null); setScheduleError('test cleanup');scheduleStore?.close();setScheduleStore(null);keepGoingLoops.clear();for(const timer of desktopSendChecks.values())clearTimeout(timer);desktopSendChecks.clear(); clearTimeout(meetingPumpTimer); await Promise.allSettled(meetingWrites.values()); await configWriteQueue; await quitCleanupForTest; await quitWorkForTest; await Promise.allSettled(diagnosticWrites); },
        };
      `
    // Parts of main.ts live in main-*.ts and import shared state back from './main.js'. Build from the real file and
    // serve the test source for it, so those imports reach this one instance and never a second, untouched main.js.
    const entry = realpathSync.native(mainPath)
    const storeEntry = realpathSync.native(createRequire(import.meta.url).resolve('electron-store'))
    const confEntry = createRequire(storeEntry).resolve('conf')
    const bundle = await build({
      entryPoints: [mainPath],
      bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false, metafile: true,
      // The embedded MyTerminal source is CommonJS; keep Node built-in requires
      // working when the lifecycle fixture bundles it into a temporary ESM entry.
      banner: { js: `import { createRequire as createFixtureRequire } from 'node:module'; const require = createFixtureRequire(${JSON.stringify(import.meta.url)});` },
      plugins: [{ name: 'inert-os-boundaries', setup(builder) {
        // The temporary ESM entry is outside node_modules' search path.
        builder.onResolve({ filter: /^(@xterm\/headless|js-yaml|jsonc-parser)$/ }, args => ({ path: import.meta.resolve(args.path), external: true }))
        // Keep loopback-peer.js next to node_modules so its Windows createRequire(import.meta.url) finds Koffi.
        builder.onResolve({ filter: /^\.\/loopback-peer\.js$/ }, args => ({ path: import.meta.resolve(args.path), external: true }))
        // Bundle the store so its require('electron') cannot install Electron. Keep its own
        // transitive Conf as an external CommonJS require, which needs a filesystem path.
        builder.onResolve({ filter: /^electron-store$/ }, () => ({ path: storeEntry }))
        builder.onResolve({ filter: /^(electron|conf)$/, namespace: 'file' }, args => {
          if (realpathSync.native(args.importer) !== storeEntry) return
          if (args.path === 'electron') return { path: 'store-electron', namespace: 'test-boundary' }
          return { path: confEntry, external: true }
        })
        builder.onResolve({ filter: /^(prompt-delay|node:timers\/promises)$/, namespace: 'file' }, args => {
          if (args.path === 'prompt-delay' || /[\\/]main-git-notes\.js$/.test(args.importer)) {
            return { path: 'prompt-delay', namespace: 'test-boundary' }
          }
        })
        builder.onResolve({ filter: /^(electron|electron-updater|\.\/(switch-destination|agent-cli|codex-side-chat|codex-npm-update|antigravity-fork|antigravity-mcp|pr-workflow-skills|browser-debug|browser-session-root|background-exec-git|node-pty-backend|resolve-copilot|copilot-maintenance|migration-service|migration-import|migration-writers|git-discovery|meeting-session|desktop-config|workflow-github|wsl-process|pr-review-launch|session-close-summary(?:-owner)?)\.js)$/ }, (args) => ({ path: args.path, namespace: 'test-boundary' }))
        builder.onLoad({ filter: /.*/, namespace: 'test-boundary' }, (args) => ({ contents: mocks[args.path]!, loader: 'js', resolveDir: dirname(mainPath) }))
        builder.onLoad({ filter: /[\\/]main\.js$/ }, (args) => realpathSync.native(args.path) === entry ? { contents: harnessSource, loader: 'js', resolveDir: dirname(mainPath) } : null)
      } }],
    })
    // Two copies would split the state the tests set from the state the moved code reads.
    const mainCopies = Object.keys(bundle.metafile.inputs).filter((input) => /(^|[\\/])src[\\/]main[\\/]main\.js$/.test(input))
    assert.equal(mainCopies.length, 1, `main.js must be in the lifecycle bundle exactly once, found: ${mainCopies.join(', ') || 'none'}`)
    // The same goes for main-variables.js, which holds the variables themselves.
    const variableCopies = Object.keys(bundle.metafile.inputs).filter((input) => /(^|[\\/])src[\\/]main[\\/]main-variables\.js$/.test(input))
    assert.equal(variableCopies.length, 1, `main-variables.js must be in the lifecycle bundle exactly once, found: ${variableCopies.join(', ') || 'none'}`)
    const external = Object.values(bundle.metafile.outputs).flatMap(output => output.imports)
    assert.ok(!external.some(item => item.external && /^(electron|electron-store)(\/|$)/.test(item.path)), 'external Electron import in lifecycle bundle')
    const notes = Object.entries(bundle.metafile.inputs).find(([name]) => /(^|[\\/])main-git-notes\.js$/.test(name))
    assert.ok(notes?.[1].imports.some(item => item.path === 'test-boundary:prompt-delay'), 'observe promptRedrawn waits')
    const stores = Object.entries(bundle.metafile.inputs).filter(([name]) => /(^|[\\/])electron-store[\\/]index\.js$/.test(name))
    assert.equal(stores.length, 1, 'bundle electron-store once')
    const imports = stores[0]![1].imports
    assert.ok(imports.some(item => item.path === 'test-boundary:store-electron'), 'electron-store needs an inert Electron module')
    assert.ok(imports.some(item => item.external && item.kind === 'require-call' && item.path === confEntry), 'electron-store needs its real Conf dependency')
    lifecycleBundle = bundle.outputFiles[0]!.contents
  }
  return lifecycleBundle
}

/** Exercise the unchanged main.ts lifecycle functions and registered IPC
 * handlers with real launch planning and PtySession. Only Electron's OS shell
 * and the native PTY boundary are replaced. Test-only exports are appended to
 * a disposable bundle, never exposed in the shipped application.
 */
export async function fixture(action: (harness: Harness, directory: string) => Promise<void>): Promise<void> {
  // import() resolves symlinks (including /var on macOS). Use the same path
  // for fixture writes, COPILOT_HOME and the Electron mock's import.meta.url.
  const directory = await mkdtemp(join(realpathSync.native(tmpdir()), 'desktop-lifecycle-unit-'))
  const previousCopilotHome = process.env.COPILOT_HOME
  process.env.COPILOT_HOME = directory
  let harness: Harness | undefined
  resetTestClock()
  try {
    const bundlePath = join(directory, 'main-harness.mjs')
    await writeFile(bundlePath, await lifecycleBundleBytes())
    harness = (await import(pathToFileURL(bundlePath).href)).lifecycleTest as Harness
    await action(harness, directory)
  } finally {
    await harness?.cleanup()
    resetTestClock()
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME
    else process.env.COPILOT_HOME = previousCopilotHome
    // A session log or config write can still land while the folder is removed (ENOTEMPTY on a slow runner): retry.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
