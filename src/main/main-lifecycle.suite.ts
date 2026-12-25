import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { build } from 'esbuild'
import { detectApprovalPrompt } from './approval-heuristic.js'
import { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, readDesktopConfig, type DesktopConfig } from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES, type CopilotCapabilities } from './copilot-command.js'
import type { DesktopState, FanOutResult, RestoredTab, SessionHistoryEntry, WorkspaceProfile } from './types.js'
import { MigrationService } from './migration-service.js'
import { readMigrationArchive, writeMigrationArchive } from './migration-archive.js'
import { fileEntry } from './migration-inventory.js'
import { MigrationImportFailure } from './migration-import.js'
import { realPathNative } from './real-path.js'
import { findGitForTests, supportsNulWorktreeList } from './fixtures/git-fixture.js'
import type { MeetingCommand, MeetingRequest, MeetingResponse, MeetingStartReceipt } from './meeting-session.js'
import type { SessionBindingReader } from './session-binding.js'
import type { CliQuotasState } from './cli-quota-types.js'
import type { AgentCliResolution } from './agent-cli.js'
import type { CodexUpdateState } from './codex-npm-update.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import type { ClosedDesktopSession, DesktopSessionsPage } from './desktop-session-catalog.js'
import { MAX_TRANSFER_CHARS, transferPrompt, type SessionTransfer } from './session-transfer-format.js'
import type { AgentSwitchPreview, AgentSwitchResult } from './session-agent-switch.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { RecordingLog } from './browser-recording.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import type { GitNotesRequestOutcome } from './git-diff-notes.js'
import { bundledGuideHash, readWslSkillBundle } from './wsl-skills.js'
import { repository } from './test/meeting-repository.js'
import type { CompletedTurn } from './meeting-turns.js'

/** Migration is Windows to Windows only; on other platforms the app does not offer it. */
const migrationOnly = { skip: process.platform === 'win32' ? false : 'migration is Windows only' }
const SOURCE = '11111111-1111-4111-8111-111111111111'
const FORK = '22222222-2222-4222-8222-222222222222'
interface Harness {
  shellCalls: { action: string; target: string }[]
  beforeTrash(callback: () => void): void
  createTestWindow(): void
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
  gitSessionFolders(): Array<string | null>
  failMeetingSetup(): void
  refreshAppMenu(): void
  /** The folder path a File tab is watched for, or null. */
  watchedFile(id: string): string | null
  folderRevision(profileId: string, id: string, owner: string): number
  simulateDocumentGit(): { writing: boolean; writeDuringFlush: boolean; flushes: string[] }
  mockDocumentRepo(tabId: string): void
  /** The Git panel's repository is in `folder`. A WSL session also gets its notes bridge, as its launch opens it. */
  notesRepo(tabId: string, folder: string): void
  observeGitRefresh(): string[]
  hasLiveTab(id: string): boolean
  /** Make the next Settings page loads fail, or succeed again. */
  failSettingsLoad(fail: boolean): void
  openSettings(platform: NodeJS.Platform): Promise<void>
  settingsWindow(): ReturnType<Harness['windowFor']> | null
  /** Which window the system reports as focused: the main one, or none. */
  focusMainWindow(focused: boolean): void
  focusDocument(id: string): void
  sessionIsFocused(id: string): boolean
  quitCalls(): number
  windowFor(tabId?: string): { destroyed: boolean; focused: number; initialTitle: string; title: string; url: string; menu: unknown; messages: { channel: string; payload: any }[]; loads: number; close(): void; emit(name: string, ...args: unknown[]): void; webContents: { emit(name: string, ...args: unknown[]): void } }
  /** Wait for every application log line written so far. */
  flushAppLog(): Promise<void>
  requestIn(tabId: string, name: string, ...args: unknown[]): Promise<any>
  configureMigration(busy: boolean, exclusive: boolean): void
  configureMigrationExport(service: MigrationService, path: string, senderDestroyed?: boolean): void
  configureBrowserExportDialog(result: { canceled: boolean; filePath?: string }): void
  blockSpawnPlan(work: Promise<void>): void
  /** Report a change of a tab's activity line, as its session does when a tool starts or finishes. */
  activityChanged(tabId: string): void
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
  mockFileClipboard(): { writes: number; ignore: boolean; uri: string }
  /** Claude Code and Codex resolve to an inert PTY. `folders` says where a session
   * ran (`claude:<id>` or `codex:<id>`); `codex` records the Codex probe and fork and answers the fork's id. */
  mockOtherCliSideChat(inlineHelp?: 'supported' | 'missing' | 'unavailable'): {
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
  /** `worktree`: the tab runs in that Linux worktree, as one Linux has just confirmed. */
  createWslCopilot(profileId: string, intent?: WslReviewIntent, worktree?: { path: string; name: string; branch: string | null }): Promise<string>
  createWslCli(profileId: string, cli: SessionCli): Promise<string>
  /** The browser and terminal connection that a launch of this tab opens, with fake panes. Null when it gets none. */
  wslTools(tabId: string, launch?: { config?: Record<string, string>; sessionId?: string | null; cli?: SessionCli; root?: string }): {
    ask(tool: object): Promise<{ ok: boolean; message: string; rejected?: true }>
    terminal: boolean; writes: string[]; during: (() => void) | undefined
    codexTools(ready: boolean): void; close(): void; replaceProcess(): void
    record(log: RecordingLog): { prompt(): string; share(): void }
  } | null
  wslAttachmentDraft(id: string): { empty: boolean; confirmRecipient: boolean }
  /** Answers in place of a Linux worker and the WSL folder picker, which no test machine is asked to have. `root` is
   * set when the request went through a session's connection rooted in a worktree. */
  stubWsl(call: (profileId: string, request: { op: string; path?: string }, root?: string) => unknown, browse: (path: string) => string, connected?: () => boolean): void
  /** After `stubWsl`: sessions can start, on an inert terminal, and nothing here ever runs wsl.exe. */
  startableWsl(): void
  /** The app's own rules, without their timer. */
  reviewRules(): Promise<import('./workflow-automations.js').WorkflowAutomations>
  /** Project slots that automatic work uses now. */
  reviewSlots(projectId: string): number
  /** Whether the CLI's installed review-pr skill is the bundled one. */
  setReviewSkillBundled(bundled: boolean): void
  /** The CLI of a tab reports what it is doing. */
  sessionActivity(tabId: string, activity: 'working' | 'idle' | null): void
  /** A WSL shell of a WSL workspace starts without asking Windows for the distribution, which no test machine is asked to have. */
  skipWslDistributionCheck(): void
  /** What main holds for a WSL workspace: the worktrees its tabs are confirmed to run in, and whether a discard there must wait. */
  wslFacts(profileId: string): { worktrees: string[]; busy: boolean }
  /** The meeting host of a WSL session, as its launch builds it. `root`: the worktree the session runs in. */
  wslHost(profileId: string, tabId: string, root?: string, intent?: WslReviewIntent): import('./wsl-meeting.js').WslHost
  reviewerTrust(prompt: string, active: boolean): Promise<number>
  startWslReviewer(profileId: string, tabId: string, snapshot?: string): Promise<{
    id: string; close(): void; join(): void; state(): { stage: string; lifecycle: string; tabId: string | null; error: string | null; notice: string | null }
  }>
  scheduleBeforeRestore(projectId: string, cli: 'codex' | 'copilot', cancel?: boolean): Promise<void>
  addBackgroundReviewer(profileId: string, hostTabId: string | null, id?: string): Promise<string>
  setUnresolvedCopilot(): void
  enableTasks(tabId: string,supported?:boolean | string): void
  workflowNotice(message: string): void
  failNextTaskSave(): void
  setTemporaryReviewer(tabId: string): void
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
  launchIssue(projectId:string,cli:'copilot'|'codex'|'antigravity',head:string):Promise<{deliveryBranch:string}>
  launchInvestigation(projectId:string,head:string,authorized:()=>boolean):Promise<{sessionId:string;taskId:string}>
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
  readHeldInputForTest(tabId:string):string[]|undefined
  /** One pass of the keep-going and schedule timer, which the app runs every second. */
  desktopSendTick():void
  refuseNextDesktopJournalBegin(beforeRefusal: () => void): void
  /** The tab's keep-going loop is due now instead of after its wait. */
  keepGoingDue(tabId:string):void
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
  setupTempReviewerForTest(options: { profileId: string; projectPath: string; commit: string; cli?: 'claude' | 'codex' | 'copilot' }): Promise<{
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
  setCloseSummaryGenerator(generate: (signal: AbortSignal, cli: string, id: string) => Promise<import('./session-close-summary.js').CloseSummaryResult | null>): void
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
    canStartReview(tag: string | null, folder: string): Promise<boolean>
    resolveMcp(desktopTag: string | null, folder?: string, purpose?: 'pr'): Promise<{ ok: boolean; hostTabId: string | null; checkoutFolder?: string; profileId?: string }>
    roundFromParent(groupId: string, tag: string, parent: string): Promise<MeetingResponse>
    consentGranted(id: string): boolean
    slotsInUse(): number
    setMeetingGroupHostTab(groupId: string, hostTabId: string | null): void
    makeTempSeatTablessFailed(groupId: string, seatId: string): void
    fillHiddenSlots(profileId: string, projectPath: string, count: number): string[]
    advanceTempRound(groupId: string, head: string, base: string): Promise<{ ok: boolean; message: string }>
    writeCopilotBrief(groupId: string, nextRound: boolean): Promise<number>
    startUrlOnlyPrOnHost(hostTabId: string | null, profileId: string, projectPath: string, prUrl: string, head: string, base: string): Promise<{ ok: boolean; message: string }>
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
  createSide(profile: WorkspaceProfile, parentId: string): Promise<DesktopState>
  restore(): Promise<void>
  restoreSaved(): Promise<void>
  beginQuit(): boolean
  waitForQuit(): Promise<void>
  configureGitHelperStop(stop: () => Promise<void>): void
  configureUsageStop(stop: () => Promise<void>): void
  updateSession(id: string, mode: 'idle' | 'busy' | 'fail' | 'stuck' | 'refuse' | 'blocked' | 'write'
    | 'retained' | 'pending' | 'picker' | 'approval' | 'omit'): void
  updateSessionId(id: string, sessionId: string | null, atStop?: boolean): void
  configureUpdate(stop: () => Promise<void>, install: () => void, deb?: string, openError?: string, duringStage?: () => void): void
  mockSessionTerminals(profileId: string, tabId: string): string[]
  savedWslTerminals(profileId: string): (ownerId: string, request: object) => Promise<unknown>
  mockToolTerminalPids(): void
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
  requestWithFrame(name: string, frameUrl: string): Promise<unknown>
  browserBounds(): unknown
  browserConfigs: { settings: string; options: { partition: string; endpointPath: string; devtoolsPartition?: string } }[]
  browserStorageClears: { partition: string; operation: string }[]
  blockBrowserDispose(work: Promise<void>, started: () => void): void
  request<T = DesktopState>(name: string, ...args: unknown[]): Promise<T>
  cleanup(): Promise<void>
  spawns: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number; worktreeTimeoutMinutes?: number; stopped: boolean; written: string[]; resized: number[][]; emitData(data: string): void; emitExit(): void }[]
}

// Compile once per test process. Each fixture still imports its own copy from a
// unique URL, so Electron mocks, module globals and registered handlers stay isolated.
let lifecycleBundle: Uint8Array | undefined
async function lifecycleBundleBytes(): Promise<Uint8Array> {
  if (!lifecycleBundle) {
    const mainPath = fileURLToPath(new URL('./main.js', import.meta.url))
    const mocks: Record<string, string> = {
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
          sweepRecording() { return null; }
          syncWindows() {}
          followRecording() {}
          async discardRecording() { return null; }
          async dispose() { const work = disposeWork; disposeWork = null; disposeStarted?.(); disposeStarted = null; await work; }
        }
      `,
      electron: `
        import { EventEmitter } from 'node:events';
        import { dirname } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const fixtureDirectory = dirname(fileURLToPath(import.meta.url));
        export const app = Object.assign(new EventEmitter(), { quitCalls: 0, requestSingleInstanceLock: () => false, quit() { this.quitCalls++; }, getPath: () => fixtureDirectory, getAppPath: () => fixtureDirectory, getVersion: () => '0.1.44' });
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
          static focusedWindow = null; static failLoad = null;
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
          async trashItem(target) { this.beforeTrash?.(); this.calls.push({ action: 'trash', target }); (await import('node:fs')).rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); },
        };
      `,
      'electron-updater': 'export default { autoUpdater: null };',
      // Migration is exercised through its own integration tests. Keep new archive
      // dependencies out of this temporary, dependency-free lifecycle bundle.
      './migration-service.js': 'export class MigrationService {}',
      './migration-import.js': 'export async function recoverMigrationReport() { return { issues: [], journals: [] } }',
      './migration-writers.js': 'export async function assertMigrationWritersStopped() {}',
      // Exercise the real MCP config logic only inside the disposable fixture.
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
        export function allowTerminalMcp(enabled) { terminalMcpEnabled = enabled; }
        export async function codexAcceptsMcpOverride(resolution, args, name, cwd) {
          return name.startsWith('desktop-terminal-') ? terminalMcpEnabled : real.codexAcceptsMcpOverride(resolution, args, name, cwd);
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
          const record = { args, cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows, worktreeTimeoutMinutes: options.worktreeTimeoutMinutes, stopped: false, written: [], resized: [], emitExit() { for (const fn of exits) fn({exitCode:0}); }, emitData(data) { for (const fn of dataListeners) fn(data); } };
          spawns.push(record);
          return { pid: undefined, onData(fn) { dataListeners.add(fn); }, onExit(fn) { exits.add(fn); if (args.includes('--fixture-early-exit')) fn({ exitCode: 1 }); }, write(data) { record.written.push(data); }, resize(cols, rows) { record.resized.push([cols, rows]); },
            kill() { record.stopped = true; for (const fn of exits) fn({ exitCode: 0 }); } };
        }
      `,
      // The real module until a test takes wsl.exe away: then no program of this computer's WSL is ever started.
      './wsl-process.js': `
        import * as real from ${JSON.stringify(join(dirname(mainPath), 'wsl-process.js'))};
        export * from ${JSON.stringify(join(dirname(mainPath), 'wsl-process.js'))};
        let absent = false;
        export function removeWsl() { absent = true; }
        export async function checkDistribution(target) { if (!absent) await real.checkDistribution(target); }
        export function wslLaunch(target, program, args = [], ...rest) {
          return absent ? { file: 'desktop-test-no-wsl', args: [program, ...args], cwd: process.cwd(), env: {} } : real.wslLaunch(target, program, args, ...rest);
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
    const bundle = await build({
      stdin: { contents: testSource + `
        let quitCleanupForTest, quitWorkForTest, deferredTaskEnter;
        import { spawns, setNextSpawn } from './node-pty-backend.js';
        import { maintenanceCalls, holdCopilotCommand } from './copilot-maintenance.js';
        import { holdCodexUpdate } from './codex-npm-update.js';
        import { sessionFolders, installedForSwitch, allowTerminalMcp } from './agent-cli.js';
        import { codexSideChatFixture } from './codex-side-chat.js';
        import { lastBounds, blockBrowserDispose, browserConfigs, refuseNextBrowserClose } from './browser-debug.js';
        import { blockWorktreeLookups } from './git-discovery.js';
        import { holdMeetingWrite } from './meeting-session.js';
        import { holdDesktopConfigWrite } from './desktop-config.js';
        import { setTestGithubApi } from './workflow-github.js';
        import { removeWsl } from './wsl-process.js';
        import { gitHelper } from './background-exec-git.js';
        import { reviewSkill } from './pr-workflow-skills.js';
        import { setTestProjectOrigin } from './pr-review-launch.js';
        import { setCloseSummaryGenerator } from './session-close-summary.js';
        import { closeSummaryOwners, closeSummaryOwnerReasons, setCloseSummaryOwnershipHook } from './session-close-summary-owner.js';
        import { nativeSwitch } from './switch-destination.js';
        import { browserStorageClears } from 'electron';
        import { SessionBindingReader as BindingReaderForTest } from './session-binding.js';
        const diagnosticWrites = [];
        let settingsSenderDestroyed = false;
        const originalWriteAppLog = writeAppLog;
        writeAppLog = (...args) => { const work = originalWriteAppLog(...args); diagnosticWrites.push(work); return work; };
        export const lifecycleTest = {
          allowTerminalMcp,
          setCloseSummaryGenerator,
          ownedCloseSummarySessions: () => closeSummaryOwners,
          closeSummaryOwnerReasons: () => closeSummaryOwnerReasons,
          setCloseSummaryOwnershipHook,
          blockCloseSummaryConfigWrites() { configWritesBlocked = true; },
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
            if (!tab.wslDistro) { gitServiceInstance().repoFolder = () => folder; return; }
            wsl.repoFolder = () => folder;
            wslToolsFor(desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId), tab.cli ?? 'copilot')(managedTabs.get(tabId).session);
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
          createTestWindow() { mainWindow = createWindow(false); mainWindow.url = shellUrl(); },
          startupWindow(hidden, platform) {
            mainWindow = createWindow(false);
            if (consumeStartupVisibility(hidden)) revealOnStartup(mainWindow, platform);
          },
          secondInstance(args) { handleSecondInstance(args, 'linux'); },
          async flushAppLog() { await Promise.allSettled(diagnosticWrites); await appLogWriteQueue; },
          async startTestDesktopControl() {
            await startDesktopControl();
            desktopControl.ticket = () => ({ position: () => 1, close() {} });
            desktopControl.native.desktopAvailable = async () => true;
            desktopControl.native.foreground = async () => null;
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
          sessionIsFocused,
          quitCalls: () => app.quitCalls,
          windowFor: (tabId) => tabId ? sessionWindows.get(tabId) : mainWindow,
          requestIn: (tabId, name, ...args) => ipcMain.invoke(name, { senderFrame: { url: shellUrl() }, sender: sessionWindows.get(tabId).webContents }, ...args),
          configureMigration(busy, exclusive) { migrationService = { busy, exclusive }; },
          configureMigrationExport(service, path, senderDestroyed = false) { migrationService = service; settingsSenderDestroyed = senderDestroyed; dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }); dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); },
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
          recheckFinds(capabilities) { const calls = { count: 0 }; recheckCopilotCapabilities = async () => { calls.count++; copilotCapabilities = capabilities; }; return calls; },
          activityChanged(tabId) { managedTabs.get(tabId).session.emit('activity-detail', null); },
          countBroadcasts() { const original = broadcastState, calls = { count: 0 }; broadcastState = (...args) => { calls.count++; return original(...args); }; return calls; },
          blockSpawnPlan(work) { const original = buildSessionSpawnPlan; buildSessionSpawnPlan = async (...args) => { await work; return original(...args); }; },
          holdDiscovery(tabId, wait) {
            const discovery = managedTabs.get(tabId).session.storeDiscovery
            const original = discovery.check.bind(discovery)
            discovery.check = async (...args) => { await wait; return original(...args) }
          },
          blockSessionStop(tabId,work,started) { const session=managedTabs.get(tabId).session; const original=session.stop.bind(session);session.stop=async()=>{started();await work;return original()}; },
          mockOtherCliForQuotaRestart({ holdQuotaSetup, onQuotaSetupEntered }) {
            otherCliLaunchResolution = async () => ({ kind: 'direct', command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '2.1.0', error: null, pathAdditions: [] });
            otherCliHelp = async () => '--settings';
            let calls = 0;
            cliQuotaService = {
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
            };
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
          mockSwitchClis() {
            copilotCapabilities.supportedOptions.push('--model', '--effort')
            for (const cli of OTHER_CLIS) installedForSwitch.add(cli)
            clipboard.writeText = text => nativeSwitch.writes.push(text)
            readSwitch = async ({ tab }) => {
              if (!nativeSwitch.owned) throw new Error('Ownership lost')
              return { revision: nativeSwitch.text, transfer: { cli: tab.cli ?? 'copilot', text: nativeSwitch.text, partial: false }, linux: null }
            }
            const stored = copilotSessionStored
            copilotSessionStored = async id => nativeSwitch.ids.includes(id) || stored(id)
            return nativeSwitch
          },
          mockOtherCliSideChat(inlineHelp = 'supported') {
            otherCliLaunchResolution = async (cli) => ({ cli, command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '9.9.9', error: null, pathAdditions: [] });
            otherCliHelp = async (resolution) => {
              const help = 'Commands:\\n  mcp\\n  resume\\n  app-server\\nOptions:\\n  --model --effort --config --permission-mode --dangerously-skip-permissions --dangerously-bypass-approvals-and-sandbox --settings --mcp-config\\n  --tools --strict-mcp-config --resume --fork-session --session-id\\n  --no-daemon --sandbox --ask-for-approval --disable';
              if (resolution.cli !== 'codex') return help;
              if (inlineHelp === 'unavailable') return null;
              return inlineHelp === 'supported' ? help + '\\n  --no-alt-screen' : help;
            };
            cliQuotaService = null;
            return { folders: sessionFolders, codex: codexSideChatFixture };
          },
          mockMeetingArgs(args, finalArgs = args) { const calls = { count: 0 }; otherCliMeetingArgs = async () => [...(calls.count++ ? finalArgs : args)]; return calls; },
          mockOtherCliHelp(help) { otherCliHelp = async () => help; },
          mockDormantCliQuotaResolution() {
            const lookedUp = [];
            cliQuotaService = new CliQuotaService({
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
            });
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
          configure(config, capabilities) { desktopConfig = config; multipleDocuments = config.multipleDocuments; copilotCapabilities = capabilities;
            deliveryJournal??=new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite'));
            state.resolution = { kind: 'direct', command: 'inert-pty', prefixArgs: [], resolvedPath: null, version: '1.0.82', error: null, pathAdditions: ['C:/Program Files/nodejs'] }; syncWorkspaceState(); },
          createMain: () => createSessionTab(),
          stubWsl(call, browse, connected = () => true) {
            const rootOf = id => desktopConfig.profiles.find(profile => profile.id === id)?.wsl?.root;
            wsl.forProfile = id => ({ open: async () => {}, call: async request => call(id, request) });
            wsl.forSession = (id, root) => ({ call: async request => call(id, request, root == null || root === rootOf(id) ? undefined : root) });
            wsl.passive = async (id, root) => {
              if (!connected()) throw new Error('WSL disconnected');
              return wsl.forSession(id, root);
            };
            wsl.browse = async (distribution, path) => { const folder = browse(path); return { path: folder, folders: [], truncated: false, target: { ...distribution, root: folder } }; };
          },
          startableWsl() {
            removeWsl();
            // The fixture's app folder has no resources: these are the repository's own skills.
            wslWorkflows = () => ({ tools: ${JSON.stringify(join(process.cwd(), 'resources', 'pr-workflows'))}, explicitOnly: false });
            const forSession = wsl.forSession;
            wsl.forSession = (id, root) => {
              const target = desktopConfig.profiles.find(profile => profile.id === id).wsl;
              return { ...forSession(id, root), closed: false, target: { ...target, root: root ?? target.root }, discovery: async () => null };
            };
            wsl.discoverySource = (id, taken, root) => ({ current: () => wsl.forSession(id, root), existing: () => undefined, taken, claims: new Set() });
          },
          setReviewSkillBundled(bundled) { reviewSkill.bundled = bundled; },
          async reviewRules() {
            app.isReady = () => true; refreshCopilotResolutionIfChanged = async () => {};
            workflows(); deliveryJournal ??= new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite'));
            getModelCatalog = async () => [{ id: 'model', label: 'Model', efforts: ['high'] }];
            prepareIssueSkills = async () => {};
            copilotCapabilities.supportedOptions.push('--interactive');
            // The test runs each pass itself.
            WorkflowAutomations.prototype.start = () => {};
            return openAutomations();
          },
          reviewSlots: projectId => automaticSlots(projectId).size,
          sessionActivity(tabId, activity) {
            const { session } = managedTabs.get(tabId);
            Object.defineProperty(session, 'activity', { value: activity, configurable: true });
            session.emit('activity');
          },
          skipWslDistributionCheck() { projectTools().distributionCheck = async () => {}; },
          wslFacts: profileId => ({ worktrees: wslSessionWorktrees(profileId), busy: wslFolderActivity(profileId) }),
          async startWslReviewer(profileId, tabId, snapshot) {
            let openReviewer;
            if (!snapshot) wsl.reviewer = () => ({
              call: async request => {
                if (request.op === 'reviewer-open') return new Promise(resolve => { openReviewer = () => resolve('/tmp/copilot-local-review-abcdef') });
                if (request.op === 'reviewer-close') openReviewer?.();
                return 'reviewed';
              }, close() {},
            });
            if (snapshot) wsl.reviewer = (_target, disconnected) => ({
              call: async () => { disconnected(); throw new Error('Install Linux Node.js in Ubuntu.') },
              close: disconnected,
            });
            guestsReady = true;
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
              state: () => ({ stage: group.stage, lifecycle: seat.lifecycle, tabId: seat.tabId, error: seat.error, notice: group.notice }),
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
          createWslCopilot(profileId, intent, worktree) { return this.createWslCli(profileId, 'copilot', intent, worktree) },
          async createWslCli(profileId, cli, intent, worktree) {
            const id = 'tab-' + nextTabSequence++, sessionId = randomUUID();
            const session = new PtySession({ file: 'inert-pty', args: [], cwd: app.getPath('userData'), spawnPty: spawnNodePty,
              sessionId, screenCli: cli, monitorSessionPermissions: false, detectApprovals: true });
            tabsState = createTab(tabsState, { id, title: 'WSL ' + (cli === 'copilot' ? 'Copilot' : cli),
              cli: cli === 'copilot' ? undefined : cli, wslDistro: 'Ubuntu', workspaceProfileId: profileId,
              remote: false, lastSessionId: sessionId, sessionPermissionPreset: 'default', sessionPermissionMode: null,
              permissionWarning: null, cliVersion: '1.0.104', canFork: false, launchWorktree: false, autoTitle: false,
              ...(worktree ? { wslWorktree: worktree } : {}) }, desktopConfig.maxSessionTabs);
            managedTabs.set(id, { session });
            if (worktree) wslTabWorktrees.set(id, { profileId, root: worktree.path });
            if (intent) wslReviewIntents.set(session, intent);
            wireSessionEvents(id, session);
            await session.start();
            return id;
          },
          wslTools(tabId, { config, sessionId, cli, root } = {}) {
            const found = tabsState.tabs.find(t => t.id === tabId), { session } = managedTabs.get(tabId), own = found.cli ?? 'copilot';
            if (sessionId !== undefined) session.lastKnownSessionId = sessionId;
            tabsState = { ...tabsState, tabs: tabsState.tabs.map(t => t.id !== tabId ? t : { ...t, lastSessionId: session.lastSessionId,
              ...(t.cli ? { sessionPermissionPreset: null } : {}), ...(config ? { otherCliConfig: config } : {}) }) };
            syncTabState();
            const profile = desktopConfig.profiles.find(p => p.id === found.workspaceProfileId), tools = projectTools();
            const endpoint = wslToolsFor(profile, cli ?? own, root)(session);
            if (!endpoint) return null;
            const ownerId = tools.ownerFor(tabId, profile.id), pane = { kind: 'wsl', terminal: { distro: 'Ubuntu' } }, writes = [];
            tools.project(profile.id).tabs.push({ ...pane, id: 'own', ownerId }, { ...pane, id: 'shared' }, { ...pane, id: 'foreign', ownerId: 'other' },
              { id: 'ssh', kind: 'ssh', ownerId }, { id: 'windows', kind: 'local', ownerId }, { ...pane, id: 'rocky', terminal: { distro: 'Rocky10' }, ownerId });
            tools.splits.set('pane', { profileId: profile.id, parentId: 'own', tab: { ...pane, id: 'pane', ownerId } });
            const state = { writes, during: undefined, terminal: endpoint.terminal, codexTools: endpoint.codexTools, close: endpoint.close,
              ask: tool => endpoint.request({ tool }, new AbortController().signal),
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
          async scheduleBeforeRestore(projectId, cli, cancel) {
            if (cli !== 'copilot') state.resolution.version = null;
            const { snapshot } = projectTarget(projectId, cli);
            let checks = 0;
            await launchProjectSchedule({ id: 'timer', projectId, cli, text: 'inspect CI', snapshot, history: [{ at: Date.now() }] },
              'run', () => !cancel || ++checks < 3);
          },
          async addBackgroundReviewer(profileId, hostTabId, id = 'tab-' + nextTabSequence++) {
            const session = new PtySession({ file: 'inert-pty', args: [], cwd: app.getPath('userData'), env: process.env, spawnPty: spawnNodePty, sessionId: null, discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            managedTabs.set(id, { session });
            tabsState = createBackgroundTab(tabsState, {
              id, title: 'Review · Claude Code', cli: 'claude', workspaceProfileId: profileId,
              sessionPermissionPreset: null, sessionPermissionMode: null, permissionWarning: null,
              remote: false, cliVersion: '2.1.0', lastSessionId: null, canFork: false, launchWorktree: false, autoTitle: false,
              tempReviewer: { groupId: 'g-test', hostTabId, seatId: 'claude', cli: 'claude', repository: 'o/r', prLabel: 'Meeting T1', prNumber: null, prUrl: null, meetingId: 'T1' },
            });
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
            tabsState.tabs.find(t => t.id === tabId).cliVersion = typeof supported === 'string' ? supported : supported ? '1.0.105' : null;
            workflows();deliveryJournal??=new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite'));
          },
          workflowNotice: operationNotice,
          failNextTaskSave() {
            const store = workflows(), original = store.submitted;
            store.submitted = function() { store.submitted = original; throw new Error('private-write-error') }
          },
          setTemporaryReviewer(tabId) { tabsState.tabs.find(t=>t.id===tabId).tempReviewer = {groupId:'test',seatId:'hidden'} },
          canFollowUp(sessionId) { return !!followupPermission(workflows().active(sessionId)) },
          captureWorkflowNotifications:()=>{Notification.enabled=true;desktopConfig.notifications=true;workflowNotifications.prime(attentionItems());workflowAttentionReady=true;return Notification.shown},
          flushWorkflowNotifications:()=>workflowNotifications.flush(),
          seedWorkflowHistory:count=>{const store=workflows();for(let n=0;n<count;n++){const task=store.submitted('history-'+n,'project','R'.repeat(3800));store.report(task.sessionId,{taskId:task.id,assignmentId:task.assignmentId,scopeRevision:1,outcome:'ready',summary:'S'.repeat(1000)});if(n<Math.floor(count*0.9))store.finish(task.id,'completed')}},
          workflowBroadcastReads:active=>{workflowAttentionReady=active;const store=workflows(),original=store.list;let calls=0;store.list=function(){calls++;return original.call(this)};try{broadcastState()}finally{store.list=original}return calls},
          automaticPaste: (tabId,authorized) => sendSessionTask(tabId,'bounded automatic continuation',true,{
            beforePaste:authorized,beforeEnter:authorized,aborted:()=>meetingReader(tabId).cancelExpectedDesktopPrompt(),
          }),
          checkDeliverySlots(projectId,legacy,recover) {
            const tab=tabsState.tabs.find(t=>t.workspaceProfileId===projectId&&t.issueDelivery);
            if(!tab)throw new Error('Delivery tab not marked');
            const before=tabsState,previous=automations;
            try{
              automations={paused:()=>false,projectLimits:()=>({limit:1})};
              const other={...tab,id:'ordinary',cli:'codex',issueDelivery:undefined,ownsLaunchWorktree:true,launchWorktreePath:tab.launchWorktreePath+'-other'};
              tabsState={...before,tabs:[{...tab,status:'running'},other]};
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
                  tabsState={...before,tabs:[]};
                  for(const candidate of profile.tabs)addDormantSessionTab(profile,candidate);
                  writeProfileTabsIntoConfig();
                  profile.tabs=JSON.parse(JSON.stringify(profile.tabs));
                  saved=profile.tabs[0];
                  if(saved.issueDelivery!==true||profile.tabs[1].issueDelivery!==undefined||profile.tabs[2].issueDelivery!==false)
                    throw new Error('Lost delivery, unknown or ordinary identity during failed open');
                }
                restoreDeliveryMarkers(legacy);
                if(profile.tabs.some(t=>t!==saved&&t.issueDelivery))throw new Error('Marked unrelated worktree');
                tabsState={...before,tabs:[]};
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
              tabsState={...before,tabs:[{...tab,status:'completed'},other]};
              const stopped=automaticSlots(projectId).size;
              tabsState={...before,tabs:[]};
              addDormantSessionTab(profile,saved);
              tabsState.tabs[0].status='approval-needed';
              return {active,canStart,sameTab,otherTab,stopped,restored:automaticSlots(projectId).size};
            }finally{tabsState=before;automations=previous}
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
            workflows(); deliveryJournal??=new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite'));
            getModelCatalog=async()=>[{id:'model',label:'Model',efforts:['high']}];
            prepareIssueSkills=async()=>{};
            guestMcp.url=()=>'http://127.0.0.1:10000/mcp';
            copilotCapabilities.supportedOptions.push('--interactive');
            if(cli==='antigravity')otherCliHelp=async()=> 'Options: --model --prompt-interactive';
            const delivery={cli,model:'model',reasoningEffort:cli==='antigravity'?'':'high'};
            const rule={id:randomUUID(),revision:randomUUID(),projectId,repository:'owner/repo',template:'assigned-issue',delivery};
            const api=await githubCliApi(app.getPath('userData'));
            const [event]=await readAutomationEvents(api,rule.repository,rule.template);
            return launchAutomationTask(rule,{...event,head},()=>true);
          },
          launchInvestigation: (projectId,head,authorized) => {
            app.isReady=()=>true;state.resolution.version='1.0.105';refreshCopilotResolutionIfChanged=async()=>{};workflows();deliveryJournal??=new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite'));
            const rule={id:randomUUID(),revision:randomUUID(),projectId,repository:'owner/repo',scopeKey:automationScope(projectId)};
            return launchAutomationTask(rule,{key:'github/owner/repo/issue/1',version:'a'.repeat(64),actorId:7,at:Date.now(),title:'Investigate issue',body:'Investigate token=fixture-secret',head,branch:'main'},authorized);
          },
          launchRuleEvent: (rule,eventKey,version,title,head,authorized) => {
            app.isReady=()=>true;state.resolution.version='1.0.105';refreshCopilotResolutionIfChanged=async()=>{};workflows();deliveryJournal??=new WorkflowDeliveries(join(app.getPath('userData'),'workflow-deliveries.sqlite'));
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
            state.resolution.version = '1.0.105';
            refreshCopilotResolutionIfChanged = async () => {};
            workflows();
            deliveryJournal ??= new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite'));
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
            deliveryJournal ??= new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite'));
            return openFollowups();
          },
          seedHeldInputForTest: (tabId, items) => { heldInput.set(tabId, [...items]); },
          readHeldInputForTest: (tabId) => heldInput.get(tabId),
          desktopSendTick: () => desktopSendTick(),
          refuseNextDesktopJournalBegin: (beforeRefusal) => {
            const journal = deliveryJournal, begin = journal.begin;
            journal.begin = () => { journal.begin = begin; beforeRefusal(); return null; };
          },
          keepGoingDue: (tabId) => { const loop = keepGoingLoops.get(tabId); if (loop) loop.dueAt = Date.now(); },
          expireDesktopSend: (tabId) => { const run = desktopSendTurns.get(tabId); if (run) desktopSendConfirmExpired(tabId, run.deliveryId); },
          watchJournalAnswers: () => { const seen = []; const journal = deliveryJournal, answered = journal.answered.bind(journal); journal.answered = (id) => { seen.push(scheduleStore?.list().map(s => s.endReason) ?? []); return answered(id); }; return seen; },
          reviewerTaskHas: (taskId) => reviewerTasks.has(taskId),
          reservationList: () => { app.isReady = () => true; return reviewReservations()?.list() ?? []; },
          meetingIsGathering: (meetingId) => meetingHub.isGathering(meetingId),
          setupHiddenMeetingReviewerForTest: async ({ profileId, projectPath, commit, cli = 'claude' }) => {
            app.isReady = () => true;
            guestsReady = true;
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
            const session = new PtySession({ file: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: area.checkout, env: process.env, spawnPty: spawnNodePty, discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            tabsState = createBackgroundTab(tabsState, {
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
            });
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
              settleEndedTempSeat({ group, seat }, 'completed', null, null);
            } else {
              // An idle read owns the queue. A sibling receipt and the deadline check both queue behind it.
              const sibling = { ...seat, id: 'second', tag: '[Second]', tabId: null, area: null, launchId: '' };
              group.requiredSeats.set(sibling.id, sibling);
              seat.submittedReceipt = { kind: 'approved', itemType: 'review', remoteId: 1 };
              void reconcileTempReviewerSeatEvidence(group, seat, 'idle');
              void submitSeatReceipt(sibling, { kind: 'approved', itemType: 'review', remoteId: 2 },
                () => reconcileTempReviewerSeatEvidence(group, sibling, 'receipt'));
            }
            const first = JSON.parse((await waitGroupTempReviewers(group, 3)).message);
            const settled = first.allSeatsSettledForRound ? first : JSON.parse((await waitGroupTempReviewers(group, 3)).message);
            stalled.resolve({ supported: false });
            await new Promise(resolve => setImmediate(resolve));
            return JSON.stringify({ first, settled, reads, claims: [...group.claimedEvidenceKeys], verdict: seat.lifecycle });
          },
          setupTempReviewerForTest: async ({ profileId, projectPath, commit, cli = 'claude' }) => {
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
              base: commit,
              reviewers: [{ id: cli, name: cli, label: 'Claude Code', tag: '[Claude Code]', cli, config: {} }],
              allowAll: false,
              origin: 'https://github.com/owner/repo.git',
            });
            const { group } = created;
            group.consentGranted = true;
            group.stage = 'active';
            const seat = group.requiredSeats.get(cli);
            const store = reviewReservations();
            const runner = await meetingGitRunner();
            const area = planReviewerArea(reviewerAreaBase());
            const launchId = basename(area.root);
            seat.launchId = launchId;
            seat.area = area;
            seat.checkedOut = commit;
            seat.checkedOutBase = commit;
            await store.reserve({ launchId, repository: 'owner/repo', number: 1, reviewer: 'temp:' + group.id + ':' + seat.id, project: projectPath, root: area.root, checkout: area.checkout, ref: area.ref });
            await makeReviewerArea(area);
            await prepareMeetingReviewWorktree(runner, projectPath, area, commit);
            const tabId = 'tab-' + (nextTabSequence++);
            const session = new PtySession({ file: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: area.checkout, env: process.env, spawnPty: spawnNodePty, discoverSessionIdFromOutput: false, monitorSessionPermissions: false, detectApprovals: false });
            tabsState = createBackgroundTab(tabsState, {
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
            });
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
            tabsState = { tabs: [], activeTabId: null };
            profilesWithSessionTabs.clear();
            unrestoredProfileTabs.clear();
            lastFocusedWorkspaceTab.clear();
            knownReviewerSessionIds.clear();
            knownUnboundReviewerReservations.clear();
            unverifiedProvenanceLaunchIds.clear();
            currentRunReviewLaunchIds.clear();
            startupConfigPending = false;
            legacyTabSanitizationUnflushed = false;
            configRecoveryHold = false;
            configWritesBlocked = false;
            pendingFallbackExclusiveCreate = false;
            workflowStore?.close();
            workflowStore = null;
            workflowError = null;
            reservations = null;
            syncTabState();
          },
          runStartupConfigAndSweepForTest: async (options = {}) => {
            app.isReady = () => true;
            startupConfigPending = true;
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
            if (sanitized) legacyTabSanitizationUnflushed = true;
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
              startupConfigPending = false;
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
            tabsState=setTabSessionId(tabsState,tabId,current);session.lastKnownSessionId=current;session.bindingState={kind:'bound',sessionId:current,deliveryReady:true};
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
            ready() { guestsReady = true; nativeHosts.options.startReviewers = async () => 'Fixture reviewer'; },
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
              guestsReady = true;
              const { seat } = guestMailbox.invite('', name, null, { kind: 'host', folder });
              const started = guestDeps.start(seat, topic, post, null, coWork);
              if ('error' in started) throw new Error(started.error);
              guestMailbox.started(seat, started.meetingId);
              return { seatId: seat.id, meetingId: started.meetingId };
            },
            joinGuest(meetingId, name, tag) {
              guestsReady = true;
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
            async canStartReview(tag, folder) { return typeof await prepareMcpReview(tag, folder, false) !== 'string'; },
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
            slotsInUse() {
              return hiddenReviewerSlotsInUse();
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
                tabsState = closeTab(tabsState, seat.tabId);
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
            advanceTempRound(groupId, head, base) {
              const group = tempReviewers.group(groupId);
              if (!group) throw new Error('Unknown group');
              return advanceGroupTempReviewers(group, group.projectPath, head, base, '🤖 Round 2');
            },
            async writeCopilotBrief(groupId, nextRound) {
              const group = tempReviewers.group(groupId);
              const seat = group.requiredSeats.get('copilot');
              if (nextRound) tempReviewers.advanceRound(groupId, group.head, group.base, 'Recheck', { force: true });
              const brief = await withTempSeatArea(seat, () => writeTempReviewerBrief(group, seat, seat.area, group.round));
              return brief.timeoutMs;
            },
            startUrlOnlyPrOnHost(hostTabId, profileId, projectPath, prUrl, head, base) {
              const profile = desktopConfig.profiles.find((p) => p.id === profileId);
              if (!profile) throw new Error('Unknown profile');
              return startTempReviewersFlow({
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
          createSide: (profile, parentId) => createSessionTab(profile, 'auto-resume', '${FORK}', [], null, 'Side', { sideChat: true, sideParentTabId: parentId }),
          restore: restoreTabsForProfile,
          restoreSaved: restoreSavedWorkspaceTabs,
          beginQuit() { let prevented = false; app.emit('before-quit', { preventDefault() { prevented = true; } }); return prevented; },
          waitForQuit: async () => { await quitCleanupForTest; },
          configureGitHelperStop(stop) { gitHelper.stop = stop; },
          configureUsageStop(stop) { usageService = { stop, abort: async () => {} }; },
          configureBlockedConfig(work) { configWriteQueue = work; },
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
            if (mode === 'blocked') configWritesBlocked = true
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
            tools.splits.set('split', { profileId, parentId: 'root', tab: { id: 'split', kind: 'local' } })
            tools.terminals.hasActive = () => state.closed.length < 2
            tools.terminals.updateTargets = () => ({
              mode: 'bash', targets: ['root', 'split'].map(id => ({ profileId, id, exited })),
              check() { if (state.changed) throw new Error('Terminal activity changed') },
              async verify() { if (++state.probes === state.blockProbe) throw new Error('Terminal job running') },
            })
            tools.terminals.close = (_, id) => { state.closed.push(id); onClose() }
            return state
          },
          configureUpdate(flush, install, deb = null, openError = '', duringStage) {
            shell.openPath = async target => { shell.calls.push({ action: 'installer', target }); return openError; };
            usageService = { flush, stop: flush, abort: async () => {}, pauseCollection() {}, resumeCollection() {}, noteSourceChanged() {}, associate() {}, collect: async () => {} }; updateController = { snapshot: { canInstall: true }, prepareInstall: async () => { duringStage?.(); return deb; }, install, installationDidNotQuit() {} }; },
          configureUsageUnavailable(phase) {
            const error = new UsageServiceUnavailableError('Usage worker repeatedly failed');
            if (phase === 'pause') usageService.pauseCollection = () => { throw error; };
            else usageService.flush = async () => { throw error; };
          },
          configureClosePrompt() { closePromptWindow = { isDestroyed: () => false }; closePromptAbort = new AbortController(); },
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
          gitSessionFolders: () => gitServiceInstance().options.liveSessionFolders(),
          failMeetingSetup() { otherCliMeetingArgs = async () => { throw new Error('Meeting setup failed') } },
          dismissClosePrompt: dismissClosePromptForUpdate,
          quitPendingOnPrompt: () => quitAfterClosePrompt,
          updateError: recoverUpdateAttempt,
          updateBusy: () => installInProgress,
          configureMaintenance() {
            usageService = { associate() {}, flush: async () => { throw new Error('usage unavailable'); }, collect: async () => { throw new Error('backup disk full'); } };
            state.resolution = { kind: 'direct', command: 'inert', prefixArgs: [], resolvedPath: null, version: '1.0.82', error: null };
            retryResolution = async () => { maintenanceCalls.push('retry-resolution'); return snapshot(); };
          },
          maintain: maintainCopilotCli,
          maintenanceStatus: () => copilotMaintenance.status,
          requestSettings: (name, ...args) => ipcMain.invoke(name, { senderFrame: { url: settingsUrl() }, sender: { isDestroyed: () => settingsSenderDestroyed } }, ...args),
          requestWithFrame: async (name, frameUrl) => ipcMain.invoke(name, { senderFrame: { url: frameUrl }, sender: mainWindow?.webContents }),
          browserBounds: () => lastBounds,
          browserConfigs,
          browserStorageClears,
          blockBrowserDispose,
          request: (name, ...args) => ipcMain.invoke(name, { senderFrame: { url: shellUrl() }, sender: mainWindow?.webContents }, ...args),
          async cleanup() { workflowAttentionReady=false;workflowNotifications.close();workflowResources.close();workflowError = 'test cleanup'; for(const run of automaticTurns.values())clearTimeout(run.timer);automaticTurns.clear();if(prPostTimer){clearInterval(prPostTimer);prPostTimer=null;}if(reviewQueueTimer){clearInterval(reviewQueueTimer);reviewQueueTimer=null;}reviewQueue=null;followups?.close();followups=null;prPosts?.close();prPosts=null;while(sweeping)await new Promise(r=>setTimeout(r,20));automations?.close();automations=null;workflowStore?.close(); workflowStore = null; clearTimeout(updateQuitTimer); await stopAllSessions();await desktopControl?.dispose();await projectToolService?.dispose();deliveryJournal?.close();deliveryJournal=null; scheduleError='test cleanup';scheduleStore?.close();scheduleStore=null;keepGoingLoops.clear();for(const timer of desktopSendChecks.values())clearTimeout(timer);desktopSendChecks.clear(); clearTimeout(meetingPumpTimer); await Promise.allSettled(meetingWrites.values()); await configWriteQueue; await quitCleanupForTest; await quitWorkForTest; await Promise.allSettled(diagnosticWrites); },
        };
      `, resolveDir: dirname(mainPath), loader: 'js' },
      bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false,
      // The embedded MyTerminal source is CommonJS; keep Node built-in requires
      // working when the lifecycle fixture bundles it into a temporary ESM entry.
      banner: { js: `import { createRequire as createFixtureRequire } from 'node:module'; const require = createFixtureRequire(${JSON.stringify(import.meta.url)});` },
      plugins: [{ name: 'inert-os-boundaries', setup(builder) {
        // The temporary ESM entry is outside node_modules' search path.
        builder.onResolve({ filter: /^(@xterm\/headless|js-yaml|jsonc-parser)$/ }, args => ({ path: import.meta.resolve(args.path), external: true }))
        builder.onResolve({ filter: /^(electron|electron-updater|\.\/(switch-destination|agent-cli|codex-side-chat|codex-npm-update|antigravity-mcp|pr-workflow-skills|browser-debug|background-exec-git|node-pty-backend|resolve-copilot|copilot-maintenance|migration-service|migration-import|migration-writers|git-discovery|meeting-session|desktop-config|workflow-github|wsl-process|pr-review-launch|session-close-summary(?:-owner)?)\.js)$/ }, (args) => ({ path: args.path, namespace: 'test-boundary' }))
        builder.onLoad({ filter: /.*/, namespace: 'test-boundary' }, (args) => ({ contents: mocks[args.path]!, loader: 'js', resolveDir: dirname(mainPath) }))
      } }],
    })
    lifecycleBundle = bundle.outputFiles[0]!.contents
  }
  return lifecycleBundle
}

/** Exercise the unchanged main.ts lifecycle functions and registered IPC
 * handlers with real launch planning and PtySession. Only Electron's OS shell
 * and the native PTY boundary are replaced. Test-only exports are appended to
 * a disposable bundle, never exposed in the shipped application.
 */
async function fixture(action: (harness: Harness, directory: string) => Promise<void>): Promise<void> {
  // import() resolves symlinks (including /var on macOS). Use the same path
  // for fixture writes, COPILOT_HOME and the Electron mock's import.meta.url.
  const directory = await mkdtemp(join(realpathSync.native(tmpdir()), 'desktop-lifecycle-unit-'))
  const previousCopilotHome = process.env.COPILOT_HOME
  process.env.COPILOT_HOME = directory
  let harness: Harness | undefined
  try {
    const bundlePath = join(directory, 'main-harness.mjs')
    await writeFile(bundlePath, await lifecycleBundleBytes())
    harness = (await import(pathToFileURL(bundlePath).href)).lifecycleTest as Harness
    await action(harness, directory)
  } finally {
    await harness?.cleanup()
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME
    else process.env.COPILOT_HOME = previousCopilotHome
    // A session log or config write can still land while the folder is removed (ENOTEMPTY on a slow runner): retry.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

function trackStartup(window: ReturnType<Harness['windowFor']>) {
  const calls: string[] = []
  Object.assign(window, {
    isMinimized: () => true,
    restore: () => calls.push('restore'),
    show: () => { calls.push('show'); window.emit('show') },
    focus: () => calls.push('focus'),
  })
  return calls
}

test('Linux startup reveals once on first paint or load and respects an earlier show or close', async () => fixture(async harness => {
  for (const mode of ['paint', 'load', 'explicit', 'close']) {
    harness.startupWindow(false, 'linux')
    const window = harness.windowFor()
    const calls = trackStartup(window)
    if (mode === 'explicit') harness.secondInstance([])
    if (mode === 'close') window.close()
    if (mode === 'paint') window.emit('ready-to-show')
    else window.webContents.emit('did-finish-load')
    const expected = mode === 'close' ? [] : ['restore', 'show', 'focus']
    assert.deepEqual(calls, expected)
    window.webContents.emit('did-finish-load')
    window.emit('ready-to-show')
    assert.deepEqual(calls, expected)
  }
}))

test('Linux login stays hidden unless a manual launch arrives before or after creation', async () => fixture(async harness => {
  harness.secondInstance(['--background'])
  harness.startupWindow(true, 'linux')
  const window = harness.windowFor()
  const calls = trackStartup(window)
  harness.secondInstance(['--background'])
  window.webContents.emit('did-finish-load')
  window.emit('ready-to-show')
  assert.deepEqual(calls, [])
  harness.secondInstance([])
  assert.deepEqual(calls, ['restore', 'show', 'focus'])
}))

test('Linux consumes an early manual launch once', async () => fixture(async harness => {
  harness.secondInstance([])
  for (const expected of [['restore', 'show', 'focus'], []]) {
    harness.startupWindow(true, 'linux')
    const window = harness.windowFor()
    const calls = trackStartup(window)
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, expected)
  }
}))

test('other platforms still wait for first paint without forcing focus', async () => fixture(async harness => {
  harness.startupWindow(false, 'win32')
  const window = harness.windowFor()
  const calls = trackStartup(window)
  window.webContents.emit('did-finish-load')
  assert.deepEqual(calls, [])
  window.emit('ready-to-show')
  assert.deepEqual(calls, ['show'])
}))

test('a newly launched CLI can request desktop approval before manual activation', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, desktopControl: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.startTestDesktopControl()
  const state = await harness.createMain()
  const tabId = state.activeTabId!
  assert.ok(state.desktopControlReadyTabIds?.includes(tabId))
  assert.equal(state.desktopControl?.[tabId]?.enabled, false)
  const endpoint = JSON.parse(await readFile(harness.spawns[0]!.env.COPILOT_DESKTOP_CONTROL_STATE!, 'utf8'))
  const asked = harness.answerMessageBoxes(0)
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/desktop/windows`, {
    method: 'POST', headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(response.status, 403)
  assert.equal(asked.length, 1)
  assert.ok(asked[0]!.message.includes(state.tabs.find(tab => tab.id === tabId)!.title))
  assert.match(asked[0]!.message, /list open windows/)
  assert.deepEqual(asked[0]!.buttons, ['Deny', 'Allow once', 'Allow for this session'])
}))

test('PR reviewer timeout validates and persists while the override is read-only', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const update = (values: object) => h.requestSettings('desktop-settings:update-preferences', values)
  for (const value of [0, 121, 1.5, '25', null]) {
    await assert.rejects(update({ prReviewerTimeoutMinutes: value }), /Invalid desktop preferences/)
  }
  await assert.rejects(update({ prReviewerTimeoutOverrideMs: 500 }), /Invalid desktop preferences/)
  const saved = await update({ prReviewerTimeoutMinutes: 25 }) as { prReviewerTimeoutMinutes: number }
  assert.equal(saved.prReviewerTimeoutMinutes, 25)
  await h.flushConfig()
  const config = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(config.prReviewerTimeoutMinutes, 25)
  assert.equal('prReviewerTimeoutOverrideMs' in config, false)
}))

test('worktree timeout settings validate and persist, and new sessions and restarts use the latest value', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true })
  const first = await harness.createMain()
  assert.equal(harness.spawns[0]!.worktreeTimeoutMinutes, 10)
  for (const value of [0, -1, 1.5, 1441, '25', null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { worktreeTimeoutMinutes: value }), /Invalid desktop preferences/)
  }
  const saved = await harness.requestSettings('desktop-settings:update-preferences', { worktreeTimeoutMinutes: 25 }) as { worktreeTimeoutMinutes: number }
  assert.equal(saved.worktreeTimeoutMinutes, 25)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).worktreeTimeoutMinutes, 25)
  await harness.request('desktop:create-tab', 'new', profile.id)
  assert.equal(harness.spawns.at(-1)!.worktreeTimeoutMinutes, 25)
  assert.equal(harness.spawns[0]!.worktreeTimeoutMinutes, 10, 'an in-flight launch keeps its captured timeout')
  await harness.request('desktop:restart-tab', first.activeTabId)
  assert.equal(harness.spawns.at(-1)!.worktreeTimeoutMinutes, 25)
}))

test('resuming a stored session keeps its own model and effort; a new session gets the workspace default', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  capabilities.supportedOptions = [...capabilities.supportedOptions, '--model', '--effort']
  profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'high' }
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { selectedModel: 'chosen-in-session' } }) + '\n')
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  for (const spawn of [harness.spawns[0]!, (await harness.request('desktop:restart-tab', tabId), harness.spawns.at(-1)!)]) {
    assert.ok(spawn.args.includes(`--resume=${SOURCE}`), spawn.args.join(' '))
    assert.ok(!['--model', '--effort', '--reasoning-effort'].some((flag) => spawn.args.includes(flag)), spawn.args.join(' '))
  }
  await harness.request('desktop:create-tab', 'new', profile.id)
  const fresh = harness.spawns.at(-1)!.args
  assert.deepEqual(fresh.slice(fresh.indexOf('--model'), fresh.indexOf('--model') + 4), ['--model', 'workspace-model', '--effort', 'high'])
}))

test('Continue and the picker start fresh with the workspace model when Copilot has no session to resume', async () => {
  for (const mode of ['continue', 'picker'] as const) {
    await fixture(async (harness, directory) => {
      const { profile, capabilities } = configure(harness, directory)
      capabilities.supportedOptions = [...capabilities.supportedOptions, '--model', '--reasoning-effort']
      profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'low' }
      profile.defaultResumeMode = mode
      const flag = mode === 'continue' ? '--continue' : '--resume'
      await harness.createMain()
      const fresh = harness.spawns[0]!.args
      assert.ok(!fresh.includes(flag) && fresh.some((arg) => arg.startsWith('--session-id=')), fresh.join(' '))
      assert.deepEqual(fresh.slice(fresh.indexOf('--model'), fresh.indexOf('--model') + 4), ['--model', 'workspace-model', '--reasoning-effort', 'low'])
      const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify({ type: 'session.start', data: {} }) + '\n')
      await harness.request('desktop:create-tab', null, profile.id)
      const resumed = harness.spawns.at(-1)!.args
      assert.ok(resumed.includes(flag), resumed.join(' '))
      assert.ok(!['--model', '--reasoning-effort'].some((option) => resumed.includes(option)), resumed.join(' '))
    })
  }
})

test('meeting start reads pending explicit requests after resume and repeated requests in the same tab', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', {}) + line('user.message', { content: 'PRIVATE old meeting request', interactionId: 'old' }))
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  const history = await harness.meetingCommand(tabId, 'start')
  assert.equal(history.ok, false, 'historical requests never authorize starts')
  assert.match(history.message, /no active user turn observed/)
  const diagnostic = JSON.parse(history.message.split('\nDiagnostics: ')[1]!)
  assert.equal(diagnostic.tabId, tabId)
  assert.equal(diagnostic.monitor.sessionId, SOURCE)
  assert.equal(diagnostic.monitor.logPath, path)
  assert.equal(diagnostic.live, false)
  assert.equal(diagnostic.currentInteractionId, null)
  assert.doesNotMatch(history.message, /PRIVATE/)

  for (const interactionId of ['first', 'again']) {
    // No output notification or timer: the command itself must read the newly appended request.
    await appendFile(path, line('user.message', { content: 'try to start the meeting again', interactionId })
      + line('assistant.turn_start', { turnId: interactionId })
      + line('assistant.message', { interactionId, content: '', toolRequests: [{ id: 'helper' }] })
      + line('assistant.turn_end', { turnId: interactionId }))
    const started = await harness.meetingCommand(tabId, 'start')
    assert.equal(started.ok, true, started.message)
    assert.match(started.message, /Meeting [A-Z0-9]+ is open/)
    await harness.meetingCommand(tabId, 'end')
    await appendFile(path, line('assistant.turn_start', { turnId: 'final' })
      + line('assistant.message', { interactionId, content: 'Done', phase: 'final_answer', toolRequests: [] })
      + line('assistant.turn_end', { turnId: 'final' }))
    const idle = await harness.meetingCommand(tabId, 'start')
    assert.equal(idle.ok, false, 'a completed person turn cannot authorize another meeting')
    assert.match(idle.message, /lastClearedCurrent.*idle.*assistant.turn_end/)
  }

  await appendFile(path, line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nPRIVATE prompt', interactionId: 'desktop' }))
  const desktop = await harness.meetingCommand(tabId, 'start')
  assert.equal(desktop.ok, false)
  assert.match(desktop.message, /Desktop-generated turn/)
  assert.doesNotMatch(desktop.message, /PRIVATE/)
}))

test('meeting start after closing a meeting ignores repeated prose redraws but blocks a real approval', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs[0]!.lastSessionId!
  const path = join(directory, 'session-state', sessionId, 'events.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() }))
  await writeFile(join(dirname(path), 'inuse.11.lock'), '')
  h.configureBinding(tabId, 10, [10, 11])
  // The CLI may display a helper rejection in the same terminal we scan.
  for (const [reason, message] of Object.entries(h.meetingStartFailures)) {
    assert.equal(detectApprovalPrompt(message), false, reason)
    assert.equal(/resume/i.test(message), ['dormant', 'completed', 'crashed'].includes(reason), reason)
  }
  const start = (hint?: string) => h.meetingCommand(tabId, 'start', hint, 'PRIVATE post', { topic: 'PRIVATE topic' })
  const pty = h.spawns[0]!
  for (const turn of ['control', 'redraw', 'retry', 'approval']) {
    await h.request('desktop:write-tab', tabId, 'start a meeting\r')
    await appendFile(path, line('user.message', { content: 'start a meeting', interactionId: turn }))
    await h.refreshRecords(tabId)
    if (turn === 'approval') {
      pty.emitData('PRIVATE output\r\nDo you want to allow this tool call?\r\n')
      for (const hint of [undefined, sessionId]) {
        const response = await start(hint)
        assert.equal(response.ok, false)
        assert.match(response.message, /approval/i)
        assert.doesNotMatch(response.message, /resume|PRIVATE/i)
      }
      assert.ok(!(await h.request('desktop:get-state')).meetings?.some(meeting => meeting.stage !== 'closed'))
      await h.request('desktop:write-tab', tabId, 'n\r')
    } else if (turn !== 'control') {
      // No input or idle transition between the redraw and start to clear a false badge.
      for (let i = 0; i < 2; i++) {
        pty.emitData('\x1b[2K\rPRIVATE draft needs your app')
        pty.emitData('roval before publication.\r\n\x1b[?25h')
      }
    }
    const opened = await start(turn === 'retry' ? undefined : sessionId)
    assert.equal(opened.ok, true, opened.message)
    assert.equal((await h.meetingCommand(tabId, 'end')).ok, true)
  }
  // A foreign hint invalidates the current binding. Check it only after the positive control.
  pty.emitData('Do you want to allow this tool call?')
  assert.match((await start(FORK)).message, /could not be bound/)
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.match(log, /Meeting start rejected: approval-needed/)
  assert.doesNotMatch(log, /PRIVATE/)
}))

test('meeting start distinguishes a replaced process, a dormant tab and a closed tab', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs[0]!.lastSessionId!
  const startDuring = (transition: 'desktop:restart-tab' | 'desktop:unload-tab') => {
    h.configureBinding(tabId, 10, [10, 11])
    const reader = h.bindingReader(tabId)
    const read = reader.read.bind(reader)
    reader.read = async (current, requested) => {
      if (requested === sessionId) {
        reader.read = read
        await h.request(transition, tabId)
      }
      return read(current, requested)
    }
    return h.meetingCommand(tabId, 'start', sessionId)
  }
  const replaced = await startDuring('desktop:restart-tab')
  assert.equal(replaced.ok, false)
  assert.match(replaced.message, /replaced/i)
  assert.doesNotMatch(replaced.message, /resume/i)
  const checkStopped = async () => {
    for (const hint of [undefined, sessionId]) {
      const stopped = await h.meetingCommand(tabId, 'start', hint)
      assert.equal(stopped.ok, false)
      assert.match(stopped.message, /resume/i)
    }
  }
  h.spawns.at(-1)!.emitExit()
  await waitFor(() => h.request('desktop:get-state'), state => state.tabs[0]?.status === 'completed', 'session exit')
  await checkStopped()
  await h.request('desktop:restart-tab', tabId)
  const unloaded = await startDuring('desktop:unload-tab')
  assert.equal(unloaded.ok, false)
  assert.match(unloaded.message, /resume/i)
  await checkStopped()
  await h.request('desktop:close-tab', tabId)
  const missing = await h.meetingCommand(tabId, 'start')
  assert.equal(missing.ok, false)
  assert.match(missing.message, /not open/i)
  assert.doesNotMatch(missing.message, /resume/i)
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  for (const reason of ['replaced', 'completed', 'dormant', 'missing-tab']) {
    assert.ok(log.includes('Meeting start rejected: ' + reason), reason)
  }
}))

test('only the bound native host can retry a hidden seat and see a background launch failure', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const path = join(directory, 'session-state', sessionId, 'events.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() })
    + line('user.message', { content: 'Start a review meeting', interactionId: 'host' }))
  await writeFile(join(dirname(path), 'inuse.11.lock'), '')
  h.configureBinding(tabId, 10, [10, 11])
  const start = await h.meetingCommand(tabId, 'start', sessionId)
  assert.equal(start.ok, true, start.message)
  h.seedFailedReviewer(tabId, profile.id, directory)
  h.spawns[0]!.emitData('The previous pull request is waiting for approval.')
  assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)?.status, 'running')
  const retry = (id: string) => h.meetingCommand(tabId, 'retry-reviewer', id, '', { seatId: 'seat-a' })
  assert.equal((await retry(FORK)).ok, false, 'a different conversation cannot borrow the host seat')
  assert.match((await h.meetingCommand(tabId, 'status', sessionId)).message, /failed \(Did not join\.\) \[seat_id: seat-a\]/)
  const [accepted, duplicate] = await Promise.all([retry(sessionId), retry(sessionId)])
  assert.equal(accepted.ok, true, accepted.message)
  assert.equal(duplicate.ok, false, 'a concurrent helper retry cannot replace even a fast-failing launch')
  // The harness has no MCP server listening, so launching the replacement fails before any CLI is started.
  await waitFor(() => h.meetingCommand(tabId, 'status', sessionId),
    answer => /failed \(The meeting tools are not served/.test(answer.message), 'the retry failure to reach host status')
  await h.meetingCommand(tabId, 'end', sessionId)
  assert.equal((await retry(sessionId)).ok, false)
}))

test('native co-work start requires the person’s request and uses manual invitations', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', {}))
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  const ask = (content: string, id: string) => appendFile(path, line('user.message', { content, interactionId: id })
    + line('assistant.turn_start', { turnId: id }) + line('assistant.message', { interactionId: id, content: '', toolRequests: [{ id: 'helper' }] }))

  await ask('Start a meeting to review my plan.', 'review')
  const unauthorized = await harness.meetingCommand(tabId, 'start', undefined, 'Plan', { coWork: true })
  assert.equal(unauthorized.ok, false)
  assert.match(unauthorized.message, /new request from the person/)
  await ask('/co-work Coordinate the tests', 'cowork')
  const hidden = await harness.meetingCommand(tabId, 'start', undefined, 'Goal', { coWork: true, reviewers: true })
  assert.equal(hidden.ok, false)
  assert.match(hidden.message, /manual invitations/)
  const started = await harness.meetingCommand(tabId, 'start', undefined, 'Work in each assigned workspace.', { coWork: true })
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /^Co-work meeting/)
  assert.match(started.message, /each session that should work on it/)
  assert.match((await harness.meetingCommand(tabId, 'status')).message, /Co-work meeting/)
  assert.equal((await harness.meetingCommand(tabId, 'retry-reviewer', undefined, '', { seatId: 'seat-a' })).ok, false)
}))

test('co-work native join, Add session, and Desktop-tab MCP folder resolution follow own-workspace rules without changing review meetings', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondDir = join(directory, 'second-workspace')
  const worktreeDir = join(directory, 'worktree-workspace')
  const explicitHostDir = join(directory, 'explicit-host-workspace')
  await mkdir(secondDir, { recursive: true })
  await mkdir(worktreeDir, { recursive: true })
  await mkdir(explicitHostDir, { recursive: true })
  const secondProfile: WorkspaceProfile = { ...profile, id: 'second-profile', name: 'Second', path: secondDir, tabs: [{ title: 'Native Attendee', lastSessionId: FORK }] }
  const generalProfile: WorkspaceProfile = { ...profile, id: 'general-profile', name: 'General', path: directory, general: true, tabs: [] }
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  for (const id of [SOURCE, FORK]) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), line('session.start', {}))
  }
  profile.tabs = [
    { title: 'Claude Attendee', cli: 'claude', lastSessionId: null, launchWorktreePath: worktreeDir },
    { title: 'Host', lastSessionId: SOURCE },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, secondProfile, generalProfile], activeProfileId: profile.id }, capabilities)
  harness.mockOtherCliSideChat()
  await harness.restoreSaved()

  const state = await harness.request('desktop:get-state')
  const hostTab = state.tabs.find(t => t.title === 'Host')!
  const claudeTab = state.tabs.find(t => t.title === 'Claude Attendee')!
  const nativeAttendeeTab = state.tabs.find(t => t.title === 'Native Attendee')!
  const addedNativeTab = (await harness.request('desktop:create-tab', 'new', secondProfile.id)).tabs.find(t => t.workspaceProfileId === secondProfile.id && t.id !== nativeAttendeeTab.id)!
  const generalClaudeTab = (await harness.request('desktop:create-tab', 'new', generalProfile.id, undefined, { cli: 'claude' })).tabs.find(t => t.workspaceProfileId === generalProfile.id)!
  assert.equal(claudeTab.sessionCwd ?? null, null, 'other-CLI Desktop tab has null sessionCwd')
  if (hostTab.status !== 'running') {
    await harness.request('desktop:activate-tab', hostTab.id)
    await harness.request('desktop:restart-tab', hostTab.id)
  }

  const hostEvents = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await appendFile(hostEvents, line('user.message', { content: '/co-work Coordinate workspaces', interactionId: 'cw' })
    + line('assistant.turn_start', { turnId: 'cw' }) + line('assistant.message', { interactionId: 'cw', content: '', toolRequests: [{ id: 'helper' }] }))
  const started = await harness.meetingCommand(hostTab.id, 'start', undefined, 'Implement changes in your own workspace.', { coWork: true })
  assert.equal(started.ok, true, started.message)
  const meetingId = /^Co-work meeting ([0-9A-Z]{4}) is open/.exec(started.message)![1]!

  // Native co-work join confirmation includes the own-workspace default rule.
  await harness.request('desktop:activate-tab', nativeAttendeeTab.id)
  await harness.request('desktop:restart-tab', nativeAttendeeTab.id)
  const nativeJoinEvents = join(directory, 'session-state', FORK, 'events.jsonl')
  await appendFile(nativeJoinEvents, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'join-cw' })
    + line('assistant.turn_start', { turnId: 'join-cw' }) + line('assistant.message', { interactionId: 'join-cw', content: '', toolRequests: [{ id: 'helper' }] }))
  const joined = await harness.meetingCommand(nativeAttendeeTab.id, 'join')
  assert.equal(joined.ok, true, joined.message)
  assert.match(joined.message, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)

  // Desktop-hosted other-CLI tab with sessionCwd === null gets its launchWorktreePath in Your workspace:.
  const guest = harness.guestMeetingForTest()
  const claudeTag = '1'.repeat(32)
  const secondTag = '2'.repeat(32)
  const generalTag = '3'.repeat(32)
  guest.tagTab(claudeTab.id, claudeTag)
  guest.tagTab(addedNativeTab.id, secondTag)
  guest.tagTab(generalClaudeTab.id, generalTag)

  const claudeJoin = guest.joinGuest(meetingId, 'Claude Code', claudeTag)
  assert.equal(claudeJoin.failure, null)
  const round1 = guest.nextGuestMessage(claudeJoin.seatId)
  assert.ok(round1)
  assert.match(round1.text, new RegExp(`Your workspace: ${worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(round1.text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)

  // "Add session…" fallback on a co-work meeting records the tab's profile path when sessionCwd is null.
  assert.equal(addedNativeTab.sessionCwd ?? null, null)
  await harness.request('desktop:meeting-action', meetingId, 'join', addedNativeTab.id)
  await harness.flushMeetingWrites(meetingId)
  const meetingFolder = guest.meetingFolder(meetingId)
  assert.ok(meetingFolder)
  const transcriptAfterAdd = await readFile(join(meetingFolder, 'transcript.md'), 'utf8')
  assert.ok(transcriptAfterAdd.includes(secondDir), 'Add session records the profile workspace fallback in co-work')

  await harness.meetingCommand(hostTab.id, 'end')

  // MCP co-work host with explicit seat.folder is NOT overwritten by onDesktopTag (even from a general tab),
  // while an attendee rebound to a different tab updates its workspace folder on the next round.
  const mcpHost = guest.startHost('Host MCP', explicitHostDir, true, 'Explicit host folder', 'Round 1')
  guest.rebindTag(mcpHost.seatId, generalTag)
  const attendee = guest.joinGuest(mcpHost.meetingId, 'Attendee MCP', claudeTag)
  assert.equal(attendee.failure, null)
  const r1 = guest.nextGuestMessage(attendee.seatId)!
  assert.match(r1.text, new RegExp(`Your workspace: ${worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  guest.postGuestReply(attendee.seatId, r1, 'Done round 1.')
  const hostDigest = guest.nextGuestMessage(mcpHost.seatId)!
  assert.match(hostDigest.text, new RegExp(`Your workspace: ${explicitHostDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'explicit host folder must not be overwritten by general tab tag')
  guest.rebindTag(attendee.seatId, secondTag)
  assert.equal(guest.postHostRound(mcpHost.seatId, 'Round 2').ok, true)
  const r2 = guest.nextGuestMessage(attendee.seatId)!
  assert.match(r2.text, new RegExp(`Your workspace: ${secondDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'attendee rebind updates workspace for subsequent rounds')
  guest.endHost(mcpHost.seatId)

  // Review (non-co-work) meeting guest join from a tagged Desktop tab keeps folder === null in partyLabel.
  const reviewHost = guest.startHost('Review Host', explicitHostDir, false, 'Plan review', 'Check the plan.')
  const reviewGuest = guest.joinGuest(reviewHost.meetingId, 'Reviewer MCP', claudeTag)
  assert.equal(reviewGuest.failure, null)
  const reviewR1 = guest.nextGuestMessage(reviewGuest.seatId)!
  assert.doesNotMatch(reviewR1.text, /Your workspace:/)
  guest.postGuestReply(reviewGuest.seatId, reviewR1, 'Looks solid.')
  const reviewDigest = guest.nextGuestMessage(reviewHost.seatId)!
  assert.match(reviewDigest.text, /## "Reviewer MCP \(guest\)"\n/)
  assert.doesNotMatch(reviewDigest.text, new RegExp(worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  guest.endHost(reviewHost.seatId)
}))

test('co-work omits main profile path for worktree-launched native tabs until sessionCwd arrives and syncs updates via applySessionCwd', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const mainCheckout = join(directory, 'main-checkout')
  const reportedWorktree = join(directory, 'real-worktree')
  await mkdir(mainCheckout, { recursive: true })
  await mkdir(reportedWorktree, { recursive: true })
  const worktreeProfile: WorkspaceProfile = {
    ...profile, id: 'wt-profile', name: 'Worktree Repo', path: mainCheckout,
    launch: { ...profile.launch, worktree: true }, tabs: [],
  }
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, worktreeProfile], activeProfileId: worktreeProfile.id }, capabilities)
  await harness.restoreSaved()
  const created = await harness.request('desktop:create-tab', 'new', worktreeProfile.id)
  const wtTab = created.tabs.find(t => t.workspaceProfileId === worktreeProfile.id)!
  assert.equal(wtTab.launchWorktree, true)
  assert.equal(wtTab.sessionCwd ?? null, null)
  assert.equal(wtTab.worktree ?? null, null)
  assert.equal(wtTab.launchWorktreePath ?? null, null)

  const guest = harness.guestMeetingForTest()
  const host = guest.startHost('Host MCP', mainCheckout, true, 'Worktree isolation', 'Implement in your own workspace.')
  await harness.request('desktop:meeting-action', host.meetingId, 'join', wtTab.id)
  const round1Text = guest.pendingNativeDelivery(wtTab.id)
  assert.ok(round1Text)
  assert.match(round1Text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.doesNotMatch(round1Text, /Your workspace:/, 'must not point a --worktree tab at the main profile checkout before its worktree cwd is known')

  // Once Copilot reports the real worktree cwd, applySessionCwd syncs it to MeetingHub for subsequent rounds.
  await guest.applyTabCwd(wtTab.id, reportedWorktree)
  guest.answerNativeDelivery(wtTab.id, 'Implemented in my worktree.')
  const digest = guest.nextGuestMessage(host.seatId)
  assert.ok(digest)
  assert.match(digest.text, new RegExp(reportedWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(guest.postHostRound(host.seatId, 'Round 2 follow-up.').ok, true)
  const round2Text = guest.pendingNativeDelivery(wtTab.id)
  assert.ok(round2Text)
  assert.match(round2Text, new RegExp(`Your workspace: ${reportedWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  guest.endHost(host.seatId)
}))

test('meeting authorization stays with each session through tab switching and process replacement', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  for (const id of [SOURCE, FORK]) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), line('session.start', {}))
  }
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const firstTab = state.tabs.find(tab => tab.id === state.activeTabId)!
  const secondTab = state.tabs.find(tab => tab.id !== state.activeTabId)!
  const first = firstTab.id, second = secondTab.id
  await appendFile(join(directory, 'session-state', firstTab.lastSessionId!, 'events.jsonl'), line('user.message', { content: 'start a meeting', interactionId: 'source' }))
  await harness.refreshRecords(first)
  await harness.request('desktop:activate-tab', second)
  await harness.request('desktop:restart-tab', second)
  assert.equal(harness.spawns.length, 2, 'the selected session resumes')
  assert.equal((await harness.meetingCommand(second, 'start')).ok, false, 'the other tab cannot borrow authorization')
  const targetPath = join(directory, 'session-state', secondTab.lastSessionId!, 'events.jsonl')
  await appendFile(targetPath, line('user.message', { content: 'start a meeting', interactionId: 'target' }))
  assert.equal((await harness.meetingCommand(second, 'start')).ok, true)
  await harness.meetingCommand(second, 'end')
  await harness.request('desktop:restart-tab', second)
  assert.equal((await harness.meetingCommand(second, 'start')).ok, false, 'replacement process cannot inherit a live reader')
  await appendFile(targetPath, line('user.message', { content: 'try to start the meeting again', interactionId: 'resumed' }))
  assert.equal((await harness.meetingCommand(second, 'start')).ok, true)
}))

test('meeting start safely follows A to B to A within the same tab and PTY, including repeated explicit requests', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  await mkdir(dirname(path(FORK)), { recursive: true })
  await writeFile(path(FORK), line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' })
    + line('user.message', { content: 'PRIVATE old start request', interactionId: 'history' }))
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  await mkdir(dirname(path(a)), { recursive: true })
  await writeFile(path(a), line('session.start', { sessionId: a, startTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in A', interactionId: 'a1' }))
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)

  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  const historical = await harness.meetingCommand(tab.id, 'start', b)
  assert.equal(historical.ok, false)
  assert.match(historical.message, /no active user turn observed/)
  assert.doesNotMatch(historical.message, /PRIVATE/)
  assert.match((await harness.meetingCommand(tab.id, 'status', b)).message, /not bound to an open meeting/, 'A\'s meeting cannot follow the tab into B')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a, 'a rejected start cannot publish the candidate binding')
  assert.match((await harness.meetingCommand(tab.id, 'status', a)).message, /you are the host/, 'a rejected start cannot close A\'s meeting')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
    + line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nStart another meeting', interactionId: 'candidate-desktop' })
    + line('session.usage_checkpoint', { totalNanoAiu: 20e9, totalPremiumRequests: 10 }))
  assert.match((await harness.meetingCommand(tab.id, 'start', b)).message, /Desktop-generated/)
  const existing = (await harness.request('desktop:get-state')).meetings?.find(meeting => meeting.hostTabId === tab.id && meeting.stage !== 'closed')
  assert.deepEqual(existing?.cost, { aiCredits: 0, premiumRequests: 0 }, 'candidate B cannot charge usage to A\'s meeting')
  for (const interactionId of ['b1', 'b2']) {
    await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
      + line('user.message', { content: 'try to start the meeting again', interactionId }))
    const started = await harness.meetingCommand(tab.id, 'start', b)
    assert.equal(started.ok, true, started.message)
    assert.match(started.message, /Automatic meeting messages are paused/, 'retained sessions cannot receive misdirected terminal input')
    assert.match(started.message, /tell them this: "Automatic meeting messages are paused\. Keep the conversation in this meeting open, and close the other running conversations in the Copilot CLI sidebar/, 'the agent relays which conversation to keep')
    assert.equal((await harness.meetingCommand(tab.id, 'end', a)).ok, false, 'stale background controls cannot close B\'s meeting')
    await harness.meetingCommand(tab.id, 'end', b)
  }
  await appendFile(path(b), line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nReview', interactionId: 'desktop' }))
  assert.match((await harness.meetingCommand(tab.id, 'start', b)).message, /Desktop-generated/)
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, false, 'returning to A does not reuse its old authorization')
  await appendFile(path(a), line('user.message', { content: 'try again in A', interactionId: 'a2' }))
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)
  assert.equal(harness.spawns.length, 1, 'every request used the same underlying PTY')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a)
  assert.equal((await harness.meetingCommand(tab.id, 'start', '../foreign')).ok, false)
}))

test('a live join after /resume registers the resumed conversation and delivers once it is alone in the same PTY', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.11.lock')
  async function writeSession(id: string, startTime: string, events = ''): Promise<void> {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime }) + events)
  }

  const host = await harness.createMain()
  const hostId = host.activeTabId!
  const hostLog = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  await writeSession(hostLog, new Date().toISOString(), line('user.message', { content: 'Start a meeting about this plan' }))
  assert.equal((await harness.meetingCommand(hostId, 'start', undefined, 'Review this proposal from the host')).ok, true)
  const meetingId = (await harness.request('desktop:get-state')).meetings![0]!.id
  const prompt = `join meeting ${meetingId} as correctness reviewer`

  await writeSession(FORK, '2026-10-29T00:00:00Z', line('user.message', { content: prompt }))
  const reviewer = await harness.request('desktop:create-tab', 'new', profile.id)
  const tabId = reviewer.activeTabId!
  const original = reviewer.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const terminal = harness.spawns[1]!
  await writeSession(original, new Date().toISOString())
  await writeFile(lockPath(original), '')
  harness.configureBinding(tabId, 10, [10, 11])
  await harness.refreshRecords(tabId)
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))

  const { port, token } = JSON.parse(await readFile(terminal.env.COPILOT_DESKTOP_MEETING_STATE!, 'utf8'))
  async function joinResumedConversation(): Promise<MeetingResponse> {
    const response = await fetch(`http://127.0.0.1:${port}/join`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: FORK }),
    })
    assert.equal(response.status, 200)
    return response.json() as Promise<MeetingResponse>
  }

  assert.equal((await joinResumedConversation()).ok, false, 'an old join request cannot register a reviewer')
  await appendFile(sessionPath(FORK), line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\n${prompt}` }))
  assert.equal((await joinResumedConversation()).ok, false, 'a Desktop message cannot authorize a join')
  const before = await harness.request('desktop:get-state')
  assert.equal(before.tabs.find(tab => tab.id === tabId)?.lastSessionId, original)
  assert.equal(before.meetings![0]!.participants.length, 0)

  await appendFile(sessionPath(FORK), line('user.message', { content: prompt, interactionId: 'join' }))
  const joined = await joinResumedConversation()
  assert.equal(joined.ok, true, joined.message)
  assert.match(joined.message, /Tell the person this, then end your turn: "Automatic meeting messages are paused\. Keep the conversation in this meeting open, and close the other running conversations in the Copilot CLI sidebar: closing the one in this meeting leaves the meeting\."/)
  const joinedState = await harness.request('desktop:get-state')
  assert.equal(joinedState.tabs.find(tab => tab.id === tabId)?.lastSessionId, FORK)
  assert.deepEqual(joinedState.meetings![0]!.participants.map(({ tabId, role }) => ({ tabId, role })), [{ tabId, role: 'correctness reviewer' }])
  assert.equal((await joinResumedConversation()).ok, true, 'a repeat confirms the same seat')
  assert.equal((await harness.request('desktop:get-state')).meetings![0]!.participants.length, 1)

  await appendFile(sessionPath(FORK), line('assistant.turn_start', { turnId: 'finish' })
    + line('assistant.message', { interactionId: 'join', content: 'Joined.', phase: 'final_answer', toolRequests: [] })
    + line('assistant.turn_end', { turnId: 'finish' }))
  await harness.refreshRecords(tabId)
  terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await harness.pumpMeetingDelivery()
  assert.deepEqual(terminal.written, [], 'the earlier conversation could still receive terminal input')

  await rm(lockPath(original))
  await harness.refreshRecords(tabId)
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return terminal.written
  }, written => written.some(text => text.includes('Review this proposal from the host')), 'meeting material reaches the resumed conversation')
  assert.equal(harness.spawns.length, 2, 'the host and reviewer still use their original PTY processes')
  assert.equal(terminal.stopped, false)
}))

test('a host whose CLI retains another conversation gets the round digest once that conversation is closed (#351)', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string, pid: number) => join(dirname(sessionPath(id)), `inuse.${pid}.lock`)
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(lockPath(hostSessionId, 7700), '')
  // The conversation the person left with /resume: the same CLI keeps it running in its sidebar.
  await writeSession(FORK)
  await writeFile(lockPath(FORK, 7700), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  const started = await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /Keep the conversation in this meeting open/)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  assert.match(h.meetingBlockReason(hostId) ?? '', /^Keep the conversation in this meeting open, and close the other running conversations/, 'the meeting bar says which conversation to keep')

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(lockPath(reviewerSessionId, 7701), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return reviewerSpawn.written
  }, written => written.some(chunk => chunk.includes('Initial plan')), 'the reviewer, alone in its CLI, gets round 1')
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host')

  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.pumpMeetingDelivery()
  assert.ok(!hostSpawn.written.some(chunk => chunk.includes('Four agreed findings.')), 'nothing is typed while the CLI holds two conversations')
  await waitFor(() => readFile(join(directory, 'meetings', meetingId, 'transcript.md'), 'utf8').catch(() => ''),
    transcript => transcript.includes('Four agreed findings.'), 'the reply is recorded while delivery waits')

  // The person closes the other conversation in the sidebar. The refresh is explicit here; the PTY's own 30 s timer is
  // covered in pty-session.test.ts.
  await rm(lockPath(FORK, 7700))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId && d.state !== 'cancelled')?.state
  }, state => state === 'submitted', 'the queued digest is typed and submitted')
  assert.equal(hostSpawn.written.filter(chunk => chunk.includes('Four agreed findings.')).length, 1, 'the digest is typed once')
  assert.equal(h.spawns.length, 2, 'the host keeps its PTY')
}))

test('a conversation whose session store could not be listed is not told to close other conversations (#351)', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const folder = join(directory, 'session-state', hostSessionId)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), line('session.start', { sessionId: hostSessionId, startTime: new Date().toISOString() })
    + line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(folder, 'inuse.7700.lock'), '')
  h.configureBindingWithoutInventory(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  const unidentified = await h.meetingCommand(hostId, 'start')
  assert.equal(unidentified.ok, false)
  assert.match(unidentified.message, /Update Copilot CLI, or ask again in a moment/, 'a helper without a session id is still told to update')
  assert.doesNotMatch(unidentified.message, /sidebar|several retained/, 'no other conversation is known to exist')
  const started = await h.meetingCommand(hostId, 'start', hostSessionId)
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /tell them this: "Automatic meeting messages are paused until the desktop verifies this conversation\."/)
  assert.doesNotMatch(started.message, /sidebar/, 'no other conversation is known to exist')
  await appendFile(join(folder, 'events.jsonl'), line('assistant.turn_start', { turnId: 'host-1' })
    + line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: 'Meeting open.' })
    + line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  const verifying = 'The desktop is still verifying this conversation.'
  assert.equal(h.meetingBlockReason(hostId), verifying)

  // A retry is in flight: the reader has cleared its last failure and not read the store yet. The reason must not change
  // in that window, because it comes from the last completed read, not from the reader's live state.
  const reader = h.bindingReader(hostId) as unknown as { read: (...args: unknown[]) => Promise<unknown>; failure: string | null }
  const read = reader.read.bind(reader)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  reader.read = async (...args) => { reader.failure = null; await gate; return read(...args) }
  const retry = h.refreshRecords(hostId)
  await pause(50)
  assert.equal(h.meetingBlockReason(hostId), verifying, 'a pending re-read does not turn the reason into retention')
  release()
  await retry
  reader.read = read
  assert.equal(h.meetingBlockReason(hostId), verifying)
}))

/** A reviewer tab that left FORK's conversation with /resume: its CLI still keeps the first one running in the sidebar. */
async function resumedReviewer(harness: Harness, directory: string) {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.11.lock')
  async function writeSession(id: string, startTime: string, events = ''): Promise<void> {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime }) + events)
  }
  const host = await harness.createMain()
  const hostId = host.activeTabId!
  const hostLog = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  await writeSession(hostLog, new Date().toISOString(), line('user.message', { content: 'Start a meeting about this plan' }))
  assert.equal((await harness.meetingCommand(hostId, 'start', undefined, 'Review this proposal from the host')).ok, true)
  const meetingId = (await harness.request('desktop:get-state')).meetings![0]!.id

  await writeSession(FORK, '2026-10-29T00:00:00Z')
  const reviewer = await harness.request('desktop:create-tab', 'new', profile.id)
  const tabId = reviewer.activeTabId!
  const original = reviewer.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const terminal = harness.spawns[1]!
  await writeSession(original, new Date().toISOString())
  await writeFile(lockPath(original), '')
  harness.configureBinding(tabId, 10, [10, 11])
  await harness.refreshRecords(tabId)
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))

  const { port, token } = JSON.parse(await readFile(terminal.env.COPILOT_DESKTOP_MEETING_STATE!, 'utf8'))
  const helper = async (command: 'join' | 'start', body: object = {}): Promise<MeetingResponse> => {
    const response = await fetch(`http://127.0.0.1:${port}/${command}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: FORK, ...body }),
    })
    assert.equal(response.status, 200)
    return response.json() as Promise<MeetingResponse>
  }
  /** Keys typed through the desktop, as the person types them. */
  const type = async (...keys: string[]): Promise<void> => { for (const key of keys) await harness.request('desktop:write-tab', tabId, key) }
  const record = (content: string, interactionId: string) => appendFile(sessionPath(FORK), line('user.message', { content, interactionId }))
  const finishTurn = async (interactionId: string) => {
    await appendFile(sessionPath(FORK), line('assistant.turn_start', { turnId: interactionId })
      + line('assistant.message', { interactionId, content: 'Done.', phase: 'final_answer', toolRequests: [] })
      + line('assistant.turn_end', { turnId: interactionId }))
    await harness.refreshRecords(tabId)
  }
  // The turn's spinner said "Esc to cancel" after the prompt's footer last drew: hints a dialog would show too.
  const staleHints = () => terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Thinking (Esc to cancel)\r\n')
  const closeOther = async () => { await rm(lockPath(original)); await harness.refreshRecords(tabId) }
  const material = (written: string[]) => written.some(text => text.includes('Review this proposal from the host'))
  /** Records of the conversation the tab still follows, before the switch. */
  const inOriginal = async (events: Array<[string, object]>) => {
    await appendFile(sessionPath(original), events.map(([type, data]) => line(type, data)).join(''))
    await harness.refreshRecords(tabId)
  }
  return { meetingId, tabId, terminal, helper, type, record, finishTurn, staleHints, closeOther, material, inOriginal }
}

test('a slash-command join that switches the tab to the resumed conversation clears its dialog flag, so delivery resumes once the other conversation closes (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  // The earlier conversation's turn asked for an approval, answered with Enter.
  r.terminal.emitData('Allow this command?')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
  await r.type('\r')
  // Then the person resumed the conversation with /resume, moving through its picker and choosing with Enter.
  await r.type(...'/resume', '\r')
  r.terminal.emitData(' Resume a session  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await r.type('\x1b[B', '\r')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  // Right and Enter on the empty box send nothing.
  await r.type('\x1b[C', '\r')
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.staleHints()
  await pause(1600)
  assert.match(harness.meetingBlockReason(r.tabId) ?? '', /^Keep the conversation in this meeting open/, 'the retained conversation is the reason, not a dialog')

  // Up recalls history once the command is known to have opened no dialog. While the other conversation is retained, no
  // Ctrl+C goes in to clear it, and nothing is pasted.
  await r.type('\x1b[A')
  const written = r.terminal.written.length
  await pause(5_200)
  await harness.pumpMeetingDelivery()
  assert.deepEqual(r.terminal.written.slice(written), [], 'no input reaches a terminal that another conversation may receive')

  await r.closeOther()
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return r.terminal.written.slice(written)
  }, input => input[0] === '\x03' && r.material(input), 'the recalled prompt is cleared, then the material is typed')
}))

test('a slash-command start that switches the tab clears its dialog flag too (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = '/review-meeting plan for the login race'
  await r.type(...prompt, '\r')
  await r.record(prompt, 'start')
  const started = await r.helper('start', { topic: 'Login race', text: 'Plan v1', changes: null })
  assert.equal(started.ok, true, started.message)
  await r.finishTurn('start')
  r.staleHints()
  await pause(1600)
  assert.doesNotMatch(harness.meetingBlockReason(r.tabId) ?? '', /dialog|prompt box/, 'the accepted command opened no dialog')
}))

for (const when of ['after the record of the accepted prompt', 'before the record of the accepted prompt', 'before the record of the accepted prompt, under stale hints',
  'before the record of the accepted prompt, finished with Tab under stale hints',
  'before the record of the accepted prompt, after a caret move under stale hints',
  'before the record of the accepted prompt, in one chunk with its Enter under stale hints',
  'the same command again before its record', 'the same command again after the first was sent with a caret edit',
  'the same command again after the first was sent with a caret edit and an empty Enter under stale hints',
  'the same command again after 31 commands that got no record']) {
  test(`a newer slash command typed ${when} keeps its dialog flag after the switch (#352)`, async () => fixture(async (harness, directory) => {
    const r = await resumedReviewer(harness, directory)
    const prompt = `/review-meeting join meeting ${r.meetingId}`
    const newer = when.includes('31 commands') ? [...Array.from({ length: 31 }, () => ['/add-dir .', '\r']).flat(), prompt, '\r']
      : when.startsWith('the same') ? [prompt, '\r'] : when.includes('with Tab') ? ['/mo', '\t', '\r']
      : when.includes('caret move') ? ['/model', '\x1b[D', '\x1b[C', '\r'] : when.includes('one chunk') ? ['/model\r'] : ['/model', '\r']
    // Left and back: the text is unchanged, but the desktop no longer knows it.
    await r.type(prompt, ...(when.includes('caret edit') ? ['\x1b[D', '\x1b[C'] : []), '\r')
    // The accepted command's turn shows "Esc to cancel" as the newer one is typed.
    if (when.endsWith('stale hints')) r.staleHints()
    if (when.includes('empty Enter')) await r.type('\r')
    if (!when.startsWith('after')) await r.type(...newer)
    await r.record(prompt, 'join')
    if (when.startsWith('after')) await r.type(...newer)
    const joined = await r.helper('join')
    assert.equal(joined.ok, true, joined.message)
    await r.finishTurn('join')
    // /model drew its picker after the footer.
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
    await pause(1600)
    const written = r.terminal.written.length
    await r.closeOther()
    await harness.pumpMeetingDelivery()
    assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
    assert.deepEqual(r.terminal.written.slice(written), [], 'nothing is typed into the picker')
  }))
}

test('two late records of submissions dropped at the cap cannot prove the newest join (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  await r.type('hello', '\r', prompt, '\r')
  await r.type(...Array.from({ length: 30 }, () => ['/add-dir .', '\r']).flat())
  await r.type(prompt, '\r')
  await r.record('hello', 'hello')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await pause(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await harness.pumpMeetingDelivery()
  assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
  assert.deepEqual(r.terminal.written.slice(written), [], 'both records may belong to the dropped submissions')
}))

for (const ended of ['dismissed with Esc', 'ended by an aborted turn', 'answered with Enter']) for (const moved of [false, true]) test(`after an approval ${moved ? 'moved through with Down and ' : ''}${ended}, a slash-command join clears its own dialog flag (#352)`, async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  if (ended === 'answered with Enter') {
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.type('\r')
  } else if (ended === 'dismissed with Esc') {
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.type('\x1b')
  } else {
    await r.inOriginal([['user.message', { content: 'fix tests', interactionId: 'fix' }], ['assistant.turn_start', { turnId: 'fix' }]])
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.inOriginal([['abort', {}]])
  }
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.staleHints()
  await pause(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return r.terminal.written.slice(written)
  }, input => r.material(input), 'the join started a turn, so the material is typed')
}))

for (const redraw of ['the footer', 'only the prompt line', 'an approval dismissed with Esc', 'an approval whose turn was aborted', 'a recall with Up before stale hints appear', 'output that only looks like an approval', 'output that only looks like an approval, with the join recalled with Up', 'output that only looks like an approval, with the join recalled with Up before the badge']) test(`a join sent after ${redraw.startsWith('an approval') || redraw.startsWith('a recall') || redraw.startsWith('output') ? redraw : `a recall with Up under stale hints and a redraw of ${redraw}`} cannot prove a repeat of it (#352)`, async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  if (redraw.startsWith('output that only looks like an approval')) {
    // Ordinary output matches the approval heuristic; no approval waits, and the join goes to the prompt, typed or recalled.
    const badge = () => r.terminal.emitData('Documentation example: Allow this command?\r\n\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    if (redraw.endsWith('before the badge')) {
      await r.type('\x1b[A')
      badge()
      assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
      await r.type('\r')
    } else {
      badge()
      if (redraw.endsWith('recalled with Up')) await r.type('\x1b[A', '\r')
      else await r.type(prompt, '\r')
    }
  } else if (redraw === 'a recall with Up before stale hints appear') {
    await r.type('/other', '\r')
    // No hints show as Up recalls the join; the turn's "Esc to cancel" shows before Enter.
    r.terminal.emitData(`\x1b[?2004h> ${prompt}\r\n <- open sidebar | / commands\r\n`)
    await r.type('\x1b[A')
    r.staleHints()
    await r.type('\r')
  } else if (redraw === 'an approval whose turn was aborted') {
    await r.inOriginal([['user.message', { content: 'fix tests', interactionId: 'fix' }], ['assistant.turn_start', { turnId: 'fix' }]])
    r.terminal.emitData('Allow this command?')
    assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
    // The turn ends with the approval unanswered: no key went in.
    await r.inOriginal([['abort', {}]])
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await r.type(prompt, '\r')
  } else if (redraw === 'an approval dismissed with Esc') {
    r.terminal.emitData('Allow this command?')
    await r.type('\x1b')
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await r.type(prompt, '\r')
  } else {
    await r.type('/other', '\r')
    r.staleHints()
    await r.type('\x1b[A')
    // The recalled join is drawn in the box: with the footer the hints are gone, with only the prompt line they stay.
    r.terminal.emitData(redraw === 'the footer' ? `\x1b[?2004h> ${prompt}\r\n <- open sidebar | / commands\r\n` : `\x1b[2K\r> ${prompt}`)
    await r.type('\r')
  }
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await pause(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await harness.pumpMeetingDelivery()
  assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
  assert.deepEqual(r.terminal.written.slice(written), [], 'the record may be the recalled join\'s, so nothing is typed')
}))

test('a recalled prompt is cleared with Ctrl+C only after a fresh check finds no other conversation in its CLI (#352)', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.7700.lock')
  const tab = await h.createMain()
  const tabId = tab.activeTabId!
  const sessionId = tab.tabs.find(candidate => candidate.id === tabId)!.lastSessionId!
  const terminal = h.spawns[0]!
  for (const id of [sessionId, FORK]) {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
  }
  await appendFile(sessionPath(sessionId), line('user.message', { content: 'hello', interactionId: 'one' })
    + line('assistant.turn_start', { turnId: 'one' })
    + line('assistant.message', { interactionId: 'one', phase: 'final_answer', content: 'Hi.' })
    + line('assistant.turn_end', { turnId: 'one' }))
  await writeFile(lockPath(sessionId), '')
  h.configureBinding(tabId, 7700, [7700])
  await h.refreshRecords(tabId)
  terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:write-tab', tabId, '\x1b[A')
  // Keep the background pump idle while the recalled prompt's quiet period elapses.
  await pause(5_200)
  const written = terminal.written.length

  // The person discards the handoff the clear was for while the check reads the store: nothing is left to make room for.
  const reader = h.bindingReader(tabId) as unknown as { read: (...args: unknown[]) => Promise<unknown> }
  const read = reader.read.bind(reader)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reading = false
  reader.read = async (...args) => { reading = true; await gate; return read(...args) }
  h.queueMeetingDelivery(tabId, 'post')
  const pumping = h.pumpMeetingDelivery()
  await waitFor(() => reading, value => value, 'the recipient check is reading the store')
  const queued = (await h.request('desktop:get-state')).workflowDeliveries?.find(delivery => delivery.state === 'queued')
  assert.ok(queued, 'the handoff is in the journal')
  await h.request('desktop:delivery-action', queued!.id, 'discard')
  release()
  await pumping
  reader.read = read
  assert.deepEqual(terminal.written.slice(written), [], 'no Ctrl+C for a message that is no longer waiting')

  // The same CLI resumes the other conversation in its existing folder: only a fresh read of the store sees it.
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))
  h.queueMeetingDelivery(tabId, 'post')
  await h.pumpMeetingDelivery()
  assert.deepEqual(terminal.written.slice(written), [], 'no Ctrl+C, and no paste, while another conversation may receive them')

  await rm(lockPath(FORK))
  await h.refreshRecords(tabId)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return terminal.written.slice(written)
  }, input => input[0] === '\x03' && input.some(text => text.includes('automatic meeting material')), 'alone again, the recalled prompt is cleared and the material typed')
}))

test('a slash-command join refused while the tab switches clears its dialog flag too, once the switch commits by itself (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = '/review-meeting join meeting ZZZZ'
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  assert.equal((await r.helper('join')).ok, false, 'there is no such meeting')
  await r.finishTurn('join')
  r.staleHints()
  await pause(1600)
  await r.closeOther()
  assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.lastSessionId, FORK, 'alone, the resumed conversation is the tab\'s')
  assert.doesNotMatch(harness.meetingBlockReason(r.tabId) ?? '', /dialog|prompt box/, 'the command started a turn, so no dialog holds back composed tasks')
}))

test('an overlapping stale control cannot close the meeting accepted by another retained session', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  await mkdir(dirname(path(FORK)), { recursive: true })
  await writeFile(path(FORK), line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' }))
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  await mkdir(dirname(path(a)), { recursive: true })
  await writeFile(path(a), line('session.start', { sessionId: a, startTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in A', interactionId: 'a1' }))
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)
  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in B', interactionId: 'b1' }))

  let reached!: () => void, release!: () => void
  const stableBindingRead = new Promise<void>(resolve => { reached = resolve })
  const proceed = new Promise<void>(resolve => { release = resolve })
  const reader = harness.bindingReader(tab.id)
  const read = reader.read.bind(reader)
  let held = false
  reader.read = async (current, requested) => {
    const result = await read(current, requested)
    if (!held && current === b && requested === b) {
      held = true
      reached()
      await proceed
    }
    return result
  }
  try {
    const startingB = harness.meetingCommand(tab.id, 'start', b)
    await stableBindingRead
    // A is still the committed tab session. Queue its end while B's final ownership read is suspended.
    const endingA = harness.meetingCommand(tab.id, 'end', a)
    release()
    const started = await startingB
    assert.equal(started.ok, true, started.message)
    assert.equal((await endingA).ok, false)
    const after = await harness.request('desktop:get-state')
    assert.equal(after.tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, b, 'the rejected control must not restore A')
    const open = after.meetings?.filter(meeting => meeting.hostTabId === tab.id && meeting.stage !== 'closed')
    assert.equal(open?.length, 1, 'B\'s accepted meeting must remain open')
    assert.match(started.message, new RegExp(`Meeting ${open![0]!.id} is open`))
  } finally { release() }
}))

for (const kind of ['post', 'add-dir'] as const) test(`restored meeting ${kind} reaches its initial recipient before the CLI creates an in-use lock`, async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Restored host', lastSessionId: SOURCE }]
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE, startTime: '2026-10-29T00:00:00Z' } }) + '\n')
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const spawn = harness.spawns[0]!
  assert.ok(spawn.args.includes(`--resume=${SOURCE}`))
  harness.configureBinding(tab.id, 10, [10, 11])
  await harness.refreshRecords(tab.id)
  await harness.request('desktop:write-tab', tab.id, '\x1b[?1;2c\x1b]11;rgb:0000/0000/0000\x1b\\')
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1_600)
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text => text.includes('automatic meeting material')), 'initial no-owner recipient takes its first delivery')
  if(kind==='post')assert.equal((await harness.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'submitted','meeting intent is durable before Enter')
  await pause(350)
  assert.equal(spawn.written.at(-1), '\r', 'delivery was submitted')
  assert.equal((await harness.meetingCommand(tab.id, 'start')).ok, false, 'startup delivery cannot authorize creating a meeting')
}))

for (const kind of ['post', 'add-dir'] as const) test(`automatic meeting ${kind} verifies the recipient after a no-hint resume into an existing directory`, async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  for (const id of [a, b]) {
    await mkdir(dirname(path(id)), { recursive: true })
    await writeFile(path(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
  }
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  await harness.refreshRecords(tab.id)
  const spawn = harness.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1_600)
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text => text.includes('automatic meeting material')), 'unique recipient takes the delivery')
  await pause(2_400) // Let Enter submit and the prompt draft become quiet again.
  const before = spawn.written.length
  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() }))
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.equal(spawn.written.length, before, 'retaining B blocks automatic terminal input before any helper hint or output')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a)
}))

test('project browser IPC validates ownership, frames, bounds and closed resources', async () => fixture(async (harness, directory) => {
  const {profile}=configure(harness,directory); harness.createTestWindow();
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const tab=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:tools-state');
  for (const channel of ['open','state','navigate','action','bounds','export']) {
    await assert.rejects(async () => harness.requestWithFrame(`desktop:browser-${channel}`,'https://untrusted.test'), /untrusted renderer/);
    await assert.rejects(async () => harness.requestSettings(`desktop:browser-${channel}`), /untrusted renderer/);
  }
  await assert.rejects(async () => harness.request('desktop:browser-open','tab-999'), /closed/);
  await harness.request('desktop:browser-bounds',tab,{x:5,y:10,width:500,height:600});
  assert.deepEqual(harness.browserBounds(),{x:5,y:10,width:500,height:600});
  for(const bounds of [{x:-1,y:0,width:1,height:1},{x:0,y:0,width:Infinity,height:1},{x:0,y:0,width:20001,height:1},{},'bad'])
    await assert.rejects(async () => harness.request('desktop:browser-bounds',tab,bounds),/Invalid browser bounds/);
  await assert.rejects(async () => harness.request('desktop:browser-navigate',tab,123),/Invalid browser URL/);
  await assert.rejects(async () => harness.request('desktop:browser-action',tab,{}),/Invalid browser action/);
  const session=(await harness.createMain()).activeTabId!; await harness.request('desktop:pop-out-tab',session);
  await assert.rejects(async () => harness.requestIn(session,'desktop:browser-state',tab),/main window/);
  await harness.request('desktop:tools-action',profile.id,{type:'close',id:tools.projects[0].tabs[0].id});
  await assert.rejects(async () => harness.request('desktop:browser-state',tab),/closed/);
}))


test('captured browser export contains only the selected page and respects cancellation', async () => fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const tab=tools.projects[0].tabs[0].resource;
  const browser=await harness.request<any>('desktop:browser-open',tab);
  browser.console.push({pageId:12,message:'selected'},{pageId:99,message:'other'});
  const path=join(directory,'browser-log.json');harness.configureBrowserExportDialog({canceled:false,filePath:path});
  await harness.request('desktop:browser-export',tab,'console');
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),[browser.console[0]]);
  await assert.rejects(async () => harness.request('desktop:browser-export',tab,'../secret'),/Invalid browser export/);
  harness.configureBrowserExportDialog({canceled:true,filePath:path});await harness.request('desktop:browser-export',tab,'network');
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),[browser.console[0]]);
}))


test('Git task delivery refuses a session that is no longer current', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  await harness.createMain();
  const result=await harness.request<any>('desktop:git-resolve',profile.id,'repo-1',first,'Resolve the conflicts');
  assert.equal(result.result,'refused');
  assert.match(result.message,/current session changed/);
  assert.deepEqual(harness.spawns[0]!.written,[]);
}))

test('promoted workspace browser survives session switches, restart and session closure', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const resource=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:browser-navigate',resource,'https://first.example/');
  await harness.request('desktop:tools-action',profile.id,{type:'promote',id:tools.projects[0].tabs[0].id});
  const second=(await harness.createMain()).activeTabId!;
  assert.notEqual(harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE,harness.spawns[1]!.env.COPILOT_DESKTOP_BROWSER_STATE);
  await harness.request('desktop:activate-tab',first);await harness.request('desktop:restart-tab',first);
  assert.notEqual(harness.spawns[2]!.env.COPILOT_DESKTOP_BROWSER_STATE,harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE);
  await assert.rejects(access(harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE!))
  assert.deepEqual((await harness.request<any>('desktop:tools-state')).connections.map((connection:any)=>connection.sessionId).sort(),[first,second].sort(),'both live sessions retain their bridges');
  await harness.request('desktop:close-tab',first);await harness.request('desktop:close-tab',second);
  assert.equal((await harness.request<any>('desktop:browser-state',resource)).url,'https://first.example/');
  assert.equal(harness.browserConfigs.length,1);
}))


test('pop-out transfers terminal ownership, focuses one window, and docks without stopping the CLI', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const initial = await harness.createMain()
  const id = initial.activeTabId!
  harness.spawns[0]!.emitData('before move\r\n')
  const detached = await harness.request('desktop:pop-out-tab', id)
  assert.deepEqual(detached.poppedOutTabIds, [id])
  const window = harness.windowFor(id)
  await harness.request('desktop:pop-out-tab', id)
  assert.equal(harness.windowFor(id), window)
  const focusCount = window.focused
  await harness.request('desktop:activate-tab', id)
  assert.equal(window.focused, focusCount + 1)
  assert.equal((await harness.requestIn(id, 'desktop:get-state')).windowSessionId, id)
  await harness.request('desktop:write-tab', id, 'stale main input')
  await harness.request('desktop:resize-tab', id, 10, 10)
  assert.deepEqual(harness.spawns[0]!.written, [])
  assert.deepEqual(harness.spawns[0]!.resized, [])
  await harness.requestIn(id, 'desktop:write-tab', id, 'popout input')
  await harness.requestIn(id, 'desktop:resize-tab', id, 123, 45)
  assert.deepEqual(harness.spawns[0]!.written, ['popout input'])
  assert.deepEqual(harness.spawns[0]!.resized, [[123, 45]])
  const previousMainMessages = harness.windowFor().messages.length
  harness.spawns[0]!.emitData('during move\r\n')
  assert.equal(harness.windowFor().messages.length, previousMainMessages)
  assert.ok(window.messages.some(message => message.channel === 'desktop:tab-output' && message.payload.data.includes('during move')))
  assert.match(await harness.requestIn(id, 'desktop:get-tab-backlog', id), /before move[\s\S]*during move/)
  const replay = await harness.requestIn(id, 'desktop:get-tab-snapshot', id)
  const output = window.messages.find(message => message.channel === 'desktop:tab-output')!
  assert.equal(replay.sequence, output.payload.sequence)
  assert.match(replay.data, /during move/)
  await harness.request('desktop:rename-tab', id, 'Renamed pop-out')
  assert.match(window.title, /Renamed pop-out/)
  window.close()
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(harness.spawns.length, 1)
  assert.equal(harness.spawns[0]!.stopped, false)
  await harness.request('desktop:write-tab', id, 'back in main')
  assert.deepEqual(harness.spawns[0]!.written, ['popout input', 'back in main'])
  await harness.request('desktop:pop-out-tab', id)
  const quitCalls = harness.quitCalls()
  harness.windowFor().close()
  assert.equal(harness.quitCalls(), quitCalls + 1, 'closing main with auxiliary windows still requests app quit')
}))

test('document focus and New session reselect the workspace even when the launcher retained the tab ID', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const empty = createWorkspaceProfile(join(directory, 'empty'))
  await mkdir(empty.path!)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile, empty], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  h.setUnresolvedCopilot()
  const selectEmpty = async () => {
    const state = await h.request('desktop:activate-profile', empty.id)
    assert.equal(state.activeProfileId, empty.id)
    assert.equal(state.activeTabId, id)
  }
  await selectEmpty()
  h.windowFor(id).emit('focus')
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
  await selectEmpty()
  await h.requestIn(id, 'desktop:new-session-from-window')
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
  assert.ok(h.windowFor().messages.some(message => message.channel === 'desktop:new-session-request'))
}))

test('document focus ignores a tab removed during its archive write', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const { id } = await savedUpdateTab(h, directory)
  const window = h.windowFor(id)
  const active = (await h.createMain()).activeTabId
  await h.flushConfig()
  const refreshes = h.observeGitRefresh()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => {
    h.holdDesktopConfigWrite(config => !!(config.sessionArchive as { closed?: unknown[] })?.closed?.length, () => held, resolve)
  })
  const close = h.request('desktop:close-tab', id)
  try {
    await Promise.race([started, close])
    assert.equal(window.destroyed, false)
    // The renderer snapshot isn't published until after the save.
    assert.equal(h.hasLiveTab(id), false)
    refreshes.length = 0
    window.emit('focus')
    assert.deepEqual(refreshes, [])
    assert.equal((await h.request('desktop:get-state')).activeTabId, active)
  } finally {
    release()
    await close
  }
  assert.equal(window.destroyed, true)
}))

test('document focus waits for a pending close and recovers after a Git veto', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  const window = h.windowFor(id)
  await h.requestIn(id, 'desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  const active = (await h.createMain()).activeTabId
  const git = h.simulateDocumentGit()
  const refreshes = h.observeGitRefresh()
  Object.assign(window.webContents, { isLoading: () => false })
  window.emit('close', { preventDefault() {} })
  const flush = window.messages.find(m => m.channel === 'desktop:tool-window-flush')
  assert.ok(flush)
  h.focusDocument(id)
  assert.deepEqual(refreshes, [])
  assert.equal((await h.request('desktop:get-state')).activeTabId, active)
  git.writing = true
  await h.requestIn(id, 'desktop:tool-window-flushed', flush.payload)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(window.destroyed, false)
  assert.equal((await h.request('desktop:get-state')).activeTabId, id)
  assert.deepEqual(refreshes, [profile.id])
  git.writing = false
}))

test('Resolve with Copilot uses the Git document owner even when another session is active', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const other = (await h.createMain()).activeTabId!
  h.mockDocumentRepo(first)
  h.spawns[0]!.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  const resolve = (sender: string, project = profile.id) => h.requestIn(sender, 'desktop:git-resolve', project, 'repo-1', first, 'Resolve conflicts')
  assert.equal((await resolve(other)).result, 'refused')
  assert.equal((await resolve(first, '0123456789abcdef')).result, 'refused')
  assert.deepEqual(h.spawns[0]!.written, [])
  assert.equal((await resolve(first)).result, 'sent')
  assert.match(h.spawns[0]!.written.join(''), /Resolve conflicts/)
  assert.deepEqual(h.spawns[1]!.written, [])
  assert.equal((await h.request('desktop:get-state')).activeTabId, other)
}))

test('document captions follow the owning workspace and session across activation and renames', async () => fixture(async (h, directory) => {
  const a = { ...createWorkspaceProfile(directory), name: 'Workspace A' }
  const b = { ...createWorkspaceProfile(join(directory, 'second')), name: 'Workspace B' }
  await mkdir(b.path)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, reviewerEntries: [], profiles: [a, b], activeProfileId: a.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const left = h.windowFor(first)
  assert.equal(left.initialTitle, 'Workspace A — Copilot CLI Desktop', 'the default title already names the workspace')
  await h.request('desktop:rename-tab', first, 'Review changes')
  const second = (await h.request('desktop:create-tab', null, b.id, 'Review changes')).activeTabId!
  const right = h.windowFor(second)
  assert.equal(right.initialTitle, 'Workspace B - Review changes — Copilot CLI Desktop')
  assert.equal(left.title, 'Workspace A - Review changes — Copilot CLI Desktop')
  await h.request('desktop:activate-profile', a.id)
  assert.equal(right.title, 'Workspace B - Review changes — Copilot CLI Desktop')
  await h.requestSettings('desktop-settings:update-workspace-profile', b.id, 'Renamed', b.permissionPreset, b.defaultResumeMode, b.launch, undefined)
  assert.equal(right.title, 'Renamed - Review changes — Copilot CLI Desktop')
  assert.equal(left.title, 'Workspace A - Review changes — Copilot CLI Desktop')
}))

test('document captions omit a blank workspace name', async () => fixture(async (h, directory) => {
  const profile = { ...createWorkspaceProfile(directory), name: '  ' }
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.request('desktop:create-tab', null, profile.id, 'Review changes')).activeTabId!
  assert.equal(h.windowFor(id).title, 'Review changes — Copilot CLI Desktop')
}))

test('document mode switches live windows, keeps closed documents unowned and preserves processes', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const mode = (multipleDocuments: unknown) => h.requestSettings('desktop-settings:update-preferences', { multipleDocuments })
  await assert.rejects(mode('yes'), /Invalid desktop preferences/)
  assert.equal((await h.request('desktop:get-state')).multipleDocuments, false)
  await h.request('desktop:rename-tab', first, 'Review changes')
  await h.request('desktop:pop-out-tab', first)
  const popout = h.windowFor(first)
  // Finish the mock's asynchronous load before simulating a page still loading during the switch.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(popout.title, 'Review changes — Copilot CLI Desktop')
  const url = popout.url
  popout.url = ''
  const messages = popout.messages.length
  await mode(true)
  assert.equal(h.windowFor(first), popout, 'switching adopts an existing pop-out')
  assert.equal(popout.title, `${profile.name} - Review changes — Copilot CLI Desktop`)
  assert.ok(!popout.messages.slice(messages).some(message => message.channel === 'desktop:state-changed'), 'no state sent before the shell loads')
  popout.url = url
  await h.flushConfig()
  const path = join(directory, 'desktop.json')
  const saved = await readFile(path, 'utf8')
  await rm(path)
  await mkdir(path)
  await assert.rejects(mode(false))
  assert.equal((await h.requestSettings('desktop-settings:get') as { multipleDocuments: boolean }).multipleDocuments, true)
  assert.equal((await h.request('desktop:get-state')).multipleDocuments, true)
  assert.equal(h.windowFor(first), popout, 'a failed save leaves window ownership alone')
  await rm(path, { recursive: true })
  await writeFile(path, saved)
  const second = (await h.createMain()).activeTabId!
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [first, second])
  const a = h.windowFor(first)
  a.close()
  h.spawns[0]!.emitData('still running')
  await h.request('desktop:write-tab', first, 'stale input')
  assert.deepEqual(h.spawns[0]!.written, [])
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [second])
  await h.request('desktop:activate-tab', first)
  assert.notEqual(h.windowFor(first), a)
  assert.match(await h.requestIn(first, 'desktop:get-tab-backlog', first), /still running/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:get-tab-snapshot', first), /another window/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:dock-tab', first), /another window/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:restart-tab', first), /another window/)
  await h.requestIn(second, 'desktop:write-tab', first, 'sibling input')
  await h.requestIn(first, 'desktop:write-tab', first, 'owned')
  assert.deepEqual(h.spawns[0]!.written, ['owned'])
  h.windowFor(first).webContents.emit('render-process-gone')
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [second])
  await mode(false)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(h.spawns.length, 2)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  await h.request('desktop:write-tab', first, 'docked')
  assert.deepEqual(h.spawns[0]!.written, ['owned', 'docked'])
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
}))

test('a newly loaded document never steals focus back after a different selection or explicit show', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = h.windowFor((await h.createMain()).activeTabId!)
  const second = h.windowFor((await h.createMain()).activeTabId!)
  const calls = trackStartup(first)
  Object.assign(first, { showInactive: () => calls.push('inactive') })
  first.webContents.emit('did-finish-load')
  first.emit('ready-to-show')
  assert.deepEqual(calls, ['inactive'])
  const explicit = trackStartup(second)
  second.emit('show')
  second.webContents.emit('did-finish-load')
  second.emit('ready-to-show')
  assert.deepEqual(explicit, [])
}))

test('document reviewers follow only their host window through focus, close, replay and mode changes', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const host = (await h.createMain()).activeTabId!
  const other = (await h.createMain()).activeTabId!
  const reviewer = await h.addBackgroundReviewer(profile.id, host)
  const pty = h.spawns.at(-1)!
  const mode = (multipleDocuments: boolean) => h.requestSettings('desktop-settings:update-preferences', { multipleDocuments })
  const peek = async (id: string) => (await h.requestIn(id, 'desktop:get-state')).windowPeek
  const change = (action: string) => h.requestIn(host, 'desktop:document-peek', reviewer, action)
  pty.emitData('before transfer')
  await h.request('desktop:activate-tab', reviewer)
  await mode(true)
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.equal(await peek(host), null)
  const first = h.windowFor(host)
  h.refreshAppMenu()
  h.focusDocument(host)
  assert.equal(h.sessionIsFocused(host), true)
  assert.equal(h.sessionIsFocused(reviewer), false, 'hidden reviewers still need notifications')
  await h.request('desktop:write-tab', reviewer, 'stale')
  await h.requestIn(other, 'desktop:write-tab', reviewer, 'sibling')
  await h.requestIn(other, 'desktop:resize-tab', reviewer, 8, 8)
  await assert.rejects(async () => h.request('desktop:get-tab-backlog', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:get-tab-snapshot', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:close-tab', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:document-peek', reviewer, 'show'), /unavailable/)
  await assert.rejects(async () => h.request('desktop:document-peek', reviewer, 'show'), /unavailable/)
  await change('show')
  assert.equal(h.sessionIsFocused(reviewer), true)
  assert.equal(h.sessionIsFocused(host), false)
  h.focusDocument(other)
  h.focusDocument(host)
  assert.equal(h.sessionIsFocused(reviewer), true, 'raising a window retains its current pane')
  await h.request('desktop:activate-tab', host)
  assert.equal(h.sessionIsFocused(reviewer), false, 'explicitly selecting the host returns the keyboard to it')
  assert.equal(h.sessionIsFocused(host), true)
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: false })
  await change('focus')
  await change('blur')
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: false })
  assert.equal(h.sessionIsFocused(reviewer), false)
  assert.equal(h.sessionIsFocused(host), true)
  await change('focus')
  const file = (h.windowFor().menu as { label: string; submenu: { label: string; enabled: boolean; click(): void }[] }[]).find(menu => menu.label === 'File')!
  assert.equal(file.submenu.find(item => item.label === 'Restart Active Session')!.enabled, false)
  file.submenu.find(item => item.label === 'Close Session Tab')!.click()
  assert.equal(first.destroyed, false)
  assert.equal(await peek(host), null)
  h.focusDocument(other)
  const focused = first.focused
  const selected = await h.request('desktop:activate-tab', reviewer)
  assert.equal(selected.activeTabId, host)
  assert.ok(first.focused > focused)
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: true })
  assert.equal(await peek(other), null)
  await h.requestIn(host, 'desktop:write-tab', reviewer, 'owner')
  await h.requestIn(host, 'desktop:resize-tab', reviewer, 96, 28)
  assert.deepEqual(pty.written, ['owner'])
  assert.deepEqual(pty.resized, [[96, 28]])
  pty.emitData('owner output')
  const gotOutput = (id?: string) => h.windowFor(id).messages.some(message => message.channel === 'desktop:tab-output' && message.payload.data.includes('owner output'))
  assert.ok(gotOutput(host))
  assert.ok(!gotOutput() && !gotOutput(other))
  first.close()
  pty.emitData('while closed')
  await assert.rejects(async () => h.request('desktop:get-tab-snapshot', reviewer), /another window/)
  await h.request('desktop:activate-tab', reviewer)
  const reopened = h.windowFor(host)
  assert.notEqual(reopened, first)
  const reveal = trackStartup(reopened)
  reopened.webContents.emit('did-finish-load')
  const expected = ['restore', 'show', 'focus']
  assert.deepEqual(reveal, process.platform === 'linux' ? expected : [], 'a hidden Linux document can load without a first paint')
  reopened.emit('ready-to-show')
  assert.deepEqual(reveal, expected, 'only one reveal even when both events arrive')
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: true }, 'initial state carries activation, even before the renderer subscribed')
  assert.match((await h.requestIn(host, 'desktop:get-tab-snapshot', reviewer)).data, /before transfer.*owner output.*while closed/)
  h.windowFor(host).webContents.emit('render-process-gone')
  await h.request('desktop:activate-tab', host)
  assert.equal(await peek(host), null, 'a crash drops the peek')
  await change('show')
  await mode(false)
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.match((await h.request<{ data: string }>('desktop:get-tab-snapshot', reviewer)).data, /while closed/)
  await mode(true)
  assert.equal(await peek(host), null)
  await change('show')
  await h.requestIn(host, 'desktop:close-tab', reviewer)
  assert.equal(await peek(host), null)
  assert.equal(pty.stopped, true)
  assert.equal(h.spawns[0]!.stopped, false)
}))

test('a document can participate in a launcher meeting without controlling its hidden reviewers', async () => fixture(async (h, directory) => {
  const repo = join(directory, 'meeting')
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')
  const { profile, capabilities } = configure(h, repo)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const tab = (await h.createMain()).activeTabId!
  const run = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: git('rev-parse', 'HEAD') })
  const action = (op: string, target?: string) => h.requestIn(tab, 'desktop:meeting-action', run.meetingId, op, target)
  await assert.rejects(async () => action('stop'), /unavailable/)
  await h.request('desktop:meeting-action', run.meetingId, 'join', tab)
  const view = (await h.request('desktop:get-state')).meetings!.find(m => m.id === run.meetingId)!
  assert.deepEqual(view.reviewerGuestIds, [run.guestSeatId])
  await assert.rejects(async () => action('remove', run.guestSeatId), /Reviewer controls/)
  await assert.rejects(async () => h.requestIn(tab, 'desktop:temp-reviewer-action', run.groupId, 'stop'), /Reviewer controls/)
  await h.request('desktop:temp-reviewer-action', run.groupId, 'stop')
  await action('stop')
  await h.requestIn(tab, 'desktop:hide-strip-items', { meetings: [run.meetingId] })
  assert.ok(!(await h.request('desktop:get-state')).tempReviewerGroups?.some(group => group.id === run.groupId))
}))

test('standalone reviewer peeks remain in the launcher and do not compete with document peeks', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const lone = await h.addBackgroundReviewer(profile.id, null)
  await h.request('desktop:activate-tab', lone)
  const host = (await h.createMain()).activeTabId!
  const first = await h.addBackgroundReviewer(profile.id, host)
  const next = await h.addBackgroundReviewer(profile.id, host)
  await h.requestIn(host, 'desktop:document-peek', first, 'show')
  await h.requestIn(host, 'desktop:document-peek', next, 'show')
  await h.requestIn(host, 'desktop:document-peek', first, 'hide')
  assert.equal((await h.requestIn(host, 'desktop:get-state')).windowPeek.tabId, next)
  assert.equal((await h.request('desktop:get-state')).windowPeek?.tabId, lone)
  await assert.rejects(async () => h.requestIn(host, 'desktop:get-tab-backlog', lone), /another window/)
  await h.request('desktop:write-tab', lone, 'launcher')
  assert.deepEqual(h.spawns[0]!.written, ['launcher'])
  await h.request('desktop:document-peek', lone, 'hide')
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.equal((await h.requestIn(host, 'desktop:get-state')).windowPeek.tabId, next)
}))

test('failed launches remove their document windows and leave existing sessions alone', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.mockOtherCliSideChat()
  const first = (await h.createMain()).activeTabId!
  const original = h.windowFor(first)
  for (const options of [undefined, { cli: 'codex' }]) {
    let failed!: ReturnType<typeof h.windowFor>
    h.setNextSpawn(async () => {
      const state = await h.request('desktop:get-state')
      assert.notEqual(state.activeTabId, first)
      failed = h.windowFor(state.activeTabId!)
      assert.equal(failed.destroyed, false)
      throw new Error('simulated launch failure')
    })
    await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, undefined, options), /simulated launch failure/)
    assert.equal(failed.destroyed, true)
    const state = await h.request('desktop:get-state')
    assert.deepEqual(state.poppedOutTabIds, [first])
    assert.deepEqual(state.tabs.map(tab => tab.id), [first])
    assert.equal(h.windowFor(first), original)
    assert.equal(original.destroyed, false)
  }
}))

test('document windows protect Git writes during close, promote, mode switch and unload', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  const window = h.windowFor(id)
  const action = (request: unknown) => h.requestIn(id, 'desktop:tools-action', profile.id, request)
  const git = (await action({ type: 'add', kind: 'git' })).projects[0].activeId
  const write = h.simulateDocumentGit()
  write.writing = true
  window.emit('close', { preventDefault() {} })
  assert.ok(window.messages.some(message => message.channel === 'desktop:tool-window-notice' && /Git operation/.test(message.payload)))
  await assert.rejects(action({ type: 'promote', id: git }), /Git operation/)
  await assert.rejects(h.requestSettings('desktop-settings:update-preferences', { multipleDocuments: false }), /Git operation/)
  await assert.rejects(h.request('desktop:unload-tab', id), /Git operation/)
  assert.deepEqual(write.flushes, [])
  write.writing = false
  write.writeDuringFlush = true
  await assert.rejects(h.request('desktop:unload-tab', id), /Git operation/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(h.windowFor(id), window)
  write.writing = write.writeDuringFlush = false
  await h.request('desktop:unload-tab', id)
  assert.deepEqual(write.flushes, [id, id])
  assert.equal(window.destroyed, true)
}))

async function exitAndWaitForCompletionNotice(h: Harness, spawnIndex: number, label: string): Promise<void> {
  const notices = h.captureWorkflowNotifications()
  const before = notices.length
  h.spawns[spawnIndex]!.emitExit()
  // The PTY reads the last session records before it emits session-completed.
  await waitFor(() => notices.slice(before).some(notice => notice.title.endsWith(' session finished')), Boolean, label)
}

test('a focused launcher does not own the CLI or suppress notifications for a closed document', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  h.windowFor(id).close()
  Object.assign(h.windowFor(), { isFocused: () => true })
  await assert.rejects(h.request('desktop:codex-terminal-access', id, true), /Invalid terminal access target/)
  await exitAndWaitForCompletionNotice(h, 0, 'closed document session notifies while the launcher has focus')
}))

test('document panels isolate same-project sessions, browser connections and background workspaces', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile(directory)
  const other = join(directory, 'other')
  await mkdir(other)
  const next = createWorkspaceProfile(other)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), multipleDocuments: true, profiles: [profile, next], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const a = (await h.createMain()).activeTabId!
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [], 'background launch')
  h.windowFor().emit('show')
  const b = (await h.createMain()).activeTabId!
  const action = (id: string, request: unknown) => h.requestIn(id, 'desktop:tools-action', profile.id, request)
  const shared = (await h.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })).projects[0].tabs[0]
  const first = await action(a, { type: 'add', kind: 'browser' })
  const own = first.projects[0].tabs[0]
  assert.ok(own.detached)
  assert.notEqual(own.pageId, shared.pageId)
  assert.equal(first.connections[0].pageId, own.pageId)
  const another = await action(a, { type: 'add', kind: 'browser' })
  assert.equal(another.connections[0].pageId, another.projects[0].tabs[1].pageId)
  assert.equal((await action(a, { type: 'select', id: own.id })).connections[0].pageId, own.pageId)
  const second = await action(b, { type: 'add', kind: 'git' })
  assert.equal(second.connections[0].pageId, null)
  assert.deepEqual(second.projects[0].tabs.map((tab: { kind: string }) => tab.kind), ['git'])
  await assert.rejects(action(b, { type: 'close', id: own.id }), /unavailable/)
  await assert.rejects(action(a, { type: 'select', id: shared.id }), /unavailable/)
  const folder = (await action(a, { type: 'add', kind: 'folder' })).projects[0]
  const folderRevision = () => h.folderRevision(profile.id, folder.activeId, folder.ownerId)
  const before = folderRevision()
  await action(b, { type: 'visible', visible: false })
  await action(b, { type: 'width', width: 631 })
  assert.equal((await h.requestIn(a, 'desktop:tools-state')).projects[0].width, folder.width)
  assert.equal((await h.requestIn(b, 'desktop:tools-state')).projects[0].width, 631)
  const c = (await h.request('desktop:create-tab', null, next.id)).activeTabId!
  await assert.rejects(action(c, { type: 'add', kind: 'git' }), /another window/)
  assert.equal(folderRevision(), before, 'another window does not cancel this file lookup')
  await action(a, { type: 'cancel-folder-open', id: folder.activeId })
  assert.notEqual(folderRevision(), before)
  await action(a, { type: 'add', kind: 'folder' })
  assert.equal((await h.requestIn(b, 'desktop:tools-state')).projects[0].activeId, second.projects[0].activeId)
  assert.equal((await h.request('desktop:get-state')).activeProfileId, next.id)
  await h.request('desktop:unload-tab', c)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [a, b])
  await h.request('desktop:restart-tab', c)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [a, b, c])
}))

test('multiple pop-outs isolate input and survive sibling close, restart, and renderer crash', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  await harness.request('desktop:pop-out-tab', first)
  await harness.request('desktop:pop-out-tab', second)
  const firstWindow = harness.windowFor(first)
  const secondWindow = harness.windowFor(second)
  await harness.requestIn(first, 'desktop:write-tab', second, 'wrong session')
  assert.deepEqual(harness.spawns[1]!.written, [])
  await harness.requestIn(second, 'desktop:restart-tab', second)
  assert.equal(harness.windowFor(second), secondWindow)
  assert.equal(harness.spawns[1]!.stopped, true)
  assert.equal(harness.spawns[2]!.stopped, false)
  await harness.request('desktop:close-tab', first)
  assert.equal(firstWindow.destroyed, true)
  assert.equal(secondWindow.destroyed, false)
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [second])
  secondWindow.webContents.emit('render-process-gone')
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(harness.spawns[2]!.stopped, false)
  await assert.rejects(async () => harness.request('desktop:pop-out-tab', first), /Unknown session/)
  await harness.request('desktop:pop-out-tab', second)
  const beforeQuit = harness.windowFor(second)
  harness.beginQuit()
  beforeQuit.close()
  await harness.flushConfig()
  assert.ok(harness.spawns.every(spawn => spawn.stopped))
  await assert.rejects(async () => harness.request('desktop:pop-out-tab', second), /shutting down/)
}))

test('idle pop-outs retain their title, stay menu-free, and focus on workspace activation', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [first, second], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  harness.refreshAppMenu()
  const firstId = (await harness.createMain()).activeTabId!
  await harness.request('desktop:rename-tab', firstId, 'Idle session title')
  await harness.request('desktop:pop-out-tab', firstId)
  const popout = harness.windowFor(firstId)
  // Flush the mocked page load, which applies the HTML title unless prevented.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(popout.title, 'Idle session title — Copilot CLI Desktop')
  assert.equal(popout.menu, null)
  harness.refreshAppMenu()
  assert.ok(harness.windowFor().menu)
  assert.equal(popout.menu, null, 'global menu rebuilding must not restore pop-out accelerators')
  const other = await harness.request('desktop:create-tab', null, second.id)
  const raised = await harness.request('desktop:activate-tab', firstId)
  assert.equal(raised.activeProfileId, second.id, 'raising a detached window keeps the main workspace')
  assert.equal(raised.activeTabId, other.activeTabId)
  const previousFocus = popout.focused
  const switched = await harness.request('desktop:activate-profile', first.id)
  assert.equal(popout.focused, previousFocus + 1)
  assert.equal(switched.activeProfileId, first.id)
  assert.equal(switched.activeTabId, firstId)
  assert.equal(popout.menu, null)
  assert.equal(harness.spawns.length, 2)
  assert.ok(harness.spawns.every(spawn => !spawn.stopped))
}))

test('a scheduled tab preserves saved tabs before workspace restoration, including when Copilot is unavailable', async () => {
  for (const cli of ['codex', 'copilot'] as const) await fixture(async (h, directory) => {
    const { profile, capabilities } = configure(h, directory)
    capabilities.supportedOptions.push('--interactive')
    profile.tabs = [{ title: 'Saved session', lastSessionId: SOURCE }]
    h.mockOtherCliSideChat()
    await h.scheduleBeforeRestore(profile.id, cli)
    assert.equal(h.spawns.length, 1)
    assert.match(h.spawns[0]!.args.at(-1)!, /scheduled · run/)
    assert.deepEqual(profile.tabs.map(tab => tab.title), [cli === 'codex' ? 'Scheduled · Codex CLI · timer' : 'Scheduled · Copilot CLI · timer', 'Saved session'])
    assert.equal(profile.tabs[1]?.lastSessionId, SOURCE)
  })
})

test('manual launches before restoration preserve pending tabs on disk and across background listing', async () => {
  for (const cli of ['copilot', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile, capabilities } = configure(h, directory)
    const path = join(directory, 'second')
    await mkdir(path)
    const second = createWorkspaceProfile(path)
    second.tabs = [
      { title: 'Older', cli: 'claude', lastSessionId: SOURCE, active: true },
      { title: 'Another', cli: 'claude', lastSessionId: SOURCE },
    ]
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
    h.mockOtherCliSideChat()
    const first = await h.createMain()
    const opened = await h.request('desktop:create-tab', 'new', second.id, 'Manual', cli === 'codex' ? { cli } : undefined)
    assert.equal(opened.tabs.length, 2, 'the launch does not restore pending tabs')
    await h.flushConfig()
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    const tabs = saved.profiles.find(p => p.id === second.id)!.tabs
    assert.deepEqual(tabs.map(tab => tab.title), ['Manual', 'Older', 'Another'])
    assert.deepEqual(tabs.filter(tab => tab.active).map(tab => tab.title), ['Manual'])
    assert.deepEqual(tabs.slice(1).map(tab => [tab.cli, tab.lastSessionId]), [['claude', SOURCE], ['claude', SOURCE]])

    if (cli === 'copilot') {
      await h.resetRuntimeForColdStartForTest()
      h.configure(saved, capabilities)
      await h.restoreSaved()
      const restored = await h.request('desktop:get-state')
      assert.equal(restored.tabs.find(tab => tab.id === restored.activeTabId)?.title, 'Manual')
      return
    }
    await h.request('desktop:activate-profile', first.activeProfileId)
    await h.restoreSaved()
    await h.restoreSaved()
    const switched = await h.request('desktop:activate-profile', second.id)
    assert.equal(switched.activeTabId, opened.activeTabId)
    assert.deepEqual(switched.tabs.filter(tab => tab.workspaceProfileId === second.id).map(tab => [tab.title, tab.status]),
      [['Manual', 'running'], ['Older', 'dormant'], ['Another', 'dormant']])
    assert.equal(h.spawns.length, 2)
  })
})

test('saving a summary before restoration keeps a previously active legacy tab identifiable on restart', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Legacy', lastSessionId: SOURCE, active: true }]
  h.createTestWindow()
  const state = await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await h.request('desktop:unload-tab', state.activeTabId)
  const query = { text: 'Legacy', workspaceId: profile.id, cli: null, status: null, offset: 0 }
  const legacy = async () => (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows[0]!
  const id = (await legacy()).id
  await h.request('desktop:save-session-summary', id, 'Keep my note')
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.find(tab => tab.title === 'Legacy')?.catalogId, id)
  await h.resetRuntimeForColdStartForTest()
  h.configure(saved, capabilities)
  assert.equal((await legacy()).summary, 'Keep my note')
}))

test('reopening a closed session before restoration respects the saved workspace tab limit', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, i) => ({ title: 'Saved ' + i, lastSessionId: null }))
  const row: ClosedDesktopSession = {
    id: randomUUID(), workspaceId: profile.id, workspaceName: profile.name, workspacePath: directory,
    cwd: directory, tab: { title: 'Closed', lastSessionId: SOURCE }, closedAt: Date.now(),
  }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    sessionArchive: { version: 1, closed: [row], summaries: {} } }, capabilities)
  h.createTestWindow()
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: directory } },
  }) + '\n')
  await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await assert.rejects(h.request('desktop:open-desktop-session', row.id), /saved tabs/)
  assert.equal(h.spawns.length, 1)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.at(-1)?.title, 'Saved ' + (MAX_MAX_SESSION_TABS - 2))
}))

test('launches before restoration cannot exceed the saved workspace tab limit', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, i) => ({ title: 'Saved ' + i, lastSessionId: null }))
  const expected = profile.tabs.map(tab => tab.title)
  h.mockOtherCliSideChat()
  await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, 'One too many', { cli: 'codex' }), /saved tabs/)
  assert.equal(h.spawns.length, 1)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.title), ['Manual', ...expected])
  await h.resetRuntimeForColdStartForTest()
  h.configure(saved, EMPTY_COPILOT_CAPABILITIES)
  await assert.rejects(h.createMain(), /saved tabs/)
  assert.equal(h.spawns.length, 1)
}))

test('failed launch before restoration returns to the previous project after background listing', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Original', lastSessionId: SOURCE }]
  const path = join(directory, 'second')
  await mkdir(path)
  const second = createWorkspaceProfile(path)
  second.tabs = [{ title: 'First', lastSessionId: null }, { title: 'Selected', lastSessionId: FORK, active: true }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  let release!: () => void, started!: () => void
  const starting = new Promise<void>(resolve => { started = resolve })
  h.setNextSpawn(() => { started(); return new Promise<void>(resolve => { release = resolve }) })
  const restore = h.restoreSaved()
  await starting
  let fail!: (error: Error) => void, entered!: () => void
  const pending = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>((_, reject) => { fail = reject }) })
  const launch = assert.rejects(h.request('desktop:create-tab', 'new', second.id), /failed launch/)
  await pending
  release()
  await restore
  fail(new Error('failed launch'))
  await launch
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeProfileId, profile.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.title, 'Original')
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const tabs = saved.profiles.find(p => p.id === second.id)!.tabs
  assert.deepEqual(tabs.map(tab => [tab.title, !!tab.active]), [['First', false], ['Selected', true]])
  const switched = await h.request('desktop:activate-profile', second.id)
  assert.equal(switched.tabs.find(tab => tab.id === switched.activeTabId)?.title, 'Selected')
}))

test('failed manual launches before restoration keep the saved selection', async () => {
  for (const cli of ['copilot', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, active: true }]
    h.mockOtherCliSideChat()
    h.setNextSpawn(async () => { throw new Error('failed launch') })
    await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, 'Manual', cli === 'codex' ? { cli } : undefined), /failed launch/)
    await h.flushConfig()
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.lastSessionId, tab.active]), [[SOURCE, true]])
  })
})

test('registering WSL and temporary reviewer tabs before restoration retains saved tabs only once', async () => {
  for (const wsl of [true, false]) await fixture(async (h, directory) => {
    const profile = createWorkspaceProfile(wsl ? { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' } : directory)
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, active: true }]
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
    if (wsl) await h.createWslCopilot(profile.id)
    else await h.addBackgroundReviewer(profile.id, null)
    h.registerAndSaveTab(profile.id)
    h.registerAndSaveTab(profile.id)
    assert.deepEqual(profile.tabs.map(tab => tab.title), wsl ? ['WSL Copilot', 'Saved'] : ['Saved'])
    assert.equal(profile.tabs.at(-1)?.active, wsl ? undefined : true)
  })
})

test('cancelling a scheduled launch during preparation reports the interruption without spawning', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  await assert.rejects(h.scheduleBeforeRestore(profile.id, 'codex', true), /Automatic work stopped/)
  assert.equal(h.spawns.length, 0)
}))

test('workspace session creation targets an inactive profile without restoring its saved tabs', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const targetPath = join(directory, 'second'); await mkdir(targetPath)
  const second = createWorkspaceProfile(targetPath, 'read-only')
  second.defaultResumeMode = 'continue'
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true })
  const original = await harness.createMain()
  second.tabs = [{ title: 'Saved session', lastSessionId: SOURCE }]
  // Continue resumes only when Copilot has a session stored.
  await mkdir(join(directory, 'session-state', SOURCE), { recursive: true })
  await writeFile(join(directory, 'session-state', SOURCE, 'events.jsonl'), '{"type":"session.start","data":{}}\n')
  const state = await harness.request('desktop:create-tab', null, second.id)
  assert.equal(harness.spawns.length, 2)
  assert.equal(harness.spawns[1]!.cwd, targetPath)
  assert.ok(harness.spawns[1]!.args.includes('--continue'))
  assert.equal(harness.spawns[0]!.stopped, false)
  assert.equal(state.activeProfileId, second.id)
  const created = state.tabs.find((tab) => tab.id === state.activeTabId)!
  assert.equal(created.workspaceProfileId, second.id)
  assert.equal(created.sessionPermissionPreset, 'read-only')
  assert.notEqual(created.lastSessionId, SOURCE)
  assert.ok(state.tabs.some((tab) => tab.id === original.activeTabId))
  for (const invalid of ['missing-profile', null, 42]) {
    await assert.rejects(async () => harness.request('desktop:create-tab', 'new', invalid), /workspace profile/)
  }
  assert.equal(harness.spawns.length, 2)
}))

test('failed workspace starts restore consistent selection without overriding a newer session', async () => {
  for (const scenario of ['no-tabs', 'existing-tab', 'newer-session']) await fixture(async (harness, directory) => {
    const first = createWorkspaceProfile(directory)
    const secondPath = join(directory, 'second'); await mkdir(secondPath)
    const thirdPath = join(directory, 'third'); await mkdir(thirdPath)
    const second = createWorkspaceProfile(secondPath), third = createWorkspaceProfile(thirdPath)
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second, third], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
    const original = scenario === 'no-tabs' ? null : await harness.createMain()
    let rejectSpawn!: (error: Error) => void, entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    harness.setNextSpawn(() => { entered(); return new Promise<void>((_resolve, reject) => { rejectSpawn = reject }) })
    const failed = harness.request('desktop:create-tab', null, second.id)
    const rejection = assert.rejects(failed, /workspace unavailable/)
    await started
    const newer = scenario === 'newer-session' ? await harness.request('desktop:create-tab', null, third.id) : null
    rejectSpawn(new Error('workspace unavailable'))
    await rejection
    const state = await harness.request('desktop:get-state')
    assert.equal(state.activeProfileId, newer ? third.id : first.id)
    assert.equal(state.activeTabId, newer?.activeTabId ?? original?.activeTabId ?? null)
    assert.ok(state.tabs.every((tab) => tab.workspaceProfileId !== second.id))
    assert.ok(harness.spawns.every((spawn) => !spawn.stopped))
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
    assert.equal(saved.activeProfileId, state.activeProfileId)
    assert.equal(saved.profiles.find((profile: WorkspaceProfile) => profile.id === second.id).tabs.length, 0)
  })
})

test('read-only migration preserves pending sessions, typing and resize while import admission counts pending creation', migrationOnly, async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((resolve) => { release = resolve }))
  const pending = harness.createMain()
  harness.configureMigration(true, false)
  assert.throws(() => harness.checkMigrationIdle(), /Close every Desktop session/)
  release()
  const state = await pending
  await harness.request('desktop:write-tab', state.activeTabId, 'typing during inventory')
  await harness.request('desktop:resize-tab', state.activeTabId, 91, 37)
  assert.ok(harness.spawns[0]!.written.includes('typing during inventory'))
  assert.deepEqual(harness.spawns[0]!.resized.at(-1), [91, 37])
  assert.equal(harness.spawns[0]!.stopped, false)
}))

test('export IPC snapshots settings while a Desktop session stays open and accepts input', migrationOnly, async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const state = await harness.createMain()
  await writeFile(join(directory, 'settings.json'), '{"model":"live-session-model"}')
  const zip = join(directory, 'snapshot.zip')
  const service = new MigrationService({
    roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
    appVersion: 'test', cliVersion: () => '1.0.82', assertIdle: async () => harness.checkMigrationIdle(),
    plugins: async () => [], exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
    progress: () => { assert.equal(service.exclusive, false) },
  })
  harness.configureMigrationExport(service, zip)
  assert.throws(() => harness.checkMigrationIdle(), /Close every Desktop session/)
  await harness.requestSettings('desktop-settings:migration-export', { categories: ['settings'], projectIds: [] })
  assert.deepEqual(harness.shellCalls, [{ action: 'reveal', target: zip }])
  assert.equal(JSON.parse((await readMigrationArchive(zip)).files.find((file) => file.path === 'copilot/settings.json')!.data.toString()).model, 'live-session-model')
  await harness.request('desktop:write-tab', state.activeTabId, 'still running after export')
  assert.ok(harness.spawns[0]!.written.includes('still running after export'))
  assert.equal(harness.spawns[0]!.stopped, false)
}))

test('export IPC silences only expected cancellation from a destroyed Settings sender', migrationOnly, async () => fixture(async (harness, directory) => {
  for (const [destroyed, aborted] of [[true, true], [false, true], [true, false]]) {
    const error = aborted ? new DOMException('Cancelled', 'AbortError') : new Error('export failed')
    const service = new MigrationService({
      roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {},
      flushSettings: async () => { if (aborted) service.cancel(); throw error }, plugins: async () => [], exportUsage: async () => {},
      restoreUsage: async () => {}, reloaded: async () => {}, progress: () => {},
    })
    harness.configureMigrationExport(service, join(directory, 'snapshot.zip'), destroyed)
    const request = harness.requestSettings('desktop-settings:migration-export', { categories: ['settings'], projectIds: [] })
    if (destroyed && aborted) assert.equal(await request, false)
    else await assert.rejects(request, (actual) => aborted ? service.isCancellation(actual) : actual === error)
  }
}))

test('closed Settings cancellation is quiet for inventory, archive open and preview', migrationOnly, async () => fixture(async (harness, directory) => {
  const zip = join(directory, 'snapshot.zip')
  await writeFile(join(directory, 'copilot-instructions.md'), 'before')
  await writeMigrationArchive(zip, { version: 1, createdAt: new Date().toISOString(), platform: 'win32', appVersion: 'test', cliVersion: null, projects: [], entries: [], warnings: [] }, [fileEntry('copilot/copilot-instructions.md', 'knowledge', Buffer.from('after'))])
  for (const [channel, phase] of [['inventory', 'Discovering files'], ['open', 'Validating archive'], ['preview', 'Preparing import preview']]) {
    let cancelling = false
    const service = new MigrationService({
      roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {}, plugins: async () => [],
      exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
      progress: (value) => { if (cancelling && value.phase === phase) service.cancel() },
    })
    await service.open(zip)
    harness.configureMigrationExport(service, zip, true)
    cancelling = true
    const args = channel === 'inventory' ? [{ categories: ['knowledge'], projectIds: [] }] : channel === 'preview' ? [{ categories: ['knowledge'], replace: [], allowPermissions: false }] : []
    assert.equal(await harness.requestSettings(`desktop-settings:migration-${channel}`, ...args), null)
    assert.equal(service.busy, false)
  }
}))

test('import IPC quiets completed cancellation rollback but preserves failed rollback and live-sender errors', migrationOnly, async () => fixture(async (harness, directory) => {
  for (const [index, [destroyed, breakRollback]] of [[true, false], [true, true], [false, false]].entries()) {
    const root = join(directory, String(index)); await mkdir(root)
    const destination = join(root, 'copilot-instructions.md'), zip = join(root, 'snapshot.zip')
    await writeFile(destination, 'before')
    await writeMigrationArchive(zip, { version: 1, createdAt: new Date().toISOString(), platform: 'win32', appVersion: 'test', cliVersion: null, projects: [], entries: [], warnings: [] }, [fileEntry('copilot/copilot-instructions.md', 'knowledge', Buffer.from('after')), fileEntry('copilot/instructions/second.md', 'knowledge', Buffer.from('second write'))])
    const service = new MigrationService({
      roots: { copilot: root, desktop: root, agentSkills: join(root, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {}, plugins: async () => [],
      exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
      progress: (value) => { if (value.completed === 1) { if (breakRollback) writeFileSync(destination, 'external change'); service.cancel() } },
    })
    await service.open(zip)
    const preview = await service.preview({ categories: ['knowledge'], replace: ['copilot/copilot-instructions.md'], allowPermissions: false })
    harness.configureMigrationExport(service, zip, destroyed)
    const request = harness.requestSettings('desktop-settings:migration-apply', preview.id)
    if (destroyed && !breakRollback) assert.equal(await request, null)
    else await assert.rejects(request, (error) => error instanceof MigrationImportFailure && service.isCancellation(error) === !breakRollback)
    assert.equal(await readFile(destination, 'utf8'), breakRollback ? 'external change' : 'before')
    assert.equal(service.status().lastImport?.status, breakRollback ? 'failed' : 'cancelled')
  }
}))

test('repeated quit requests wait for the usage backup even with no running sessions', async () => {
  await fixture(async (harness) => {
    let finish!: () => void
    let entered!: () => void
    const stopping = new Promise<void>((resolve) => { entered = resolve })
    const pending = new Promise<void>((resolve) => { finish = resolve })
    harness.configureUsageStop(async () => { entered(); await pending })
    assert.equal(harness.beginQuit(), true)
    await stopping
    assert.equal(harness.beginQuit(), true)
    finish()
    await harness.waitForQuit()
    assert.equal(harness.beginQuit(), false)
  })
})

test('quitting stops the Git helper last, after the sessions, the config write and everything else that can use git', async () => {
  await fixture(async (harness) => {
    const calls: string[] = []
    let saveConfig!: () => void
    harness.configureBlockedConfig(new Promise<void>((resolve) => { saveConfig = () => { calls.push('config'); resolve() } }))
    harness.configureUsageStop(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); calls.push('usage') })
    harness.configureGitHelperStop(async () => { calls.push('git') })
    assert.equal(harness.beginQuit(), true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [])
    saveConfig()
    await harness.waitForQuit()
    assert.deepEqual(calls, ['config', 'usage', 'git'])
    assert.equal(harness.beginQuit(), false)
  })
})

test('a Git helper that never exits cannot hold up quitting past the deadline', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let entered!: () => void
  const stopping = new Promise<void>((resolve) => { entered = resolve })
  let finish!: () => void
  harness.configureUsageStop(async () => {})
  harness.configureGitHelperStop(() => { entered(); return new Promise<void>((resolve) => { finish = resolve }) })
  try {
    assert.equal(harness.beginQuit(), true)
    await stopping
    assert.equal(harness.beginQuit(), true)
    t.mock.timers.tick(30_001)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), false)
  } finally { finish(); t.mock.timers.reset() }
}))

test('with nothing but the Git helper left, quitting does not wait: it ends with the app', async () => fixture(async (harness) => {
  harness.configureGitHelperStop(() => assert.fail('the helper needs no separate stop'))
  assert.equal(harness.beginQuit(), false)
}))

test('desktop updater cannot spawn its installer before usage flush completes', async () => fixture(async (harness) => {
  const calls: string[] = []
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  let saveConfig!: () => void
  harness.configureBlockedConfig(new Promise<void>((resolve) => { saveConfig = resolve }))
  harness.configureUpdate(async () => { calls.push('usage-start'); entered(); await pending; calls.push('usage-done') }, () => calls.push('installer'))
  const installing = harness.requestSettings('desktop-settings:install-update')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [])
  saveConfig()
  await began
  assert.deepEqual(calls, ['usage-start'])
  finish(); await installing
  assert.deepEqual(calls, ['usage-start', 'usage-done', 'installer'])
}))

test('an unavailable usage worker cannot permanently block desktop updates', async () => {
  for (const phase of ['pause', 'flush'] as const) await fixture(async (harness) => {
    let installed = false
    harness.configureUpdate(async () => {}, () => { installed = true })
    harness.configureUsageUnavailable(phase)
    await harness.requestSettings('desktop-settings:install-update')
    assert.equal(installed, true)
  })
})

test('a live collector failure still prevents update installation', async () => fixture(async (harness) => {
  harness.configureUpdate(async () => { throw new Error('source collection failed') }, () => assert.fail('installer must not start'))
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /source collection failed/)
  assert.equal(harness.updateBusy(), false)
}))

test('quit during config persistence cancels update preparation quietly', async () => fixture(async (harness) => {
  let save!: () => void
  harness.configureBlockedConfig(new Promise<void>((resolve) => { save = resolve }))
  harness.configureUpdate(async () => {}, () => assert.fail('installer must not start'))
  harness.configureUsageUnavailable('pause')
  const installing = harness.requestSettings('desktop-settings:install-update')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(harness.beginQuit(), true)
  save(); await installing
  await new Promise<void>((resolve) => setImmediate(resolve))
}))

test('a dismissed dialog settling late cannot clear a newer prompt on the same window', async () => fixture(async (harness) => {
  const window = { isDestroyed: () => false }
  let finishFirst!: (result: { response: number }) => void
  let finishSecond!: (result: { response: number }) => void
  const first = harness.promptClose(window, new Promise((resolve) => { finishFirst = resolve }))
  harness.dismissClosePrompt()
  const second = harness.promptClose(window, new Promise((resolve) => { finishSecond = resolve }))
  assert.equal(harness.beginQuit(), true)
  finishFirst({ response: 1 }); await first
  assert.equal(harness.closePromptDismissed(), false)
  assert.equal(harness.quitPendingOnPrompt(), true)
  finishSecond({ response: 1 }); await second
  assert.equal(harness.closePromptDismissed(), true)
  assert.equal(harness.quitPendingOnPrompt(), false)
}))

test('quit during update preparation waits for the shared collector and cancels installation', async () => fixture(async (harness) => {
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  let installed = false
  harness.configureUpdate(async () => { entered(); await pending }, () => { installed = true })
  const installing = harness.requestSettings('desktop-settings:install-update')
  await began
  assert.equal(harness.beginQuit(), true)
  harness.updateError()
  assert.equal(harness.beginQuit(), true)
  finish(); await installing
  await harness.waitForQuit()
  assert.equal(installed, false)
  assert.equal(harness.beginQuit(), false)
}))

test('updater errors during a flush retain the install interlock until preparation settles', async () => fixture(async (harness) => {
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  harness.configureUpdate(async () => { entered(); await pending }, () => assert.fail('installer must not start'))
  const installing = assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /failed while preparing/)
  await began; harness.updateError()
  assert.equal(harness.updateBusy(), true)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /already in progress/)
  finish(); await installing
  assert.equal(harness.updateBusy(), false)
}))

test('a no-op installer releases the admission lock without stopping collection', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let flushes = 0
  harness.configureUpdate(async () => { flushes++ }, () => {})
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(harness.updateBusy(), true)
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), false)
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(flushes, 2)
}))

async function savedUpdateTab(h: Harness, directory: string, profileId?: string) {
  const state = profileId ? await h.request('desktop:create-tab', 'new', profileId) : await h.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const folder = join(directory, 'session-state', tab.lastSessionId!)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), '{"type":"session.start"}\n')
  return tab
}

test('terminal-only update requires explicit consent, checks the batch again and cleans up splits', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const terminals = h.updateTerminals()
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const asked = h.answerMessageBoxes(0)
  for (const mode of ['starting', 'retry'] as const) {
    terminals.transition(mode)
    await assert.rejects(install(), /could not verify|terminal connections/)
    assert.equal(h.updateBusy(), false)
  }
  terminals.transition('none')
  terminals.blockProbe = 1
  await assert.rejects(install(), /job running/)
  assert.equal(asked.length, 0)
  await install()
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.message, /Close 2 idle terminals/)
  assert.match(asked[0]!.detail, /split panes/)
  assert.equal(asked[0]!.defaultId, 0)
  assert.equal(asked[0]!.cancelId, 0)
  assert.equal(h.updateBusy(), false)
  h.answerMessageBoxes(1, () => { terminals.changed = true })
  await assert.rejects(install(), /activity changed/)
  terminals.changed = false
  h.answerMessageBoxes(1)
  terminals.blockProbe = terminals.probes + 2
  await assert.rejects(install(), /job running/)
  assert.equal(installed, false)
  assert.deepEqual(terminals.closed, [])
  assert.equal(terminals.splitOpen(), true)
  await install()
  assert.deepEqual(terminals.closed, ['root', 'split'])
  assert.equal(terminals.splitOpen(), false)
  assert.equal(installed, true)
}))

for (const kind of ['exit', 'bridge'] as const) test(`terminal update waits for pending ${kind} cleanup even on retry`, async t => fixture(async (h, directory) => {
  configure(h, directory)
  const terminals = h.updateTerminals()
  let release!: () => void, closing!: () => void
  const started = new Promise<void>(resolve => { closing = resolve })
  terminals.holdCleanup(kind, new Promise<void>(resolve => { release = resolve }), closing)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  h.answerMessageBoxes(1)
  const install = () => h.requestSettings('desktop-settings:install-update')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const attempt = assert.rejects(install(), /waiting for terminals.*Closed terminals: 2/)
  await started
  t.mock.timers.tick(30_001)
  await attempt
  await assert.rejects(install(), /waiting for terminals/)
  assert.equal(installed, false)
  release()
  await new Promise<void>(resolve => setImmediate(resolve))
  await install()
  assert.equal(installed, true)
}))

test('Windows terminal update includes a hidden shell in quiet session consent', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockToolTerminalPids()
  const tab = await savedUpdateTab(h, directory)
  assert.equal(tab.processId, null)
  h.updateSession(tab.id, 'idle')
  const shell = await h.request<{ id: string; ownerId: string }>('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  assert.equal(shell.ownerId, tab.browserProfileId)
  await h.request('desktop:tools-action', profile.id, { type: 'visible', visible: false })
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const cancelled = h.answerMessageBoxes(0)
  await install()
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0]!.defaultId, 0)
  assert.match(cancelled[0]!.message, /Stop 1 PowerShell terminal/)
  assert.match(cancelled[0]!.detail, /hidden tabs.*split panes.*all workspaces/)
  assert.match(cancelled[0]!.detail, /sessions will go to sleep/)
  assert.doesNotMatch(cancelled[0]!.detail, /idle/)
  h.answerMessageBoxes(1, async () => {
    await h.request('desktop:tool-terminal', profile.id, { action: 'write', id: shell.id, text: 'draft' })
  })
  await assert.rejects(install(), /activity changed/)
  assert.equal(installed, false)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  const accepted = h.answerMessageBoxes(1, () => h.spawns[1]!.emitData('progress'))
  await install()
  assert.equal(accepted.length, 1)
  assert.equal(installed, true)
  assert.ok(h.spawns.every(spawn => spawn.stopped))
  const result = await h.request<{ status: string }>('desktop:tool-terminal', profile.id, { action: 'read', id: shell.id })
  assert.equal(result.status, 'disconnected')
}))

test('an exited terminal does not interrupt a silent Desktop update during session sleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  await h.request('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  h.spawns[1]!.emitExit()
  const asked = h.answerMessageBoxes(0)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 0)
  assert.equal(installed, true)
}))

for (const exited of ['root', 'split'] as const) test(`Windows terminal-only update leaves the saved tab disconnected after the ${exited} exited`, { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockToolTerminalPids()
  const { id } = await h.request<{ id: string }>('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  await h.request('desktop:tool-terminal', profile.id, { action: 'split', id })
  h.spawns[exited === 'root' ? 0 : 1]!.emitExit()
  const asked = h.answerMessageBoxes(1)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.equal(asked[0]!.buttons[1], 'Stop terminals and update')
  assert.match(asked[0]!.message, /Stop 1 PowerShell terminal/)
  assert.equal(installed, true)
  const result = await h.request<{ status: string; splitId?: string }>('desktop:tool-terminal', profile.id, { action: 'read', id })
  assert.equal(result.status, 'disconnected')
  assert.equal(result.splitId, undefined)
}))

test('idle terminals require one combined prompt even with quiet sessions and close before session sleep', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  const terminals = h.updateTerminals()
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  const asked = h.answerMessageBoxes(0)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.detail, /sessions will go to sleep/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.deepEqual(terminals.closed, [])
  h.updateSession(tab.id, 'busy')
  h.updateSession(tab.id, 'fail')
  const combined = h.answerMessageBoxes(1)
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /stop failed.*Closed terminals: 2/)
  assert.equal(combined.length, 1)
  assert.deepEqual(terminals.closed, ['root', 'split'])
  assert.equal(h.updateBusy(), false)
}))

test('failed session persistence preserves all consented shells', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'write')
  const terminals = h.updateTerminals()
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  h.answerMessageBoxes(1)
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /ENOSPC/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.deepEqual(terminals.closed, [])
}))

test('Desktop update sleeps a quiet session without prompting and persists its resume ID', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  await h.request('desktop:rename-tab', tab.id, 'Pending title')
  h.updateSession(tab.id, 'idle')
  const asked = h.answerMessageBoxes(0)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 0)
  assert.equal(installed, true)
  assert.equal(h.spawns[0]!.stopped, true)
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.status, 'dormant')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  assert.equal(saved.profiles[0]!.tabs[0]!.renamePending, true)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('Desktop update asks once, cancels without stopping, and rechecks activity before sleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const first = await savedUpdateTab(h, directory)
  await savedUpdateTab(h, directory, profile.id)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const cancelled = h.answerMessageBoxes(0, async () => {
    await assert.rejects(install(), /already in progress/)
    await assert.rejects(h.createMain())
  })
  await install()
  assert.equal(cancelled.length, 1)
  assert.equal(h.updateBusy(), false)
  h.updateSession(first.id, 'idle')
  h.answerMessageBoxes(1, () => h.updateSession(first.id, 'busy'))
  await assert.rejects(install(), /activity changed/)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  assert.equal(installed, false)
  const asked = h.answerMessageBoxes(1)
  await install()
  assert.equal(asked.length, 1)
  assert.ok(h.spawns.every(spawn => spawn.stopped))
  assert.equal(installed, true)
}))

test('Desktop update aborts on blocked persistence, tool refusal or unconfirmed process exit', async () => {
  for (const mode of ['blocked', 'write', 'refuse', 'stuck'] as const) await fixture(async (h, directory) => {
    configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    h.updateSession(tab.id, mode)
    h.answerMessageBoxes(1)
    h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
    await assert.rejects(h.requestSettings('desktop-settings:install-update'), /cannot be saved|tool prevented|has not exited|ENOSPC/)
    assert.equal(h.updateBusy(), false)
    assert.equal(h.spawns[0]!.stopped, false)
  })
})

test('Desktop update stops at a failed unload and leaves earlier tabs asleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  await savedUpdateTab(h, directory)
  const second = await savedUpdateTab(h, directory, profile.id)
  h.updateSession(second.id, 'fail')
  h.answerMessageBoxes(1)
  h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /stop failed.*Sleeping tabs/)
  assert.equal(h.updateBusy(), false)
  assert.deepEqual(h.spawns.map(spawn => spawn.stopped), [true, false])
}))

test('Desktop update rechecks the saved conversation just before a silent stop', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  await h.flushConfig()
  h.holdDesktopConfigWrite(() => true, () => rm(join(directory, 'session-state', tab.lastSessionId!, 'events.jsonl')))
  const asked = h.answerMessageBoxes(1)
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /saved conversation changed/)
  assert.equal(asked.length, 0)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(h.updateBusy(), false)
}))

test('Desktop update offers one cancellation-safe sleep for a new unsaved Copilot tab', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = (await h.createMain()).tabs[0]!
  assert.ok(tab.lastSessionId)
  h.updateSession(tab.id, 'idle')
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const cancel = h.answerMessageBoxes(0)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(cancel.length, 1)
  assert.equal(cancel[0]!.defaultId, 0)
  assert.equal(cancel[0]!.cancelId, 0)
  assert.match(cancel[0]!.detail, /start fresh/)
  assert.equal(h.updateBusy(), false)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(installed, false)
  const accept = h.answerMessageBoxes(1)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(accept.length, 1)
  assert.equal(installed, true)
  assert.equal(h.spawns[0]!.stopped, true)
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  h.updateError()
  const resumed = await h.request('desktop:restart-tab', tab.id)
  assert.equal(resumed.tabs[0]!.status, 'running')
  assert.ok(h.spawns.at(-1)!.args.includes(`--session-id=${tab.lastSessionId}`))
  assert.ok(!h.spawns.at(-1)!.args.some(arg => arg.startsWith('--resume=')))
}))

test('Desktop update asks about retained bindings, pickers and approvals even with an idle activity signal', async () => {
  for (const mode of ['retained', 'picker', 'approval'] as const) await fixture(async (h, directory) => {
    configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    h.updateSession(tab.id, 'idle')
    h.updateSession(tab.id, mode)
    const asked = h.answerMessageBoxes(1)
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    await h.requestSettings('desktop-settings:install-update')
    assert.equal(asked.length, 1, mode)
    assert.equal(installed, true)
    assert.equal(h.spawns[0]!.stopped, true)
    assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  })
})

test('Desktop update waits for pending bindings, changed conversations and reviewers', async () => {
  for (const mode of ['pending', 'switch', 'reviewer'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    if (mode === 'pending') h.updateSession(tab.id, 'pending')
    if (mode === 'reviewer') await h.addBackgroundReviewer(profile.id, null)
    h.answerMessageBoxes(1, () => h.updateSessionId(tab.id, SOURCE))
    h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
    await assert.rejects(h.requestSettings('desktop-settings:install-update'),
      mode === 'pending' ? /switching conversations/ : mode === 'switch' ? /conversation changed/ : /reviewer sessions/)
    assert.equal(h.updateBusy(), false)
    assert.ok(h.spawns.every(spawn => !spawn.stopped))
  })
})

test('Desktop update sleeps mixed CLIs and side chats in multiple workspaces, including many fresh tabs', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const second = createWorkspaceProfile(join(directory, 'second'))
  await mkdir(second.path)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  h.mockOtherCliSideChat()
  const parent = await savedUpdateTab(h, directory)
  await h.createSide(profile, parent.id)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    await h.request('desktop:create-tab', 'new', second.id, undefined, { cli })
  }
  for (let i = 0; i < 8; i++) await h.request('desktop:create-tab', 'new', profile.id)
  const before = (await h.request('desktop:get-state')).tabs
  assert.equal(before.length, 13)
  const asked = h.answerMessageBoxes(1)
  let installed = false
  h.configureUpdate(async () => {}, () => {
    assert.ok(h.spawns.every(spawn => spawn.stopped))
    installed = true
  })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.detail, /unsent input/)
  assert.equal(installed, true)
  assert.ok((await h.request('desktop:get-state')).tabs.every(tab => tab.status === 'dormant'))
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles.map(p => p.tabs.length), [10, 3])
  for (const tab of before) {
    const entry = saved.profiles.find(p => p.id === tab.workspaceProfileId)!.tabs.find(t => t.browserProfileId === tab.browserProfileId)!
    assert.equal(entry.cli, tab.cli)
    assert.equal(entry.lastSessionId, tab.lastSessionId)
    assert.equal(entry.sideChat, tab.sideChat)
  }
  assert.equal(saved.profiles[0]!.tabs.find(tab => tab.sideChat)?.sideParentSessionId, parent.lastSessionId)
}))

test('Desktop update persists first conversation IDs found in the warning or during stop', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  const codex = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).tabs[0]!
  const agy = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'antigravity' })).tabs[1]!
  assert.equal(codex.lastSessionId, null)
  assert.equal(agy.lastSessionId, null)
  h.updateSessionId(agy.id, FORK, true)
  const asked = h.answerMessageBoxes(1, () => h.updateSessionId(codex.id, SOURCE))
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.equal(installed, true)
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
}))

test('Desktop update keeps IDs assigned to overlapping tabs during consent and skips ambiguous stop-time discovery', async () => {
  for (const cli of ['codex', 'antigravity'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    const create = () => h.request('desktop:create-tab', 'new', profile.id, undefined, { cli })
    await create()
    const [first, second] = (await create()).tabs
    assert.ok(first && second)
    h.updateSessionId(second.id, FORK, true)
    const asked = h.answerMessageBoxes(1, () => h.updateSessionId(first.id, SOURCE))
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    await h.requestSettings('desktop-settings:install-update')
    assert.equal(asked.length, 1)
    assert.equal(installed, true)
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, null])
    assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.lastSessionId), [SOURCE, null])
  })
})

test('Desktop update never pairs an overlapping fresh CLI with another tab’s late discovery or saved entry', async () => {
  for (const omit of [false, true]) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    const create = () => h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })
    await create()
    const [first, second] = (await create()).tabs
    assert.ok(first && second)
    if (omit) h.updateSession(second.id, 'omit')
    else h.updateSessionId(first.id, SOURCE, true)
    h.answerMessageBoxes(1)
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    const installation = h.requestSettings('desktop-settings:install-update')
    if (omit) {
      await assert.rejects(installation, /Could not save sleeping sessions/)
      assert.ok(h.spawns.every(spawn => !spawn.stopped))
      assert.equal(installed, false)
    } else {
      await installation
      const saved = await readDesktopConfig(join(directory, 'desktop.json'))
      assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [null, null])
      assert.equal(installed, true)
    }
  })
})

test('Desktop update keeps restricted Codex side chats paired with unbound parents through cold restore', async () => {
  let tabs: RestoredTab[] = []
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const { folders } = h.mockOtherCliSideChat()
    const parent = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).tabs[0]!
    assert.equal(parent.lastSessionId, null)
    folders.set(`codex:${SOURCE}`, directory)
    const state = await h.request('desktop:fork-side-chat', parent.id, SOURCE, 'Side')
    const side = state.tabs.find(tab => tab.sideChat)!
    folders.set(`codex:${side.lastSessionId}`, directory)
    h.answerMessageBoxes(1)
    h.configureUpdate(async () => {}, () => {})
    await h.requestSettings('desktop-settings:install-update')
    tabs = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs
    assert.equal(tabs[1]!.sideParentBrowserProfileId, parent.browserProfileId)
    assert.equal(tabs[1]!.lastSessionId, side.lastSessionId)
    assert.equal(tabs[1]!.withholdAutoStart, undefined)
  })
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    profile.tabs = tabs.reverse()
    await h.restore()
    const state = await h.request('desktop:get-state')
    const parent = state.tabs.find(tab => !tab.sideChat)!
    const side = state.tabs.find(tab => tab.sideChat)!
    assert.equal(side.sideParentTabId, parent.id)
    assert.match(side.permissionWarning ?? '', /Read-only sandbox/)
    assert.ok(h.spawns.some(spawn => spawn.args.includes('read-only') && spawn.args.includes(side.lastSessionId!)))
  })
})

test('Desktop update keeps side chats with missing sources or IDs dormant and restricted', async () => {
  for (const cli of ['claude', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const { folders } = h.mockOtherCliSideChat()
    const main = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli })).tabs[0]!
    const source = main.lastSessionId ?? SOURCE
    folders.set(`${cli}:${source}`, directory)
    const side = (await h.request('desktop:fork-side-chat', main.id, source, 'Side')).tabs.find(tab => tab.sideChat)!
    if (cli === 'codex') h.updateSessionId(side.id, null)
    else folders.delete(`claude:${source}`)
    const asked = h.answerMessageBoxes(1)
    h.configureUpdate(async () => {}, () => {})
    await h.requestSettings('desktop-settings:install-update')
    assert.match(asked[0]!.detail, /fork them again/)
    const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs.find(tab => tab.sideChat)!
    assert.equal(saved.withholdAutoStart, true)
    assert.equal(saved.lastSessionId, cli === 'claude' ? side.lastSessionId : null)
    if (cli === 'claude') assert.equal(saved.sideForkSourceId, source)
    assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.sideChat)!.status, 'dormant')
  })
})

test('Desktop update with only a remote tab offers to disconnect and verifies that the local client exits', async () => fixture(async (h, directory) => {
  const { capabilities } = configure(h, directory)
  capabilities.remoteSessions = true
  const tab = (await h.request('desktop:connect-remote-session', 'remote-session-1')).tabs[0]!
  await assert.rejects(h.request('desktop:unload-tab', tab.id), /remote session cannot be unloaded/i)
  h.updateSession(tab.id, 'stuck')
  const asked = h.answerMessageBoxes(1)
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /has not exited/)
  assert.deepEqual(asked[0]!.buttons, ['Cancel', 'Disconnect and update'])
  assert.doesNotMatch(asked[0]!.detail, /start fresh/)
  assert.equal(h.updateBusy(), false)
}))

test('Desktop update disconnects remote clients last, with consent, and never saves them as local sessions', async () => {
  for (const failure of ['none', 'local', 'installer'] as const) await fixture(async (h, directory) => {
    const { capabilities } = configure(h, directory)
    capabilities.remoteSessions = true
    const remote = (await h.request('desktop:connect-remote-session', 'remote-session-1')).tabs[0]!
    const local = await savedUpdateTab(h, directory)
    h.configureUpdate(async () => { if (failure === 'installer') throw new Error('flush failed') },
      () => assert.equal(failure, 'none'))
    const cancelled = h.answerMessageBoxes(0)
    await h.requestSettings('desktop-settings:install-update')
    assert.match(cancelled[0]!.detail, /Remote tabs will disconnect and will not reopen/)
    assert.ok(h.spawns.every(spawn => !spawn.stopped))
    if (failure === 'local') h.updateSession(local.id, 'fail')
    const accepted = h.answerMessageBoxes(1)
    const install = h.requestSettings('desktop-settings:install-update')
    if (failure === 'local') {
      await assert.rejects(install, /stop failed/)
      assert.equal(h.spawns[0]!.stopped, false)
      return
    }
    if (failure === 'installer') await assert.rejects(install, /flush failed.*Sleeping tabs:.*Disconnected tabs: Remote/)
    else await install
    assert.equal(accepted.length, 1)
    assert.ok(h.spawns.every(spawn => spawn.stopped))
    const state = await h.request('desktop:get-state')
    assert.equal(state.tabs.find(tab => tab.id === remote.id)?.status, 'completed')
    assert.equal(state.tabs.find(tab => tab.id === local.id)?.status, 'dormant')
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [local.lastSessionId])
  })
})

test('an update refuses to interrupt a guest meeting', async () => {
  await fixture(async (harness, directory) => {
    const guest = harness.guestMeetingForTest()
    const host = guest.startHost('Guest', directory, false, 'Update test', 'Review')
    harness.configureUpdate(async () => {}, () => assert.fail('must not install'), 'test.deb')
    await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /Finish meetings/)
    assert.equal(harness.updateBusy(), false)
    assert.deepEqual(harness.shellCalls, [])
    guest.endHost(host.seatId)
  })
})

test('a close prompt appearing during verification discards only the unopened deb and allows retry', async () => fixture(async (harness, directory) => {
  const folder = await mkdtemp(join(directory, 'Copilot-CLI-Desktop-'))
  const deb = join(folder, 'installer.deb')
  await writeFile(deb, 'fixture')
  await writeFile(join(folder, 'keep'), 'unrelated')
  harness.configureUpdate(async () => {}, () => assert.fail('must not install'), deb, '', () => harness.configureClosePrompt())
  await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /close prompts/)
  assert.deepEqual(harness.shellCalls, [])
  assert.deepEqual(await readdir(folder), ['keep'])
  assert.equal(harness.updateBusy(), false)
}))

test('deb handler errors allow retry, launch requests normal quit without the installer timeout', async t => fixture(async harness => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const install = () => assert.fail('never call quitAndInstall for deb')
  const calls = harness.quitCalls()
  harness.configureUpdate(async () => {}, install, 'test.deb', 'No handler')
  await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /No handler/)
  assert.equal(harness.updateBusy(), false)
  assert.equal(harness.quitCalls(), calls)
  harness.configureUpdate(async () => {}, install, 'test.deb')
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(harness.quitCalls(), calls + 1)
  assert.deepEqual(harness.shellCalls.at(-1), { action: 'installer', target: 'test.deb' })
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), true)
}))

test('a quit leaves the sessions it stopped as they stood', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  const tabId = (await harness.createMain()).activeTabId!
  assert.equal(harness.beginQuit(), true)
  await harness.waitForQuit()
  assert.equal(harness.spawns.at(-1)!.stopped, true)
  // Nothing settles them: a meeting they are in is saved as it stands, and goes on after the next start.
  assert.notEqual((await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === tabId)!.status, 'dormant')
}))

test('a stuck pre-install flush returns an error without launching an unprotected installer', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let installed = false
  harness.configureUpdate(() => new Promise(() => {}), () => { installed = true })
  const installing = assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /deadline/)
  await new Promise<void>((resolve) => setImmediate(resolve))
  t.mock.timers.tick(30_001)
  await installing
  assert.equal(installed, false)
  assert.equal(harness.updateBusy(), false)
}))

test('check and download requests cannot interfere with update preparation', async () => fixture(async (harness) => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  harness.configureUpdate(() => pending, () => {})
  const installing = harness.requestSettings('desktop-settings:install-update')
  await assert.rejects(async () => harness.requestSettings('desktop-settings:check-for-updates'), /already in progress/)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:download-update'), /already in progress/)
  finish(); await installing
}))

test('an updater quit dismisses the close prompt and cannot be mistaken for a failed install', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  harness.configureUpdate(async () => {}, () => {})
  await harness.requestSettings('desktop-settings:install-update')
  harness.configureClosePrompt()
  assert.equal(harness.beginQuit(), true)
  assert.equal(harness.closePromptDismissed(), true)
  assert.equal(harness.updateBusy(), true)
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), true)
  await harness.waitForQuit()
  assert.equal(harness.beginQuit(), false)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /already in progress/)
}))

test('usage failures neither block CLI maintenance nor misreport a successful CLI update', async () => fixture(async (harness) => {
  harness.configureMaintenance()
  await harness.maintain('install')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
  await harness.maintain('update')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
  assert.deepEqual(harness.maintenanceCalls, ['install', 'retry-resolution', 'update', 'retry-resolution'])
}))

test('installing or updating the CLI and starting a Copilot session keep each other out', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.configureMaintenance()
  let finish!: () => void
  harness.holdMaintenance(new Promise<void>((resolve) => { finish = resolve }))
  // No session is running, so the update is admitted. A session started while it runs would launch the program that is
  // being replaced.
  const updating = harness.maintain('update')
  for (let turn = 0; turn < 20 && !harness.maintenanceCalls.includes('update'); turn++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(harness.maintenanceCalls.includes('update'), 'the update command is running')
  assert.equal(harness.maintenanceStatus(), 'running')
  await assert.rejects(harness.createMain(), /Copilot CLI is being installed or updated/)
  assert.equal(harness.spawns.length, 0)
  finish()
  await updating
  assert.equal(harness.maintenanceStatus(), 'succeeded')

  // The other way round: a session that is still being prepared is not in the list of running tabs yet.
  let prepared!: () => void
  harness.blockSpawnPlan(new Promise<void>((resolve) => { prepared = resolve }))
  const starting = harness.createMain()
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(harness.maintain('update'), /A session is starting or stopping/)
  prepared()
  const opened = await starting
  assert.equal(harness.spawns.length, 1)
  await assert.rejects(harness.maintain('update'), /Close all running Copilot sessions/)
  await harness.request('desktop:close-tab', opened.activeTabId)
  await harness.maintain('update')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
}))

test('session and background Codex resolution share the startup update gate', async () => {
  for (const succeeds of [true, false]) await fixture(async (harness) => {
    let finish!: (state: CodexUpdateState) => void
    let fail!: (error: Error) => void
    const work = new Promise<CodexUpdateState>((resolve, reject) => { finish = resolve; fail = reject })
    const update = harness.startTestCodexUpdate(work)
    const background = harness.codexBackgroundResolution()
    const launch = harness.codexLaunchResolution()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(update.calls, 1)
    assert.equal(update.probes, 0, 'no Codex consumer probes an installation while the update is in progress')
    if (succeeds) {
      update.version = '0.172.0'
      finish({ status: 'updated', message: 'Fixture update succeeded' })
    } else {
      fail(new Error('Fixture update failed'))
    }
    assert.deepEqual((await Promise.all([background, launch])).map((result) => result.version), [update.version, update.version])
    assert.equal(update.calls, 1)
  })
})

test('quit cancels a Codex update check and waits for an active npm installation', async () => {
  for (const installing of [false, true]) await fixture(async (harness) => {
    let finish!: (state: CodexUpdateState) => void
    const update = harness.startTestCodexUpdate(new Promise((resolve) => { finish = resolve }), installing)
    const previousQuitCalls = harness.quitCalls()
    assert.equal(harness.beginQuit(), installing)
    assert.equal(update.signal.aborted, !installing)
    if (installing) assert.equal(harness.beginQuit(), true, 'repeated quit stays deferred')
    assert.equal(harness.quitCalls(), previousQuitCalls)
    finish({ status: 'current', message: 'Fixture finished' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.quitCalls(), previousQuitCalls + Number(installing))
  })
})

test('a session cannot slip in between the checks of a CLI update and the update itself', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.configureMaintenance()
  // The update is admitted, then waits for usage to be written before it runs the command.
  let flushed!: () => void
  harness.holdUsageFlush(new Promise<void>((resolve) => { flushed = resolve }))
  const updating = harness.maintain('update')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(harness.maintenanceCalls.includes('update'), false, 'the command has not started yet')
  await assert.rejects(harness.createMain(), /Copilot CLI is being installed or updated/)
  assert.equal(harness.spawns.length, 0)
  flushed()
  await updating
  assert.equal(harness.maintenanceStatus(), 'succeeded')
}))

test('a settings save that fails at startup is logged and does not stop the app from starting', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  const logged = await harness.startupSaveWithFailingDisk()
  assert.equal(logged.length, 1)
  assert.match(logged[0]!, /Could not save the settings at startup.*ENOSPC/)
}))

test('adding and reselecting workspaces does not create sessions', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  harness.chooseFolder(profile.path)
  const legacy = await harness.request('desktop:select-workspace')
  assert.equal(legacy.activeProfileId, profile.id)
  assert.equal(legacy.activeTabId, null)
  assert.equal(harness.spawns.length, 0, 'reselecting an empty legacy profile does not create a tab')

  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  const project = await harness.request('desktop:select-workspace')
  const projectId = project.activeProfileId!
  assert.notEqual(projectId, profile.id)
  assert.equal(project.profiles.find((candidate) => candidate.id === projectId)?.path, folder)
  assert.equal(project.activeTabId, null)
  assert.deepEqual(project.tabs.map((tab) => tab.id), [first, second])
  assert.equal(harness.spawns.length, 2)

  const afterBackgroundClose = await harness.request('desktop:close-tab', first)
  assert.equal(afterBackgroundClose.activeProfileId, projectId)
  assert.equal(afterBackgroundClose.activeTabId, null)
  assert.equal(afterBackgroundClose.tabs[0]?.status, 'running')

  const general = await harness.request('desktop:create-general-workspace', 'Notes')
  const generalId = general.activeProfileId!
  assert.ok(general.profiles.find((candidate) => candidate.id === generalId)?.general)
  assert.equal(general.activeTabId, null)
  assert.deepEqual(general.tabs.map((tab) => tab.id), [second])
  assert.equal(harness.spawns.length, 2)

  harness.chooseFolder(profile.path)
  const reselected = await harness.request('desktop:select-workspace')
  assert.equal(reselected.activeTabId, second)
  assert.equal(reselected.activeProfileId, profile.id)
  const switched = await harness.request('desktop:activate-profile', projectId)
  assert.equal(switched.activeTabId, null)
  assert.equal(harness.spawns.length, 2)

  const opened = await harness.request('desktop:create-tab', 'new', projectId)
  assert.equal(opened.tabs.find((tab) => tab.id === opened.activeTabId)?.workspaceProfileId, projectId)
  assert.equal(harness.spawns.length, 3)
  await harness.request('desktop:close-tab', opened.activeTabId)
  for (const id of [projectId, generalId]) {
    const state = await harness.request('desktop:activate-profile', id)
    assert.equal(state.activeProfileId, id)
    assert.equal(state.activeTabId, null)
    assert.equal(harness.spawns.length, 3)
  }

  harness.chooseFolder(profile.path)
  await harness.request('desktop:select-workspace')
  const scratch = await harness.request('desktop:create-general-workspace', 'Scratch')
  const removed = await harness.request('desktop:remove-profile', scratch.activeProfileId)
  assert.equal(removed.activeProfileId, profile.id)
  assert.equal(removed.activeTabId, second, 'removing the empty workspace reveals the existing session')
  assert.equal(harness.spawns.length, 3)
}))

test('startup and CLI resolution recovery keep a newly added empty workspace selected', async () => {
  for (const unresolved of [false, true]) await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    harness.createTestWindow()
    profile.tabs = [{ title: 'Saved elsewhere', lastSessionId: SOURCE }]
    const folder = join(directory, 'project'); await mkdir(folder)
    harness.chooseFolder(folder)
    const added = await harness.request('desktop:select-workspace')
    const projectId = added.activeProfileId!
    await harness.flushConfig()

    const reloadedConfig = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.equal(reloadedConfig.activeProfileId, projectId)
    harness.configure(reloadedConfig, capabilities)
    if (unresolved) {
      harness.setUnresolvedCopilot()
      await harness.restoreSaved()
      assert.deepEqual((await harness.request('desktop:get-state')).tabs, [])
      await harness.request('desktop:retry-resolution')
    } else {
      await harness.restoreSaved()
    }
    const restored = await harness.request('desktop:get-state')
    assert.equal(restored.activeProfileId, projectId)
    assert.equal(restored.activeTabId, null)
    assert.deepEqual(restored.tabs.map((tab) => [tab.workspaceProfileId, tab.lastSessionId, tab.status]), [
      [profile.id, SOURCE, 'dormant'],
    ])
    assert.equal(harness.spawns.length, 0)

    const selected = await harness.request('desktop:activate-profile', profile.id)
    assert.equal(selected.activeTabId, restored.tabs[0]!.id)
    assert.equal(harness.spawns.length, 0, 'the saved session still waits for Resume')
  })
})

test('finishing startup restoration keeps a workspace added during the restore selected', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  profile.tabs = [{ title: 'Saved for startup', lastSessionId: SOURCE }]
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  let signalSpawn!: () => void
  const spawning = new Promise<void>((resolve) => { signalSpawn = resolve })
  let releaseSpawn!: () => void
  const blocked = new Promise<void>((resolve) => { releaseSpawn = resolve })
  harness.setNextSpawn(async () => {
    signalSpawn()
    await blocked
  })
  const restoring = harness.restoreSaved()
  await spawning
  let added: DesktopState
  try {
    added = await harness.request('desktop:select-workspace')
  } finally {
    releaseSpawn()
    await restoring
  }
  const state = await harness.request('desktop:get-state')
  assert.notEqual(added.activeProfileId, profile.id)
  assert.equal(state.activeProfileId, added.activeProfileId)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs.map((tab) => [tab.workspaceProfileId, tab.status]), [[profile.id, 'running']])
  await harness.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).activeProfileId, added.activeProfileId)
}))

test('startup drops a pending fresh session after the user adds another workspace', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  let releasePlan!: () => void
  harness.blockSpawnPlan(new Promise<void>((resolve) => { releasePlan = resolve }))
  const restoring = harness.restoreSaved()
  let added: DesktopState
  try {
    added = await harness.request('desktop:select-workspace')
  } finally {
    releasePlan()
    await restoring
  }
  const state = await harness.request('desktop:get-state')
  assert.notEqual(added.activeProfileId, profile.id)
  assert.equal(state.activeProfileId, added.activeProfileId)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs, [])
  assert.equal(harness.spawns.length, 0)
  await harness.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).activeProfileId, added.activeProfileId)
}))

test('an empty workspace keeps the last focused tab of another workspace across restart', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.createTestWindow()
  await harness.request('desktop:create-tab', 'new', profile.id, 'First session')
  await harness.request('desktop:create-tab', 'new', profile.id, 'Last focused session')
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  const added = await harness.request('desktop:select-workspace')

  await harness.resetRuntimeForColdStartForTest()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find((candidate) => candidate.id === profile.id)?.tabs.find(tab => tab.active)?.title, 'Last focused session')
  harness.configure(saved, capabilities)
  await harness.restoreSaved()
  const restored = await harness.request('desktop:get-state')
  assert.equal(restored.activeProfileId, added.activeProfileId)
  assert.equal(restored.activeTabId, null)
  assert.deepEqual(restored.tabs.map(tab => tab.status), ['dormant', 'dormant'])

  const switched = await harness.request('desktop:activate-profile', profile.id)
  assert.equal(switched.tabs.find(tab => tab.id === switched.activeTabId)?.title, 'Last focused session')
  assert.equal(harness.spawns.length, 2)
}))

test('selecting a workspace during startup shows its saved tab when startup lists it first', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Resuming elsewhere', lastSessionId: SOURCE }]
  const folder = join(directory, 'project'); await mkdir(folder)
  const second = createWorkspaceProfile(folder)
  second.manualSessionStart = true
  second.tabs = [
    { title: 'First saved tab', lastSessionId: FORK },
    { title: 'Last focused tab', lastSessionId: null, active: true },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()

  let signalSpawn!: () => void
  const spawning = new Promise<void>((resolve) => { signalSpawn = resolve })
  let releaseSpawn!: () => void
  const blocked = new Promise<void>((resolve) => { releaseSpawn = resolve })
  harness.setNextSpawn(async () => {
    signalSpawn()
    await blocked
  })
  const restoring = harness.restoreSaved()
  await spawning

  let finishSave!: () => void
  harness.holdConfigWrite(new Promise<void>((resolve) => { finishSave = resolve }))
  const selecting = harness.request('desktop:activate-profile', second.id)
  try {
    releaseSpawn()
    await restoring
  } finally {
    finishSave()
  }
  const state = await selecting
  assert.equal(state.activeProfileId, second.id)
  const selected = state.tabs.find(tab => tab.id === state.activeTabId)
  assert.equal(selected?.title, 'Last focused tab')
  assert.equal(selected?.status, 'dormant')
  assert.equal(harness.spawns.length, 1)
}))

test('at the workspace limit a workspace with saved sessions or open tools is never dropped; an idle one is, with its cleanup', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.createTestWindow()
  const others: WorkspaceProfile[] = []
  for (let index = 1; index < 20; index++) {
    const path = join(directory, `workspace-${index}`); await mkdir(path)
    const other = createWorkspaceProfile(path)
    other.tabs = [{ title: `Saved ${index}`, lastSessionId: SOURCE }]
    others.push(other)
  }
  profile.tabs = [{ title: 'Saved', lastSessionId: FORK }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, ...others], activeProfileId: profile.id }, capabilities)
  const removals = harness.watchProjectRemovals()
  const added = join(directory, 'one-more'); await mkdir(added)
  harness.chooseFolder(added)

  // Every workspace has a session saved to open again. Adding one more used to drop the last of them, silently.
  const asked = harness.answerMessageBoxes(0)
  let state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.message, /All 20 workspaces are in use/)
  assert.equal(state.profiles.length, 20)
  assert.ok(state.profiles.every((candidate) => candidate.path !== added))
  assert.deepEqual(removals, [])

  // Tools open in a workspace with no sessions keep it too.
  const last = others.at(-1)!
  last.tabs = []
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, ...others], activeProfileId: profile.id }, capabilities)
  await harness.request<unknown>('desktop:tools-action', last.id, { type: 'add', kind: 'browser' })
  state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 2)
  assert.ok(state.profiles.some((candidate) => candidate.id === last.id))

  // With nothing in it, it makes room, and is cleaned up like a workspace removed by hand.
  const tools = await harness.request<any>('desktop:tools-state')
  const open = tools.projects.find((project: any) => project.profileId === last.id)?.tabs ?? []
  assert.ok(open.length > 0)
  for (const tab of open) await harness.request('desktop:tools-action', last.id, { type: 'close', id: tab.id })
  state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 2, 'no refusal this time')
  assert.equal(state.profiles.length, 20)
  assert.ok(state.profiles.some((candidate) => candidate.path === added))
  assert.ok(state.profiles.every((candidate) => candidate.id !== last.id))
  assert.deepEqual(removals, [last.id])
}))

test('saving a captured browser log copies the browser state once, however long the log is', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory); harness.createTestWindow()
  const tools = await harness.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  const tab = tools.projects[0].tabs[0].resource
  const browser = await harness.request<any>('desktop:browser-open', tab)
  for (let index = 0; index < 300; index++) browser.console.push({ pageId: 12, message: `line ${index}` })
  harness.configureBrowserExportDialog({ canceled: false, filePath: join(directory, 'log.json') })
  const copies = harness.countBrowserSnapshots(tab)
  await harness.request('desktop:browser-export', tab, 'console')
  // One to check that this tab is the one shown, one for the log. It was one more for every entry in the log.
  assert.equal(copies.count, 2)
  assert.equal(JSON.parse(await readFile(join(directory, 'log.json'), 'utf8')).length, 300)
}))

test('activity in several sessions is shown by one broadcast a second, not one for each session', async (t) => fixture(async (harness, directory) => {
  configure(harness, directory)
  const tabs: string[] = []
  for (let index = 0; index < 5; index++) tabs.push((await harness.createMain()).activeTabId!)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = harness.countBroadcasts()
  // Five sessions working at once, their tools starting a fifth of a second apart, for three seconds.
  for (let tick = 0; tick < 15; tick++) {
    harness.activityChanged(tabs[tick % 5]!)
    t.mock.timers.tick(200)
  }
  t.mock.timers.tick(1_000)
  // Three seconds of activity and the second after it: one broadcast a second. It was one a second for each session.
  assert.ok(sent.count >= 3 && sent.count <= 4, `${sent.count} broadcasts`)
  // Nothing more is sent once the sessions are quiet.
  const quiet = sent.count
  t.mock.timers.tick(5_000)
  assert.equal(sent.count, quiet)
  // Closing a tab takes nothing away from the others: there is no timer of its own to clear, and their next change is
  // still shown, once.
  t.mock.timers.reset()
  await harness.request('desktop:close-tab', tabs[0]!)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const after = harness.countBroadcasts()
  harness.activityChanged(tabs[1]!)
  harness.activityChanged(tabs[2]!)
  t.mock.timers.tick(1_000)
  assert.equal(after.count, 1)
  t.mock.timers.reset()
}))

test('overall quit deadline releases repeated exit requests despite a stuck config write', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finish!: () => void
  harness.configureUsageStop(async () => {})
  harness.configureBlockedConfig(new Promise<void>((resolve) => { finish = resolve }))
  try {
    assert.equal(harness.beginQuit(), true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), true)
    t.mock.timers.tick(30_001)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), false)
  } finally { finish(); t.mock.timers.reset() }
}))

function configure(harness: Harness, directory: string) {
  const profile = createWorkspaceProfile(directory, 'default')
  const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
    supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] }
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  return { profile, capabilities }
}

function assertRestricted(args: string[]): void {
  assert.ok(args.includes('--available-tools=view,glob,grep,ask_user'))
  assert.ok(args.includes('--mode=interactive'))
  assert.ok(args.includes('--no-remote') && args.includes('--no-remote-export'))
  for (const forbidden of ['--allow-all', '--autopilot', 'autopilot', '--agent', '--worktree']) assert.ok(!args.includes(forbidden), `Unexpected launch arg: ${forbidden}`)
}

test('browser profile identity persists with restored tabs, CLI restarts, and legacy tabs', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Remembered', lastSessionId: SOURCE, browserProfileId: SOURCE },
    { title: 'Duplicate', lastSessionId: FORK, browserProfileId: SOURCE },
    { title: 'Legacy', lastSessionId: null },
  ]
  await harness.restore()
  const opened = await harness.request('desktop:get-state')
  assert.equal(opened.tabs[0]!.browserProfileId, SOURCE)
  assert.equal(new Set(opened.tabs.map(tab => tab.browserProfileId)).size, 3)
  assert.ok(opened.tabs.every(tab => typeof tab.browserProfileId === 'string'))
  harness.createTestWindow()
  await harness.request('desktop:restart-tab', opened.tabs[0]!.id)
  assert.equal(harness.browserConfigs.length, 0, 'restoring or restarting CLI tabs does not open browsers')
  const restarted = await harness.request('desktop:restart-tab', opened.tabs[0]!.id)
  assert.deepEqual(restarted.tabs.map(tab => tab.browserProfileId), opened.tabs.map(tab => tab.browserProfileId))
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.browserProfileId), opened.tabs.map(tab => tab.browserProfileId))
}))

test('WSL terminal helper scopes saved panes to one session and distribution and cannot reconnect them', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const request = h.savedWslTerminals(profile.id)
  assert.deepEqual(await request('first', { action: 'list' }), [])
  for (const id of ['shared', 'other', 'different']) {
    for (const action of ['read', 'write', 'interrupt']) {
      await assert.rejects(request('first', action === 'write' ? { action, id, text: 'ls -A\r' } : { action, id }), /does not belong/)
    }
  }
  const list = await request('second', { action: 'list' })
  assert.ok(Array.isArray(list))
  assert.deepEqual(list.map(t => [t.id, t.status]), [['other', 'disconnected']])
  assert.deepEqual(await request('second', { action: 'read', id: 'other' }),
    { id: 'other', status: 'disconnected', generation: '', cursor: 0, start: 0, output: '' })
  await assert.rejects(request('second', { action: 'write', id: 'other', text: 'ls -A\r' }), /not connected/)
  await assert.rejects(request('second', { action: 'restart', id: 'other' }), /permits only/)
}))

function configureWsl(h: Harness): WorkspaceProfile {
  const profile = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  return profile
}
const wslTerminal = (action: string, id?: string, text?: string) => ({ kind: 'terminal', request: { action, ...(id ? { id } : {}), ...(text === undefined ? {} : { text }) } })
const wslBrowser = (command: string, ...args: string[]) => ({ kind: 'browser', command, args })

for (const cli of SESSION_CLIS) test(`WSL ${cli} tools follow its own permissions, whichever raw request a process sends`, async () => fixture(async h => {
  const profile = configureWsl(h)
  const id = await h.createWslCli(profile.id, cli)
  const tab = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!
  assert.equal((await tab()).wslSessionTools, cli === 'copilot' ? 'restart' : 'restricted', 'the harness tab starts with a Copilot permission preset')
  for (const launch of [{ cli: cli === 'claude' ? 'codex' as const : 'claude' as const }, { root: '/home/u/repo.worktrees/other' }]) {
    assert.equal(h.wslTools(id, launch), null, 'a launch of another CLI or folder gets no tools')
  }
  const tools = h.wslTools(id)!
  assert.equal((await tab()).wslSessionTools, 'ready')
  assert.equal(tools.terminal, cli === 'copilot' || cli === 'codex')
  assert.match((await tools.ask(wslBrowser('tabs'))).message, /Open a Browser tab/)
  assert.deepEqual(JSON.parse((await tools.ask(wslBrowser('recordings'))).message).recordings, [])
  const listed = await tools.ask(wslTerminal('list'))
  if (cli === 'copilot') assert.deepEqual(JSON.parse(listed.message).map((t: { id: string }) => t.id), ['own', 'pane'])
  else {
    assert.deepEqual([listed.ok, listed.rejected], [false, true])
    assert.match(listed.message, cli === 'codex' ? /Allow terminal.*Ubuntu/ : /launched it with Allow all/)
    assert.equal((await tools.ask(wslTerminal('write', 'own', 'pwd\r'))).ok, false)
    assert.deepEqual(tools.writes, [])
  }
  // Notes on the Git diff stay with Copilot, also for a raw request and for what Desktop offers.
  const notes = await tools.ask({ kind: 'git-notes', request: { action: 'current' } })
  assert.equal(/available only to Copilot/.test(notes.message), cli !== 'copilot')
  assert.equal((await tab()).gitNotesReady, cli === 'copilot')
  await assert.doesNotReject(tools.ask(wslTerminal('close', 'own')))
  tools.close()
  assert.equal((await tab()).wslSessionTools, 'restart')
  assert.match((await tools.ask(wslBrowser('recordings'))).message, /original running WSL session/)
}))

for (const cli of ['codex', 'claude', 'antigravity'] as const) test(`WSL ${cli} launched with Allow all reaches only its own panes, and nothing after its process or conversation changed`, async () => fixture(async h => {
  const profile = configureWsl(h)
  const launch = async (sessionId?: string | null) => {
    const id = await h.createWslCli(profile.id, cli)
    return { id, tools: h.wslTools(id, { config: { approval: 'allow-all' }, ...(sessionId === undefined ? {} : { sessionId }) })! }
  }
  const { id, tools } = await launch(null)
  assert.equal(tools.terminal, true)
  assert.deepEqual(JSON.parse((await tools.ask(wslTerminal('list'))).message).map((t: { id: string }) => t.id), ['own', 'pane'])
  for (const target of ['shared', 'foreign', 'ssh', 'windows', 'rocky']) {
    assert.match((await tools.ask(wslTerminal('write', target, 'bad'))).message, /does not belong/)
  }
  for (const action of ['create', 'close', 'restart', 'broadcast', 'split']) assert.equal((await tools.ask(wslTerminal(action, 'own'))).ok, false)
  assert.equal((await tools.ask(wslTerminal('write', 'pane', 'pwd\r'))).ok, true)
  assert.deepEqual(tools.writes, ['pane:pwd\r'])
  // The first ID of a new conversation belongs to this process. Any other ends its access for good.
  h.updateSessionId(id, FORK)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, true)
  h.updateSessionId(id, SOURCE)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, false)
  h.updateSessionId(id, FORK)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, false, 'returning to the first conversation restores nothing')

  const second = await launch()
  second.tools.during = () => { second.tools.replaceProcess(); second.tools.during = undefined }
  const late = await second.tools.ask(wslTerminal('read', 'own'))
  assert.deepEqual([late.ok, late.rejected], [false, undefined])
  assert.doesNotMatch(late.message, /ready/, 'output read while the process was replaced stays in Desktop')
  assert.equal((await second.tools.ask(wslTerminal('write', 'own', 'bad'))).ok, false)
  assert.deepEqual(second.tools.writes, [])
}))

test('a WSL Codex terminal grant names its distribution and ends with revoke, disconnect or a replaced process', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const id = await h.createWslCli(profile.id, 'codex')
  const tools = h.wslTools(id, { sessionId: null })!
  const access = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!.terminalAccess
  const set = (enabled: boolean) => h.request('desktop:codex-terminal-access', id, enabled)
  const list = async () => (await tools.ask(wslTerminal('list'))).ok
  assert.equal(await access(), 'available')
  tools.codexTools(false)
  assert.equal((await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!.terminalShellOnly, true)
  h.answerMessageBoxes(0)
  await set(true)
  assert.equal(await list(), false)
  const asked = h.answerMessageBoxes(1) as { message: string; detail: string }[]
  await set(true)
  assert.match(asked[0]!.message, /WSL terminals in Ubuntu/)
  assert.match(asked[0]!.detail, /outside its sandbox.*\/clear, \/resume or \/permissions.*does not revoke/)
  assert.equal(await access(), 'granted')
  assert.equal(await list(), true)
  assert.match((await tools.ask(wslTerminal('write', 'shared', 'bad'))).message, /does not belong/)
  h.updateSessionId(id, FORK)
  assert.equal(await list(), true, 'finding the first conversation keeps the grant')
  tools.during = () => { tools.during = undefined; void set(false) }
  assert.equal((await tools.ask(wslTerminal('read', 'own'))).ok, false, 'a revoke during a read withholds its output')
  assert.equal(await list(), false)
  await set(true)
  assert.equal(await list(), true)
  h.updateSessionId(id, SOURCE)
  assert.equal(await list(), false)
  assert.equal(await access(), 'restart')
  await assert.rejects(set(true), /cannot be changed/)

  const other = await h.createWslCli(profile.id, 'codex')
  const replaced = h.wslTools(other)!
  h.answerMessageBoxes(1, () => { replaced.replaceProcess() })
  await assert.rejects(h.request('desktop:codex-terminal-access', other, true), /connection changed|Invalid terminal access target/)
  assert.equal((await replaced.ask(wslTerminal('list'))).ok, false)
}))

test('a WSL session reads only the recording added to its prompt, also with no page open, and not after a restart', async () => fixture(async h => {
  const profile = configureWsl(h)
  const recording = (id: string) => new RecordingLog(id, { labels: true, includeText: false }, Date.now(), 'Open a study')
  for (const cli of SESSION_CLIS) {
    const id = await h.createWslCli(profile.id, cli)
    const tools = h.wslTools(id)!
    tools.codexTools(cli === 'codex')
    const { prompt, share } = tools.record(recording('r100001'))
    const read = () => tools.ask(wslBrowser('recording', 'r100001'))
    assert.match((await read()).message, /Only recordings the user added/)
    assert.throws(share, /restarted before the recording was shared/, 'nothing is shared before its text went to this process')
    assert.match(prompt(), cli === 'codex' ? /session_browser_inspect with command recording and args \["r100001"\]/ : /COPILOT_DESKTOP_BROWSER_HELPER with recording r100001/)
    assert.equal((await read()).ok, false)
    share()
    assert.equal(JSON.parse((await read()).message).name, 'Open a study')
    assert.deepEqual(JSON.parse((await tools.ask(wslBrowser('recordings'))).message).recordings.map((r: { id: string }) => r.id), ['r100001'])
    const late = tools.record(recording('r100002'))
    late.prompt()
    tools.close()
    const next = h.wslTools(id)!
    assert.throws(late.share, /restarted before the recording was shared/)
    for (const id of ['r100001', 'r100002']) assert.equal((await next.ask(wslBrowser('recording', id))).ok, false, 'the next process did not get it')
    assert.deepEqual(JSON.parse((await next.ask(wslBrowser('recordings'))).message).recordings, [])
    next.close()
  }
}))

test('Windows Codex General terminal discovery and input follow the live grant across restarts', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [{ ...profile, general: true }], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  h.mockMeetingArgs(['-c', 'mcp_servers.copilot-meeting.url=http://localhost'])
  h.allowTerminalMcp(true)
  const id = (await h.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).activeTabId!
  const latest = () => h.spawns.at(-1)!
  const scriptArg = () => latest().args.find(arg => arg.includes('terminal-mcp.ps1'))
  const original = scriptArg()
  assert.ok(original)
  const path = latest().env.COPILOT_DESKTOP_TERMINAL_STATE!
  const { port, token } = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(!latest().args.join(' ').includes(token))
  assert.ok(!Object.values(latest().env).includes(token))
  const call = async (action: string, args: object = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/terminal/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_terminal', arguments: { action, ...args } } }),
    })
    assert.equal(response.status, 200)
    return (await response.json() as { result: { content: { text: string }[] } }).result.content[0]!.text
  }
  assert.match(await call('list'), /Allow terminal.*WSL/)
  h.answerMessageBoxes(1)
  await h.request('desktop:codex-terminal-access', id, true)
  assert.equal(await call('list'), '[]')
  const writes = h.mockSessionTerminals(profile.id, id)
  assert.deepEqual(JSON.parse(await call('list')).map((tab: { id: string }) => tab.id), ['own', 'pane'])
  assert.match(await call('read', { id: 'pane' }), /ready/)
  for (const target of ['rocky', 'foreign', 'shared', 'remote']) assert.match(await call('write', { id: target, text: 'bad' }), /does not belong/)
  await call('write', { id: 'pane', text: 'ls -A' })
  await h.request('desktop:codex-terminal-access', id, false)
  assert.match(await call('write', { id: 'pane', text: '\r' }), /Allow terminal/)
  assert.deepEqual(writes, ['pane:ls -A'])
  h.answerMessageBoxes(1)
  await h.request('desktop:codex-terminal-access', id, true)
  const restarted = await h.request<DesktopState>('desktop:restart-tab', id)
  assert.ok(scriptArg() && scriptArg() !== original)
  assert.ok(latest().args.includes('mcp_servers.copilot-meeting.url=http://localhost'))
  assert.equal(restarted.tabs.find(tab => tab.id === id)?.terminalAccess, 'available')
  await assert.rejects(access(path))
  h.allowTerminalMcp(false)
  const fallback = await h.request<DesktopState>('desktop:restart-tab', id)
  assert.equal(scriptArg(), undefined)
  assert.equal(fallback.tabs.find(tab => tab.id === id)?.terminalShellOnly, true)
  await access(latest().env.COPILOT_DESKTOP_TERMINAL_HELPER!)
}))

test('Codex terminal grants apply only to the confirmed process and its own local terminals', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  const launch = async () => (await h.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).activeTabId!
  const endpoint = async () => {
    const { port, token } = JSON.parse(await readFile(h.spawns.at(-1)!.env.COPILOT_DESKTOP_TERMINAL_STATE!, 'utf8'))
    return (action = 'list', id = 'own') => fetch(`http://127.0.0.1:${port}/terminal`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, id, text: 'hello' }),
    })
  }
  await launch()
  const other = await endpoint()
  const id = await launch()
  const call = await endpoint()
  const writes = h.mockSessionTerminals(profile.id, id)
  const set = (enabled: boolean) => h.request('desktop:codex-terminal-access', id, enabled)
  const status = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)?.terminalAccess
  assert.equal(await status(), 'available')
  assert.match(await (await call()).text(), /Allow terminal/)
  h.answerMessageBoxes(0)
  await set(true)
  assert.equal((await call('write')).status, 409)
  h.answerMessageBoxes(1)
  await set(true)
  assert.equal(await status(), 'granted')
  assert.equal((await other()).status, 409)
  assert.deepEqual((await (await call()).json() as { id: string }[]).map(t => t.id), ['own', 'pane'])
  assert.equal((await (await call('read')).json() as { output: string }).output, 'ready')
  assert.equal((await call('write')).status, 200)
  for (const target of ['shared', 'foreign', 'remote', 'rocky']) assert.equal((await call('write', target)).status, 409)
  for (const action of ['create', 'close', 'restart', 'broadcast', 'split']) assert.equal((await call(action)).status, 409)
  await set(false)
  assert.equal((await call('write')).status, 409)
  assert.deepEqual(writes, ['own:hello'])
  await set(true)
  const restart = async () => { await h.request('desktop:restart-tab', id) }
  await restart()
  assert.equal((await (await endpoint())()).status, 409)
  h.answerMessageBoxes(0, restart)
  await set(true)
  assert.equal(await status(), 'available')
  h.answerMessageBoxes(1, restart)
  await assert.rejects(set(true), /Invalid terminal access target|connection changed/)
  assert.equal(await status(), 'available')
}))

test('local harnesses receive a process-owned browser helper and rotate it on restart', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  harness.mockOtherCliSideChat()
  const inherited = 'COPILOT_DESKTOP_CONTROL_STATE'
  const previous = process.env[inherited]
  process.env[inherited] = join(directory, 'unrelated-control.json')
  const call = async (path: string, route: string, method = 'GET') => {
    const { port, token } = JSON.parse(await readFile(path, 'utf8'))
    return fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
      authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    }, ...(method === 'POST' ? { body: '{"action":"list"}' } : {}) })
  }
  try {
    for (const cli of [undefined, 'codex', 'claude', 'antigravity'] as const) {
      const state = await harness.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, cli ? { cli } : undefined)
      const tabId = state.activeTabId!
      const original = harness.spawns.at(-1)!
      const path = original.env.COPILOT_DESKTOP_BROWSER_STATE!
      await access(original.env.COPILOT_DESKTOP_BROWSER_HELPER!)
      assert.match(await readFile(original.env.COPILOT_DESKTOP_BROWSER_GUIDE!, 'utf8'), /reading|recording r123456/i)
      assert.equal(original.env.COPILOT_DESKTOP_TERMINAL_STATE, cli && cli !== 'codex' ? undefined : path)
      if (cli === 'codex') {
        await access(original.env.COPILOT_DESKTOP_TERMINAL_HELPER!)
        assert.match(await readFile(original.env.COPILOT_DESKTOP_TERMINAL_GUIDE!, 'utf8'), /Allow terminal/)
      } else if (cli) await assert.rejects(harness.request('desktop:codex-terminal-access', tabId, true))
      assert.equal(original.env[inherited], undefined)
      assert.equal((await call(path, '/read/recordings')).status, 200)
      assert.equal((await call(path, '/terminal', 'POST')).status, cli ? 409 : 200)
      harness.failNextSessionToolPreparation()
      await assert.rejects(harness.request('desktop:restart-tab', tabId), /Session tool endpoint unavailable/)
      assert.equal(original.stopped, false)
      assert.equal((await call(path, '/read/recordings')).status, 200)
      await harness.request('desktop:restart-tab', tabId)
      const restarted = harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE!
      assert.notEqual(restarted, path)
      assert.equal(original.stopped, true)
      await assert.rejects(access(path))
      assert.equal((await call(restarted, '/read/recordings')).status, 200)
      await harness.request('desktop:unload-tab', tabId)
      await assert.rejects(access(restarted))
      harness.failNextSessionToolPreparation()
      const withoutHelper = await harness.request<DesktopState>('desktop:restart-tab', tabId)
      assert.equal(withoutHelper.tabs.find(tab => tab.id === tabId)?.status, 'running')
      assert.equal(harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE, undefined)
      if (cli === 'codex') {
        assert.equal(withoutHelper.tabs.find(tab => tab.id === tabId)?.terminalAccess, 'restart')
        await assert.rejects(harness.request('desktop:codex-terminal-access', tabId, true))
      }
      const helperlessProcess = harness.spawns.at(-1)!
      harness.failNextSessionToolPreparation()
      const helperlessRestart = await harness.request<DesktopState>('desktop:restart-tab', tabId)
      assert.equal(helperlessRestart.tabs.find(tab => tab.id === tabId)?.status, 'running')
      assert.equal(helperlessProcess.stopped, true)
      assert.equal(harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE, undefined)
      await harness.request('desktop:restart-tab', tabId)
      const resumed = harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE!
      assert.notEqual(resumed, restarted)
      assert.equal((await call(resumed, '/read/recordings')).status, 200)
      harness.setNextSpawn(async () => { throw new Error('Launch failed') })
      await assert.rejects(harness.request('desktop:restart-tab', tabId), /Launch failed/)
      await assert.rejects(access(resumed))
      const processDirectories = (await readdir(dirname(dirname(resumed)))).filter(name => name.startsWith('process-'))
      assert.deepEqual(processDirectories, [], 'the failed process keeps no helper directory')
      await harness.request('desktop:close-tab', tabId)
    }
  } finally {
    if (previous === undefined) delete process.env[inherited]
    else process.env[inherited] = previous
  }
}))

test('Linux Settings reveals once on load or paint and restores on reuse', async () => fixture(async harness => {
  for (const mode of ['load', 'paint', 'reopen', 'close']) {
    await harness.openSettings('linux')
    const window = harness.settingsWindow()!
    const calls = trackStartup(window)
    if (mode === 'reopen') await harness.openSettings('linux')
    if (mode === 'close') window.close()
    if (mode === 'paint') window.emit('ready-to-show')
    else window.webContents.emit('did-finish-load')
    const expected = mode === 'close' ? [] : ['restore', 'show', 'focus']
    assert.deepEqual(calls, expected)
    window.emit('ready-to-show')
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, expected)
    if (mode !== 'close') {
      await harness.openSettings('linux')
      assert.equal(harness.settingsWindow(), window)
      assert.deepEqual(calls, [...expected, ...expected])
      window.close()
    }
  }
}))

test('Settings on Windows and macOS still waits for paint without forcing focus', async () => fixture(async harness => {
  for (const platform of ['win32', 'darwin'] as const) {
    await harness.openSettings(platform)
    const window = harness.settingsWindow()!
    const calls = trackStartup(window)
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, [])
    window.emit('ready-to-show')
    assert.deepEqual(calls, ['show'])
    window.close()
  }
}))

test('a Settings window whose page fails to load is destroyed, so the next open starts again', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  harness.failSettingsLoad(true)
  await assert.rejects(async () => harness.request('desktop:open-settings'), /page load failed/)
  assert.equal(harness.settingsWindow(), null, 'no hidden blank window is kept for the next open to show')
  harness.failSettingsLoad(false)
  await harness.request('desktop:open-settings')
  assert.equal(harness.settingsWindow()?.destroyed, false)
}))

test('Ctrl/Cmd+W and +T as menu accelerators in the main window are handed to the page, which knows what has focus', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  harness.refreshAppMenu()
  const window = harness.windowFor()
  const file = (window.menu as { label?: string; submenu?: { label?: string; click?: (...args: unknown[]) => void }[] }[]).find(item => item.label === 'File')!.submenu!
  const item = (label: string) => file.find(entry => entry.label === label)!
  const requests = () => window.messages.filter(message => message.channel === 'desktop:tab-shortcut-request').map(message => message.payload)
  const newSessions = () => window.messages.filter(message => message.channel === 'desktop:new-session-request').length
  harness.focusMainWindow(true)
  item('Close Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests(), ['w', 't'])
  assert.equal(newSessions(), 0)
  assert.ok((await harness.request('desktop:get-state') as DesktopState).tabs.some(entry => entry.id === tab), 'the accelerator did not close the session by itself')
  // Chosen with the mouse, or with another window focused, the items act on the session as they are labelled.
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: false })
  assert.equal(newSessions(), 1)
  harness.focusMainWindow(false)
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  assert.equal(newSessions(), 2)
  assert.deepEqual(requests(), ['w', 't'])
}))

test('Ctrl/Cmd+, as a menu accelerator in the main window is handed to the page, which may have a dialog open', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  await harness.createMain()
  harness.refreshAppMenu()
  const window = harness.windowFor()
  type MenuEntry = { label?: string; accelerator?: string; submenu?: MenuEntry[]; click?: (...args: unknown[]) => void }
  const settings = (window.menu as MenuEntry[]).flatMap(menu => menu.submenu ?? []).find(entry => entry.accelerator === 'CmdOrCtrl+,')!
  const requests = () => window.messages.filter(message => message.channel === 'desktop:settings-shortcut-request').length
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) }
  harness.focusMainWindow(true)
  settings.click!({}, undefined, { triggeredByAccelerator: true })
  await settle()
  assert.equal(requests(), 1)
  assert.equal(harness.settingsWindow(), null, 'the accelerator did not open Settings past the page')
  // Chosen with the mouse, or with another window focused, the item opens Settings itself.
  harness.focusMainWindow(false)
  settings.click!({}, undefined, { triggeredByAccelerator: true })
  await settle()
  assert.equal(requests(), 1)
  assert.equal(harness.settingsWindow()?.destroyed, false)
}))

test('a main window whose page process died loads the page again, a bounded number of times, then asks', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  const window = harness.windowFor()
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  const loaded = window.loads
  const asked = harness.answerMessageBoxes(1)
  for (let death = 1; death <= 3; death++) {
    window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    await settle()
    assert.equal(window.loads, loaded + death, 'the page is loaded again')
  }
  assert.equal(asked.length, 0)
  // The fourth death within a minute is a page that cannot stay up: no reload until the person asks for one.
  window.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 6 })
  await settle()
  assert.equal(window.loads, loaded + 3)
  assert.equal(asked.length, 1)
  assert.match((asked[0] as { detail: string }).detail, /sessions are still running/)
  harness.answerMessageBoxes(0)
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
  await settle()
  assert.equal(window.loads, loaded + 4, 'Reload was chosen')
  // A page that closed normally, and a window that only stopped responding, are logged and left alone.
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  window.emit('unresponsive')
  window.emit('responsive')
  await settle()
  assert.equal(window.loads, loaded + 4)
  assert.equal(window.destroyed, false)
  assert.ok((await harness.request('desktop:get-state') as DesktopState).tabs.some(entry => entry.id === tab), 'the session outlives its page')
  await harness.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.equal(log.match(/Main window page process ended \(reason=crashed exitCode=5\); loading the page again/g)?.length, 3)
  assert.match(log, /Main window page process ended \(reason=oom exitCode=6\); it keeps ending/)
  assert.match(log, /Main window page process ended: reason=clean-exit exitCode=0/)
  assert.match(log, /Main window stopped responding/)
  assert.match(log, /Main window is responding again/)
}))

test('fan-out readiness answers one word per session: waiting, ready, in its own window, or gone', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  const readiness = (id: unknown): Promise<unknown> => Promise.resolve(harness.request('desktop:fan-out-readiness', id))
  assert.equal(await readiness(tab), 'waiting')
  harness.spawns[0]!.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  assert.equal(await readiness(tab), 'ready')
  await harness.request('desktop:pop-out-tab', tab)
  assert.equal(await readiness(tab), 'elsewhere')
  assert.equal(await readiness('tab-99'), 'gone')
  await assert.rejects(async () => readiness('../etc'), /Invalid session tab/)
  await assert.rejects(async () => readiness(7), /Invalid session tab/)
}))

test('session output is written to that session\'s log in order, and is all there once its tab has closed', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  for (const chunk of ['one ', 'two ', 'three']) harness.spawns[0]!.emitData(chunk)
  harness.spawns[1]!.emitData('other session')
  await harness.request('desktop:close-tab', first)
  await harness.request('desktop:close-tab', second)
  const sessions = join(directory, 'logs', 'sessions')
  const [launch] = await readdir(sessions)
  assert.ok((await readFile(join(sessions, launch!, `${first}.log`), 'utf8')).includes('one two three'))
  assert.ok((await readFile(join(sessions, launch!, `${second}.log`), 'utf8')).includes('other session'))
  assert.ok(!(await readFile(join(sessions, launch!, `${first}.log`), 'utf8')).includes('other session'))
}))

test('the Settings page turns opening files outside the workspace on and off, saved, and accepts only true or false', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  // The tray off, as the other preference tests: the harness has no tray to create when a save refreshes it.
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async (): Promise<boolean> => (await harness.requestSettings('desktop-settings:get') as { openFilesOutsideWorkspace: boolean }).openFilesOutsideWorkspace
  assert.equal(await get(), false, 'off by default')
  for (const value of ['true', 1, null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: value }), /Invalid desktop preferences/)
  }
  assert.equal(await get(), false)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
  assert.equal(await get(), true)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).openFilesOutsideWorkspace, true)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).openFilesOutsideWorkspace, false)
}))

test('workspace IPC checks changed efforts during catalog refresh even without reviewers', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, reviewerEntries: [], profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const refresh = harness.refreshCodexCatalog()
  const save = (reasoningEffort: string) => harness.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, profile.name, profile.permissionPreset, profile.defaultResumeMode, profile.launch,
    { codex: { model: 'small', reasoningEffort } })
  await assert.rejects(save('high'), /small does not support high reasoning effort/)
  await refresh
  assert.equal(profile.otherCli?.codex?.reasoningEffort, undefined)
  await save('low')
  assert.equal(profile.otherCli?.codex?.reasoningEffort, 'low')
}))

test('a provider or workspace save that cannot be written is undone, and the next save does not write it', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  // No reviewers, so a workspace save needs no CLI's model list.
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, reviewerEntries: [], profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  type Snapshot = { provider: { type: string; baseUrl: string; model: string; offline: boolean }; profiles: { id: string; name: string; otherCli?: unknown }[] }
  const get = async (): Promise<Snapshot> => await harness.requestSettings('desktop-settings:get') as Snapshot
  const original = await get()
  const originalName = original.profiles.find(p => p.id === profile.id)!.name
  const unsavedProvider = { type: 'openai', baseUrl: 'https://unsaved.example.test/v1', model: 'unsaved-model', offline: false }
  const saveWorkspace = (name: string) => harness.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, name, profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined)

  // A save that works first, so desktop.json exists.
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  await harness.flushConfig()
  const config = join(directory, 'desktop.json')
  const saved = await readFile(config, 'utf8')
  await rm(config); await mkdir(config)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:update-provider', unsavedProvider))
  const beforeWorkspaceFailure = harness.windowFor().messages.length
  await assert.rejects(async () => saveWorkspace('Unsaved name'))
  // An open window is told the restored profile, so one shown the unsaved name while the write was pending does not keep it.
  const restoredStates = harness.windowFor().messages.slice(beforeWorkspaceFailure).filter(message => message.channel === 'desktop:state-changed')
  assert.ok(restoredStates.length > 0, 'a failed workspace save broadcasts the restored state')
  assert.equal((restoredStates.at(-1)!.payload as Snapshot).profiles.find(p => p.id === profile.id)!.name, originalName)
  const afterFailure = await get()
  assert.deepEqual(afterFailure.provider, original.provider, 'the provider that was not saved is not in effect')
  const failedProfile = afterFailure.profiles.find(p => p.id === profile.id)!
  assert.equal(failedProfile.name, originalName, 'the workspace name that was not saved is not in effect')
  assert.equal('otherCli' in failedProfile, 'otherCli' in original.profiles.find(p => p.id === profile.id)!, 'an absent field stays absent')

  // Another save once the file can be written again carries neither failed change.
  await rm(config, { recursive: true }); await writeFile(config, saved)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
  await harness.flushConfig()
  const written = JSON.parse(await readFile(config, 'utf8')) as Snapshot
  assert.notEqual(written.provider.baseUrl, unsavedProvider.baseUrl)
  assert.equal(written.profiles.find(p => p.id === profile.id)!.name, originalName)

  // And a save that is written takes effect as before.
  await harness.requestSettings('desktop-settings:update-provider', unsavedProvider)
  await saveWorkspace('Saved name')
  await harness.flushConfig()
  const later = JSON.parse(await readFile(config, 'utf8')) as Snapshot
  assert.equal(later.provider.baseUrl, unsavedProvider.baseUrl)
  assert.equal(later.profiles.find(p => p.id === profile.id)!.name, 'Saved name')
}))

test('the Settings page turns turn checkpoints off and on, saved, and turning them off deletes the snapshots', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async (): Promise<boolean> => (await harness.requestSettings('desktop-settings:get') as { turnCheckpoints: boolean }).turnCheckpoints
  assert.equal(await get(), true, 'on by default')
  for (const value of ['false', 0, null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: value }), /Invalid desktop preferences/)
  }
  // A store as the app names one, and a neighbour that is not a store.
  const store = join(directory, 'checkpoints', 'a'.repeat(24))
  const other = join(directory, 'checkpoints', 'not-a-store')
  await mkdir(store, { recursive: true })
  await mkdir(other, { recursive: true })
  await writeFile(join(store, 'meta.json'), '{}')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: true })
  assert.equal((await stat(store)).isDirectory(), true, 'saving the same value deletes nothing')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: false })
  assert.equal(await get(), false)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).turnCheckpoints, false)
  for (let attempt = 0; attempt < 200 && await stat(store).then(() => true, () => false); attempt++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await stat(store).then(() => true, () => false), false, 'the snapshots are deleted')
  assert.equal((await stat(other)).isDirectory(), true, 'and nothing else')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: true })
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).turnCheckpoints, true)
}))

test('outside files: a link back into the workspace uses its tab, turning the setting off stops watching outside folders, and a link to a share is refused', async () => fixture(async (harness, directory) => {
  const workspace = join(directory, 'workspace'), outside = join(directory, 'outside')
  await mkdir(join(workspace, 'src'), { recursive: true }); await mkdir(outside)
  await writeFile(join(workspace, 'src', 'inside.txt'), 'inside\n'); await writeFile(join(outside, 'secret.txt'), 'outside\n')
  // From outside, a link back into the workspace's src folder.
  await symlink(join(workspace, 'src'), join(outside, 'back'), process.platform === 'win32' ? 'junction' : 'dir')
  // The workspace is known by a path that is not its real one, as a temp folder is on macOS (/var is /private/var) and
  // on Windows runners (a short 8.3 name): resolving the link above gives the real path, which must still match it.
  const alias = join(directory, 'workspace-alias')
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const profile = createWorkspaceProfile(alias, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const open = (path: string) => harness.request('desktop:open-file', { profileId: profile.id, folder: alias }, path, null) as Promise<{ ok: boolean; reason?: string; revealed?: boolean }>
  const fileTabs = async () => (await harness.request('desktop:tools-state', 800) as { projects: { profileId: string; tabs: { id: string; kind: string; file?: { root: string; path: string } }[] }[] }).projects.find(p => p.profileId === profile.id)!.tabs.filter(tab => tab.kind === 'file')
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })

  // A link from outside that leads back into the workspace opens the workspace file in the tab it already has.
  assert.deepEqual(await open('src/inside.txt'), { ok: true })
  assert.deepEqual(await open(join(outside, 'back', 'inside.txt')), { ok: true })
  const inside = await fileTabs()
  assert.equal(inside.length, 1, 'one tab for the workspace file, however it was reached')
  assert.equal(inside[0]!.file!.path, 'src/inside.txt')

  // An outside file, watched while it is shown; turning the setting off stops that watch, the workspace one stays.
  assert.deepEqual(await open(join(outside, 'secret.txt')), { ok: true })
  const outsideTab = (await fileTabs()).find(tab => tab.file!.path === 'secret.txt')!
  const viewed = await harness.request<{ revision: string; copyable: boolean }>('desktop:file-read', profile.id, outsideTab.id, null)
  assert.equal(viewed.copyable, false)
  await assert.rejects(harness.request('desktop:file-command', profile.id, outsideTab.id, 'copy-file', viewed.revision), /local workspace/)
  await harness.request('desktop:file-watch', profile.id, outsideTab.id, true)
  await harness.request('desktop:file-watch', profile.id, inside[0]!.id, true)
  assert.ok(harness.watchedFile(outsideTab.id)?.endsWith('secret.txt'))
  assert.ok(harness.watchedFile(inside[0]!.id)?.endsWith('inside.txt'))
  const fileChanges = (from: number) => harness.windowFor().messages.slice(from).filter(message => message.channel === 'desktop:file-changed').map(message => message.payload)
  // A save that fails is rolled back: the setting stays on, the outside tab stays watched and is not told to clear.
  await harness.flushConfig()
  const config = join(directory, 'desktop.json')
  const saved = await readFile(config, 'utf8')
  await rm(config); await mkdir(config)
  const beforeFailure = harness.windowFor().messages.length
  await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false }))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await harness.requestSettings('desktop-settings:get') as { openFilesOutsideWorkspace: boolean }).openFilesOutsideWorkspace, true, 'rolled back')
  assert.ok(harness.watchedFile(outsideTab.id)?.endsWith('secret.txt'), 'a failed save leaves the watch alone')
  assert.deepEqual(fileChanges(beforeFailure), [], 'a failed save tells no tab to read again')
  await rm(config, { recursive: true }); await writeFile(config, saved)
  const changed = harness.windowFor().messages.length
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  // Rechecked once the save is done, before the request answers.
  assert.equal(harness.watchedFile(outsideTab.id), null, 'no folder outside the workspace stays watched')
  assert.ok(harness.watchedFile(inside[0]!.id)?.endsWith('inside.txt'), 'the workspace file is still watched')
  const told = harness.windowFor().messages.slice(changed).filter(message => message.channel === 'desktop:file-changed').map(message => message.payload)
  assert.ok(told.includes(outsideTab.id), 'the outside tab is told to read again, so it clears')
  // The workspace tab, reached through the outside link, still reads with the setting off.
  const read = await harness.request('desktop:file-read', profile.id, inside[0]!.id, null) as { status: string }
  assert.equal(read.status, 'ok')

  // A link that resolves to a network path is refused, even with the setting on, and nothing is shown in the file
  // manager. This computer's own admin share stands in for a network share; the case runs only where it resolves.
  if (process.platform === 'win32') {
    await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
    const share = '\\\\localhost\\c$\\Windows'
    const { realpath, readlink } = await import('node:fs/promises')
    const reachable = await realpath(share).then(real => real.startsWith('\\\\'), () => false)
    await symlink(share, join(outside, 'share'), 'dir').catch(() => undefined)
    const linked = await readlink(join(outside, 'share')).catch(() => null)
    if (reachable && linked) {
      const reveals = harness.shellCalls.length
      assert.deepEqual(await open(join(outside, 'share')), { ok: false, reason: 'outside-workspace' }, 'a folder behind a link to a network path')
      assert.equal(harness.shellCalls.length, reveals, 'nothing was shown in the file manager')
    } else console.log(`# network-path link case not run: share reachable ${reachable}, link made ${Boolean(linked)}`)
  }
}))

test('explicit CLI close removes legacy profile settings and helper files', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const opened = await harness.createMain()
  const tab = opened.tabs[0]!
  const profile = join(directory, 'browser-profiles', tab.browserProfileId!)
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'settings.json'), 'saved-page')
  await mkdir(join(directory, 'Partitions', encodeURIComponent(`browser-debug:${tab.browserProfileId}`)), { recursive: true })
  const helper = harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_HELPER!
  await access(helper)
  const closed = await harness.request('desktop:close-tab', tab.id)
  assert.equal(closed.tabs.length, 0)
  await assert.rejects(access(profile))
  await assert.rejects(access(helper))
  assert.deepEqual(harness.browserStorageClears.map(entry => entry.operation), ['closeAllConnections', 'clearData', 'clearCache', 'clearAuthCache'])
  assert.ok(harness.browserStorageClears.every(entry => entry.partition === `persist:browser-debug:${tab.browserProfileId}`))
  await assert.rejects(async () => harness.request('desktop:browser-state', tab.id), /closed/)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs, [])
}))

test('failed capability detection reports a retryable error before launching a configured model', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.launch.model = 'gpt-5.3-codex'
    capabilities.probeFailed = true
    await assert.rejects(harness.createMain(), /Could not determine Copilot CLI capabilities.*Retry CLI detection from Settings/)
    assert.equal(harness.spawns.length, 0)
  })
})

test('a successful probe without --model retains the unsupported-option error', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.launch.model = 'gpt-5.3-codex'
    await assert.rejects(harness.createMain(), /This Copilot CLI version does not support --model/)
    assert.equal(harness.spawns.length, 0)
  })
})

test('failed capability detection does not stop a running session during restart', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    // The tab never got a prompt, so Copilot did not store it and the restart would start it fresh with this model.
    const opened = await harness.createMain()
    profile.launch.model = 'gpt-5.3-codex'
    capabilities.probeFailed = true
    await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), /Could not determine Copilot CLI capabilities/)
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0]!.stopped, false)
  })
})

test('restarting a tab Copilot never stored refuses an unsupported model or effort before stopping it', async () => {
  for (const [field, flag] of [['model', '--model'], ['reasoningEffort', '--reasoning-effort']] as const) {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      const opened = await harness.createMain()
      profile.launch = { ...profile.launch, ...(field === 'model' ? { model: 'gpt-5.3-codex' } : { reasoningEffort: 'high' }) }
      await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), new RegExp(`does not support ${flag}`))
      assert.equal(harness.spawns.length, 1)
      assert.equal(harness.spawns[0]!.stopped, false)
    })
  }
})

test('Restricted mode is refused when capability detection failed, and a restart leaves the session running', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    const opened = await harness.createMain()
    assert.ok(harness.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
    capabilities.probeFailed = true
    capabilities.toolAllowlist = false
    await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), /Restricted mode was not started/)
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0]!.stopped, false)
    await assert.rejects(harness.createMain(), /Restricted mode was not started/)
    assert.equal(harness.spawns.length, 1)
  })
})

test('a probe that failed at startup is asked again at launch, for Restricted mode with launch options too', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.launch.mode = 'plan'
    const working = { ...capabilities, supportedOptions: [...capabilities.supportedOptions] }
    capabilities.probeFailed = true
    capabilities.toolAllowlist = false
    const rechecks = harness.recheckFinds(working)
    await harness.createMain()
    assert.equal(rechecks.count, 1)
    assert.ok(harness.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
    assert.ok(!harness.spawns[0]!.args.includes('--deny-tool=write'))
    // Detection works now, so the next launch does not ask again.
    await harness.createMain()
    assert.equal(rechecks.count, 1)
  })
})

test('session launch keeps the inherited PATH when adding the Copilot runtime directory', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'Path'
    const inheritedPath = process.env[pathKey] ?? ''

    await harness.createMain()

    assert.equal(
      harness.spawns[0]?.env[pathKey],
      ['C:/Program Files/nodejs', inheritedPath].filter(Boolean).join(';'),
    )
  })
})

test('session launch protects credentials inherited from the ambient environment', async () => {
  const name = 'DESKTOP_LIFECYCLE_TEST_TOKEN'
  const previous = process.env[name]
  process.env[name] = 'test-only-secret'
  try {
    await fixture(async (harness, directory) => {
      configure(harness, directory)
      await harness.createMain()
      assert.ok(harness.spawns[0]?.args.includes(`--secret-env-vars=${name}`))
    })
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
})

test('restart IPC reapplies side-chat restrictions after profile escalation, before stopping the old PTY', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    const sideId = opened.activeTabId!
    profile.permissionPreset = 'full-access'
    profile.launch = { ...profile.launch, mode: 'autopilot', agent: 'writer', worktree: true, remoteControl: 'enable', remoteExport: 'enable' }
    const restarted = await harness.request('desktop:restart-tab', sideId)
    assert.equal(harness.spawns.length, 3)
    assertRestricted(harness.spawns[2]!.args)
    assert.equal(harness.spawns[0]!.stopped, false)
    assert.equal(harness.spawns[1]!.stopped, true)
    assert.equal(restarted.tabs.find((tab) => tab.id === sideId)?.sessionPermissionPreset, 'read-only')
    assert.equal(restarted.tabs.find((tab) => tab.id === sideId)?.lastSessionId, FORK)
    capabilities.toolAllowlist = false
    await assert.rejects(async () => harness.request('desktop:restart-tab', sideId), /tool allowlists/)
    assert.equal(harness.spawns.length, 3)
    assert.equal(harness.spawns[2]!.stopped, false)
  })
})

test('restored side chats remain restricted under a full-access autopilot workspace', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'full-access'
    profile.launch.mode = 'autopilot'
    profile.tabs = [{ title: 'Main', lastSessionId: SOURCE }, { title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }]
    await harness.restore()
    const state = await harness.request('desktop:get-state')
    assert.equal(state.tabs.length, 2)
    // The pair is on screen, so both start at once, in either order: tell them apart by session.
    const spawnOf = (id: string): string[] => harness.spawns.find((spawn) => spawn.args.some((arg) => arg.endsWith(id)))!.args
    assert.ok(spawnOf(SOURCE).includes('--allow-all'), 'resume preserves the original startup baseline')
    assertRestricted(spawnOf(FORK))
    assert.equal(state.tabs[1]!.sideParentTabId, state.tabs[0]!.id)
    assert.equal(state.tabs[1]!.sessionPermissionPreset, 'read-only')
  })
})

test('duplicate fork IPC reports existing side chat instead of ignoring UUID/title and changing focus', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    await harness.request('desktop:activate-tab', main.activeTabId)
    await assert.rejects(async () => harness.request('desktop:fork-side-chat', main.activeTabId, SOURCE, 'Different title'), /already has a side chat/)
    const after = await harness.request('desktop:get-state')
    assert.equal(after.activeTabId, main.activeTabId)
    assert.deepEqual(after.tabs.map((tab) => [tab.id, tab.title, tab.lastSessionId]), opened.tabs.map((tab) => [tab.id, tab.title, tab.lastSessionId]))
    assert.equal(harness.spawns.length, 2)
  })
})

test('concurrent profile restoration coalesces to one set of session processes', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.tabs = [{ title: 'Main', lastSessionId: SOURCE }, { title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }]
    await Promise.all([harness.restore(), harness.restore()])
    const state = await harness.request('desktop:get-state')
    assert.equal(state.tabs.length, 2)
    assert.equal(harness.spawns.length, 2)
  })
})

test('restoring one workspace preserves saved sessions in other workspaces on disk', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  profile.tabs = [{ title: 'First workspace', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Second workspace', lastSessionId: FORK }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)

  await harness.restore()
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[1]!.tabs.map(tab => tab.lastSessionId), [FORK])
  const state = await harness.request('desktop:activate-profile', second.id)
  assert.ok(state.tabs.some(tab => tab.lastSessionId === FORK))
}))

test('startup lists all saved workspaces, starts only the shown tab, and retains the selected workspace', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  const unused = createWorkspaceProfile(join(directory, 'unused'))
  profile.tabs = [{ title: 'First workspace', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Second workspace', lastSessionId: FORK }]
  // Both sessions are in Copilot's store, so both resume.
  for (const id of [SOURCE, FORK]) { await mkdir(join(directory, 'session-state', id), { recursive: true }); await writeFile(join(directory, 'session-state', id, 'events.jsonl'), '{"type":"session.start"}\n') }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second, unused], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  assert.deepEqual(harness.spawns.map(spawn => spawn.cwd), [directory], 'the other workspace tab waits for Resume')
  assert.ok(harness.spawns[0]!.args.includes(`--resume=${SOURCE}`))
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'dormant'])
  assert.equal(state.activeProfileId, profile.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.workspaceProfileId, profile.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.activeProfileId, profile.id)
  assert.deepEqual(saved.profiles.map(entry => entry.tabs.length), [1, 1, 0])
  // Showing it does not start it; Resume does.
  await harness.request('desktop:activate-tab', state.tabs[1]!.id)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'showing a stopped tab does not start it')
  await harness.request('desktop:restart-tab', state.tabs[1]!.id)
  assert.equal(harness.spawns.length, 2)
  assert.equal(harness.spawns[1]!.cwd, secondPath)
  assert.ok(harness.spawns[1]!.args.includes(`--resume=${FORK}`))
  // Explicitly closing a restored tab must still remove it from the next restart.
  await harness.request('desktop:close-tab', state.tabs[1]!.id)
  await harness.flushConfig()
  const closed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(closed.profiles[1]!.tabs, [])
  await harness.request('desktop:activate-profile', second.id)
  assert.equal(harness.spawns.length, 3, 'an explicitly emptied workspace can start a fresh tab')
}))

test('a restored tab that fails to start stays saved, shows as crashed, and starts on restart', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Not shown', lastSessionId: SOURCE }, { title: 'Temporarily unavailable', lastSessionId: FORK }]
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await harness.restore()
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  const failed = await harness.request('desktop:get-state')
  assert.deepEqual(failed.tabs.map(tab => tab.status), ['dormant', 'crashed'], 'a failure is not retried each time the tab is shown')
  assert.equal(harness.spawns.length, 0)
  const restarted = await harness.request('desktop:restart-tab', failed.activeTabId)
  assert.deepEqual(restarted.tabs.map(tab => tab.status), ['dormant', 'running'])
  assert.ok(harness.spawns[0]!.args.some(arg => arg.endsWith(FORK)), harness.spawns[0]!.args.join(' '))
}))

test('a restart starts only the tab that was on screen, and every other tab waits for Resume', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  // Two sessions with one name: the one on screen was not the last one saved.
  profile.tabs = [{ title: 'x', lastSessionId: SOURCE, active: true }, { title: 'x', lastSessionId: FORK }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.equal(state.activeTabId, state.tabs[0]!.id)
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'dormant'])
  assert.equal(harness.spawns.length, 1)
  assert.ok(harness.spawns[0]!.args.some(arg => arg.endsWith(SOURCE)), harness.spawns[0]!.args.join(' '))
  await harness.request('desktop:activate-tab', state.tabs[1]!.id)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'showing the stopped tab does not start it')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.lastSessionId, tab.active ?? false]), [[SOURCE, false], [FORK, true]])
}))

test('a lowered session tab limit restores every saved tab and refuses only new ones', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, maxSessionTabs: 1, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK], 'tabs open before the limit was lowered stay open')
  assert.equal(state.activeTabId, state.tabs[1]!.id, 'the tab that was on screen is shown again')
  assert.equal(state.maxSessionTabs, 1)
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', profile.id), /No more than 1 session tabs/)
  const raised = await harness.requestSettings('desktop-settings:update-preferences', { maxSessionTabs: 3 }) as { maxSessionTabs: number }
  assert.equal(raised.maxSessionTabs, 3)
  assert.equal((await harness.request('desktop:get-state')).maxSessionTabs, 3)
  await harness.request('desktop:create-tab', 'new', profile.id)
  assert.equal((await harness.request('desktop:get-state')).tabs.length, 3)
}))

test('dormant CLI tabs never create browsers when polled or resumed', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);profile.tabs=[{title:'Stopped',lastSessionId:SOURCE},{title:'Shown',lastSessionId:FORK,active:true}];
  await harness.restore();const stopped=(await harness.request('desktop:get-state')).tabs[0]!;harness.createTestWindow();
  await assert.rejects(async () => harness.request('desktop:browser-state',stopped.id),/closed/);
  await harness.request('desktop:restart-tab',stopped.id);
  await assert.rejects(async () => harness.request('desktop:browser-state',stopped.id),/closed/);
  assert.equal(harness.browserConfigs.length,0);
}))


test('saved tabs that are never shown never start, and closing one starts nothing', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }, { title: 'Shown', lastSessionId: null }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => [tab.title, tab.status]), [['First', 'dormant'], ['Second', 'dormant'], ['Shown', 'running']])
  assert.equal(harness.spawns.length, 1)
  await harness.request('desktop:close-tab', state.tabs[0]!.id)
  assert.equal(harness.spawns.length, 1)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.title, tab.lastSessionId === FORK]), [['Second', true], ['Shown', false]])
}))

test('restoring a background Antigravity tab checks installation while the tab stays dormant', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const backgroundPath = join(directory, 'background')
  await mkdir(backgroundPath)
  const background = createWorkspaceProfile(backgroundPath)
  profile.tabs = [{ title: 'Visible Copilot session', lastSessionId: null }]
  background.tabs = [{ title: 'Saved Antigravity session', cli: 'antigravity', lastSessionId: FORK }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, background], activeProfileId: profile.id }, capabilities)
  const lookedUp = harness.mockDormantCliQuotaResolution()

  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const dormant = state.tabs.find((tab) => tab.cli === 'antigravity')
  assert.equal(dormant?.status, 'dormant')
  assert.notEqual(state.activeTabId, dormant?.id)
  assert.equal(harness.spawns.length, 1)
  assert.deepEqual(lookedUp, ['antigravity'])
  const quota = await harness.request<CliQuotasState>('desktop:cli-quotas')
  assert.equal(quota.snapshots.antigravity.installed, true)
  assert.equal(quota.snapshots.antigravity.staleReason, 'awaiting-session')
}))

test('a restored tab whose pane measured itself before its process existed starts at the pane\'s size, as does a resumed one', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  profile.tabs = [{ title: 'Shown first', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Shown later', lastSessionId: FORK }]
  for (const id of [SOURCE, FORK]) { await mkdir(join(directory, 'session-state', id), { recursive: true }); await writeFile(join(directory, 'session-state', id, 'events.jsonl'), '{"type":"session.start"}\n') }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const dormant = state.tabs.find(tab => tab.lastSessionId === FORK)!
  assert.equal(dormant.status, 'dormant')
  // The pane mounts and measures itself while the tab's process does not exist yet: nothing to resize, but the size counts.
  await harness.request('desktop:resize-tab', dormant.id, 160, 40)
  await harness.request('desktop:restart-tab', dormant.id)
  assert.equal(harness.spawns.length, 2)
  assert.deepEqual([harness.spawns[1]!.cols, harness.spawns[1]!.rows], [160, 40], 'not the 80x24 default')
  // Unloaded and resumed in the same pane, it starts at that size again rather than the default.
  await harness.request('desktop:resize-tab', dormant.id, 150, 42)
  await harness.request('desktop:unload-tab', dormant.id)
  await harness.request('desktop:restart-tab', dormant.id)
  assert.deepEqual([harness.spawns[2]!.cols, harness.spawns[2]!.rows], [150, 42])
  // A size for a tab that does not exist is not kept.
  await harness.request('desktop:resize-tab', 'tab-999', 70, 20)
}))

test('unloading a session stops its process and keeps its tab until Resume, which resumes the same conversation', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const opened = await harness.createMain()
  const tabId = opened.activeTabId!
  const sessionId = opened.tabs[0]!.lastSessionId!
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), '{"type":"session.start"}\n')
  const unloaded = await harness.request('desktop:unload-tab', tabId)
  const tab = unloaded.tabs.find((candidate) => candidate.id === tabId)!
  assert.equal(tab.status, 'dormant')
  assert.equal(tab.processId, null)
  assert.equal(tab.lastSessionId, sessionId)
  assert.equal(harness.spawns[0]!.stopped, true)
  // Still on screen, it does not start again by itself.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'unloading the tab on screen sticks')
  // Shown again, it waits for Resume instead of starting by itself.
  await harness.request('desktop:create-tab', 'new', profile.id)
  await harness.request('desktop:activate-tab', tabId)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 2, 'only the new tab started')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(saved.profiles[0]!.tabs.some((entry) => entry.lastSessionId === sessionId), 'an unloaded tab stays saved')
  const resumed = await harness.request('desktop:restart-tab', tabId)
  const after = resumed.tabs.find((candidate) => candidate.id === tabId)!
  assert.equal(after.status, 'running')
  assert.ok(harness.spawns[2]!.args.includes(`--resume=${sessionId}`), harness.spawns[2]!.args.join(' '))
  // Unloaded twice in a row: the second one has nothing left to stop.
  await harness.request('desktop:unload-tab', tabId)
  await harness.request('desktop:unload-tab', tabId)
  assert.equal(harness.spawns[2]!.stopped, true)
  assert.equal(harness.spawns.length, 3)
}))

test('a stored session is listed in History by its prompts and reopens in its project, once', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  // Outside the project folder: a folder inside it would belong to the project.
  const elsewhere = `${directory}-elsewhere`; await mkdir(elsewhere)
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  const store = async (id: string, cwd: string, prompt: string): Promise<void> => {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\nname: ${profile.name}\nuser_named: true\nbranch: main\n`)
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), [
      { type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd } } },
      { type: 'user.message', data: { content: prompt } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n')
  }
  await store(SOURCE, directory, 'fix the login bug')
  await store(FORK, elsewhere, 'explain the parser')
  const listed = await harness.request('desktop:list-session-history') as SessionHistoryEntry[]
  const login = listed.find((entry) => entry.sessionId === SOURCE)!
  assert.deepEqual([login.firstPrompt, login.projectName, login.openTabId], ['fix the login bug', profile.name, null])
  assert.equal(listed.find((entry) => entry.sessionId === FORK)!.projectName, null, 'its folder is not an open project')

  const opened = await harness.request('desktop:open-session-history', SOURCE)
  const tab = opened.tabs.find((candidate) => candidate.lastSessionId === SOURCE)!
  assert.equal(opened.activeTabId, tab.id)
  assert.equal(tab.status, 'running')
  assert.equal(tab.workspaceProfileId, profile.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${SOURCE}`), harness.spawns.at(-1)!.args.join(' '))
  const spawned = harness.spawns.length
  // Already open: shown, not opened twice.
  const again = await harness.request('desktop:open-session-history', SOURCE)
  assert.equal(again.tabs.filter((candidate) => candidate.lastSessionId === SOURCE).length, 1)
  assert.equal(harness.spawns.length, spawned)
  assert.equal((await harness.request('desktop:list-session-history') as SessionHistoryEntry[]).find((entry) => entry.sessionId === SOURCE)!.openTabId, tab.id)

  // A session from a folder that is not open adds that folder as a project.
  const added = await harness.request('desktop:open-session-history', FORK)
  const other = added.tabs.find((candidate) => candidate.lastSessionId === FORK)!
  const otherProfile = added.profiles.find((candidate) => candidate.id === other.workspaceProfileId)!
  assert.ok(sameFolderText(otherProfile.path, elsewhere), otherProfile.path ?? 'missing folder')
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, elsewhere), harness.spawns.at(-1)!.cwd)
  await assert.rejects(async () => harness.request('desktop:open-session-history', 'not-a-session'), /Invalid session id/)
}))

test('a confirmed close saves the preview and discards it after a browser veto', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  harness.setCloseSummaryGenerator(async () => ({ source: 'model', text: 'Fixed refresh token recovery.' }))
  const prepare = (key: string) => harness.request('desktop:prepare-close-summary', tabId, key) as Promise<import('./session-close-summary.js').CloseSummaryPreview>
  const vetoed = await prepare(SOURCE)
  assert.equal(vetoed.text, 'Fixed refresh token recovery.')
  assert.equal(vetoed.source, 'model')
  assert.equal((await list())[0]?.summary, '')
  await harness.request('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tabId, vetoed.token)
  assert.equal((await list())[0]?.summary, '')
  assert.equal((await list())[0]?.status, 'running')
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'Existing manual note')
  const confirmed = await prepare(FORK)
  assert.notEqual(confirmed.token, vetoed.token)
  assert.equal(confirmed.previous, 'Existing manual note')
  assert.equal((await list())[0]?.summary, confirmed.previous, 'reading the Sessions list does not invalidate the preview')
  await harness.request('desktop:close-tab', tabId, confirmed.token)
  const [closed] = await list()
  assert.equal(closed?.summary, confirmed.text)
  assert.equal(closed?.status, 'closed')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(saved.sessionArchive.summaries[closed!.id], confirmed.text)
  await harness.request('desktop:save-session-summary', closed!.id, 'Reviewed and edited')
  assert.equal((await list())[0]?.summary, 'Reviewed and edited')
}))

test('canceling a close summary aborts generation and an edit after preview wins on close', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const catalogId = (await list())[0]!.id
  let didStart!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { didStart = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'A late preview' }), { once: true })
    didStart(signal)
  }))
  const canceled = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  const signal = await started
  await harness.request('desktop:cancel-close-summary', SOURCE)
  assert.equal(await canceled, null)
  assert.equal(signal.aborted, true)
  assert.equal((await list())[0]?.status, 'running')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, FORK) as import('./session-close-summary.js').CloseSummaryPreview
  // Even an explicit clear of an already blank note is a newer edit.
  await harness.request('desktop:save-session-summary', catalogId, '')
  await harness.request('desktop:close-tab', tabId, preview.token)
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, '')
}))

async function saveCodexRollout(root: string, id: string) {
  const date = new Date().toISOString().slice(0, 10)
  const folder = join(root, 'CODEX_HOME', 'sessions', ...date.split('-'))
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'rollout-' + date + '-' + id + '.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n')
}

for (const cli of ['codex', 'antigravity'] as const) test('immediate Restart resumes the conversation first saved at ' + cli + ' exit', () =>
  switchFixture(async (h, root, profile) => {
    const { folders } = h.mockOtherCliSideChat()
    const opened = await h.request('desktop:create-tab', 'new', profile.id, 'Fast exit', { cli })
    const tab = opened.activeTabId!
    folders.set(cli + ':' + SOURCE, root)
    if (cli === 'codex') await saveCodexRollout(root, SOURCE)
    else {
      const store = join(root, 'ANTIGRAVITY_GEMINI_DIR', 'antigravity-cli')
      await mkdir(join(store, 'conversations'), { recursive: true })
      await writeFile(join(store, 'conversations', SOURCE + '.db'), 'conversation')
      await writeFile(join(store, 'history.jsonl'), JSON.stringify({ conversationId: SOURCE, workspace: root }) + '\n')
    }
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.lastSessionId, null)
    h.spawns[0]!.emitExit()
    const resumed = await h.request('desktop:restart-tab', tab)
    assert.equal(resumed.tabs[0]!.lastSessionId, SOURCE)
    assert.deepEqual(h.spawns[1]!.args.slice(-2), [cli === 'codex' ? 'resume' : '--conversation', SOURCE])
    await h.flushConfig()
    const saved = JSON.parse(await readFile(join(root, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, SOURCE)
  }))

test('an exit scan cannot consume the ID of a Codex peer that opens during discovery', () =>
  switchFixture(async (h, root, profile) => {
    const first = (await h.request('desktop:create-tab', 'new', profile.id, 'First', { cli: 'codex' })).activeTabId!
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    h.holdDiscovery(first, wait)
    h.spawns[0]!.emitExit()
    try {
      await h.request('desktop:create-tab', 'new', profile.id, 'Second', { cli: 'codex' })
      await saveCodexRollout(root, SOURCE)
    } finally { resume() }
    const tabs = async () => (await h.request('desktop:get-state')).tabs
    await waitFor(tabs, list => list[0]!.status === 'completed', 'first tab exited')
    assert.equal((await tabs())[0]!.lastSessionId, null)
    await waitFor(tabs, list => list[1]!.lastSessionId === SOURCE, 'live peer still claims its own ID')
  }))

test('close summary requires ownership for fresh Codex tabs and remembers it after exit', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(directory, 'codex')
  try {
    const date = new Date().toISOString().slice(0, 10)
    const rollouts = join(process.env.CODEX_HOME, 'sessions', ...date.split('-'))
    await mkdir(rollouts, { recursive: true })
    const store = (id: string) => writeFile(join(rollouts, 'rollout-' + date + '-' + id + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: directory } }) + '\n')
    const create = async (title: string) => {
      const state = await harness.request('desktop:create-tab', 'new', profile.id, title, { cli: 'codex' })
      return state.tabs.find(tab => tab.title === title)!
    }
    const calls: string[][] = []
    harness.setCloseSummaryGenerator(async (_signal, cli, id) => {
      calls.push([cli, id])
      return { source: 'local', text: 'Checked the release notes.' }
    })
    const unowned = await create('Unowned')
    assert.equal(unowned.lastSessionId, null)
    await store(SOURCE)
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, SOURCE), null)
    assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === unowned.id)?.lastSessionId, SOURCE)
    assert.deepEqual(calls, [], 'a workspace match alone does not read the transcript')
    harness.spawns.at(-1)!.emitExit()
    await assert.rejects(previewSwitch(harness, unowned.id), /before the agent stopped/)
    await harness.request('desktop:unload-tab', unowned.id)
    await assert.rejects(previewSwitch(harness, unowned.id), /before the agent stopped/)
    await harness.request('desktop:close-tab', unowned.id)

    const owned = await create('Owned')
    const ownedId = '44444444-4444-4444-8444-444444444444'
    harness.ownedCloseSummarySessions().add(ownedId)
    await store(ownedId)
    const storedId = async (tabId: string) => (await harness.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)?.lastSessionId
    await waitFor(() => storedId(owned.id), id => id === ownedId, 'the running PTY discovers its ID before exit')
    harness.spawns.at(-1)!.emitExit()
    harness.ownedCloseSummarySessions().delete(ownedId)
    const completed = await harness.request<import('./session-close-summary.js').CloseSummaryPreview>('desktop:prepare-close-summary', owned.id, FORK)
    assert.equal(completed.source, 'local', 'a completed PTY retains its previously verified native ID')
    await harness.request('desktop:close-tab', owned.id, completed.token)

    const first = await create('First')
    const second = await create('Second')
    assert.equal(first.lastSessionId, null)
    assert.equal(second.lastSessionId, null)
    await store(FORK)
    await store(CODEX_FORK)
    assert.equal(await harness.request('desktop:prepare-close-summary', first.id, FORK), null)
    await harness.request('desktop:close-tab', first.id)
    await waitFor(() => storedId(second.id), id => Boolean(id), 'the remaining overlapping tab discovers an ID')
    assert.equal(await harness.request('desktop:prepare-close-summary', second.id, CODEX_FORK), null)
    assert.deepEqual(calls, [['codex', ownedId]], 'neither ambiguous preview read a transcript')
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  }
}))

test('prepareCloseSummary logs allowlisted path-free diagnostics when unavailable and stays quiet on cancel', async t => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = join(directory, 'codex')
  try {
    const date = new Date().toISOString().slice(0, 10)
    const rollouts = join(process.env.CODEX_HOME, 'sessions', ...date.split('-'))
    await mkdir(rollouts, { recursive: true })
    const store = (id: string) => writeFile(join(rollouts, 'rollout-' + date + '-' + id + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: directory } }) + '\n')
    const create = async (title: string) => {
      const state = await harness.request('desktop:create-tab', 'new', profile.id, title, { cli: 'codex' })
      return state.tabs.find(tab => tab.title === title)!
    }
    const readAppLog = async () => {
      await harness.flushAppLog()
      return readFile(join(directory, 'logs', 'app.log'), 'utf8').catch(() => '')
    }

    // Pre-generation ownership failure logs allowlisted detail and sanitizes non-allowlisted strings/paths.
    const unowned = await create('Diag Unowned')
    await store(SOURCE)
    harness.closeSummaryOwnerReasons().set(SOURCE, 'no-store-handle')
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, SOURCE), null)
    harness.closeSummaryOwnerReasons().set(SOURCE, 'C:\\secret\\user\\path\\leak.db')
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, FORK), null)
    // Pre-generation exited-unverified after PTY stops without prior proof.
    harness.spawns.at(-1)!.emitExit()
    assert.equal(await harness.request('desktop:prepare-close-summary', unowned.id, CODEX_FORK), null)
    await harness.request('desktop:close-tab', unowned.id)

    // Post-generation ownership failure (both live handle failure and exit during post-generation check).
    const postFail = await create('Diag Post Fail')
    const postId = '55555555-5555-4555-8555-555555555555'
    harness.ownedCloseSummarySessions().add(postId)
    await store(postId)
    harness.setCloseSummaryGenerator(async () => {
      harness.ownedCloseSummarySessions().delete(postId)
      harness.closeSummaryOwnerReasons().set(postId, 'handle-query-failed')
      return { source: 'local', text: 'Generated before ownership dropped.' }
    })
    assert.equal(await harness.request('desktop:prepare-close-summary', postFail.id, SOURCE), null)

    harness.ownedCloseSummarySessions().add(postId)
    harness.closeSummaryOwnerReasons().delete(postId)
    let ownershipCalls = 0
    harness.setCloseSummaryOwnershipHook(async id => {
      ownershipCalls++
      if (ownershipCalls === 2) {
        harness.spawns.at(-1)!.emitExit()
        return true
      }
      return harness.ownedCloseSummarySessions().has(id)
    })
    harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated before exit.' }))
    assert.equal(await harness.request('desktop:prepare-close-summary', postFail.id, FORK), null)
    harness.setCloseSummaryOwnershipHook(null)
    await harness.request('desktop:close-tab', postFail.id)

    // Empty result, thrown error with sensitive message, and 30 s timeout each log allowlisted reasons only.
    const errors = await create('Diag Errors')
    const errId = '66666666-6666-4666-8666-666666666666'
    harness.ownedCloseSummarySessions().add(errId)
    await store(errId)
    harness.setCloseSummaryGenerator(async () => null)
    assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, SOURCE), null)
    harness.setCloseSummaryGenerator(async () => { throw new Error('SECRET_TOKEN C:\\private\\leak.txt') })
    assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, FORK), null)

    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const mockedTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => realTimeout(ms === 30_000 ? 50 : ms))
    try {
      harness.setCloseSummaryGenerator(signal => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
      assert.equal(await harness.request('desktop:prepare-close-summary', errors.id, CODEX_FORK), null)
    } finally { mockedTimeout.mock.restore() }

    const beforeCancel = await readAppLog()
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:no-store-handle/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:unverified/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:exited-unverified/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): ownership-unverified:handle-query-failed/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): empty-or-unsupported/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): error/)
    assert.match(beforeCancel, /Close summary unavailable \(codex\): timeout/)
    assert.doesNotMatch(beforeCancel, /secret|SECRET_TOKEN|leak\.db|leak\.txt/i)
    const exitedMatches = beforeCancel.match(/Close summary unavailable \(codex\): ownership-unverified:exited-unverified/g) ?? []
    assert.equal(exitedMatches.length, 2, 'logs exited-unverified on both pre- and post-generation checks')

    // User cancel and late completion after cancel must not log any diagnostic line.
    let started!: (signal: AbortSignal) => void
    const waitStarted = new Promise<AbortSignal>(resolve => { started = resolve })
    let releaseLate!: () => void
    const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
    harness.setCloseSummaryGenerator(signal => {
      started(signal)
      return lateGate.then(() => ({ source: 'local', text: 'Late after cancel' }))
    })
    const canceled = harness.request('desktop:prepare-close-summary', errors.id, SOURCE)
    const signal = await waitStarted
    await harness.request('desktop:cancel-close-summary', SOURCE)
    assert.equal(signal.aborted, true)
    releaseLate()
    assert.equal(await canceled, null)
    assert.equal(await readAppLog(), beforeCancel)
  } finally {
    harness.setCloseSummaryOwnershipHook(null)
    harness.closeSummaryOwnerReasons().clear()
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
  }
}))

test('closing before the close summary arrives cancels generation and preserves the saved note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Fast close', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state')).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'My original summary')
  let notifyStarted!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { notifyStarted = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Late summary' }), { once: true })
    notifyStarted(signal)
  }))
  const pending = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  const signal = await started
  await harness.request('desktop:close-tab', tabId)
  assert.equal(await pending, null)
  assert.equal(signal.aborted, true)
  assert.equal((await list())[0]?.summary, 'My original summary')
  assert.equal((await list())[0]?.status, 'closed')
}))

test('a close summary write failure keeps the session and its previous note in the catalog', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  await harness.request('desktop:save-session-summary', (await list())[0]!.id, 'Existing note')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  harness.blockCloseSummaryConfigWrites()
  await assert.rejects(harness.request('desktop:close-tab', tabId, preview.token), /summary could not be saved/)
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, 'Existing note')
}))

test('a manual summary save queued ahead of close still finds the tab and wins', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  await harness.flushConfig()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const catalogId = (await list())[0]!.id
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  let release!: () => void
  harness.configureBlockedConfig(new Promise<void>(resolve => { release = resolve }))
  const reached = harness.waitForCloseSummaryWrite()
  const edit = harness.request('desktop:save-session-summary', catalogId, 'Queued manual note')
  const close = harness.request('desktop:close-tab', tabId, preview.token)
  try {
    await reached
  } finally { release() }
  await Promise.all([edit, close])
  assert.equal((await list())[0]?.status, 'closed')
  assert.equal((await list())[0]?.summary, 'Queued manual note')
}))

test('a concurrent ordinary close overlapping a failed close summary write preserves the earlier note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.createTestWindow()
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const rowA = (await list()).find(row => row.title === 'Session A')!
  const rowB = (await list()).find(row => row.title === 'Session B')!
  await harness.request('desktop:save-session-summary', rowA.id, 'Existing note')
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Generated note' }))
  const preview = await harness.request('desktop:prepare-close-summary', tabA, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(preview.text, 'Generated note')
  assert.equal(preview.previous, 'Existing note')
  await harness.flushConfig()

  let writeStarted!: () => void
  const started = new Promise<void>(resolve => { writeStarted = resolve })
  let finishWrite!: (error: Error) => void
  let settled = false
  const heldWrite = new Promise<void>((_resolve, reject) => {
    finishWrite = error => { if (!settled) { settled = true; reject(error) } }
  })
  harness.holdDesktopConfigWrite(
    config => (config.sessionArchive as { summaries?: Record<string, string> } | undefined)?.summaries?.[rowA.id] === 'Generated note',
    () => heldWrite,
    writeStarted,
  )

  let closeBResolved = false
  let closeA!: Promise<unknown>
  let closeB!: Promise<unknown>
  try {
    closeA = harness.request('desktop:close-tab', tabA, preview.token)
    void closeA.catch(() => {})
    await started
    const queuedB = harness.waitForCloseArchiveEnqueue(tabB)
    closeB = harness.request('desktop:close-tab', tabB).then(result => { closeBResolved = true; return result })
    await queuedB
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(closeBResolved, false, 'ordinary close B must wait behind A on configWriteQueue')
  } finally {
    finishWrite(new Error('Simulated disk write failure'))
  }

  await assert.rejects(closeA, /summary could not be saved/)
  await closeB
  await harness.flushConfig()

  const rows = await list()
  const archivedA = rows.find(row => row.id === rowA.id)
  const archivedB = rows.find(row => row.id === rowB.id)
  assert.equal(archivedA?.status, 'closed')
  assert.equal(archivedB?.status, 'closed')
  assert.equal(archivedA?.summary, 'Existing note')

  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as {
    profiles: { tabs: { catalogId?: string }[] }[]
    sessionArchive: { closed: { id: string }[]; summaries: Record<string, string> }
  }
  assert.deepEqual(saved.sessionArchive.closed.map(row => row.id).sort(), [rowA.id, rowB.id].sort())
  assert.equal(saved.sessionArchive.summaries[rowA.id], 'Existing note')
  assert.ok(!Object.values(saved.sessionArchive.summaries).includes('Generated note'), 'rejected preview must not be persisted under any key')
  const openCatalogIds = saved.profiles.flatMap(p => p.tabs.map(t => t.catalogId))
  assert.ok(!openCatalogIds.includes(rowA.id) && !openCatalogIds.includes(rowB.id), 'neither closed session remains in saved open tabs')
}))

test('a concurrent ordinary close overlapping a failed manual summary save preserves the earlier note', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.createTestWindow()
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  const rowA = (await list()).find(row => row.title === 'Session A')!
  const rowB = (await list()).find(row => row.title === 'Session B')!
  await harness.request('desktop:save-session-summary', rowA.id, 'Existing note')
  await harness.flushConfig()

  let writeStarted!: () => void
  const started = new Promise<void>(resolve => { writeStarted = resolve })
  let finishWrite!: (error: Error) => void
  let settled = false
  const heldWrite = new Promise<void>((_resolve, reject) => {
    finishWrite = error => { if (!settled) { settled = true; reject(error) } }
  })
  harness.holdDesktopConfigWrite(
    config => (config.sessionArchive as { summaries?: Record<string, string> } | undefined)?.summaries?.[rowA.id] === 'Failed manual note',
    () => heldWrite,
    writeStarted,
  )

  let saveA!: Promise<unknown>
  let closeB!: Promise<unknown>
  try {
    saveA = harness.request('desktop:save-session-summary', rowA.id, 'Failed manual note')
    void saveA.catch(() => {})
    await started
    const queuedB = harness.waitForCloseArchiveEnqueue(tabB)
    closeB = harness.request('desktop:close-tab', tabB)
    await queuedB
  } finally {
    finishWrite(new Error('Simulated manual save failure'))
  }

  await assert.rejects(saveA, /Simulated manual save failure/)
  await closeB
  await harness.flushConfig()

  const rows = await list()
  assert.equal(rows.find(row => row.id === rowA.id)?.summary, 'Existing note')
  assert.equal(rows.find(row => row.id === rowB.id)?.status, 'closed')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as {
    sessionArchive: { closed: { id: string }[]; summaries: Record<string, string> }
  }
  assert.ok(saved.sessionArchive.closed.some(row => row.id === rowB.id))
  assert.equal(saved.sessionArchive.summaries[rowA.id], 'Existing note')
  assert.ok(!Object.values(saved.sessionArchive.summaries).includes('Failed manual note'))
}))

test('multiple-document close summary authorizes only the owning window and isolates concurrent previews', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [
    { title: 'Session A', lastSessionId: SOURCE, active: true },
    { title: 'Session B', lastSessionId: FORK },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const state = await harness.request('desktop:get-state') as DesktopState
  const tabA = state.tabs.find(tab => tab.title === 'Session A')!.id
  const tabB = state.tabs.find(tab => tab.title === 'Session B')!.id
  await harness.request('desktop:restart-tab', tabB)
  await harness.request('desktop:activate-tab', tabA)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  harness.setCloseSummaryGenerator(async (_signal, _cli, id) => ({ source: 'local', text: `Summary for ${id}` }))

  // Single-document pop-out cannot prepare, cancel, or submit a close summary preview.
  await harness.request('desktop:pop-out-tab', tabA)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:prepare-close-summary', tabA, SOURCE), /Invalid session summary request/)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:cancel-close-summary', SOURCE), /Invalid session summary request/)
  await assert.rejects(async () => harness.requestIn(tabA, 'desktop:close-tab', tabA, SOURCE), /Invalid session summary preview/)
  await harness.request('desktop:dock-tab', tabA)

  // Switch to multiple-document mode and open both session windows.
  await harness.requestSettings('desktop-settings:update-preferences', { multipleDocuments: true })
  await harness.request('desktop:activate-tab', tabA)
  await harness.request('desktop:activate-tab', tabB)

  // Cross-window summary preparation is rejected; sibling cancel cannot abort another window's request.
  await assert.rejects(async () => harness.requestIn(tabB, 'desktop:prepare-close-summary', tabA, SOURCE), /Invalid session summary request/)
  const previewA = await harness.requestIn(tabA, 'desktop:prepare-close-summary', tabA, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(previewA.text, `Summary for ${SOURCE}`)
  await harness.requestIn(tabB, 'desktop:cancel-close-summary', SOURCE)

  // Concurrent preparation in window B does not evict window A's ready preview, and closing window B aborts only window B's request.
  let signalB!: AbortSignal
  let startedB!: () => void
  const waitingB = new Promise<void>(resolve => { startedB = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    signalB = signal
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Late B' }), { once: true })
    startedB()
  }))
  const pendingB = harness.requestIn(tabB, 'desktop:prepare-close-summary', tabB, FORK)
  await waitingB
  // Sibling window A trying to cancel B's request is a no-op.
  await harness.requestIn(tabA, 'desktop:cancel-close-summary', FORK)
  assert.equal(signalB.aborted, false)
  // Closing window B cancels B's in-flight summary without affecting A's ready preview.
  harness.windowFor(tabB).close()
  assert.equal(await pendingB, null)
  assert.equal(signalB.aborted, true)

  // Confirming A from A's own window destroys A's window and saves A's preview.
  await harness.requestIn(tabA, 'desktop:close-tab', tabA, previewA.token)
  assert.equal(harness.windowFor(tabA)?.destroyed ?? true, true)
  const closedA = (await list()).find(row => row.title === 'Session A')
  assert.equal(closedA?.status, 'closed')
  assert.equal(closedA?.summary, `Summary for ${SOURCE}`)

  // Late cancel from an open document window after completion is a harmless no-op.
  await harness.request('desktop:activate-tab', tabB)
  await harness.requestIn(tabB, 'desktop:cancel-close-summary', FORK)
}))

test('same-tab beforeunload Stay preserves a peer window close summary and committed close aborts peer generation', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Guarded session', lastSessionId: SOURCE, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  await harness.request('desktop:activate-tab', tabId)
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async () => (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows

  let count = 0
  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: `Preview ${++count}` }))
  const launcherPreview = await harness.request('desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  const docPreview = await harness.requestIn(tabId, 'desktop:prepare-close-summary', tabId, FORK) as import('./session-close-summary.js').CloseSummaryPreview
  assert.equal(launcherPreview.text, 'Preview 1')
  assert.equal(docPreview.text, 'Preview 2')

  // Guarded browser tab vetoes launcher close (Stay); document window's ready preview survives intact.
  await harness.requestIn(tabId, 'desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tabId, launcherPreview.token)
  assert.equal((await list())[0]?.status, 'running')

  // Start a fresh in-flight summary in launcher, then confirm the surviving document preview.
  let launcherSignal!: AbortSignal
  let launcherStarted!: () => void
  const waitingLauncher = new Promise<void>(resolve => { launcherStarted = resolve })
  harness.setCloseSummaryGenerator(signal => new Promise(resolve => {
    launcherSignal = signal
    signal.addEventListener('abort', () => resolve({ source: 'local', text: 'Aborted launcher preview' }), { once: true })
    launcherStarted()
  }))
  const pendingLauncher = harness.request('desktop:prepare-close-summary', tabId, SOURCE)
  await waitingLauncher

  await harness.requestIn(tabId, 'desktop:close-tab', tabId, docPreview.token)
  assert.equal(await pendingLauncher, null)
  assert.equal(launcherSignal.aborted, true, 'committed close aborts peer window summary generation')
  const [closed] = await list()
  assert.equal(closed?.status, 'closed')
  assert.equal(closed?.summary, 'Preview 2', 'surviving document preview was persisted after peer Stay')
}))

test('mainWindow reload cancels its close summary and destroyed document summary write failure alerts launcher', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Notice session', lastSessionId: SOURCE, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  harness.windowFor().emit('show')
  await harness.restore()
  const tabId = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!.id
  await harness.request('desktop:activate-tab', tabId)

  const startPendingInMain = async (reqId: string) => {
    let signal!: AbortSignal
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    harness.setCloseSummaryGenerator(s => new Promise(resolve => {
      signal = s
      s.addEventListener('abort', () => resolve({ source: 'local', text: 'Aborted' }), { once: true })
      started()
    }))
    const pending = harness.request('desktop:prepare-close-summary', tabId, reqId)
    await ready
    return { pending, signal }
  }

  const nav = await startPendingInMain(SOURCE)
  harness.windowFor().webContents.emit('did-navigate')
  assert.equal(await nav.pending, null)
  assert.equal(nav.signal.aborted, true, 'mainWindow did-navigate aborts its pending close summary')

  const gone = await startPendingInMain(FORK)
  harness.windowFor().webContents.emit('render-process-gone', {}, { reason: 'clean-exit' })
  assert.equal(await gone.pending, null)
  assert.equal(gone.signal.aborted, true, 'mainWindow render-process-gone aborts its pending close summary')

  harness.setCloseSummaryGenerator(async () => ({ source: 'local', text: 'Unwritable note' }))
  const preview = await harness.requestIn(tabId, 'desktop:prepare-close-summary', tabId, SOURCE) as import('./session-close-summary.js').CloseSummaryPreview
  const docWindow = harness.windowFor(tabId)
  harness.blockCloseSummaryConfigWrites()
  await assert.rejects(harness.requestIn(tabId, 'desktop:close-tab', tabId, preview.token), /summary could not be saved/)
  assert.equal(docWindow.destroyed, true)
  assert.ok(
    harness.windowFor().messages.some(
      message => message.channel === 'desktop:tool-window-notice'
        && message.payload === 'The session closed, but its summary could not be saved.',
    ),
    'destroyed session window surfaces summary write failure directly to the launcher alert channel',
  )
}))

test('session transfer resolves only catalog entries in the main window and can read closed history offline', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Fixture', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const [entry] = (await harness.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
  assert.ok(entry)
  const tab = (await harness.request<DesktopState>('desktop:get-state')).tabs[0]!
  const preview = (id: string) => harness.request<import('./session-transfer-format.js').SessionTransfer>('desktop:preview-session-transfer', id)
  await assert.rejects(async () => preview('../outside'), /Invalid/)
  await assert.rejects(async () => preview(SOURCE), /unavailable/)
  assert.equal((await preview(entry.id)).text, '')
  await harness.request('desktop:pop-out-tab', tab.id)
  await assert.rejects(async () => harness.requestIn(tab.id, 'desktop:preview-session-transfer', entry.id), /main window/)
  harness.windowFor(tab.id).close()
  await harness.request('desktop:close-tab', tab.id)
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), [
    { type: 'session.start', data: { sessionId: SOURCE, context: { cwd: directory } } },
    { type: 'user.message', data: { content: 'Review the goal' } },
  ].map(value => JSON.stringify(value)).join('\n'))
  assert.equal((await preview(entry.id)).text, 'User\nReview the goal')
  assert.equal((await harness.request<DesktopState>('desktop:get-state')).tabs.length, 0)
}))

test('session transfer targets the created tab despite focus changes and pastes a full reviewed prompt once without Enter', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: true, text: 'User\n' + 'a'.repeat(MAX_TRANSFER_CHARS - 10) + '\nDone' }
  const start = () => h.request<string>('desktop:start-session-transfer', profile.id, 'copilot', data)
  h.setNextSpawn(async () => { throw new Error('startup failed') })
  await assert.rejects(start(), /startup failed/)
  assert.equal((await h.request('desktop:get-state')).tabs.length, 0)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>(resolve => { release = resolve }) })
  const opening = start()
  await started
  const other = await h.request('desktop:create-tab', 'new', profile.id)
  release()
  const id = await opening
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeTabId, other.activeTabId)
  assert.notEqual(id, state.activeTabId)
  assert.ok(state.tabs.some(tab => tab.id === id))
  assert.ok(!JSON.stringify(state).includes('a'.repeat(100)))
  const spawn = h.spawns.at(-1)!
  const paste = (confirmed = true) => h.request('desktop:paste-session-transfer', id, data, confirmed)
  await assert.rejects(async () => paste(), /Return to the imported session/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', state.activeTabId, data, true), /changed/)
  await h.request('desktop:activate-tab', id)
  await assert.rejects(async () => paste(), /empty CLI prompt/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await assert.rejects(async () => paste(false), /empty CLI prompt/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', id, { ...data, text: 'different' }, true), /changed/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', id, { ...data, text: 'unsafe\x1b[201~' }, true), /Invalid/)
  await h.request('desktop:pop-out-tab', id)
  await assert.rejects(async () => paste(), /main window/)
  await assert.rejects(async () => h.requestIn(id, 'desktop:paste-session-transfer', id, data, true), /main window/)
  h.windowFor(id).close()
  await h.request('desktop:activate-tab', id)
  assert.deepEqual(h.spawns.map(item => item.written), [[], []])
  // A sandboxed email body loads in a subframe of the same page.
  h.windowFor().webContents.emit('did-start-loading')
  h.windowFor().webContents.emit('did-frame-navigate', {}, 'about:srcdoc', -1, '', false)
  await paste()
  await assert.rejects(async () => paste(), /changed/)
  assert.deepEqual(spawn.written, ['\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('session transfer respects trust screens, drafts, approvals, dismissal and conversation changes across CLIs', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: false, text: 'Review this\nnext step' }
  const start = async (cli: string) => {
    const id = await h.request<string>('desktop:start-session-transfer', profile.id, cli, data)
    const spawn = h.spawns.at(-1)!
    spawn.emitData('\x1b[?2004h')
    return { id, spawn, paste: async () => h.request('desktop:paste-session-transfer', id, data, true) }
  }
  for (const cli of ['copilot', 'codex']) {
    const { id, spawn, paste } = await start(cli)
    spawn.emitData('Do you trust this folder?')
    await assert.rejects(paste(), /empty CLI prompt/)
    await h.request('desktop:dismiss-session-transfer', id)
    await assert.rejects(paste(), /changed/)
    assert.deepEqual(spawn.written, [])
  }
  const claude = await start('claude')
  const rule = '─'.repeat(32)
  const draw = async (lines: string[], expected: string) => {
    claude.spawn.emitData('\x1b[2J\x1b[H' + lines.join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === claude.id)?.screenActivity,
      state => state === expected, 'Claude screen ' + expected)
  }
  await draw([rule, '❯', rule, '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'], 'working')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await draw(['Do you want to proceed?', '❯ 1. Yes', '2. No', 'Esc to cancel'], 'approval-needed')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await draw([rule, '❯', rule, '? for shortcuts'], 'idle')
  await h.request('desktop:write-tab', claude.id, 'existing draft')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await h.request('desktop:write-tab', claude.id, '\x03')
  await claude.paste()
  assert.deepEqual(claude.spawn.written, ['existing draft', '\x03', '\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  const changed = await start('copilot')
  h.updateSession(changed.id, 'busy')
  await assert.rejects(changed.paste(), /empty CLI prompt/)
  h.updateSession(changed.id, 'idle')
  h.updateSession(changed.id, 'approval')
  await assert.rejects(changed.paste(), /empty CLI prompt/)
  h.updateSessionId(changed.id, SOURCE)
  await assert.rejects(changed.paste(), /changed/)
  assert.deepEqual(changed.spawn.written, [])
  const pending = await start('copilot')
  h.updateSession(pending.id, 'pending')
  await assert.rejects(pending.paste(), /changed/)
  const reloaded = await start('antigravity')
  h.windowFor().webContents.emit('did-navigate')
  await assert.rejects(reloaded.paste(), /changed/)
  const restarted = await start('copilot')
  await h.request('desktop:restart-tab', restarted.id)
  h.spawns.at(-1)!.emitData('\x1b[?2004h')
  await assert.rejects(restarted.paste(), /changed/)
}))

/** Run without this computer's own Claude Code model variables, which decide whether a resume passes a model. */
async function withoutModelVariables(run: () => Promise<void>): Promise<void> {
  const removed = Object.entries(process.env).filter(([name]) => /^(ANTHROPIC_(DEFAULT_.*)?MODEL|CLAUDE_CODE_USE_)/i.test(name))
  for (const [name] of removed) delete process.env[name]
  try { await run() } finally { for (const [name, value] of removed) process.env[name] = value }
}

async function switchFixture(run: (h: Harness, root: string, profile: WorkspaceProfile, clipboard: ReturnType<Harness['mockSwitchClis']>) => Promise<void>) {
  await fixture(async (h, root) => {
    const homes = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTIGRAVITY_GEMINI_DIR']
    const previous = homes.map(key => process.env[key])
    try {
      for (const key of homes) process.env[key] = join(root, key)
      const { profile } = configure(h, root)
      h.createTestWindow()
      h.mockOtherCliSideChat()
      await run(h, root, profile, h.mockSwitchClis())
    } finally {
      homes.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]
        else process.env[key] = previous[index]
      })
    }
  })
}

const previewSwitch = (h: Harness, tabId: string) => h.request<AgentSwitchPreview>('desktop:preview-agent-switch', tabId)
const startSwitch = async (h: Harness, preview: AgentSwitchPreview, cli: SessionCli) =>
  h.request<AgentSwitchResult>('desktop:switch-session-agent', preview.token, cli, preview.title)

function pauseSwitchLookup(h: Harness, holdRecheck = false) {
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  h.blockWorktreeLookups(new Promise<void>(resolve => { release = resolve }), entered, holdRecheck)
  return { started, release }
}

test('agent switch between each pair of CLIs resumes the verified conversation, preserving workspace, title, source and local defaults', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    const clis = ['copilot', 'claude', 'codex', 'antigravity'] as const
    profile.defaultResumeMode = 'picker'
    profile.launch = { ...profile.launch, worktree: true }
    profile.otherCli = { claude: { approval: 'allow-all' }, codex: { sandbox: 'read-only', model: 'example' } }
    for (const from of clis) {
      const created = await h.request('desktop:create-tab', 'new', profile.id, `Task from ${from}`, { cli: from, worktree: false })
      const source = created.tabs.find(tab => tab.id === created.activeTabId)!
      const process = h.spawns.at(-1)!
      for (const to of clis.filter(cli => cli !== from)) {
        const review = await previewSwitch(h, source.id)
        assert.equal(review.folder, root)
        assert.equal(review.transfer.cli, from)
        assert.deepEqual(review.choices.map(item => item.cli), clis.filter(cli => cli !== from))
        assert.ok(review.choices.every(item => !item.error), JSON.stringify(review.choices))
        if (to === 'codex') {
          assert.match(review.choices.find(item => item.cli === to)!.permissions, /Read only/)
          assert.match(review.choices.find(item => item.cli === to)!.settings, /example/)
        }
        const result = await startSwitch(h, review, to)
        const state = await h.request('desktop:get-state')
        const target = state.tabs.find(tab => tab.id === result.tabId)!
        assert.equal(state.activeTabId, target.id)
        assert.equal(target.cli ?? 'copilot', to)
        assert.equal(target.title, source.title)
        assert.equal(target.workspaceProfileId, profile.id)
        assert.equal(target.launchWorktree, false)
        assert.equal(state.tabs.find(item => item.id === source.id)?.lastSessionId, source.lastSessionId)
        assert.equal(process.stopped, false)
        const spawn = h.spawns.at(-1)!
        assert.equal(spawn.cwd, root)
        assert.deepEqual(spawn.written, [])
        assert.ok(spawn.args.some(arg => /^(--resume|resume|--conversation)/.test(arg)))
        assert.equal(target.lastSessionId, clipboard.ids.at(-1))
        assert.ok(spawn.args.join(' ').includes(target.lastSessionId!))
        if (source.lastSessionId) assert.ok(!spawn.args.join(' ').includes(source.lastSessionId))
        assert.equal(spawn.args.includes('--dangerously-skip-permissions'), to === 'claude')
        assert.equal(spawn.args.includes('--sandbox'), to === 'codex')
        assert.equal(result.retry, undefined)
      }
    }
    assert.equal(profile.launch.worktree, true)
    assert.deepEqual(clipboard.writes, [])
  }))
test('agent switch rejects unsupported permission settings before spending a model turn', () =>
  switchFixture(async (h, _root, profile, capture) => {
    const state = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'codex' })
    h.mockOtherCliHelp('--model')
    profile.otherCli = { claude: { approval: 'allow-all' } }
    const review = await previewSwitch(h, state.activeTabId!)
    await assert.rejects(startSwitch(h, review, 'claude'), /dangerously-skip-permissions/)
    assert.deepEqual(capture.ids, [])
  }))

async function storeHistoryFixture(root: string, id: string) {
  const directory = join(root, 'session-state', id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'workspace.yaml'), `cwd: ${root}\nname: Original\nuser_named: true\n`)
  await writeFile(join(directory, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: root } },
  }) + '\n' + JSON.stringify({ type: 'user.message', data: { content: 'Original' } }) + '\n')
}

async function checkNativeHistoryPrivacy(h: Harness, root: string, id: string) {
  const native = await h.request<DesktopState>('desktop:open-session-history', id)
  assert.ok(h.spawns.at(-1)!.args.includes('--resume=' + id))
  h.spawns.at(-1)!.emitData('private-redraw-via-native-history')
  await h.request('desktop:close-tab', native.activeTabId!)
  await checkPrivateRedraws(root)
}

async function checkPrivateRedraws(root: string, expectOrdinary = false) {
  const sessions = join(root, 'logs', 'sessions')
  let ordinary = false
  for (const launch of await readdir(sessions).catch(() => [])) {
    for (const file of await readdir(join(sessions, launch))) {
      const text = await readFile(join(sessions, launch, file), 'utf8')
      assert.doesNotMatch(text, /private-redraw/)
      if (text.includes('ordinary-output')) ordinary = true
    }
  }
  if (expectOrdinary) assert.ok(ordinary)
}

test('native History resumes privately even when the Desktop archive is unreadable', () => fixture(async (h, root) => {
  const { profile, capabilities } = configure(h, root)
  const sessionArchive = { version: 1, summaries: {}, closed: [{}] }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), sessionArchive, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await storeHistoryFixture(root, SOURCE)
  await checkNativeHistoryPrivacy(h, root, SOURCE)
  await h.flushConfig()
  assert.deepEqual((await readDesktopConfig(join(root, 'desktop.json'))).sessionArchive, sessionArchive)
}))

test('agent switch protects the imported ID after launch failure and native conversation changes', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'claude' })
    for (const fail of [true, false]) {
      const preview = await previewSwitch(h, source.activeTabId!)
      if (fail) h.setNextSpawn(async () => { throw new Error('launch failed') })
      const result = await startSwitch(h, preview, 'copilot')
      const id = capture.ids.at(-1)!
      await storeHistoryFixture(root, id)
      if (fail) {
        assert.equal(result.retry, true)
        await h.request('desktop:cancel-agent-switch', preview.token)
      } else {
        h.updateSessionId(result.tabId, FORK)
        await h.request('desktop:close-tab', result.tabId)
      }
      await h.flushConfig()
      assert.ok((await readDesktopConfig(join(root, 'desktop.json'))).protectedSessionIds?.includes(id))
      await checkNativeHistoryPrivacy(h, root, id)
    }
  }))

test('agent switch protects the first redraw and split banner in the picker and Continue', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    await h.request('desktop:close-tab', result.tabId)
    for (const mode of ['picker', 'continue']) {
      const tab = await h.request('desktop:create-tab', mode, profile.id)
      const spawn = h.spawns.at(-1)!
      assert.ok(spawn.args.includes(mode === 'picker' ? '--resume' : '--continue'))
      spawn.emitData('private-redraw-before\nSession ')
      spawn.emitData('ID: ' + id + '\nprivate-redraw-same-chunk')
      assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === tab.activeTabId)?.lastSessionId, id)
      spawn.emitData('private-redraw-after')
      await h.request('desktop:close-tab', tab.activeTabId!)
    }
    await checkPrivateRedraws(root)
  }))

test('agent switch refuses read-only settings before import and retries a failed save without reimporting', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const review = await previewSwitch(h, source.activeTabId!)
    h.holdDesktopConfigWrite(config => !!config.protectedSessionIds?.length, async () => { throw new Error('ENOSPC') })
    assert.equal((await startSwitch(h, review, 'copilot')).retry, true)
    assert.equal(h.spawns.length, 1)
    const resumed = await startSwitch(h, review, 'copilot')
    assert.ok(resumed.tabId)
    assert.equal(capture.ids.length, 1)
    await h.flushConfig()
    const file = join(root, 'desktop.json')
    const config = await readDesktopConfig(file)
    assert.deepEqual(config.protectedSessionIds, capture.ids)
    assert.equal(config.pendingCopilotImports, undefined)
    await writeFile(file, JSON.stringify({ ...config, workspaceDefaultsVersion: 42 }))
    assert.equal((await h.runStartupConfigAndSweepForTest()).writesBlocked, true)
    await assert.rejects(startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot'), /read-only/)
    assert.equal(capture.ids.length, 1)
  }))

test('agent switch suppresses in-tab resume output before Copilot confirms the new binding', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const switched = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const imported = capture.ids[0]!
    await storeHistoryFixture(root, imported)
    await h.request('desktop:close-tab', switched.tabId)
    const ordinary = await h.request('desktop:create-tab', 'new', profile.id, 'Other')
    const tab = ordinary.tabs.find(t => t.id === ordinary.activeTabId)!
    const spawn = h.spawns.at(-1)!
    const lock = (id: string) => join(root, 'session-state', id, 'inuse.7700.lock')
    await storeHistoryFixture(root, tab.lastSessionId!)
    h.configureBinding(tab.id, 7700, [7700])
    await writeFile(lock(tab.lastSessionId!), '')
    await h.refreshRecords(tab.id)
    spawn.emitData('ordinary-output')
    for (const keys of ['/res', 'ume ' + imported, '\r']) await h.request('desktop:write-tab', tab.id, keys)
    await rm(lock(tab.lastSessionId!))
    await writeFile(lock(imported), '')
    spawn.emitData('Session ID: ' + imported + '\nprivate-redraw-before-refresh')
    // Refresh the cached lock inventory without waiting for the periodic scan.
    await h.bindingReader(tab.id).read(tab.lastSessionId!, undefined, true)
    await h.refreshRecords(tab.id)
    assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === tab.id)?.lastSessionId, imported)
    spawn.emitData('private-redraw-after-refresh')
    await h.request('desktop:close-tab', tab.id)
    await checkPrivateRedraws(root, true)
  }))

test('agent switch protects native History after persistent save failure and cancellation across restart', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const review = await previewSwitch(h, source.activeTabId!)
    const blockSave = () => h.holdDesktopConfigWrite(config => !!config.protectedSessionIds?.length, async () => {
      blockSave()
      throw new Error('ENOSPC')
    })
    blockSave()
    assert.equal((await startSwitch(h, review, 'copilot')).retry, true)
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    await h.request('desktop:cancel-agent-switch', review.token)
    await h.resetRuntimeForColdStartForTest()
    const saved = await readDesktopConfig(join(root, 'desktop.json'))
    assert.equal(saved.pendingCopilotImports?.length, 1)
    assert.equal(saved.protectedSessionIds, undefined)
    h.holdDesktopConfigWrite(() => false, async () => {})
    await h.runStartupConfigAndSweepForTest()
    await checkNativeHistoryPrivacy(h, root, id)
  }))

test('agent switch keeps Claude side chat forks private while unrelated tabs still log', () =>
  switchFixture(async (h, root, profile, capture) => {
    const { folders } = h.mockOtherCliSideChat()
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'codex' })
    h.spawns.at(-1)!.emitData('ordinary-output')
    h.updateSessionId(source.activeTabId!, SOURCE)
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'claude')
    const id = capture.ids[0]!
    folders.set('claude:' + id, root)
    h.spawns.at(-1)!.emitData('private-redraw-parent')
    const opened = await h.request('desktop:fork-side-chat', result.tabId, id, 'Side')
    const child = opened.tabs.find(t => t.sideChat)!
    assert.equal(child.sideForkSourceId, id)
    h.spawns.at(-1)!.emitData('private-redraw-child')
    await h.request('desktop:close-tab', child.id)
    await h.request('desktop:close-tab', result.tabId)
    await h.request('desktop:close-tab', source.activeTabId!)
    await h.flushConfig()
    assert.ok((await readDesktopConfig(join(root, 'desktop.json'))).protectedSessionIds?.includes(child.lastSessionId!))
    await checkPrivateRedraws(root, true)
  }))

test('agent switch uses the reviewed Copilot model on import and keeps redraws private after History reopen', () =>
  switchFixture(async (h, root, profile, capture) => {
    profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'high' }
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'claude' })
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const first = h.spawns.at(-1)!
    assert.match(first.args.join(' '), /--model workspace-model --effort high/)
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    first.emitData('private-redraw-before')
    await h.request('desktop:close-tab', result.tabId)
    const page = await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
      { text: '', workspaceId: profile.id, status: 'closed', cli: 'copilot', offset: 0 })
    const reopened = await h.request<DesktopState>('desktop:open-desktop-session', page.rows[0]!.id)
    const second = h.spawns.at(-1)!
    assert.ok(second.args.includes('--resume=' + id))
    assert.ok(!second.args.includes('--model'))
    second.emitData('private-redraw-after')
    await h.request('desktop:close-tab', reopened.activeTabId!)
    await checkNativeHistoryPrivacy(h, root, id)
  }))

test('agent switch from Claude to Codex resumes the exact reviewed conversation once, without Copilot', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    const worktree = await linkedWorktree(root, 'feature', 'feature')
    const created = await h.request('desktop:create-tab', 'new', profile.id, 'Goal', { cli: 'claude', worktreePath: worktree })
    const source = created.tabs[0]!
    h.setUnresolvedCopilot()
    const review = await previewSwitch(h, source.id)
    assert.equal(review.transfer.text, 'Bluebird')
    assert.equal(review.folder, worktree)
    assert.ok(review.choices.find(item => item.cli === 'copilot')?.error)
    assert.deepEqual(clipboard.writes, [])
    review.transfer.text = 'Reviewed notes'
    review.title = 'Parser'
    h.setNextSpawn(async () => { assert.deepEqual(clipboard.writes, []) })
    const starting = startSwitch(h, review, 'codex')
    await assert.rejects(startSwitch(h, review, 'codex'), /Review the switch/)
    const result = await starting
    assert.equal(result.retry, undefined)
    assert.equal(clipboard.ids.length, 1)
    assert.deepEqual(clipboard.writes, [])
    const tabs = (await h.request('desktop:get-state')).tabs
    assert.equal(tabs.length, 2)
    assert.equal(tabs[1]!.title, 'Parser')
    assert.equal(tabs[1]!.launchWorktreePath, worktree)
    assert.equal(h.spawns[1]!.cwd, worktree)
    assert.deepEqual(h.spawns[1]!.written, [])
    assert.ok(!h.spawns[1]!.args.join(' ').includes('Reviewed notes'))
    await h.flushConfig()
    assert.doesNotMatch(await readFile(join(root, 'desktop.json'), 'utf8'), /Reviewed notes|Fix the parser/)
  }))
test('agent switch rejects unauthorized windows, stale source or settings, invalid data and failed launches without copying', () =>
  switchFixture(async (h, _root, profile, clipboard) => {
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Name', { cli: 'claude' })).activeTabId!
    const preview = async () => {
      const review = await previewSwitch(h, id)
      review.transfer.text = 'Manual notes'
      return review
    }
    const cancelled = await preview()
    await h.request('desktop:cancel-agent-switch', cancelled.token)
    await assert.rejects(startSwitch(h, cancelled, 'codex'), /Review the switch/)
    const reloaded = await preview()
    h.windowFor().webContents.emit('did-navigate')
    await assert.rejects(startSwitch(h, reloaded, 'codex'), /Review the switch/)
    await h.request('desktop:pop-out-tab', id)
    await assert.rejects(async () => h.requestIn(id, 'desktop:preview-agent-switch', id), /main window/)
    const original = await preview()
    await assert.rejects(async () => h.requestIn(id, 'desktop:switch-session-agent', original.token, 'codex', 'Name', null), /main window/)
    h.windowFor(id).close()
    await assert.rejects(startSwitch(h, original, 'claude'), /different available/)
    const stale = await preview()
    clipboard.text = 'A later message'
    await assert.rejects(startSwitch(h, stale, 'codex'), /Review the switch/)
    const renamed = await preview()
    await h.request('desktop:rename-tab', id, 'Changed')
    await assert.rejects(startSwitch(h, renamed, 'codex'), /Review the switch/)
    const restarted = await preview()
    await h.request('desktop:restart-tab', id)
    await assert.rejects(startSwitch(h, restarted, 'codex'), /Review the switch/)
    const resumed = await preview()
    h.updateSessionId(id, FORK)
    await assert.rejects(startSwitch(h, resumed, 'codex'), /Review the switch/)
    const settings = await preview()
    profile.otherCli = { codex: { model: 'changed' } }
    await assert.rejects(startSwitch(h, settings, 'codex'), /Review the switch/)
    const failed = await preview()
    h.setNextSpawn(async () => { throw new Error('launch failure') })
    assert.equal((await startSwitch(h, failed, 'codex')).retry, true)
    assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.id), [id])
    const retried = await startSwitch(h, failed, 'codex')
    assert.equal(clipboard.ids.length, 1)
    assert.equal((await h.request('desktop:get-state')).activeTabId, retried.tabId)
    await assert.rejects(startSwitch(h, failed, 'codex'), /Review the switch/)
    assert.deepEqual(clipboard.writes, [])
  }))
test('agent switch rechecks ownership before creation and again on retry', () =>
  switchFixture(async (h, _root, profile, capture) => {
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'codex' })).activeTabId!
    const review = await previewSwitch(h, id)
    capture.owned = false
    await assert.rejects(startSwitch(h, review, 'claude'), /Ownership lost/)
    assert.equal(capture.ids.length, 0)
    capture.owned = true
    const next = await previewSwitch(h, id)
    h.setNextSpawn(async () => { throw new Error('launch failure') })
    assert.equal((await startSwitch(h, next, 'claude')).retry, true)
    capture.owned = false
    assert.equal((await startSwitch(h, next, 'claude')).retry, true)
    assert.equal(capture.ids.length, 1)
    assert.equal((await h.request('desktop:get-state')).tabs.length, 1)
  }))
test('agent switch checks the linked checkout again after asynchronous setup for both launch paths', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    for (const cli of ['copilot', 'codex'] as const) {
      const linked = await linkedWorktree(root, cli, 'topic')
      const created = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude', worktreePath: linked })
      await h.request('desktop:unload-tab', created.activeTabId!)
      h.checkMigrationIdle()
      const review = await previewSwitch(h, created.activeTabId!)
      review.transfer.text = 'Do not copy this'
      const hold = pauseSwitchLookup(h, true)
      const switching = startSwitch(h, review, cli)
      await hold.started
      try {
        // With a dormant source the pending launch is the only thing keeping migration out.
        assert.throws(() => h.checkMigrationIdle(), /Close every Desktop session/)
        // Even valid Git pointers at exactly the reviewed path cannot stand in for the original folder.
        await rename(linked, linked + '-old')
        await linkedWorktree(root, cli, 'topic')
      } finally { hold.release() }
      await assert.rejects(switching, /Review the switch/)
      h.checkMigrationIdle()
      assert.equal((await h.request('desktop:get-state')).activeTabId, created.activeTabId)
    }
    assert.equal(h.spawns.length, 2)
    assert.deepEqual(clipboard.writes, [])
  }))

test('agent switch retains an existing worktree, refuses a subdirectory or missing worktree and ignores resume defaults', () =>
  switchFixture(async (h, root, profile) => {
    const linked = await linkedWorktree(root, 'checkout', 'topic')
    profile.path = linked
    profile.launch = { ...profile.launch, worktree: true }
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Topic', { cli: 'claude' })).activeTabId!
    h.spawns[0]!.emitExit()
    await waitFor(() => h.request('desktop:get-state'), state => state.tabs[0]?.status === 'completed', 'Claude exit')
    const review = await previewSwitch(h, id)
    assert.equal(review.folder, linked)
    const dest = await startSwitch(h, review, 'copilot')
    const last = h.spawns.at(-1)!
    assert.equal(last.cwd, linked)
    assert.ok(!last.args.some(arg => arg.startsWith('--worktree')))
    assert.ok(last.args.some(arg => arg.startsWith('--resume')))
    const tab = (await h.request('desktop:get-state')).tabs.find(tab => tab.id === dest.tabId)!
    const sub = join(linked, 'sub')
    await mkdir(sub)
    const sessionDir = join(root, 'session-state', tab.lastSessionId!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'workspace.yaml'), `cwd: ${sub}\n`)
    await assert.rejects(previewSwitch(h, tab.id), /exact folder/)
    await rename(linked, linked + '-moved')
    await assert.rejects(previewSwitch(h, id))
    assert.equal(h.spawns.length, 2)
  }))

test('agent switch respects tab limits, rejects side chats and reviewers, and can leave an unloaded source asleep', () =>
  switchFixture(async (h, _root, profile, clipboard) => {
    const created = await h.request('desktop:create-tab', 'new', profile.id, 'Main', { cli: 'claude' })
    const main = created.tabs[0]!
    const paired = await h.request('desktop:fork-side-chat', main.id, main.lastSessionId!, 'Side')
    const side = paired.tabs.find(tab => tab.sideChat)!
    await assert.rejects(previewSwitch(h, side.id), /unavailable/)
    await assert.rejects(previewSwitch(h, await h.addBackgroundReviewer(profile.id, main.id)), /unavailable/)
    await h.request('desktop:unload-tab', main.id)
    const review = await previewSwitch(h, main.id)
    const result = await startSwitch(h, review, 'antigravity')
    const tabs = (await h.request('desktop:get-state')).tabs
    assert.equal(tabs.find(tab => tab.id === main.id)?.status, 'dormant')
    assert.equal(tabs.find(tab => tab.id === result.tabId)?.cli, 'antigravity')
    const next = await previewSwitch(h, main.id)
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id, maxSessionTabs: 3 }, EMPTY_COPILOT_CAPABILITIES)
    await assert.rejects(startSwitch(h, next, 'codex'), /Close a session/)
    assert.deepEqual(clipboard.writes, [])
  }))

test('agent switch serializes Desktop worktree cleanup with a source close during launch', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await switchFixture(async (h, root, profile, clipboard) => {
    profile.path = join(root, 'project')
    const source = await startWorktreeSession(h, root, git.path)
    const review = await previewSwitch(h, source.tabId)
    const hold = pauseSwitchLookup(h)
    const switching = startSwitch(h, review, 'claude')
    await hold.started
    try {
      await h.request('desktop:close-tab', source.tabId)
      assert.ok(existsSync(source.worktree))
    } finally { hold.release() }
    await assert.rejects(switching, /unavailable/)
    await h.worktreeCleanups()
    assert.equal(existsSync(source.worktree), false, 'cleanup continues when the switch rolls back')
    assert.equal(h.spawns.length, 1)
    assert.deepEqual(clipboard.writes, [])

    const kept = await startWorktreeSession(h, root, git.path)
    const dest = await startSwitch(h, await previewSwitch(h, kept.tabId), 'claude')
    await h.request('desktop:close-tab', kept.tabId)
    await h.worktreeCleanups()
    assert.ok(existsSync(kept.worktree))
    assert.equal((await h.request('desktop:get-state')).activeTabId, dest.tabId)
  })
})
test('session collections persist across workspaces and CLIs without starting or changing sessions', async () => fixture(async (h, directory) => {
  const primary = createWorkspaceProfile(directory)
  const other = createWorkspaceProfile(join(directory, 'other'))
  primary.tabs = [{ title: 'Plan', lastSessionId: SOURCE }]
  other.tabs = [{ title: 'Review', lastSessionId: SOURCE, cli: 'codex' }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [primary, other], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  h.setUnresolvedCopilot()
  h.createTestWindow()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const edit = (action: unknown) => h.request('desktop:edit-session-collection', action)
  const { rows } = await list()
  assert.equal(rows.length, 2)
  await edit({ type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  for (const row of rows) await edit({ type: 'add', id, sessionId: row.id })
  await edit({ type: 'rename', id, name: 'Ship' })
  await edit({ type: 'pin', id, pinned: true })
  assert.deepEqual((await list(id)).rows, rows)
  const file = join(directory, 'desktop.json')
  const saved = await readDesktopConfig(file)
  assert.deepEqual(saved.profiles.map(profile => profile.tabs[0]?.catalogId).sort(), rows.map(row => row.id).sort())
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(edit({ type: 'remove', id, sessionId: rows[0]!.id }), /disk full/)
  assert.deepEqual((await list(id)).rows, rows)
  await edit({ type: 'pin', id, pinned: false })
  assert.deepEqual((await readDesktopConfig(file)).profiles, saved.profiles)
  await edit({ type: 'remove', id, sessionId: rows[0]!.id })
  await assert.rejects(async () => h.request('desktop:open-desktop-session', rows[0]!.id, id), /no longer/)
  await edit({ type: 'delete', id })
  assert.deepEqual((await list()).rows, rows)
  assert.deepEqual((await readDesktopConfig(file)).profiles, saved.profiles)
  assert.equal(h.spawns.length, 0)
  await fixture(async restored => {
    restored.configure(saved, EMPTY_COPILOT_CAPABILITIES)
    restored.createTestWindow()
    const page = await restored.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
      { collectionId: id, offset: 0, text: '', cli: null, workspaceId: null, status: null })
    assert.deepEqual(page.rows, rows)
    assert.deepEqual(page.collections.map(item => [item.name, item.pinned]), [['Ship', true]])
    assert.equal(restored.spawns.length, 0)
  })
}))

test('a collection keeps a renamed and unloaded session, but never launches an unavailable conversation', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Before', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const row = (await list()).rows[0]!
  await h.request('desktop:edit-session-collection', { type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  await h.request('desktop:edit-session-collection', { type: 'add', id, sessionId: row.id })
  await h.request('desktop:unload-tab', row.tabId!)
  await h.request('desktop:rename-tab', row.tabId!, 'After')
  const before = h.spawns.length
  assert.deepEqual((await list(id)).rows.map(item => [item.title, item.status]), [['After', 'dormant']])
  await h.request('desktop:open-desktop-session', row.id, id)
  await h.request('desktop:close-tab', row.tabId!)
  assert.deepEqual((await list(id)).rows.map(item => [item.id, item.status]), [[row.id, 'closed']])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', row.id, id), /no readable copy/)
  assert.equal(h.spawns.length, before)
}))

test('a collection never follows a tab into a different conversation', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Plan', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const original = (await list()).rows[0]!
  await h.request('desktop:edit-session-collection', { type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  await h.request('desktop:edit-session-collection', { type: 'add', id, sessionId: original.id })
  h.updateSessionId(original.tabId!, FORK)
  assert.notEqual((await list()).rows[0]!.id, original.id)
  assert.deepEqual((await list(id)).rows, [])
  assert.deepEqual((await list(id)).unavailable, [original.id])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', original.id, id), /no longer/)
}))

test('Desktop session catalog records close, keeps the note, and resumes only a readable conversation once', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async (filter = {}) => await harness.request('desktop:list-desktop-sessions', { ...query, ...filter }) as DesktopSessionsPage
  const [original] = (await list()).rows
  assert.ok(original)
  assert.equal(original.title, 'Login recovery')
  assert.equal(original.status, 'running')
  const tab = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!
  await harness.request('desktop:save-session-summary', original.id, 'Follow up on refresh tokens')
  await harness.request('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tab.id)
  assert.equal((await list()).rows[0]?.status, 'running')
  assert.deepEqual((await list({ status: 'closed' })).rows, [])
  await harness.request('desktop:close-tab', tab.id)
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.length, 0)
  const search = { text: 'refresh login', cli: 'copilot', workspaceId: profile.id, status: 'closed' }
  const [closed] = (await list(search)).rows
  assert.equal(closed?.id, original.id)
  assert.equal(closed?.summary, 'Follow up on refresh tokens')
  assert.ok(closed?.closedAt)
  assert.deepEqual((await list({ status: 'open' })).rows, [])

  const before = harness.spawns.length
  await assert.rejects(harness.request('desktop:open-desktop-session', original.id), /no readable copy/)
  assert.equal(harness.spawns.length, before)
  assert.equal((await list()).rows[0]?.status, 'closed')
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: directory } },
  }) + '\n')
  const reopen = () => harness.request('desktop:open-desktop-session', original.id) as Promise<DesktopState>
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await assert.rejects(reopen(), /temporary PTY failure/)
  assert.equal((await harness.request('desktop:get-state') as DesktopState).tabs.length, 0)
  assert.deepEqual((await list()).rows, [closed])
  const [first, second] = await Promise.all([reopen(), reopen()])
  assert.equal(first.activeTabId, second.activeTabId)
  assert.equal(harness.spawns.length, before + 1)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${SOURCE}`))
  assert.deepEqual((await list()).rows.map(row => [row.id, row.status, row.summary]), [
    [original.id, 'running', 'Follow up on refresh tokens'],
  ])
  await harness.flushConfig()
  const reopened = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(reopened.profiles[0]!.tabs[0]?.catalogId, original.id)
  const reopenedTab = first.activeTabId!
  await harness.request('desktop:pop-out-tab', reopenedTab)
  const window = harness.windowFor(reopenedTab)
  const beforeFocus = window.focused
  await reopen()
  assert.equal(window.focused, beforeFocus + 1)
  await assert.rejects(async () => harness.requestIn(reopenedTab, 'desktop:list-desktop-sessions', query), /main window/)
  window.close()
  assert.equal((await list()).rows[0]?.status, 'running', 'redocking does not archive the tab')
}))

test('Desktop lists and opens an individual cold session from another workspace without Copilot', async () => fixture(async (harness, directory) => {
  const primary = createWorkspaceProfile(directory)
  const folder = join(directory, 'another-workspace')
  await mkdir(folder)
  const secondary = createWorkspaceProfile(folder)
  secondary.tabs = [
    { title: 'Codex design', lastSessionId: SOURCE, cli: 'codex' },
    { title: 'Claude tests', lastSessionId: FORK, cli: 'claude' },
    { title: 'Antigravity docs', lastSessionId: null, cli: 'antigravity' },
    { title: 'Private side chat', lastSessionId: null, cli: 'codex', sideChat: true },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [primary, secondary], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.setUnresolvedCopilot()
  harness.createTestWindow()
  const query = { text: '', workspaceId: secondary.id, cli: null, status: 'open', offset: 0 }
  const list = async () => await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage
  const rows = (await list()).rows
  assert.deepEqual(rows.map(row => row.cli).sort(), ['antigravity', 'claude', 'codex'])
  const codex = rows.find(row => row.cli === 'codex')!
  await harness.request('desktop:save-session-summary', codex.id, 'Compare the two APIs')
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find(profile => profile.id === secondary.id)?.tabs[0]?.catalogId, codex.id)
  const state = await harness.request('desktop:open-desktop-session', codex.id) as DesktopState
  assert.equal(state.activeProfileId, secondary.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.lastSessionId, SOURCE)
  assert.equal(state.tabs.length, 1, 'the other cold tabs stay unhydrated')
  assert.deepEqual((await list()).rows.map(row => row.id).sort(), rows.map(row => row.id).sort())
  assert.equal((await list()).rows.find(row => row.id === codex.id)?.summary, 'Compare the two APIs')
}))

test('Desktop keeps closed rows when their provider data or original worktree is unavailable', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const missingWorktree = join(directory, 'removed-worktree')
  const providers = ['claude', 'codex', 'antigravity'] as const
  const closed: ClosedDesktopSession[] = providers.map(cli => ({
    id: randomUUID(), workspaceId: profile.id, workspaceName: profile.name, workspacePath: directory,
    cwd: directory, tab: { title: cli, lastSessionId: randomUUID(), cli }, closedAt: Date.now(),
  }))
  const worktree: ClosedDesktopSession = {
    ...closed[0]!, id: randomUUID(), cwd: missingWorktree,
    tab: { title: 'Removed worktree', lastSessionId: SOURCE, launchWorktreePath: missingWorktree },
  }
  closed.push(worktree)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    sessionArchive: { version: 1, closed, summaries: {} } }, capabilities)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const open = (id: string) => harness.request('desktop:open-desktop-session', id)
  for (const row of closed) await assert.rejects(open(row.id), row === worktree ? /original Git worktree/ : /no readable copy/)
  assert.equal(harness.spawns.length, 0)
  const query = { text: '', workspaceId: null, cli: null, status: 'closed', offset: 0 }
  const result = await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage
  assert.deepEqual(result.rows.map(row => row.id).sort(), closed.map(row => row.id).sort())
}))

test('Desktop resumes a closed session in its recorded subfolder within a linked worktree', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  const worktree = await linkedWorktree(directory, 'linked', 'feature')
  const cwd = join(worktree, 'package')
  await mkdir(cwd)
  harness.createTestWindow()
  const state = await harness.request('desktop:create-tab', 'new', profile.id, 'Worktree package', { worktreePath: worktree }) as DesktopState
  const active = state.tabs.find(tab => tab.id === state.activeTabId)!
  const id = active.lastSessionId!
  assert.ok(id)
  const store = join(directory, 'session-state', id)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'workspace.yaml'), `cwd: ${cwd}\n`)
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: worktree } },
  }) + '\n')
  await waitFor(async () => (await harness.request('desktop:get-state') as DesktopState).tabs.find(tab => tab.id === active.id)?.sessionCwd,
    value => value != null && sameFolderText(value, worktree), 'the tab reports the original worktree root')
  await harness.request('desktop:close-tab', active.id)
  const query = { text: '', workspaceId: null, cli: null, status: 'closed', offset: 0 }
  const [row] = (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  assert.ok(row)
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const [archived] = (saved.sessionArchive as { closed: ClosedDesktopSession[] }).closed
  assert.ok(sameFolderText(archived?.cwd ?? '', cwd))
  await harness.request('desktop:open-desktop-session', row.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${id}`))
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, cwd))
}))

test('Desktop archives and resumes a Copilot worktree first discovered during close', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    worktreeCleanup: 'keep' }, capabilities)
  harness.createTestWindow()
  const state = await harness.request('desktop:create-tab', 'new', profile.id, 'Late worktree', { worktree: true }) as DesktopState
  const active = state.tabs.find(tab => tab.id === state.activeTabId)!
  const name = harness.spawns.at(-1)!.args.find(argument => argument.startsWith('--worktree='))!.slice('--worktree='.length)
  const worktree = await linkedWorktree(directory, name, name)
  const cwd = join(worktree, 'package')
  const sessionId = randomUUID()
  const store = join(directory, 'session-state', sessionId)
  await mkdir(cwd)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'workspace.yaml'), `cwd: ${cwd}\n`)
  assert.equal(active.lastSessionId, null)
  assert.ok(!active.sessionCwd)
  let stopping!: () => void
  let resume!: () => void
  const stopStarted = new Promise<void>(resolve => { stopping = resolve })
  const wait = new Promise<void>(resolve => { resume = resolve })
  harness.blockSessionStop(active.id, wait, stopping)
  const closed = harness.request('desktop:close-tab', active.id)
  try {
    await stopStarted
    writeFileSync(join(store, 'events.jsonl'), JSON.stringify({
      type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } },
    }) + '\n')
  } finally { resume() }
  await closed
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const [row] = (saved.sessionArchive as { closed: ClosedDesktopSession[] }).closed
  assert.ok(row)
  assert.equal(row.tab.lastSessionId, sessionId)
  assert.ok(sameFolderText(row.cwd ?? '', cwd))
  assert.ok(sameFolderText(row.tab.launchWorktreePath ?? '', worktree))
  await harness.request('desktop:open-desktop-session', row.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${sessionId}`))
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, cwd))
}))

test('opening a History session in a project startup has not listed yet keeps that project\'s saved tabs', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = `${directory}-second`; await mkdir(secondPath)
  t.after(() => rm(secondPath, { recursive: true, force: true }))
  const second = createWorkspaceProfile(secondPath)
  const savedThere = '55555555-5555-4555-8555-555555555555'
  profile.tabs = [{ title: 'Shown', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Saved there', lastSessionId: savedThere }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await mkdir(join(directory, 'session-state', FORK), { recursive: true })
  await writeFile(join(directory, 'session-state', FORK, 'workspace.yaml'), `cwd: ${secondPath}\nname: second\n`)
  await writeFile(join(directory, 'session-state', FORK, 'events.jsonl'), `${JSON.stringify({ type: 'user.message', data: { content: 'from history' } })}\n`)
  // Startup waits on the shown tab's process, so the second project is not listed yet.
  let release!: () => void, entered!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  harness.setNextSpawn(() => { entered(); return new Promise<void>((resolve) => { release = resolve }) })
  const startup = harness.restoreSaved()
  await started
  try {
    const opened = await harness.request('desktop:open-session-history', FORK)
    assert.deepEqual(opened.tabs.filter((tab) => tab.workspaceProfileId === second.id).map((tab) => [tab.lastSessionId, tab.status]),
      [[savedThere, 'dormant'], [FORK, 'running']])
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles.find((entry) => entry.id === second.id)!.tabs.map((tab) => tab.lastSessionId), [savedThere, FORK])
  } finally { release(); await startup }
  const after = await harness.request('desktop:get-state')
  assert.equal(after.tabs.filter((tab) => tab.lastSessionId === savedThere).length, 1, 'startup does not list it twice')
}))

test('opening a History session rechecks the session tab limit after its project\'s saved tabs are listed', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = `${directory}-second`; await mkdir(secondPath)
  t.after(() => rm(secondPath, { recursive: true, force: true }))
  const second = createWorkspaceProfile(secondPath)
  const savedThere = '55555555-5555-4555-8555-555555555555'
  profile.tabs = [{ title: 'Shown', lastSessionId: SOURCE, active: true }]
  second.tabs = [{ title: 'Saved there', lastSessionId: savedThere }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), maxSessionTabs: 2, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await mkdir(join(directory, 'session-state', FORK), { recursive: true })
  await writeFile(join(directory, 'session-state', FORK, 'workspace.yaml'), `cwd: ${secondPath}\nname: second\n`)
  await writeFile(join(directory, 'session-state', FORK, 'events.jsonl'), `${JSON.stringify({ type: 'user.message', data: { content: 'from history' } })}\n`)
  await harness.restore()
  assert.equal((await harness.request('desktop:get-state')).tabs.length, 1)
  await assert.rejects(async () => harness.request('desktop:open-session-history', FORK), /no more than 2 can be open/)
  const after = await harness.request('desktop:get-state')
  assert.deepEqual(after.tabs.map((tab) => tab.lastSessionId), [SOURCE, savedThere], 'the saved tab is listed; no third tab is added')
}))

test('unloading a CLI releases its browser and restores its tab on resume', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);profile.defaultResumeMode='new';harness.createTestWindow();
  const id=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const resource=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:unload-tab',id);
  assert.equal((await harness.request<any>('desktop:tools-state')).connections.length,0);
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].tabs[0].pageId,undefined);
  await harness.request('desktop:restart-tab',id);
  await harness.request('desktop:browser-state',resource);
  assert.equal(harness.browserConfigs.length,2);
}))

test('side chat focus and raising a detached session preserve the main panel', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const tools = await harness.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'new' })
  const tabId = tools.projects[0].activeId
  await harness.createSide(profile, first)
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].activeId, tabId)
  const second = (await harness.createMain()).activeTabId!
  await harness.request('desktop:pop-out-tab', second)
  await harness.request('desktop:activate-tab', first)
  await harness.request('desktop:activate-tab', second)
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].activeId, tabId)
}))

test('browser control follows its owner and reconnects after Resume', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  const opened=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const page=opened.projects[0].tabs[0];
  assert.deepEqual(opened.connections.map((entry:any)=>entry.sessionId),[first]);
  const second=(await harness.createMain()).activeTabId!;
  let tools=await harness.request<any>('desktop:tools-state');
  assert.equal(tools.connections.find((entry:any)=>entry.sessionId===first).pageId,page.pageId);
  assert.equal(tools.connections.find((entry:any)=>entry.sessionId===second).pageId,null);
  assert.equal(tools.projects[0].visible,false);
  await harness.request('desktop:activate-tab',first);
  tools=await harness.request<any>('desktop:tools-state');
  assert.deepEqual(tools.connections.map((entry:any)=>entry.sessionId).sort(),[first,second].sort());
  await harness.request('desktop:unload-tab',first);
  assert.deepEqual((await harness.request<any>('desktop:tools-state')).connections.map((entry:any)=>entry.sessionId),[second]);
  await harness.request('desktop:restart-tab',first);
  tools=await harness.request<any>('desktop:tools-state');
  assert.deepEqual(tools.connections.map((entry:any)=>entry.sessionId).sort(),[first,second].sort());
  assert.equal(tools.projects[0].tabs[0].resource,page.resource);
  assert.equal(harness.browserConfigs.length,2,'resume restores the released group');
}))


test('restoration links a saved side chat even when its parent follows it in the saved list', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }, { title: 'Parent', lastSessionId: SOURCE }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.equal(state.tabs.find(tab => tab.sideChat)?.sideParentTabId, state.tabs.find(tab => tab.lastSessionId === SOURCE)?.id)
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'running'], 'a side chat on screen at launch starts with its parent')
}))

test('a failed fresh workspace launch never persists a phantom restore candidate', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await harness.restore()
  await harness.flushConfig()
  const failed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(failed.profiles[0]!.tabs, [])

  const opened = await harness.request('desktop:create-tab', 'new', profile.id)
  await harness.flushConfig()
  const retried = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(retried.profiles[0]!.tabs.map(tab => tab.lastSessionId), [opened.tabs[0]!.lastSessionId])
  await harness.request('desktop:close-tab', opened.activeTabId)
  await harness.flushConfig()
  const closed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(closed.profiles[0]!.tabs, [])
}))

test('manual CLI recheck and update restore only the selected workspace', async () => {
  for (const operation of ['recheck', 'update']) await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    const secondPath = join(directory, 'second'); await mkdir(secondPath)
    const second = createWorkspaceProfile(secondPath)
    second.tabs = [{ title: 'Other workspace', lastSessionId: SOURCE }]
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
    if (operation === 'recheck') await harness.request('desktop:retry-resolution')
    else await harness.maintain('update')
    const state = await harness.request('desktop:get-state')
    assert.equal(state.activeProfileId, profile.id)
    assert.deepEqual(harness.spawns.map(spawn => spawn.cwd), [directory])
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles[1]!.tabs.map(tab => tab.lastSessionId), [SOURCE])
  })
})

test('restoration preserves the saved order of adjacent parent and side-chat pairs', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  const secondParent = '33333333-3333-4333-8333-333333333333'
  const secondSide = '44444444-4444-4444-8444-444444444444'
  profile.tabs = [
    { title: 'Parent 1', lastSessionId: SOURCE },
    { title: 'Side 1', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE },
    { title: 'Parent 2', lastSessionId: secondParent },
    { title: 'Side 2', lastSessionId: secondSide, sideChat: true, sideParentSessionId: secondParent },
  ]
  const expected = profile.tabs.map(tab => tab.lastSessionId)
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), expected)
  assert.equal(state.tabs[1]!.sideParentTabId, state.tabs[0]!.id)
  assert.equal(state.tabs[3]!.sideParentTabId, state.tabs[2]!.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), expected)
}))

test('an empty selected workspace does not replace saved sessions with a new tab at startup', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  second.tabs = [{ title: 'Saved', lastSessionId: SOURCE }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE])
  assert.equal(state.activeProfileId, second.id)
  assert.equal(harness.spawns.length, 1)
}))

test('saved tabs survive an interruption partway through restoring a workspace', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  harness.setNextSpawn(() => { entered(); return new Promise<void>(resolve => { release = resolve }) })
  const restoring = harness.restore()
  await started
  try {
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  } finally { release(); await restoring }
}))

test('quit admission prevents a zero-tab pending creation from spawning', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    harness.beginQuit()
    await assert.rejects(() => harness.createMain(), /shutting down/)
    assert.equal(harness.spawns.length, 0)
  })
})

test('file reveal rejects a syntactically valid but nonexistent session tab', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    await assert.rejects(
      () => harness.request('desktop:reveal-path', 'tab-999', 'C:\\Windows\\notepad.exe'),
      /Invalid session tab/,
    )
  })
})

test('file reveal rejects paths outside the session workspace', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const state = await harness.createMain()
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, join('..', 'outside.txt')), { ok: false, reason: 'outside-workspace' })
    assert.deepEqual(harness.shellCalls, [])
  })
})

test('file links reveal existing workspace files and report missing targets', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const state = await harness.createMain()
    const folder = join(directory, 'folder with spaces')
    const file = join(folder, 'example.txt')
    await mkdir(folder)
    await writeFile(file, 'link fixture')
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, 'folder with spaces/example.txt'), { ok: true })
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, file), { ok: true })
    assert.deepEqual(harness.shellCalls, [
      { action: 'reveal', target: file },
      { action: 'reveal', target: file },
    ])
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, 'missing.txt'), { ok: false, reason: 'missing' })
    assert.equal(harness.shellCalls.length, 2, 'missing targets must not launch Explorer')
    await harness.request('desktop:open-external-url', 'https://example.com/')
    assert.deepEqual(harness.shellCalls[2], { action: 'open', target: 'https://example.com/' })
  })
})

test('desktop:open-file opens a workspace file whose filename contains spaces', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    harness.createTestWindow()
    const state = await harness.createMain()
    const docs = join(directory, 'docs')
    const spacedFile = join(docs, 'my notes.md')
    await mkdir(docs, { recursive: true })
    await writeFile(spacedFile, '# My Notes\nline 2\n')

    assert.deepEqual(await harness.request('desktop:open-file', { tabId: state.activeTabId }, 'docs/my notes.md', { line: 2 }), { ok: true })
    assert.deepEqual(await harness.request('desktop:open-file', { tabId: state.activeTabId }, spacedFile, null), { ok: true })
    const tools = await harness.request('desktop:tools-state', 800) as {
      projects: { profileId: string; tabs: { id: string; kind: string; title: string; file?: { root: string; path: string; line?: number } }[] }[]
    }
    const fileTabs = tools.projects.find(project => project.profileId === profile.id)!.tabs.filter(tab => tab.kind === 'file')
    assert.equal(fileTabs.length, 1, 'relative and absolute paths with spaces open the same file tab')
    assert.equal(fileTabs[0]!.title, 'my notes.md')
    assert.equal(fileTabs[0]!.file?.path, 'docs/my notes.md')
    const read = await harness.request('desktop:file-read', profile.id, fileTabs[0]!.id, null) as { status: string; kind?: string; text?: string }
    assert.equal(read.status, 'ok')
    assert.equal(read.kind, 'markdown')
    assert.equal(read.text, '# My Notes\nline 2\n')
  })
})

test('Copy file verifies the native write and refuses stale tabs, links and changed profiles', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const clipboard = h.mockFileClipboard()
  const open = async (path: string) => {
    assert.deepEqual(await h.request('desktop:open-file', { profileId: profile.id, folder: directory }, path, null), { ok: true })
    const tools = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-state', 800)
    const id = tools.projects[0]!.activeId
    const read = await h.request<{ revision: string; copyable: boolean }>('desktop:file-read', profile.id, id, null)
    return { ...read, id, copy: () => h.request('desktop:file-command', profile.id, id, 'copy-file', read.revision) }
  }
  const path = join(directory, 'report #1.txt')
  await writeFile(path, 'report')
  await mkdir(join(directory, 'data'))
  await writeFile(join(directory, 'data', 'note.txt'), 'note')
  const report = await open('report #1.txt')
  assert.equal(report.copyable, true)
  clipboard.ignore = true
  await assert.rejects(report.copy(), /confirm/)
  assert.equal(clipboard.uri, 'file:///sentinel')
  clipboard.ignore = false
  await report.copy()
  assert.equal(clipboard.uri, pathToFileURL(path).href)
  await rename(path, path + '.old')
  await assert.rejects(report.copy(), /changed/)
  await writeFile(path, 'edited')
  await assert.rejects(report.copy(), /changed/)
  const note = await open('data/note.txt')
  await assert.rejects(report.copy(), /Select the file/)
  const pending = assert.rejects(note.copy(), /Select the file/)
  await h.request('desktop:tools-action', profile.id, { type: 'select', id: report.id })
  await pending
  await h.request('desktop:tools-action', profile.id, { type: 'select', id: note.id })
  await rename(join(directory, 'data'), join(directory, 'original'))
  await symlink(join(directory, 'original'), join(directory, 'data'), 'junction')
  await assert.rejects(note.copy(), /changed/)
  const linked = await h.request<{ copyable: boolean }>('desktop:file-read', profile.id, note.id, null)
  assert.equal(linked.copyable, false)
  Object.assign(profile, { path: null, wsl: { name: 'Test', guid: 'test', root: '/home/test' } })
  await assert.rejects(note.copy(), /local workspace/)
  assert.equal(clipboard.writes, 2)
}))

test('WSL file copy stays bound to the active tab, distribution and latest request', async () => fixture(async h => {
  const target = { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/test' }
  const profile = createWorkspaceProfile(target)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const clipboard = h.mockFileClipboard()
  const revision = 'a'.repeat(64)
  let duringProof: () => unknown = () => { throw Error('Unexpected proof') }
  h.stubWsl(async (_id, request) => {
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'read') return { status: 'ok', kind: 'text', text: 'abc', revision, size: 3 }
    if (request.op !== 'file-proof') throw Error('Unexpected request')
    await duringProof()
    return { size: 3, sha256: '0'.repeat(64) }
  }, path => path)
  const open = async (path: string) => {
    assert.deepEqual(await h.request('desktop:open-file', { profileId: profile.id, folder: target.root }, path, null), { ok: true })
    const tools = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-state', 800)
    return tools.projects[0]!.activeId
  }
  const other = await open('other.txt')
  const id = await open('test.txt')
  const read = await h.request<{ copyable: boolean }>('desktop:file-read', profile.id, id, null)
  const copy = () => h.request('desktop:file-command', profile.id, id, 'copy-file', revision)
  assert.equal(read.copyable, process.platform === 'win32')
  if (process.platform !== 'win32') {
    await assert.rejects(copy(), /unavailable/)
    return
  }
  const select = (id: string) => h.request('desktop:tools-action', profile.id, { type: 'select', id })
  duringProof = () => select(other)
  await assert.rejects(copy(), /Select the file/)
  await assert.rejects(copy(), /Select the file/)
  await select(id)
  const text = h.mockSwitchClis()
  duringProof = () => h.request('desktop:file-command', profile.id, id, 'copy-path')
  await assert.rejects(copy(), /newer copy/)
  assert.deepEqual(text.writes, ['/home/test/test.txt'])
  duringProof = () => { profile.wsl!.guid = '22222222-2222-3333-4444-555555555555' }
  await assert.rejects(copy(), /unavailable|Select the file/)
  assert.equal(clipboard.writes, 0)
}))

test('profile permission edits affect new sessions but restart preserves an existing session permission', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const opened = await harness.createMain()
    profile.permissionPreset = 'full-access'

    const restarted = await harness.request('desktop:restart-tab', opened.activeTabId)

    assert.equal(harness.spawns.length, 2)
    assert.ok(!harness.spawns[1]!.args.includes('--allow-all'))
    assert.equal(restarted.tabs[0]?.sessionPermissionPreset, 'default')
  })
})

test('default auto-resume mints an id when it actually starts a fresh session', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const opened = await harness.createMain()
    const sessionId = opened.tabs[0]?.lastSessionId
    assert.ok(sessionId)
    assert.ok(harness.spawns[0]?.args.includes(`--session-id=${sessionId}`))

    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"auto","allowAllPermissions":false}}\n')
    harness.spawns[0]!.emitData('\u001b[?25h')
    const changed = await waitFor(() => harness.request('desktop:get-state'), state => state.tabs[0]?.sessionPermissionMode === 'assisted',
      'the permission monitor reads the newly created session log')
    assert.equal(changed.tabs[0]?.sessionPermissionMode, 'assisted')
  })
})

test('restored sessions use their persisted permission instead of the current profile default', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.defaultResumeMode = 'new'
    profile.tabs = [{ title: 'Existing', lastSessionId: SOURCE, sessionPermissionPreset: 'full-access' }]

    await harness.restore()
    const state = await harness.request('desktop:get-state')

    assert.ok(harness.spawns[0]!.args.includes('--allow-all'))
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--available-tools=')))
    assert.equal(state.tabs[0]?.sessionPermissionPreset, 'full-access')
  })
})

test('structured permission events update only the session and resume without replaying mode as a baseline flag', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const tabId = opened.activeTabId!

    const sessionId = opened.tabs[0]!.lastSessionId!
    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"on","allowAllPermissions":true}}\n')
    harness.spawns[0]!.emitData('\u001b[?25h')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const changed = await harness.request('desktop:get-state')

    assert.equal(profile.permissionPreset, 'read-only')
    assert.equal(changed.tabs[0]?.sessionPermissionPreset, 'read-only')
    assert.equal(changed.tabs[0]?.sessionPermissionMode, 'allow-all')
    assert.equal(harness.spawns.length, 1)

    const restarted = await harness.request('desktop:restart-tab', tabId)
    assert.equal(restarted.tabs[0]?.lastSessionId, sessionId)
    assert.equal(restarted.tabs[0]?.sessionPermissionPreset, 'read-only')
    assert.equal(restarted.tabs[0]?.sessionPermissionMode, 'allow-all')
    assert.equal(harness.spawns.length, 2)
    assert.ok(!harness.spawns[1]!.args.includes('--allow-all'))
    assert.ok(harness.spawns[1]!.args.some((arg) => arg.startsWith('--available-tools=')))
  })
})

test('side-chat runtime mode is displayed but never persisted or replayed as a launch flag', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    const sideId = opened.activeTabId!
    const sessionDirectory = join(directory, 'session-state', FORK)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"on","allowAllPermissions":true}}\n')
    harness.spawns[1]!.emitData('\u001b[?25h')
    // The permission monitor attaches and reads the log asynchronously (output starts a read; it also polls): wait for
    // the mode rather than for a fixed time a slow runner can miss.
    const changed = await waitFor(() => harness.request('desktop:get-state'),
      (state) => state.tabs.find((tab) => tab.id === sideId)?.sessionPermissionMode === 'allow-all', 'side chat shows allow-all')
    assert.equal(changed.tabs.find((tab) => tab.id === sideId)?.sessionPermissionMode, 'allow-all')
    assert.equal(profile.tabs.find((tab) => tab.sideChat)?.sessionPermissionMode, undefined)

    await harness.request('desktop:restart-tab', sideId)
    assertRestricted(harness.spawns[2]!.args)
  })
})

test('remote tabs are never persisted as restorable local sessions', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    capabilities.remoteSessions = true
    const state = await harness.request('desktop:connect-remote-session', 'remote-session-1')
    assert.equal(state.tabs[0]?.remote, true)
    assert.equal(state.tabs[0]?.sessionPermissionPreset, null)
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--available-tools=')))
    assert.deepEqual(profile.tabs, [])
  })
})

test('a fresh worktree launch carries no --session-id, a --name only when named, and adopts the id the CLI writes to the store', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.launch = { ...profile.launch, worktree: true }
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
    const opened = await harness.createMain()
    const args = harness.spawns[0]!.args
    const worktreeArg = args.find((arg) => arg.startsWith('--worktree='))
    assert.ok(worktreeArg, args.join(' '))
    const worktreeName = worktreeArg.slice('--worktree='.length)
    assert.match(worktreeName, /^desktop-[a-z0-9-]+-[0-9a-f]{6}$/, 'the desktop names the worktree')
    assert.ok(!args.some((arg) => arg.startsWith('--name=')), 'nobody named the startup session, so Copilot names it')
    assert.equal(opened.tabs[0]?.autoTitle, true)
    assert.ok(!args.some((arg) => arg.startsWith('--session-id=')), 'Copilot refuses --session-id with --worktree')
    assert.ok(!args.some((arg) => arg.startsWith('--resume')), 'a fresh launch does not resume')
    assert.equal(opened.tabs[0]?.lastSessionId, null)

    // The CLI picks the id and writes the session's log under COPILOT_HOME, which the fixture points at `directory`.
    const sessionId = '99999999-9999-4999-8999-999999999999'
    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: join(directory, 'project.worktrees', worktreeName) } } }) + '\n'
      + '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"auto","allowAllPermissions":false}}\n')
    let state = opened
    for (let attempt = 0; attempt < 60 && state.tabs[0]?.lastSessionId !== sessionId; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      state = await harness.request('desktop:get-state')
    }
    assert.equal(state.tabs[0]?.lastSessionId, sessionId, 'the tab learned its id from the store')
    harness.spawns[0]!.emitData('\u001b[?25h')
    for (let attempt = 0; attempt < 30 && state.tabs[0]?.sessionPermissionMode !== 'assisted'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      state = await harness.request('desktop:get-state')
    }
    assert.equal(state.tabs[0]?.sessionPermissionMode, 'assisted', 'the permission monitor follows the discovered session')
  })
})

/** Copilot keeps a session's name in `<COPILOT_HOME>/session-state/<id>/workspace.yaml`; the fixture's COPILOT_HOME is `directory`. */
async function writeSessionName(directory: string, sessionId: string, name: string): Promise<void> {
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `id: ${sessionId}\nname: ${name}\nuser_named: false\n`)
}

async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string, timeoutMs = 8_000): Promise<T> {
  const end = Date.now() + timeoutMs
  let value = await read()
  while (!done(value)) {
    if (Date.now() > end) throw new Error(`Timed out: ${label} (last: ${JSON.stringify(value)})`)
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  return value
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('Enter appends Git cursor context once to an ordinary prompt and holds subsequent keys until submission', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const opened = await harness.createMain()
  const id = opened.activeTabId!
  const spawn = harness.spawns[0]!
  const context = 'Git panel cursor context\nFile: src/a.ts\nCursor: new line 42\n> +needed()'
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await harness.request('desktop:write-tab', id, 'why is this code needed?')
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: true })
  assert.equal(spawn.written.length, 2)
  assert.equal(spawn.written[0], 'why is this code needed?')
  assert.equal(spawn.written[1], `\x1b[200~\n\n${context}\x1b[201~`)
  await harness.request('desktop:write-tab', id, 'next draft')
  assert.equal(spawn.written.length, 2, 'new keys cannot become part of the context paste')
  await waitFor(() => spawn.written.length, value => value === 4, 'cursor prompt submitted')
  assert.deepEqual(spawn.written.slice(-2), ['\r', 'next draft'])
  await harness.request('desktop:write-tab', id, '\x03')
  for (const question of ['', '/help', '!git status', 'question\x1b[D', '\t']) {
    await harness.request('desktop:write-tab', id, question)
    const before: number = spawn.written.length
    assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
    assert.deepEqual(spawn.written.slice(before), ['\r'], `native Enter: ${JSON.stringify(question)}`)
  }
  spawn.emitData('\x1b[?2004l')
  await harness.request('desktop:write-tab', id, 'no bracketed paste')
  const before = spawn.written.length
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written.slice(before), ['\r'], 'no unsafe multiline fallback')
  spawn.emitData('\x1b[?2004h')
  await harness.request('desktop:write-tab', id, 'no cursor reference')
  const noContext = spawn.written.length
  await harness.request('desktop:write-tab', id, '\r')
  assert.deepEqual(spawn.written.slice(noContext), ['\r'], 'a closed panel preserves native submission')
  spawn.emitData('Allow this command?')
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.status, 'approval-needed')
  await harness.request('desktop:write-tab', id, 'yes')
  const approval = spawn.written.length
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written.slice(approval), ['\r'], 'approval input never receives code context')
}))

for (const where of ['host', 'wsl'] as const) {
  /** An idle Copilot session with `src/a.ts` open in its Git panel. */
  const notesPanel = async (h: Harness, directory: string) => {
    const wsl = where === 'wsl'
    const { profile, capabilities } = configure(h, directory)
    const project = wsl ? createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default') : profile
    project.defaultResumeMode = 'new'
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [project], activeProfileId: project.id }, capabilities)
    h.createTestWindow()
    const id = wsl ? await h.createWslCopilot(project.id) : (await h.createMain()).activeTabId!
    h.notesRepo(id, wsl ? '/home/u/repo' : 'C:\\work\\repo')
    const tools = await h.request<any>('desktop:tools-action', project.id, { type: 'add', kind: 'git' })
    const report = { profileId: project.id, toolTabId: tools.projects[0].tabs.at(-1).id, repoId: 'repo-1', path: 'src/a.ts', staged: false, wholeFile: false }
    await h.request('desktop:git-diff-context', report)
    const spawn = h.spawns.at(-1)!
    const rule = '─'.repeat(78)
    const draw = (rows: string[], hint: string) => spawn.emitData('\x1b[2J\x1b[H' + [rule, `❯ ${rows[0] ?? ''}`, ...rows.slice(1).map(row => '  ' + row), rule,
      ` Interactive · Manual Approval · ${hint}   Claude Sonnet 5.5 · Medium`].join('\r\n')
      // The click on Add notes took the focus, so Copilot hides its cursor and leaves it after the footer.
      + '\x1b[?25l')
    spawn.emitData('\x1b[?2004h')
    draw([], '/ commands')
    await pause(400)
    return {
      id, spawn, report,
      ask: (asked: unknown = report) => h.request<GitNotesRequestOutcome>('desktop:git-notes-request', asked, id),
      typed: () => waitFor(() => spawn.written.length, count => count > 0, 'the request is typed'),
      /** The end of the paste, as a box shorter than it shows it. */
      echo: () => draw(/\x1b\[200~([\s\S]*)\x1b\[201~/.exec(spawn.written.join(''))![1]!.replace(/\s+/g, ' ').match(/.{1,70}/g)!.slice(-6), '@ files/sessions'),
    }
  }

  test(`Add notes types and submits the request itself (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed, echo } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    assert.equal(spawn.written.length, 1)
    assert.match(spawn.written[0]!, /^\x1b\[200~[\s\S]*src\/a\.ts[\s\S]*\x1b\[201~$/)
    assert.ok(spawn.written[0]!.includes(where === 'wsl' ? '/home/u/repo' : 'C:\\work\\repo'))
    assert.equal(spawn.written[0]!.includes('sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER"'), where === 'wsl' || process.platform !== 'win32')
    const second = await ask()
    assert.equal(second.result, 'refused', 'a double click sends one request')
    await h.request('desktop:write-tab', id, 'next')
    await pause(200)
    assert.equal(spawn.written.length, 1, 'no Enter before the box shows the request, and typed keys wait')
    echo()
    assert.deepEqual(await outcome, { result: 'sent' })
    assert.deepEqual(spawn.written.slice(1), ['\r', 'next'])
  }))

  test(`Add notes never submits after the panel moves to another diff (${where})`, async () => fixture(async (h, directory) => {
    const { spawn, report, ask, typed, echo } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    await h.request('desktop:git-diff-context', { ...report, path: 'src/b.ts' })
    echo()
    assert.deepEqual(await outcome, { result: 'changed' })
    await pause(200)
    assert.equal(spawn.written.length, 1)
  }))

  if (where === 'host') test(`Add notes returns all held typing when the conversation switches (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed } = await notesPanel(h, directory)
    h.updateSessionId(id, '11111111-1111-4111-8111-111111111111')
    const outcome = ask()
    await typed()
    const paste = 'p'.repeat(4_200)
    await h.request('desktop:write-tab', id, `\x1b[200~${paste}\x1b[201~`)
    await h.request('desktop:write-tab', id, ' please also explain the tests')
    h.updateSessionId(id, '22222222-2222-4222-8222-222222222222')
    assert.deepEqual(await outcome, { result: 'changed', typed: true })
    await pause(200)
    assert.equal(spawn.written.length, 1, 'nothing reaches the other conversation')
    const all = `${paste} please also explain the tests`
    const shown = async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.unsentInput
    const revision = await shown()
    assert.equal(typeof revision, 'number', 'the session says it has unsent text')
    assert.ok(!JSON.stringify(await h.request('desktop:get-state')).includes(paste), 'the text itself is not broadcast')
    assert.equal(await h.request('desktop:unsent-input', id), all)
    await h.request('desktop:dismiss-unsent-input', id, revision! - 1)
    assert.equal(await h.request('desktop:unsent-input', id), all, 'text added after the shown one is not dismissed')
    await h.request('desktop:dismiss-unsent-input', id, revision)
    assert.equal(await shown(), undefined)
    assert.equal(await h.request('desktop:unsent-input', id), '')
  }))

  // It waits in real time, so once: the submit controller has its own tests.
  if (where === 'wsl') test(`Add notes leaves an unconfirmed request for the person to send (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    await h.request('desktop:write-tab', id, 'also explain the tests')
    assert.deepEqual(await outcome, { result: 'pasted', typed: true })
    assert.equal(await h.request('desktop:unsent-input', id), 'also explain the tests')
    assert.equal(spawn.written.length, 1, 'no Enter and no Ctrl+C')
    await h.request('desktop:write-tab', id, '\r')
    assert.deepEqual(spawn.written.slice(1), ['\r'], 'the keyboard works again')
  }))

  test(`Add notes types nothing over a draft or for a diff the session would not read (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, ask } = await notesPanel(h, directory)
    assert.equal((await ask({ ...report, path: 'src/b.ts' })).result, 'refused')
    await assert.rejects(async () => ask({ ...report, repoId: '../x' }), /Invalid repository/)
    await assert.rejects(async () => h.request('desktop:git-notes-request', report, 'nope'), /Invalid notes request/)
    await h.request('desktop:write-tab', id, 'my draft')
    const outcome = await ask()
    assert.ok(outcome.result === 'paste')
    assert.equal(outcome.reason, 'draft')
    assert.match(outcome.prompt, /src\/a\.ts/)
    assert.deepEqual(spawn.written, ['my draft'])
  }))
}

test('only the owning document can submit Git context to a WSL session', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = await h.createWslCopilot(profile.id)
  const second = await h.createWslCopilot(profile.id)
  await h.requestSettings('desktop-settings:update-preferences', { multipleDocuments: true })
  const spawn = h.spawns[0]!
  const rule = '─'.repeat(32)
  spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H' + [rule, '❯', rule, '← open sidebar · Interactive · Manual Approval · / commands'].join('\r\n'))
  await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === first)?.screenActivity,
    value => value === 'idle', 'first WSL prompt ready')
  await h.requestIn(first, 'desktop:write-tab', first, 'Explain this line')
  const enter = ['\r', 'Git context']
  assert.deepEqual(await h.request('desktop:write-tab', first, ...enter), { gitCursorContextAttached: false })
  assert.deepEqual(await h.requestIn(second, 'desktop:write-tab', first, ...enter), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written, ['Explain this line'])
  assert.deepEqual(await h.requestIn(first, 'desktop:write-tab', first, ...enter), { gitCursorContextAttached: true })
  await waitFor(() => spawn.written.at(-1), value => value === '\r', 'only the owning CLI submits')
  assert.match(spawn.written.join(''), /Git context/)
  assert.deepEqual(h.spawns[1]!.written, [])
}))

test('only Settings can forget saved meeting permissions', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const path = join(directory, 'meeting-change-grants.json')
  await writeFile(path, JSON.stringify({ version: 1, folders: ['existing'] }))
  await assert.rejects(async () => h.request('desktop-settings:clear-meeting-permissions'), /untrusted renderer/i)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).folders, ['existing'])
  await h.requestSettings('desktop-settings:clear-meeting-permissions')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 3, folders: [] })
}))

test('WSL Git context supersedes a review and tracks input held during the paste', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const intent = new WslReviewIntent()
  const id = await h.createWslCopilot(profile.id, intent)
  const spawn = h.spawns[0]!
  const write = (text: string) => h.request('desktop:write-tab', id, text)
  const capture = () => intent.capture('review-meeting')!.current
  const rule = '─'.repeat(32)
  const redraw = async (footer: string, activity: string) => {
    spawn.emitData('\x1b[2J\x1b[H' + [rule, '❯', rule, footer].join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === activity, 'WSL prompt ' + activity)
  }
  spawn.emitData('\x1b[?2004h')
  await write('/review-meeting original\r')
  const current = capture()
  assert.ok(current && current())
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw('← open sidebar · Interactive · Manual Approval · / commands', 'idle')
  await write('explain this diff')
  const block = 'Selection: new lines 1–100\n' + ('+' + 'x'.repeat(77) + '\n').repeat(100)
  assert.deepEqual(await h.request('desktop:write-tab', id, '\r', block), { gitCursorContextAttached: true })
  assert.equal(spawn.written.at(-1), `\x1b[200~\n\n${block}\x1b[201~`)
  assert.equal(current(), false, 'the previous request expires before delayed Enter')
  const pending = capture()
  await write('/review-meeting queued\r')
  assert.equal(pending(), true, 'held input has not reached the terminal')
  await waitFor(() => spawn.written.at(-1), text => text === '/review-meeting queued\r', 'queued submission')
  assert.equal(pending(), false)
  const queued = capture()
  assert.ok(queued && queued())
  await write('\x03')
  assert.equal(queued(), false)
}))

const approvalAnswers = {
  key: ['1'],
  Enter: ['\r'],
  feedback: ['\x1b[B', '\t', ..."don't use rm!", '\x7f', '.', '\r'],
  Escape: ['\x1b'],
}
for (const cli of SESSION_CLIS) for (const [label, answer] of Object.entries(approvalAnswers)) test(
  'WSL ' + cli + ' keeps the attachment recipient guard after approval by ' + label, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const id = await h.createWslCli(profile.id, cli)
  const spawn = h.spawns[0]!
  const write = (data: string) => h.request('desktop:write-tab', id, data)
  const redraw = async (activity: 'working' | 'idle' | 'approval-needed') => {
    const rule = '─'.repeat(32)
    const working = activity === 'working'
    const lines = activity === 'approval-needed' ? ['Allow this command?', '❯ 1. Yes', '2. No'] : {
      copilot: [rule, '❯', rule, working ? '● Working esc esc edit prompt' : '← open sidebar · Interactive · Manual Approval · / commands'],
      codex: [working ? '• Working (3s • esc to interrupt)' : '', rule, '›', rule, '? for shortcuts'],
      claude: [rule, '❯', rule, working ? 'esc to interrupt' : '? for shortcuts'],
      antigravity: [rule, '>', rule, working ? 'esc to cancel' : 'auto · Gemini 4 Neon · high'],
    }[cli]
    spawn.emitData('\x1b[2J\x1b[H' + lines.join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === activity, cli + ' ' + activity)
  }
  spawn.emitData('\x1b[?2004h')
  await redraw('idle')
  for (const command of ['\x1b[A', '/resume']) {
    await write(command)
    await write('\r')
    await redraw('working')
    await redraw('idle')
    await write('run tests')
    await write('\r')
    await redraw('working')
    await redraw('approval-needed')
    const before = spawn.written.length
    for (const key of answer) await write(key)
    assert.deepEqual(spawn.written.slice(before), answer)
    await redraw('working')
    await redraw('idle')
    await pause(2_050) // Wait out the ordinary post-submit guard.
    if (command === '/resume') assert.throws(() => h.wslAttachmentDraft(id), /intended conversation/)
    else {
      const draft = h.wslAttachmentDraft(id)
      assert.ok(draft.empty)
      assert.ok(draft.confirmRecipient)
    }
  }
}))

test('WSL Git context requires a current idle Copilot prompt and survives neither approvals nor recipient changes', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const id = await h.createWslCopilot(profile.id)
  const spawn = h.spawns[0]!
  const write = (data: string) => h.request('desktop:write-tab', id, data)
  const enter = () => h.request('desktop:write-tab', id, '\r', 'Git context')
  const rule = '─'.repeat(32)
  const redraw = async (footer: string, expected: string | undefined) => {
    spawn.emitData('\x1b[2J\x1b[H' + [rule, '❯', rule, footer].join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === expected, 'Linux Copilot screen ' + footer)
  }
  const idle = '← open sidebar · Interactive · Manual Approval · / commands'
  const refused = async () => {
    await write('draft')
    const before = spawn.written.length
    assert.deepEqual(await enter(), { gitCursorContextAttached: false })
    assert.deepEqual(spawn.written.slice(before), ['\r'])
  }
  spawn.emitData('\x1b[?2004h')
  await redraw(idle, 'idle')
  await redraw('Thinking (Esc to cancel)', undefined)
  await refused()
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('\x1b[A')
  assert.deepEqual(await enter(), { gitCursorContextAttached: false }, 'history recall keeps its native Enter')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('fresh question after history recall')
  assert.deepEqual(await enter(), { gitCursorContextAttached: true })
  await waitFor(() => spawn.written.at(-1), value => value === '\r', 'fresh prompt submitted')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  spawn.emitData('\x1b[?2004l')
  await refused()
  spawn.emitData('\x1b[?2004h')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('/model')
  assert.deepEqual(await enter(), { gitCursorContextAttached: false })
  await redraw('Enter to select · Esc to cancel', undefined)
  await refused()
  await write('\x03')
  await redraw('● Working esc esc edit prompt', 'working')
  h.updateSession(id, 'approval')
  await write('y')
  await redraw(idle, 'idle')
  await write('question after approval')
  assert.deepEqual(await enter(), { gitCursorContextAttached: true })
  assert.equal(spawn.written.at(-1), '\x1b[200~\n\nGit context\x1b[201~')
  await write('held keys')
  h.updateSessionId(id, FORK)
  await pause(400)
  assert.equal(spawn.written.at(-1), '\x1b[200~\n\nGit context\x1b[201~', 'no Enter or replay to another recipient')
}))

test('a process restart during a Git context paste cannot submit or replay input into the replacement process', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const opened = await harness.createMain()
  const id = opened.activeTabId!
  const old = harness.spawns[0]!
  old.emitData('\x1b[?2004h <- open sidebar\r\n')
  await harness.request('desktop:write-tab', id, 'why is this needed?')
  await harness.request('desktop:write-tab', id, '\r', 'Git panel cursor context')
  await harness.request('desktop:write-tab', id, 'queued input')
  // The restart's setup outlasts the paste's 300 ms wait for its Enter, as on a slow machine; the old process still runs.
  let setUp!: () => void
  harness.blockSpawnPlan(new Promise<void>(resolve => { setUp = resolve }))
  const restarted = harness.request('desktop:restart-tab', id)
  await pause(400)
  setUp()
  await restarted
  await pause(400)
  assert.equal(old.written.length, 2, 'the old process received only the draft and paste')
  assert.deepEqual(harness.spawns[1]?.written, [], 'no old Enter or queued keys reach the replacement')
}))

test('failed restart setup restores pending input only to the original live process',async()=>{
  for(const kind of ['context','task','command','rename'])await fixture(async(h,directory)=>{
    const {profile}=configure(h,directory);profile.defaultResumeMode='new'
    const opened=await h.createMain(),id=opened.activeTabId!,old=h.spawns[0]!
    old.emitData('\x1b[?2004h <- open sidebar\r\n')
    await pause(1_650)
    if(kind==='context'){
      await h.request('desktop:write-tab',id,'person draft')
      assert.deepEqual(await h.request('desktop:write-tab',id,'\r','Git cursor context'),{gitCursorContextAttached:true})
    }else if(kind==='task')assert.equal(h.composedPaste(id).result,'sent')
    else if(kind==='command')assert.equal(h.composedCommand(id),true)
    else{
      await writeSessionName(directory,opened.tabs[0]!.lastSessionId!,'Original name');await h.refreshNames()
      await h.request('desktop:rename-tab',id,'Pending rename')
      await waitFor(()=>old.written,w=>w.includes('/rename Pending rename'),'rename paste')
    }
    await h.request('desktop:write-tab',id,' held person keys')
    const pasted=[...old.written]
    let rejectSetup!:(error:Error)=>void
    h.blockSpawnPlan(new Promise<void>((_,reject)=>{rejectSetup=reject}))
    const restart=h.request('desktop:restart-tab',id)
    const rejected=assert.rejects(restart,/setup failed/)
    await pause(450)
    assert.deepEqual(old.written,pasted,`${kind}: no Enter or held keys during setup`)
    assert.equal(h.composedPaste(id).result,'busy','no new composed submission during transition')
    assert.equal(h.composedCommand(id),false)
    rejectSetup(new Error('setup failed'));await rejected
    await waitFor(()=>old.written,w=>w.at(-1)===' held person keys',`${kind}: original input restored`)
    assert.deepEqual(old.written,[...pasted,'\r',' held person keys'],`${kind}: exactly one original submission`)
    assert.equal(h.spawns.length,1,'healthy process is retained')
    await h.request('desktop:write-tab',id,' after recovery')
    assert.equal(old.written.at(-1),' after recovery','new input is not held indefinitely')
  })
})

test('slow unload and close cancel pending Enter before stopping the process',async()=>{
  for(const action of ['unload','close'])await fixture(async(h,directory)=>{
    const {profile}=configure(h,directory);profile.defaultResumeMode='new'
    const opened=await h.createMain(),id=opened.activeTabId!,old=h.spawns[0]!
    old.emitData('\x1b[?2004h <- open sidebar\r\n')
    await h.request('desktop:write-tab',id,'original draft')
    await h.request('desktop:write-tab',id,'\r','Git cursor context')
    await h.request('desktop:write-tab',id,' held person keys')
    let release!:()=>void,started!:()=>void
    const stopping=new Promise<void>(resolve=>{started=resolve})
    h.blockSessionStop(id,new Promise<void>(resolve=>{release=resolve}),started)
    const transition=h.request(`desktop:${action}-tab`,id)
    try{
      await stopping;await pause(450)
      assert.equal(old.written.length,2,`${action}: neither Enter nor held keys reach the stopping process`)
    }finally{release();await transition}
    assert.equal(old.written.length,2,`${action}: no replay after stop`)
  })
})

test('close requested during failed restart setup wins over restoring pending input',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.defaultResumeMode='new'
  const opened=await h.createMain(),id=opened.activeTabId!,old=h.spawns[0]!
  old.emitData('\x1b[?2004h <- open sidebar\r\n')
  await h.request('desktop:write-tab',id,'original draft')
  await h.request('desktop:write-tab',id,'\r','Git cursor context')
  await h.request('desktop:write-tab',id,'held keys')
  let rejectSetup!:(error:Error)=>void
  h.blockSpawnPlan(new Promise<void>((_,reject)=>{rejectSetup=reject}))
  const rejected=assert.rejects(h.request('desktop:restart-tab',id),/setup failed/)
  const close=h.request('desktop:close-tab',id)
  await pause(400);rejectSetup(new Error('setup failed'));await rejected;await close;await pause(350)
  assert.equal(old.written.length,2,'close never restores pending Enter or keys')
  assert.equal(h.spawns.length,1)
  assert.equal((await h.request('desktop:get-state')).tabs.length,0)
}))

test('failed restart setup never restores held input after a native conversation switch',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=(id:string)=>join(directory,'session-state',id,'events.jsonl'),line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  for(const id of [SOURCE,FORK]){await mkdir(dirname(path(id)),{recursive:true});await writeFile(path(id),line('session.start',{sessionId:id,startTime:new Date().toISOString()}))}
  await h.restoreSaved();const id=(await h.request('desktop:get-state')).activeTabId!,old=h.spawns[0]!
  h.configureBinding(id,7700,[7700]);await writeFile(join(dirname(path(SOURCE)),'inuse.7700.lock'),'');await h.refreshRecords(id)
  old.emitData('\x1b[?2004h <- open sidebar\r\n');await pause(1650)
  h.deferTaskEnter();h.queueMeetingDelivery(id,'post','Original A handoff');await h.pumpMeetingDelivery()
  assert.ok(old.written.some(text=>text.includes('Original A handoff')))
  await h.request('desktop:write-tab',id,'held A keys');const pasted=[...old.written]
  let rejectSetup!:(error:Error)=>void
  h.blockSpawnPlan(new Promise<void>((_,reject)=>{rejectSetup=reject}))
  const rejected=assert.rejects(h.request('desktop:restart-tab',id),/setup failed/)
  try{
    await writeFile(join(dirname(path(FORK)),'inuse.7700.lock'),'')
    await appendFile(path(FORK),line('session.resume',{resumeTime:new Date().toISOString()})+line('user.message',{content:'B person request',interactionId:'person-in-B'}))
    const started=await h.meetingCommand(id,'start',FORK)
    assert.equal(started.ok,true,started.message)
    assert.equal((await h.request('desktop:get-state')).tabs.find(t=>t.id===id)?.lastSessionId,FORK)
    await h.request('desktop:write-tab',id,'B draft')
  }finally{rejectSetup(new Error('setup failed'));await rejected}
  h.flushTaskEnter();await pause(400)
  assert.deepEqual(old.written,[...pasted,'B draft'],'no old Enter, Ctrl+C or A keys reach B')
  // This fixture's meeting was never opened, so once uncertain its entry is settled as a closed meeting's would be. Never still in flight.
  const old_handoff=(await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.sessionId===SOURCE)
  assert.ok(old_handoff===undefined||old_handoff.state==='uncertain',`cancelled callback reconciles the old handoff, not ${old_handoff?.state}`)
}))

test('a command dialog keeps out every automatic sender, not only meetings, until it is closed',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=join(directory,'session-state',SOURCE,'events.jsonl')
  await mkdir(dirname(path),{recursive:true});await writeFile(path,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const id=(await h.request('desktop:get-state')).activeTabId!,pty=h.spawns[0]!
  h.configureBinding(id,7700,[7700]);await writeFile(join(dirname(path),'inuse.7700.lock'),'');await h.refreshRecords(id)
  pty.emitData('\x1b[?2004h <- open sidebar\r\n')
  await h.request('desktop:write-tab',id,'/model');await h.request('desktop:write-tab',id,'\r')
  pty.emitData(' <- open sidebar\r\n Search models\r\n Scanning local providers · ↑/↓ to navigate · enter to select\r\n')
  await h.request('desktop:write-tab',id,'\x1b[B')
  await pause(2100)
  const before=[...pty.written]
  assert.equal(h.automaticPaste(id,()=>true).result,'busy','automatic work')
  assert.equal(h.composedPaste(id).result,'busy','a composed task')
  assert.deepEqual(pty.written,before,'nothing went into the dialog')
  // Esc closes it, and the session can take work again.
  await h.request('desktop:write-tab',id,'\x1b')
  await pause(2100)
  assert.equal(h.composedPaste(id).result,'sent')
}))

test('an unnamed session starts without --name and its tab takes the name Copilot gives it', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const tab = opened.tabs[0]!
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--name=')), harness.spawns[0]!.args.join(' '))
    assert.ok(harness.spawns[0]!.args.some((arg) => arg.startsWith('--session-id=')))
    assert.equal(tab.title, profile.name, 'the project name shows until Copilot names it')
    assert.equal(tab.autoTitle, true)
    await harness.refreshNames()
    assert.equal((await harness.request('desktop:get-state')).tabs[0]?.title, profile.name, 'no name yet: the tab keeps the project name')
    await writeSessionName(directory, tab.lastSessionId!, 'Say hello please')
    await harness.refreshNames()
    const named = await harness.request('desktop:get-state')
    assert.equal(named.tabs[0]?.title, 'Say hello please', 'the tab took the name Copilot gave the session')
    assert.equal(named.tabs[0]?.autoTitle, true, 'it keeps following that name')
    assert.deepEqual(harness.spawns[0]!.written, [], 'nothing is typed for an unnamed session')
    // A session named in the dialog carries its name.
    await harness.request('desktop:create-tab', null, profile.id, 'Fix login')
    assert.ok(harness.spawns[1]!.args.includes('--name=Fix login'), harness.spawns[1]!.args.join(' '))
    assert.equal((await harness.request('desktop:get-state')).tabs[1]?.autoTitle, false)
  })
})

test('renaming a tab types /rename into an idle session at an empty prompt, and waits while the prompt holds a draft', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    const sessionId = opened.tabs[0]!.lastSessionId!
    await writeSessionName(directory, sessionId, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData('> \r\n <- open sidebar | / commands\r\n')

    // A draft in the prompt box: nothing is typed, since the draft would be sent with the command.
    await harness.request('desktop:write-tab', id, 'half a thought')
    await harness.request('desktop:rename-tab', id, 'Fix login race')
    await pause(2_200)
    await harness.refreshNames()
    await pause(400)
    assert.deepEqual(spawn.written, ['half a thought'], 'a draft holds the rename back')
    const renamed = await harness.request('desktop:get-state')
    assert.equal(renamed.tabs[0]?.title, 'Fix login race')
    assert.equal(renamed.tabs[0]?.autoTitle, false, 'the tab no longer follows the Copilot name')

    // Right after Enter the prompt may be starting a turn; once things are quiet the rename goes through.
    await harness.request('desktop:write-tab', id, '\r')
    await harness.refreshNames()
    await pause(400)
    assert.ok(!spawn.written.includes('/rename Fix login race'), 'not right after Enter')
    await pause(2_000)
    await harness.refreshNames()
    await waitFor(() => spawn.written, (written) => written.at(-1) === '\r' && written.includes('/rename Fix login race'), '/rename typed')
    assert.deepEqual(spawn.written.slice(-3), ['\r', '/rename Fix login race', '\r'])
    // Copilot confirms the name; nothing is typed again.
    await writeSessionName(directory, sessionId, 'Fix login race')
    await harness.refreshNames()
    await pause(400)
    assert.equal(spawn.written.filter((data) => data.startsWith('/rename')).length, 1)
  })
})

test('keys pressed while the desktop is typing /rename wait for its Enter, so they never become part of the name', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    await writeSessionName(directory, opened.tabs[0]!.lastSessionId!, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData(' <- open sidebar | / commands\r\n')
    await pause(2_200)
    await harness.request('desktop:rename-tab', id, 'Race rename')
    await waitFor(() => spawn.written, (written) => written.includes('/rename Race rename'), '/rename typed')
    // The command is on screen and its Enter has not been pressed yet: someone starts typing.
    await harness.request('desktop:write-tab', id, ' UNSENT_DRAFT')
    assert.deepEqual(spawn.written, ['/rename Race rename'], 'held back while the command is being typed')
    await waitFor(() => spawn.written, (written) => written.length === 3, 'held keys passed on')
    assert.deepEqual(spawn.written, ['/rename Race rename', '\r', ' UNSENT_DRAFT'], 'the rename is sent alone, the keys land in the next prompt')
    // Those keys are now a draft in the prompt box: nothing more is typed over them.
    await harness.request('desktop:rename-tab', id, 'Second rename')
    await pause(2_200)
    await harness.refreshNames()
    await pause(400)
    assert.deepEqual(spawn.written, ['/rename Race rename', '\r', ' UNSENT_DRAFT'])
  })
})

test('closing a tab whose rename is still waiting clears the draft and renames the session before it stops', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const id = opened.tabs[0]!.id
    const sessionId = opened.tabs[0]!.lastSessionId!
    await writeSessionName(directory, sessionId, 'Say hello please')
    await harness.refreshNames()
    const spawn = harness.spawns[0]!
    spawn.emitData(' <- open sidebar | / commands\r\n')
    await harness.request('desktop:write-tab', id, 'unsent draft')
    await harness.request('desktop:rename-tab', id, 'Keep this name')
    const closing = harness.request('desktop:close-tab', id)
    await waitFor(() => spawn.written, (written) => written.includes('/rename Keep this name'), '/rename typed on close')
    assert.deepEqual(spawn.written.slice(0, 3), ['unsent draft', '\x03', '/rename Keep this name'], 'Ctrl+C clears the draft first')
    assert.equal(spawn.stopped, false, 'the session is still running while it renames')
    await writeSessionName(directory, sessionId, 'Keep this name')
    await closing
    assert.equal(spawn.stopped, true)
  })
})

test('a saved tab whose session Copilot never stored starts fresh under the same id instead of failing to resume', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  // Opened without a name and closed before its first prompt: Copilot never stored it.
  profile.tabs = [{ title: profile.name, lastSessionId: SOURCE, autoTitle: true }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const args = harness.spawns[0]!.args
  assert.ok(!args.some((arg) => arg.startsWith('--resume')), args.join(' '))
  assert.ok(args.includes(`--session-id=${SOURCE}`), 'the tab keeps its id')
  assert.ok(!args.some((arg) => arg.startsWith('--name=')), 'still unnamed')
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.lastSessionId, SOURCE)
  // Once stored, a restart resumes it.
  await mkdir(join(directory, 'session-state', SOURCE), { recursive: true })
  await writeFile(join(directory, 'session-state', SOURCE, 'events.jsonl'), '{"type":"session.start"}\n')
  await harness.request('desktop:restart-tab', (await harness.request('desktop:get-state')).tabs[0]!.id)
  assert.ok(harness.spawns[1]!.args.includes(`--resume=${SOURCE}`), harness.spawns[1]!.args.join(' '))
}))

test('a new session can choose its own worktree over the project setting, either way, without changing the project', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    await harness.createMain()
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--worktree')), 'the project does not use worktrees')
    await harness.request('desktop:create-tab', null, profile.id, 'In a worktree', { worktree: true })
    const worktreeArg = harness.spawns[1]!.args.find((arg) => arg.startsWith('--worktree='))
    assert.match(worktreeArg ?? '', /^--worktree=desktop-in-a-worktree-[0-9a-f]{6}$/, harness.spawns[1]!.args.join(' '))
    assert.ok(!harness.spawns[1]!.args.some((arg) => arg.startsWith('--session-id=')), 'Copilot refuses --session-id with --worktree')
    assert.equal(profile.launch.worktree, false, 'the project setting is unchanged')
    // The other way round: a worktree project, one session in the project folder.
    profile.launch = { ...profile.launch, worktree: true }
    await harness.request('desktop:create-tab', null, profile.id, 'In the folder', { worktree: false })
    assert.ok(!harness.spawns[2]!.args.some((arg) => arg.startsWith('--worktree')), harness.spawns[2]!.args.join(' '))
    assert.ok(harness.spawns[2]!.args.some((arg) => arg.startsWith('--session-id=')))
    await harness.request('desktop:create-tab', null, profile.id, 'Project default')
    assert.ok(harness.spawns[3]!.args.some((arg) => arg.startsWith('--worktree=')), 'no choice: the project setting applies')
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Bad', { worktree: 'yes' }), /Invalid session options/)
  })
})

test('other CLIs create a worktree only on request, restart there and clean up only their own checkout', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const { profile } = configure(h, repo)
    profile.launch = { ...profile.launch, worktree: true }
    h.createTestWindow()
    h.mockOtherCliSideChat()
    h.mockMeetingArgs([])
    for (const cli of ['claude', 'codex', 'antigravity'] as const) {
      const ordinary = await h.request('desktop:create-tab', null, profile.id, 'Default', { cli })
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, repo))
      await h.request('desktop:close-tab', ordinary.activeTabId)
      const opened = await h.request('desktop:create-tab', null, cli === 'codex' ? undefined : profile.id, 'Fix it', { cli, worktree: true })
      const tab = opened.tabs.find(entry => entry.id === opened.activeTabId)!
      const path = tab.launchWorktreePath!
      assert.equal(tab.ownsLaunchWorktree, true)
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
      assert.ok(!h.spawns.at(-1)!.args.some(arg => arg.startsWith('--worktree')))
      assert.match(plain(path, 'branch', '--show-current').trim(), /^desktop-fix-it-[0-9a-f]{6}$/)
      assert.equal((await readFile(join(path, 'a.txt'), 'utf8')).trim(), 'one')
      await h.request('desktop:restart-tab', tab.id)
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
      await h.flushConfig()
      const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs.find(entry => entry.title === 'Fix it')!
      assert.equal(saved.ownsLaunchWorktree, true)
      assert.equal(saved.launchWorktreePath, path)
      const shared = await h.request('desktop:create-tab', null, profile.id, 'Existing', { cli, worktreePath: path })
      const other = shared.tabs.find(entry => entry.id === shared.activeTabId)!
      assert.equal(other.ownsLaunchWorktree, undefined)
      await h.request('desktop:close-tab', other.id)
      await h.worktreeCleanups()
      assert.ok(existsSync(path))
      await h.request('desktop:close-tab', tab.id)
      await h.worktreeCleanups()
      assert.equal(existsSync(path), false)
    }
  })
})

test('other CLI worktree launch errors never fall back and identify a preserved checkout', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.createTestWindow()
    h.mockOtherCliSideChat()
    const open = () => h.request('desktop:create-tab', null, profile.id, null, { cli: 'claude', worktree: true })
    await assert.rejects(open, /supported local Git repository/)
    const { repo, plain } = await worktreeRepository(directory, git.path)
    profile.path = repo
    const alternates = join(repo, '.git', 'objects', 'info', 'alternates')
    await writeFile(alternates, ' '.repeat(65537))
    await assert.rejects(open, /supported local Git repository/)
    await rm(alternates)
    plain(repo, 'config', 'filter.example.smudge', 'cat')
    await assert.rejects(open, /Review this repository's Git settings/)
    plain(repo, 'config', '--unset', 'filter.example.smudge')
    assert.equal(existsSync(repo + '.worktrees'), false)
    assert.equal(plain(repo, 'branch', '--list', 'desktop-*'), '')
    h.failMeetingSetup()
    await assert.rejects(open, /desktop-claude-code-[0-9a-f]{6} at .*project\.worktrees.*Meeting setup failed/)
    assert.equal((await readdir(profile.path + '.worktrees')).length, 1)
    assert.equal(h.spawns.length, 0)
  })
})

for (const agent of ['copilot','claude'] as const) test('a dormant '+agent+' tab protects its owned worktree, resumes there and drops ownership on repair', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const name = 'desktop-test-123abc'
    const path = join(repo + '.worktrees', name)
    plain(repo, 'worktree', 'add', '-q', '-b', name, path)
    const { profile } = configure(h, repo)
    profile.tabs = [
      { title: 'Owned', ...(agent==='copilot'?{launchWorktree:false}:{cli:agent}), lastSessionId: null, launchWorktreePath: path, ownsLaunchWorktree: true },
      { title: 'Shown', lastSessionId: null, active: true },
    ]
    h.createTestWindow()
    h.mockOtherCliSideChat()
    h.mockMeetingArgs([])
    await h.restore()
    const tab = (await h.request('desktop:get-state')).tabs[0]!
    assert.equal(tab.status, 'dormant')
    assert.equal(tab.ownsLaunchWorktree, true)
    assert.ok(h.gitSessionFolders().includes(path))
    await h.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
    await h.request('desktop:unload-tab', tab.id)
    plain(repo, 'worktree', 'remove', path)
    await assert.rejects(async () => h.request('desktop:restart-tab', tab.id), /worktree|folder/i)
    h.chooseFolder(repo)
    h.answerMessageBoxes(0)
    const repaired = await h.request('desktop:choose-tab-folder', tab.id)
    assert.equal(repaired.tabs[0]!.ownsLaunchWorktree, undefined)
    assert.equal(repaired.tabs[0]!.launchWorktreePath, undefined)
    assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, repo))
  })
})

function checkoutGate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

async function slowWorktree(h: Harness, directory: string) {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  await h.createMain()
  const checkout = checkoutGate()
  let signal: AbortSignal | undefined
  h.setNextSpawn(async options => {
    signal = options.signal
    signal.addEventListener('abort', checkout.release, { once: true })
    await checkout.wait
  })
  const launched = h.request('desktop:create-tab', 'new', profile.id, 'Checkout', { worktree: true })
  void launched.catch(() => {})
  await waitFor(() => signal, Boolean, 'checkout started')
  const tab = (await h.request('desktop:get-state')).activeTabId!
  return { tab, launched, signal: signal!, complete: checkout.release }
}

test('closing a starting worktree aborts checkout after one shared page decision and preserves siblings', async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  const decision = checkoutGate()
  let calls = 0, finishes = 0
  h.onToolRelease(async () => { calls++; await decision.wait; return () => { finishes++ } })
  const first = h.request('desktop:close-tab', start.tab)
  const second = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => calls, Boolean, 'page veto checked')
    assert.equal(start.signal.aborted, false)
    decision.release()
    await waitFor(() => start.signal.aborted, Boolean, 'checkout cancelled')
    await assert.rejects(start.launched, /cancelled/)
    await Promise.all([first, second])
    assert.deepEqual([calls, finishes], [1, 1])
    assert.equal(h.spawns.length, 1)
    assert.equal(h.spawns[0]!.stopped, false)
    const state = await h.request('desktop:get-state')
    assert.equal(state.tabs.length, 1)
    assert.notEqual(state.activeTabId, start.tab)
    assert.equal(h.transitionsPending(), false)
  } finally { decision.release(); start.complete() }
}))

for (const error of [false, true]) test('a ' + (error ? 'failed' : 'vetoed') + ' close leaves a starting worktree alone', async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  h.onToolRelease(async () => { if (error) throw new Error('page error'); return null })
  try {
    const close = h.request('desktop:close-tab', start.tab)
    if (error) await assert.rejects(close, /page error/)
    else await close
    assert.equal(start.signal.aborted, false)
  } finally { start.complete() }
  await start.launched
  assert.equal(h.spawns.length, 2)
  assert.equal(h.spawns[1]!.stopped, false)
  h.onToolRelease(async () => () => {})
  await h.request('desktop:close-tab', start.tab)
  assert.equal(h.spawns[1]!.stopped, true)
}))

test('quit aborts a starting worktree without waiting for a page decision, and waits for bridge disposal', async () => fixture(async (h, directory) => {
  const disposal = checkoutGate(), page = checkoutGate()
  let disposing = false, released = false, finished = false, quit = false
  h.onBridgeDisposal(async () => { disposing = true; await disposal.wait })
  const start = await slowWorktree(h, directory)
  h.onToolRelease(async () => { released = true; await page.wait; return () => { finished = true } })
  const close = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => released, Boolean, 'page decision started')
    assert.equal(h.beginQuit(), true)
    const stopped = h.waitForQuit().then(() => { quit = true })
    await waitFor(() => start.signal.aborted && disposing, Boolean, 'checkout aborted before disposal')
    await pause(50)
    assert.equal(quit, false)
    disposal.release()
    await waitFor(() => quit, Boolean, 'quit completed before page decision')
    await stopped
    await close
    await assert.rejects(start.launched, /cancelled/)
    assert.equal(h.spawns.length, 1)
    assert.equal(h.transitionsPending(), false)
  } finally { disposal.release(); page.release(); start.complete() }
  await waitFor(() => finished, Boolean, 'late release finalized')
}))

for (const quit of [false, true]) test((quit ? 'quit' : 'close') + ' during restart prevents a replacement worktree launch', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const tab = (await h.request('desktop:create-tab', 'new', profile.id, 'Restart', { worktree: true })).activeTabId!
  const stop = checkoutGate(), entered = checkoutGate()
  h.blockSessionStop(tab, stop.wait, entered.release)
  const restart = h.request('desktop:restart-tab', tab)
  await entered.wait
  const closed = quit ? (h.beginQuit(), h.waitForQuit()) : h.request('desktop:close-tab', tab)
  stop.release()
  await assert.rejects(restart, /cancelled|shutting down/)
  await closed
  assert.equal(h.spawns.length, 1)
  assert.equal(h.spawns[0]!.stopped, true)
  assert.equal(h.transitionsPending(), false)
}))

for (const decision of ['during stop', 'during checkout', 'veto']) test('a page decision follows a replacement checkout: ' + decision, async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  const page = checkoutGate(), stop = checkoutGate(), replacement = checkoutGate()
  let stopping = false, calls = 0, finishes = 0
  let signal: AbortSignal | undefined
  h.blockSessionStop(start.tab, stop.wait, () => { stopping = true })
  h.onToolRelease(async () => {
    calls++
    await page.wait
    return decision === 'veto' ? null : () => { finishes++ }
  })
  h.setNextSpawn(async options => {
    signal = options.signal
    signal.addEventListener('abort', replacement.release, { once: true })
    await replacement.wait
  })
  const restart = h.request('desktop:restart-tab', start.tab)
  void restart.catch(() => {})
  const closed = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => calls, Boolean, 'original page asked')
    start.complete()
    await start.launched
    await waitFor(() => stopping, Boolean, 'old session stopping')
    if (decision === 'during stop') {
      page.release()
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    stop.release()
    if (decision !== 'during stop') {
      await waitFor(() => signal, Boolean, 'replacement checkout began')
      page.release()
    }
    if (decision === 'veto') {
      await closed
      assert.equal(signal?.aborted, false)
      replacement.release()
      await restart
      assert.equal(h.spawns.length, 3)
      assert.equal(h.spawns[2]!.stopped, false)
    } else {
      if (decision === 'during checkout') await waitFor(() => signal?.aborted, Boolean, 'replacement checkout aborted')
      else await waitFor(() => finishes, Boolean, 'closed before replacement checkout')
      await assert.rejects(restart, /cancelled/)
      await closed
      assert.equal(h.spawns.length, 2)
      assert.equal(finishes, 1)
    }
    assert.equal(calls, 1)
  } finally { start.complete(); page.release(); stop.release(); replacement.release() }
}))

test('quit waits for ordinary close teardown already running behind a restart', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = (await h.createMain()).activeTabId!
  const stop = checkoutGate(), entered = checkoutGate()
  h.setNextSpawn(async () => { h.blockSessionStop(tab, stop.wait, entered.release) })
  const restart = h.request('desktop:restart-tab', tab)
  let settled = false
  const closed = h.request('desktop:close-tab', tab).then(state => { settled = true; return state })
  try {
    await restart
    await entered.wait
    h.beginQuit()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false)
  } finally { stop.release() }
  assert.equal((await closed).tabs.some(item => item.id === tab), false)
  await h.waitForQuit()
}))

test('a session keeps its own worktree choice when it restarts before Copilot stored it', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    await harness.createMain()
    const latest = async () => (await harness.request('desktop:get-state')).tabs.at(-1)!
    // A normal project, one session in a worktree: Copilot has not stored it yet, so a restart starts it fresh.
    await harness.request('desktop:create-tab', null, profile.id, 'In a worktree', { worktree: true })
    const chosen = await latest()
    assert.equal(chosen.launchWorktree, true)
    await harness.request('desktop:restart-tab', chosen.id)
    assert.ok(harness.spawns.at(-1)!.args.some((arg) => arg.startsWith('--worktree=')), `restart keeps the worktree: ${harness.spawns.at(-1)!.args.join(' ')}`)
    // A worktree project, one session in the project folder.
    profile.launch = { ...profile.launch, worktree: true }
    await harness.request('desktop:create-tab', null, profile.id, 'In the folder', { worktree: false })
    const folder = await latest()
    assert.equal(folder.launchWorktree, false)
    await harness.request('desktop:restart-tab', folder.id)
    assert.ok(!harness.spawns.at(-1)!.args.some((arg) => arg.startsWith('--worktree')), `restart stays in the folder: ${harness.spawns.at(-1)!.args.join(' ')}`)
    assert.equal(profile.launch.worktree, true, 'the project setting is unchanged')
    // Saved and restored: the tab starts as it first did.
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    const savedTabs = saved.profiles[0]!.tabs
    assert.deepEqual(savedTabs.filter((tab) => tab.title === 'In the folder').map((tab) => tab.launchWorktree), [false])
  })
})

test('a restored tab Copilot never stored starts the way it first started, worktree or not', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  profile.tabs = [{ title: 'In the folder', lastSessionId: null, launchWorktree: false }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--worktree')), `restore stays in the folder: ${harness.spawns[0]!.args.join(' ')}`)
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.launchWorktree, false)
}))

/** A linked worktree of the repository at `directory`, made of the files git would write (no git needed). Canonical path. */
async function linkedWorktree(directory: string, name: string, branch: string): Promise<string> {
  const gitDir = join(directory, '.git', 'worktrees', name)
  const root = join(directory, name)
  await mkdir(gitDir, { recursive: true })
  await mkdir(root, { recursive: true })
  await writeFile(join(root, '.git'), `gitdir: ${gitDir}\n`)
  await writeFile(join(gitDir, 'gitdir'), `${join(root, '.git')}\n`)
  await writeFile(join(gitDir, 'commondir'), '../..\n')
  await writeFile(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
  return realPathNative(root)
}

const sameFolderText = (left: string | null, right: string): boolean => left !== null && left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase()

test('a WSL new session in a worktree starts as a tab of the same workspace, in the folder Linux confirms', async () => fixture(async (harness) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'read-only', 'continue')
  project.name = 'repo'
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  harness.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  const sibling = { path: '/home/u/repo.worktrees/other', name: 'other', branch: null }
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let chosen: (path: string) => unknown = path => [path === feature.path ? feature : { ...sibling, path }]
  let made: (name: string) => unknown = name => ({ path: `/home/u/repo.worktrees/${name}` })
  harness.stubWsl((profileId, request, root) => {
    asked.push({ op: request.op, ...(request.path === undefined ? {} : { path: request.path }), root })
    assert.equal(profileId, project.id, 'every request is for the one workspace')
    if (request.op === 'worktree') return made((request as unknown as { name: string }).name)
    if (request.op === 'launch') {
      const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
      assert.equal(session.preset, 'read-only', 'new sessions keep the owning workspace restriction')
    }
    if (request.op !== 'worktrees') throw new Error('No Linux here')
    assert.equal(root, undefined, 'the workspace\'s own worker says what is a worktree of its repository')
    // The workspace itself, the file system root and a name no label may show are never offered.
    return request.path === undefined ? [feature, sibling, { ...feature, path: '/home/u/repo' }, { ...feature, path: '/' }, { ...sibling, path: '/home/u/x', name: 'a\u202eb' }] : chosen(request.path)
  }, path => path)
  const start = async (path: string, resume: unknown = 'new') => harness.request('desktop:create-tab', resume, project.id, 'Review login', { worktreePath: path })
  /** Nothing but the one workspace, still selected, and no tab left behind by a start that failed. */
  const unchanged = async (what: string) => {
    const state = await harness.request('desktop:get-state')
    assert.deepEqual(config.profiles.map(profile => profile.id), [project.id], `${what}: no workspace was added`)
    assert.equal(state.activeProfileId, project.id, what)
    assert.equal(state.profiles.length, 1, what)
    assert.equal(state.tabs.length, 0, what)
  }

  assert.deepEqual(await harness.request('desktop:list-session-worktrees', project.id), [feature, sibling])
  assert.deepEqual(asked, [{ op: 'worktrees', root: undefined }])

  // Refused before Linux is asked: not a Linux folder, the workspace itself, the root, or anything but a new session.
  for (const path of ['D:\\repo.worktrees\\feature', 'repo.worktrees/feature', '/home/u/repo', '/']) {
    await assert.rejects(start(path), /That folder is no longer a worktree of this project's repository/)
  }
  await assert.rejects(start(feature.path, null), /A WSL worktree session is always a new session/)
  assert.equal(asked.length, 1)

  // Linux follows links: a listed folder that became a link to a sibling answers with the sibling, and nothing starts.
  for (const answer of [() => [sibling], () => [], () => [feature, sibling]]) {
    chosen = answer
    await assert.rejects(start(feature.path), { message: 'That folder is no longer a worktree of this project\'s repository' })
  }
  assert.deepEqual(asked.slice(1), Array.from({ length: 3 }, () => ({ op: 'worktrees', path: feature.path, root: undefined })))
  await unchanged('a folder Linux does not confirm')

  // Confirmed: the session is launched through a connection rooted in the worktree, for the same workspace. Its launch
  // needs Linux, which is not here, and for an existing worktree the failure is told as it is.
  chosen = () => [feature]
  await assert.rejects(start(feature.path), { message: 'No Linux here' })
  assert.deepEqual(asked.slice(-2), [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'launch', root: feature.path }])
  await unchanged('an existing worktree')

  // A session at the workspace's folder is launched through the workspace's own connection, as before.
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'At the root', {}), { message: 'No Linux here' })
  assert.deepEqual(asked.at(-1), { op: 'launch', root: undefined })

  // A new worktree: Linux Git makes it, Linux confirms exactly that folder, and the session is launched there.
  chosen = path => [{ path, name: path.split('/').at(-1)!, branch: path.split('/').at(-1)! }]
  const before = asked.length
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /^Error: The worktree (\S+) was created at \/home\/u\/repo\.worktrees\/\1, but its session did not start: No Linux here\. To use it, choose it under Start in for a new session\.$/)
  const created: { op: string; path?: string; root: string | undefined }[] = asked.slice(before)
  assert.deepEqual(created.map(request => request.op), ['worktree', 'worktrees', 'launch'])
  assert.match(created[1]!.path!, /^\/home\/u\/repo\.worktrees\/desktop-fix-login-[0-9a-f]+$/)
  assert.deepEqual([created[0]!.root, created[1]!.root, created[2]!.root], [undefined, undefined, created[1]!.path], 'made and confirmed by the workspace, launched in the worktree')
  // Made, but Linux then does not confirm it, or names a folder Desktop cannot use: said with where it is, and nothing is launched.
  chosen = () => []
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /was created at \/home\/u\/repo\.worktrees\/desktop-fix-login-[0-9a-f]+, but its session did not start: That folder is no longer a worktree of this project's repository\. To use it/)
  made = () => ({ path: '/somewhere/else' })
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /^Error: The worktree desktop-fix-login-[0-9a-f]+ was created, but its session did not start: Linux reported a folder Desktop cannot use\. To use it/)
  assert.equal(asked.at(-1)!.op, 'worktree')
  await unchanged('a new worktree')
}))

test('a WSL folder can refresh deliberately but repeated passive listings never request a launch', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const asked: string[] = []
  h.stubWsl((_id, request) => {
    asked.push(request.op)
    return { entries: [], truncated: false }
  }, path => path, () => false)
  await h.restore()
  assert.deepEqual(asked, [], 'even a legacy empty workspace cannot auto-start a session')
  const panel = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-action', project.id, { type: 'add', kind: 'folder' })
  const list = async (refresh?: unknown) => h.request('desktop:workspace-folder-list', project.id, panel.projects[0]!.activeId, '', refresh)
  for (const flag of [undefined, false, 'true']) await assert.rejects(list(flag), /WSL disconnected/)
  assert.deepEqual(asked, [])
  assert.deepEqual(await list(true), { entries: [], truncated: false })
  await assert.rejects(list(), /WSL disconnected/)
  assert.deepEqual(asked, ['list'])
}))

test('WSL Sessions ranks output ahead of unload, quit order and restoring the selected tab', async () => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' })
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  let saved = ''
  let latest = ''
  await fixture(async (h, directory) => {
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    const first = await h.createWslCopilot(project.id)
    const idle = await h.createWslCopilot(project.id)
    const selected = await h.createWslCopilot(project.id)
    h.registerAndSaveTab(project.id)
    const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
    const before = (await list()).rows.find(row => row.tabId === selected)!
    await waitFor(() => Date.now(), now => now > before.lastActivityAt!, 'distinct output timestamp')
    h.spawns[0]!.emitData('newer output')
    const active = (await list()).rows.find(row => row.tabId === first)!
    latest = active.id
    assert.equal((await list()).latestWslId, latest)
    await waitFor(() => Date.now(), now => now > active.lastActivityAt!, 'distinct stop timestamp')
    await h.request('desktop:unload-tab', idle)
    assert.equal((await list()).latestWslId, latest)
    h.beginQuit()
    await h.waitForQuit()
    await h.flushConfig()
    const config = await readDesktopConfig(join(directory, 'desktop.json'))
    const tabs = config.profiles.find(p => p.id === project.id)!.tabs
    assert.equal(tabs.length, 3)
    assert.equal(tabs.find(tab => tab.active)?.catalogId, before.id)
    assert.equal(tabs.find(tab => tab.catalogId === latest)?.lastActivityAt, active.lastActivityAt)
    saved = JSON.stringify(config)
  })
  await fixture(async h => {
    h.configure(JSON.parse(saved), EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    await h.restoreSaved()
    assert.equal((await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)).latestWslId, latest)
    assert.equal(h.spawns.length, 0)
  })
})

test('WSL Sessions Continue launches the newest ID after passive selection and focuses it after failed validation', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  project.tabs = [
    { title: 'Older', lastSessionId: SOURCE, lastActivityAt: 1000, active: true },
    { title: 'Newer', lastSessionId: FORK, lastActivityAt: 2000 },
  ]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const requests: (string | null)[] = []
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'launch')
    const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
    requests.push(session.id)
    if (session.id === SOURCE) throw new Error('missing conversation')
    return { program: '/bin/copilot', args: ['--resume=' + session.id], sessionId: session.id, warning: null, version: '1' }
  }, path => path)
  h.startableWsl()
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const latest = () => h.request('desktop:continue-wsl-session', filter)
  await h.restoreSaved()
  const rows = (await list()).rows
  const older = rows.find(row => row.title === 'Older')!
  const newer = rows.find(row => row.title === 'Newer')!
  assert.deepEqual(requests, [])
  assert.equal((await latest()).activeTabId, newer.tabId)
  assert.deepEqual(requests, [FORK])
  await assert.rejects(h.request('desktop:open-desktop-session', older.id), /missing conversation/)
  assert.equal((await list()).rows.find(row => row.id === older.id)?.lastActivityAt, 1000)
  assert.equal((await latest()).activeTabId, newer.tabId)
  assert.deepEqual(requests, [FORK, SOURCE])
}))

test('WSL Sessions keeps the most recently active conversation when an older tab closes', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' })
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const older = await h.createWslCopilot(project.id)
  const newer = await h.createWslCopilot(project.id)
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const initial = (await list()).rows.find(row => row.tabId === older)!
  await waitFor(() => Date.now(), now => now > initial.lastActivityAt!, 'separate activity times')
  h.spawns[1]!.emitData('new output')
  const latest = (await list()).rows.find(row => row.tabId === newer)!
  assert.ok(latest.lastActivityAt! > initial.lastActivityAt!)
  await h.request('desktop:close-tab', older)
  const page = await list()
  assert.equal(page.rows.find(row => row.id === initial.id)?.lastActivityAt, initial.lastActivityAt)
  assert.equal(page.latestWslId, latest.id)
  assert.equal((await h.request('desktop:continue-wsl-session', filter)).activeTabId, newer)
  assert.equal(h.spawns.length, 2)
}))

test('WSL Sessions failed resume during startup retains only the still pending tabs', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Original', lastSessionId: SOURCE }]
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  project.tabs = [{ title: 'A', lastSessionId: SOURCE, active: true }, { title: 'B', lastSessionId: FORK }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, project], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'launch')
    const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
    return { program: '/bin/copilot', args: ['--resume=' + session.id], sessionId: session.id, warning: null, version: '1' }
  }, path => path)
  h.startableWsl()
  let release!: () => void, started!: () => void
  const starting = new Promise<void>(resolve => { started = resolve })
  h.setNextSpawn(() => { started(); return new Promise<void>(resolve => { release = resolve }) })
  const restore = h.restoreSaved()
  await starting
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const { rows } = await list()
  const a = rows.find(row => row.title === 'A')!
  const b = rows.find(row => row.title === 'B')!
  let fail!: (error: Error) => void, entered!: () => void
  const pending = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>((_, reject) => { fail = reject }) })
  const launch = assert.rejects(h.request('desktop:open-desktop-session', a.id), /failed launch/)
  await pending
  release()
  await restore
  fail(new Error('failed launch'))
  await launch
  await h.flushConfig()
  const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles.find(p => p.id === project.id)!.tabs
  assert.deepEqual(saved.map(tab => tab.catalogId).sort(), [a.id, b.id].sort())
  assert.equal(saved.find(tab => tab.active)?.catalogId, a.id)
  assert.equal((await list()).rows.length, 2)
  await h.request('desktop:open-desktop-session', b.id)
  assert.equal((await list()).rows.find(row => row.id === b.id)?.status, 'running')
}))

test('WSL Sessions keeps cold collections and dormant tabs separate from host History and other distributions', async () => fixture(async (h, directory) => {
  const projects = ['Ubuntu', 'Debian'].map(name => {
    const project = createWorkspaceProfile({ name, guid: randomUUID(), root: '/home/u/project' })
    project.tabs = [{ title: 'Same name', lastSessionId: SOURCE }]
    return project
  })
  const primary = projects[0]!
  const host = createWorkspaceProfile(directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [...projects, host], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const calls: string[] = []
  h.stubWsl(id => { calls.push(id); throw new Error('Disconnected') }, path => path)
  h.startableWsl()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)
  const edit = (action: unknown) => h.request('desktop:edit-session-collection', action)
  const { rows } = await list()
  assert.equal(rows.length, 2)
  await edit({ type: 'create', name: 'Review' })
  const id = (await list()).collections[0]!.id
  for (const row of rows) await edit({ type: 'add', id, sessionId: row.id })
  await h.restore()
  const live = (await list()).rows.find(row => row.workspaceId === primary.id)!
  assert.equal(live.id, rows.find(row => row.workspaceId === primary.id)!.id)
  assert.equal(live.status, 'dormant')
  await assert.rejects(async () => h.request('desktop:open-session-history', SOURCE), /no longer stored/)
  assert.deepEqual(calls, [])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', live.id, id), /reconnect/)
  assert.deepEqual(calls, [primary.id])
  const retry = (await list()).rows.find(row => row.id === live.id)!
  assert.equal(retry.tabId, live.tabId)
  assert.equal(retry.wsl?.distro, 'Ubuntu')
}))

test('WSL Sessions keeps history asleep and resumes one exact worktree conversation after close and restart', async () => {
  const location = { name: 'CatalogFixture', guid: randomUUID(), root: '/home/u/repo' }
  const project = createWorkspaceProfile(location, 'read-only', 'continue')
  const feature = { path: '/home/u/Feature', name: 'Feature', branch: 'feature' }
  const query = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  let saved = ''
  await fixture(async h => {
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    const tab = await h.createWslCopilot(project.id, undefined, feature)
    const [row] = (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
    assert.equal(row?.tabId, tab)
    await h.request('desktop:save-session-summary', row!.id, 'Continue here')
    await h.request('desktop:close-tab', tab)
    await h.flushConfig()
    const closed = (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows[0]!
    assert.equal(closed.status, 'closed')
    assert.equal(closed.id, row!.id)
    assert.equal(closed.summary, 'Continue here')
    saved = JSON.stringify(config)
  })
  await fixture(async h => {
    const restored = JSON.parse(saved)
    const closed = restored.sessionArchive.closed[0] as ClosedDesktopSession
    h.configure(restored, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    let available = false
    let mode = 'fresh'
    let calls = 0
    h.stubWsl((profileId, request, root) => {
      calls++
      assert.equal(profileId, project.id)
      if (request.op === 'worktrees') return available ? [feature] : []
      assert.equal(request.op, 'launch')
      assert.equal(root, feature.path)
      const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
      assert.equal(session.id, closed.tab.lastSessionId)
      assert.equal(session.requireStored, true)
      const args = [mode === 'fresh' ? '--session-id=' + session.id : '--resume=' + session.id]
      if (mode === 'exit') args.push('--fixture-early-exit')
      return { program: '/bin/copilot', args, sessionId: session.id, warning: null, version: '1' }
    }, path => path)
    await h.restore()
    const list = async () => (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
    h.startableWsl()
    const open = async () => h.request('desktop:open-desktop-session', closed.id)
    const latest = async () => h.request('desktop:continue-wsl-session', query)
    assert.deepEqual((await list())[0]?.wsl, { distro: location.name, cwd: feature.path })
    await assert.rejects(async () => h.request('desktop:preview-session-transfer', closed.id), /WSL/)
    assert.equal(calls, 0)
    await assert.rejects(latest(), /no longer a worktree/)
    available = true
    await assert.rejects(open(), /could not resume/)
    mode = 'exit'
    await assert.rejects(open(), /exited|failed/)
    mode = 'resume'
    h.setNextSpawn(async () => { throw new Error('spawn failed') })
    await assert.rejects(open(), /spawn failed/)
    assert.equal((await list())[0]?.status, 'closed')
    assert.equal((await h.request('desktop:get-state')).tabs.length, 0)
    const before = calls
    await Promise.all([open(), latest()])
    await open()
    assert.equal(calls, before + 2)
    const rows = await list()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, closed.id)
    assert.equal(rows[0]?.status, 'running')
    assert.equal(rows[0]?.summary, 'Continue here')
    assert.ok(h.spawns.at(-1)?.args.includes('--resume=' + closed.tab.lastSessionId))
  })
})

test('a WSL tab saved in a worktree starts there only after Linux confirms the folder again', async () => fixture(async (harness) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  project.tabs = [
    { title: 'In the worktree', lastSessionId: null, wslWorktree: feature },
    // What a saved file may claim: the workspace itself, the root, a Windows path, a name no label may show.
    { title: 'Workspace itself', lastSessionId: null, wslWorktree: { ...feature, path: '/home/u/repo' } },
    { title: 'Root', lastSessionId: null, wslWorktree: { ...feature, path: '/' } },
    { title: 'Windows', lastSessionId: null, wslWorktree: { ...feature, path: 'D:\\repo' } },
    { title: 'Unshown', lastSessionId: null, wslWorktree: { ...feature, name: 'a\u202eb' } },
  ]
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  harness.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let confirmed: unknown = []
  harness.stubWsl((_profileId, request, root) => {
    asked.push({ op: request.op, ...(request.path === undefined ? {} : { path: request.path }), root })
    if (request.op === 'worktrees') return confirmed
    throw new Error('No Linux here')
  }, path => path)
  await harness.restore()
  const tabs = async () => (await harness.request('desktop:get-state')).tabs
  const listed = await tabs()
  assert.deepEqual(listed.map(tab => [tab.title, tab.wslWorktree?.path]), [
    ['In the worktree', feature.path], ['Workspace itself', undefined], ['Root', undefined], ['Windows', undefined], ['Unshown', undefined]])
  assert.deepEqual(asked, [], 'restoring WSL tabs never starts a worker')
  assert.ok(listed.every(tab => tab.status === 'dormant'))
  const saved = listed[0]!
  assert.equal(saved.worktree ?? null, null, 'never a worktree on this computer')
  assert.equal(saved.launchWorktreePath, undefined)
  assert.deepEqual(harness.wslFacts(project.id).worktrees, [], 'a saved tab confirms nothing')

  // Linux says the folder is not a worktree of the repository any more: nothing is launched, and the tab says why.
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', saved.id),
    { message: `That folder is no longer a worktree of this project's repository: ${feature.path}. Close this tab and start a new session.` })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }])
  const refused = (await tabs()).find(tab => tab.id === saved.id)!
  assert.match(refused.wslLaunchProblem ?? '', /no longer a worktree/)
  assert.deepEqual(refused.wslWorktree, feature, 'the tab still names where it was')

  // Confirmed, with the branch it has now: launched through a connection rooted in the worktree.
  confirmed = [{ ...feature, branch: 'feature/renamed' }]
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', saved.id), { message: 'No Linux here' })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'launch', root: feature.path }])
  // Invalid worktree metadata cannot silently turn a saved conversation into a workspace-root launch.
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', listed[1]!.id), /cannot be started/)
  assert.deepEqual(asked, [])
  assert.deepEqual(harness.wslFacts(project.id).worktrees, [], 'a launch that failed runs nowhere')

  // What is written for the next start: the worktree with the tab that names it, and nothing for the others.
  await harness.request('desktop:rename-tab', saved.id, 'Renamed')
  await harness.flushConfig()
  const written = config.profiles[0]!.tabs
  assert.deepEqual(written.map(tab => tab.wslWorktree?.path), [feature.path, undefined, undefined, undefined, undefined])
  assert.equal(written.some(tab => tab.launchWorktreePath !== undefined), false)
}))

// A WSL shell is opened on Windows only: elsewhere the request is refused before any folder is chosen.
test('a shell opened by a WSL worktree session keeps that folder when it is moved to the workspace, split or restarted', { skip: process.platform !== 'win32' }, async () => fixture(async (h) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.skipWslDistributionCheck()
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  let confirmed: unknown = [feature]
  const asked: (string | undefined)[] = []
  h.stubWsl((_profileId, request) => {
    if (request.op !== 'worktrees') throw new Error('No Linux here')
    asked.push(request.path)
    return confirmed
  }, path => path)
  const terminal = <T = unknown>(request: Record<string, unknown>) => h.request<T>('desktop:tool-terminal', project.id, request)
  let count = 0
  /** The folder the shell that was just started runs in, as it was handed to wsl.exe. */
  const launched = (what: string): string | undefined => {
    assert.equal(h.spawns.length, ++count, what)
    const args = h.spawns.at(-1)!.args
    assert.deepEqual([args[0], args[1], args.at(-1)], ['--distribution', 'Ubuntu', 'shell'], what)
    return args[args.indexOf('desktop') + 1]
  }

  // A shell of the workspace itself runs in the workspace's folder, before and after a restart.
  const plain = await terminal<{ id: string; ownerId?: string }>({ action: 'create', kind: 'wsl' })
  assert.equal(plain.ownerId, undefined)
  assert.equal(launched('the workspace\'s shell'), '/home/u/repo')
  await terminal({ action: 'restart', id: plain.id })
  assert.equal(launched('its restart'), '/home/u/repo')
  assert.deepEqual(asked, [], 'no worktree is asked about for it')

  const tabId = await h.createWslCopilot(project.id, new WslReviewIntent(), feature)
  const owner = (await h.request('desktop:get-state')).tabs.find(candidate => candidate.id === tabId)!.browserProfileId ?? tabId
  count = h.spawns.length
  asked.length = 0
  const shell = await terminal<{ id: string; ownerId?: string }>({ action: 'create', kind: 'wsl' })
  assert.equal(shell.ownerId, owner, 'the shell belongs to the session')
  assert.equal(launched('the session\'s shell'), feature.path)
  // Moved to the workspace: no session owns it now. It is still the shell of that worktree, and so are its panes.
  await h.request('desktop:tools-action', project.id, { type: 'promote', id: shell.id })
  const moved = ((await h.request('desktop:tools-state', 800)) as { projects: { profileId: string; tabs: { id: string; ownerId?: string; wslCwd?: string }[] }[] })
    .projects.find(entry => entry.profileId === project.id)!.tabs.find(entry => entry.id === shell.id)!
  assert.deepEqual([moved.ownerId, moved.wslCwd], [undefined, feature.path], 'the tab itself holds the folder, which is what is saved with it')
  asked.length = 0
  await terminal({ action: 'split', id: shell.id })
  assert.equal(launched('its split, after the move'), feature.path)
  await terminal({ action: 'restart', id: shell.id })
  assert.equal(launched('its restart, after the move'), feature.path)
  assert.deepEqual(asked, [feature.path, feature.path], 'Linux confirmed the folder before each launch')
  // The session closes: the shell stays what it was.
  await h.request('desktop:close-tab', tabId)
  count = h.spawns.length
  await terminal({ action: 'restart', id: shell.id })
  assert.equal(launched('its restart, with the session gone'), feature.path)
  // The folder is no longer a worktree of the repository: nothing starts, least of all in the workspace's own folder.
  confirmed = []
  await assert.rejects(terminal({ action: 'restart', id: shell.id }), /no longer a worktree of this project/)
  assert.equal(h.spawns.length, count)
}))

test('a WSL question closes with its request, lets the next one through, and is not remembered as a refusal', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path)
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent)
  const host = h.wslHost(project.id, tabId, undefined, intent)
  const boxes = h.holdMessageBoxes()
  const shown = async (count: number) => { for (let i = 0; i < 100 && boxes.length < count; i++) await pause(20); assert.equal(boxes.length, count) }
  let wanted = true, live = true
  const share = { command: 'share-changes' as const, meetingId: 'M1', wanted: () => wanted }

  // Between two retries of the helper nobody waits, and the question stays for the next one.
  const first = host.approve(share, () => live)
  await shown(1)
  wanted = false
  await pause(1_400)
  assert.equal(boxes[0]!.closed, false)
  wanted = true
  boxes[0]!.answer(1)
  assert.equal(await first, true)

  // The request ends: its question goes, and the one queued behind it is asked.
  const second = host.approve(share, () => live)
  await shown(2)
  const next = host.approve(share, () => true)
  await pause(50)
  assert.equal(boxes.length, 2, 'one question at a time')
  live = false
  await shown(3)
  assert.equal(boxes[1]!.closed, true)
  assert.equal(await second, false)
  boxes[2]!.answer(1)
  assert.equal(await next, true)

}))

test('adding a workspace at the limit does not push out one with a Git change running in Linux', async () => fixture(async h => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const profiles = Array.from({ length: 20 }, (_, index) => createWorkspaceProfile({ ...distro, root: `/home/u/project-${index}` }, 'default', 'continue'))
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles, activeProfileId: profiles[0]!.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path)
  const oldest = profiles.at(-1)!, beforeIt = profiles.at(-2)!
  h.setWslBusy([oldest.id])
  await h.request('desktop:wsl-open', distro, '/home/u/one-more')
  const ids = (await h.request('desktop:get-state')).profiles.map(profile => profile.id)
  assert.equal(ids.length, 20)
  assert.ok(ids.includes(oldest.id), 'its Git change goes on')
  assert.ok(!ids.includes(beforeIt.id), 'the next least recently used one made room')
}))

test('clearing manual grants leaves configured WSL reviewers running before and after joining', async () => {
  for (const joined of [false, true]) await fixture(async h => {
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
      reviewerEntries: [{ id: 'one', cli: 'copilot' }] }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.windowFor().emit('show')
    h.stubWsl(() => ({ problem: 'origin' }), path => path)
    h.answerMessageBoxes(1)
    const tabId = await h.createWslCopilot(project.id)
    const review = await h.startWslReviewer(project.id, tabId)
    try {
      await waitFor(review.state, s => s.stage === 'starting' && s.lifecycle === 'starting', 'Linux reviewer started')
      if (joined) {
        review.join()
        await waitFor(review.state, s => s.lifecycle === 'joined', 'Linux reviewer joined')
      }
      const before = review.state()
      await h.requestSettings('desktop-settings:clear-meeting-permissions')
      assert.deepEqual(review.state(), before)
    } finally { review.close() }
  })
})

test('private WSL startup retains a connection failure and skips cleanup for a request never sent', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const pin = { head: 'a'.repeat(40), index: 'b'.repeat(64), identity: 'c'.repeat(64) }
  const body = JSON.stringify({ ...pin, layers: [{}, {}, {}, { name: 'selected', paths: [] }] }) + '\n'
  const { createHash } = await import('node:crypto')
  const snapshot = createHash('sha256').update(body).digest('hex')
  h.stubWsl((_id, request) => request.op === 'local-pin' ? pin : '# Desktop local review v1 ' + snapshot + '\n' + body, path => path)
  const review = await h.startWslReviewer(project.id, await h.createWslCopilot(project.id), snapshot)
  try {
    await waitFor(review.state, state => state.stage === 'active', 'reviewer connection failed')
    assert.match(review.state().error!, /Install Linux Node/)
    assert.doesNotMatch(review.state().notice ?? '', /cleanup/)
  } finally { review.close() }
}))

test('private WSL startup Retry rechecks the Linux snapshot, intent and roster without a Windows project', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  let reads = 0
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'local-pin')
    if (++reads !== 2) throw new Error('Linux Git unavailable')
    return { head: 'a'.repeat(40), index: 'b'.repeat(64), identity: 'c'.repeat(64) }
  }, path => path)
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent)
  h.updateSessionId(tabId, null)
  const host = h.wslHost(project.id, tabId, undefined, intent)
  const start = { command: 'start', text: 'Check', topic: 'Review', coWork: false, reviewers: true, changes: false,
    prompt: { intent: 'review-and-fix-local', offset: 42 }, requireCode: true, localReview: { snapshot: 'd'.repeat(64), untracked: [] } } as const
  const request = { ...start, localReview: { ...start.localReview, untracked: [] } }
  let waiting = true
  const boxes = h.answerMessageBoxes(1, () => {
    waiting = false // the helper returned pending while the dialog was open
    if (reads > 1) intent.invalidate()
  })
  assert.equal(await host.approve(request, () => true, () => waiting), true)
  const consent = host.reviewConsent!(request)!
  h.updateSessionId(tabId, SOURCE)
  assert.equal(consent.current(), true, 'first discovery keeps the launch')
  h.updateSessionId(tabId, FORK)
  assert.equal(consent.current(), false, 'switching conversations revokes it')
  assert.equal(reads, 2)
  assert.deepEqual(boxes[0]?.buttons, ['Cancel', 'Retry'])
  assert.match(boxes[0]!.detail, /Linux Git unavailable/)
  assert.notEqual(await host.approve(request, () => true), true)
  assert.equal(reads, 3, 'no read after the submission changed')
  assert.equal(await host.approve(request, () => true, () => false), 'busy')
  assert.equal(boxes.length, 2, 'an absent caller cannot open a new dialog')
  assert.equal(host.reviewConsent!(request), undefined)
}))

test('configured WSL reviews share source, later changes and selected files without setup at root and worktree', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const repository = 'https://example.invalid/owner/project'
    plain(repo, 'remote', 'add', 'origin', repository + '.git')
    plain(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const head = plain(repo, 'rev-parse', 'HEAD').trim()
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    const windows = createWorkspaceProfile(repo, 'default')
    const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project, windows], activeProfileId: project.id,
      reviewerEntries: [{ id: 'one', cli: 'copilot' as const }], reviewerAllowAll: true }
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.windowFor().emit('show')
    const feature = { path: '/home/u/repo.worktrees/login', name: 'login', branch: 'login' }
    let revision = { repository, head }
    let worktrees = [feature]
    h.stubWsl((_id, request) => {
      if (request.op === 'local-pin') return { head, identity: 'f'.repeat(64), index: 'b'.repeat(64) }
      if (request.op === 'code-pin') return { head: revision.head, identity: 'f'.repeat(64) }
      if (request.op === 'worktrees') return worktrees
      throw new Error('Unexpected Linux operation')
    }, path => path)
    const intent = new WslReviewIntent()
    const tabId = await h.createWslCopilot(project.id, intent)
    const host = h.wslHost(project.id, tabId)
    const copilot = h.wslHost(project.id, tabId, undefined, intent)
    const featureId = await h.createWslCopilot(project.id, new WslReviewIntent(), feature)
    const tree = h.wslHost(project.id, featureId, feature.path)
    const start = { command: 'start', text: 'Plan', topic: 'Review', coWork: false, reviewers: true, changes: false,
      prompt: { intent: 'confirm', offset: 42 } } as const
    const local = { ...start, requireCode: true, localReview: { snapshot: 'a'.repeat(64), untracked: ['new.txt'] } }
    const live = () => true
    const prompts = h.answerMessageBoxes(0)
    assert.equal(await host.approve(start, live), true)
    assert.equal(host.reviewConsent!(start)?.share, true)
    assert.equal(await host.approve(local, live), true)
    const ordinary = { ...start, changes: true, prompt: { intent: 'review-meeting', offset: 43 } as const }
    assert.equal(await copilot.approve(ordinary, live), true)
    assert.equal(copilot.reviewConsent!(ordinary)?.share, true)
    const active = copilot.reviewConsent!(ordinary)!
    await h.requestSettings('desktop-settings:clear-meeting-permissions')
    assert.equal(active.current(), true)
    assert.equal(host.reviewConsent!(local)?.share, true)
    assert.equal(host.reviewConsent!({ ...local, text: 'Other' }), undefined)
    assert.equal(await tree.approve(local, live), true)
    assert.equal(tree.reviewConsent!(local)?.share, true)
    worktrees = []
    await assert.rejects(tree.changes(undefined, local.localReview), /worktree/)
    revision = { repository: repository + 'Other', head }
    assert.equal(await host.approve(local, live), true, 'local approval is independent of Windows and the origin')
    assert.equal(await host.approve({ ...start, requireCode: true }, live), true, 'ordinary reviews pin Linux HEAD independently of origin')
    assert.equal(await host.approve(start, live), true)
    assert.equal(host.reviewConsent!(start)?.share, true)
    assert.equal(prompts.length, 0)
    assert.equal(await h.reviewerTrust('once', true), 1)
    assert.equal(await h.reviewerTrust('once', false), 0)
    await assert.rejects(h.reviewerTrust('peek', true), /one-time/)
  })
})

test('a WSL session running in a worktree keeps its files, its Git panel, discard checks and meeting consent in that folder', async () => fixture(async (h, directory) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  // Workspaces a person may have open beside it: the worktree by itself, the folder above the project, another distribution.
  const standalone = createWorkspaceProfile({ ...distro, root: '/home/u/repo.worktrees/feature-login' }, 'default', 'continue')
  const above = createWorkspaceProfile({ ...distro, root: '/home/u' }, 'default', 'continue')
  const elsewhere = createWorkspaceProfile({ name: 'Debian', guid: '99999999-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project, standalone, above, elsewhere], activeProfileId: project.id }
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const feature = { path: standalone.wsl!.root, name: 'feature-login', branch: 'feature/login' }
  const sibling = '/home/u/repo.worktrees/other'
  const key = (root: string) => `wsl:${distro.guid}:${root}`
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let connected = true
  let confirmed: unknown = [feature]
  h.stubWsl((profileId, request, root) => {
    assert.equal(profileId, project.id)
    asked.push({ op: request.op, ...(typeof request.path === 'string' ? { path: request.path } : {}), root })
    if (request.op === 'worktrees') return confirmed
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'read') return { status: 'ok', kind: 'text', text: `read in ${root ?? 'the workspace'}`, revision: 'r1' }
    if (request.op === 'meeting-changes') return `patch of ${root ?? 'the workspace'}`
    throw new Error('No Linux here')
  }, path => path, () => connected)
  const facts = (id = project.id) => h.wslFacts(id)

  // Discard checks. Nothing runs yet: no workspace is busy.
  assert.deepEqual([project, standalone, above, elsewhere].map(profile => facts(profile.id).busy), [false, false, false, false])
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent, feature)
  assert.deepEqual(facts().worktrees, [feature.path])
  // The session works in the worktree: a discard there waits in its own workspace, in a workspace opened on that
  // worktree and in one around it, and nowhere else.
  assert.deepEqual([project, standalone, above, elsewhere].map(profile => facts(profile.id).busy), [true, true, true, false])
  const tab = (await h.request('desktop:get-state')).tabs.find(candidate => candidate.id === tabId)!
  assert.deepEqual(tab.wslWorktree, feature)
  assert.equal(tab.workspaceProfileId, project.id)

  // A path clicked in its terminal starts at the worktree, and is read through a connection rooted there, once Linux
  // has confirmed the folder again.
  const open = (source: unknown, path: string) => h.request('desktop:open-file', source, path, null) as Promise<{ ok: boolean; reason?: string }>
  asked.length = 0
  assert.deepEqual(await open({ tabId }, 'src/a.ts'), { ok: true })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'open', path: 'src/a.ts', root: feature.path }])
  // The same relative path in the workspace's folder is another file, in another tab, read by the workspace's worker.
  asked.length = 0
  assert.deepEqual(await open({ tabId }, '/home/u/repo/src/a.ts'), { ok: true })
  assert.deepEqual(asked, [{ op: 'open', path: 'src/a.ts', root: undefined }])
  // Above both, or in a sibling worktree no session runs in: outside what this session may open.
  assert.deepEqual(await open({ tabId }, '/home/u/notes.txt'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ tabId }, sibling + '/x.ts'), { ok: false, reason: 'outside-workspace' })
  const fileTabs = async () => ((await h.request('desktop:tools-state', 800)) as { projects: { profileId: string; tabs: { id: string; kind: string; file?: { root: string; path: string } }[] }[] })
    .projects.find(entry => entry.profileId === project.id)!.tabs.filter(entry => entry.kind === 'file')
  let files = await fileTabs()
  assert.deepEqual(files.map(entry => entry.file), [{ root: key(feature.path), path: 'src/a.ts' }, { root: key('/home/u/repo'), path: 'src/a.ts' }])
  const [inWorktree, inWorkspace] = files as [typeof files[number], typeof files[number]]

  connected = false
  asked.length = 0
  await h.request('desktop:file-watch', project.id, inWorktree.id, true)
  assert.equal(await h.request('desktop:file-asset', project.id, inWorktree.id, 'image.png'), null)
  for (const file of [inWorktree, inWorkspace]) {
    await assert.rejects(async () => h.request('desktop:file-read', project.id, file.id, null), /WSL disconnected/)
  }
  assert.equal(asked.length, 0, 'a passive read cannot even start the worktree check')
  await h.request('desktop:file-read', project.id, inWorktree.id, null, true)
  assert.deepEqual(asked.map(item => item.op), ['worktrees', 'read'], 'Reload checks the worktree and reads once')
  connected = true

  // Reading: each tab in its own folder, and the worktree's only after Linux confirmed it for this read.
  asked.length = 0
  assert.equal(((await h.request('desktop:file-read', project.id, inWorktree.id, null)) as { text: string }).text, `read in ${feature.path}`)
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'read', path: 'src/a.ts', root: feature.path }])
  asked.length = 0
  assert.equal(((await h.request('desktop:file-read', project.id, inWorkspace.id, null)) as { text: string }).text, 'read in the workspace')
  assert.deepEqual(asked, [{ op: 'read', path: 'src/a.ts', root: undefined }])
  // A link in the worktree's file starts beside that file, in the worktree.
  asked.length = 0
  assert.deepEqual(await open({ profileId: project.id, fileTabId: inWorktree.id }, './b.md'), { ok: true })
  assert.deepEqual(asked.filter(request => request.op === 'open'), [{ op: 'open', path: 'src/b.md', root: feature.path }])
  // The Git panel names a repository folder: a worktree a session runs in is its own root, anything else the workspace's.
  asked.length = 0
  assert.deepEqual(await open({ profileId: project.id, folder: feature.path }, 'c.txt'), { ok: true })
  assert.deepEqual(asked.at(-1), { op: 'open', path: 'c.txt', root: feature.path })
  assert.deepEqual(await open({ profileId: project.id, folder: sibling }, 'c.txt'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ profileId: project.id, folder: '/home/u/repo/packages' }, 'c.txt'), { ok: true })
  assert.deepEqual(asked.at(-1), { op: 'open', path: 'packages/c.txt', root: undefined })

  // The folder is replaced while the tab stays open: Linux no longer confirms it. Nothing more is read there, the File
  // tab says its folder is gone, and the worktree leaves the Git panel's list and the discard checks of other workspaces.
  confirmed = []
  asked.length = 0
  assert.deepEqual(await h.request('desktop:file-read', project.id, inWorktree.id, null), { status: 'root-missing' })
  if (process.platform === 'win32') {
    await h.request('desktop:tools-action', project.id, { type: 'select', id: inWorktree.id })
    await assert.rejects(h.request('desktop:file-command', project.id, inWorktree.id, 'copy-file', 'a'.repeat(64)), /worktree/)
  }
  assert.deepEqual(await open({ tabId }, 'src/a.ts'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ profileId: project.id, fileTabId: inWorktree.id }, './b.md'), { ok: false, reason: 'outside-workspace' })
  assert.equal(asked.some(request => request.op !== 'worktrees'), false, 'only the question whether it is still a worktree was sent')
  assert.deepEqual(facts().worktrees, [])
  assert.deepEqual(await open({ profileId: project.id, folder: feature.path }, 'c.txt'), { ok: false, reason: 'outside-workspace' })
  // The workspace's own file is unaffected.
  assert.equal(((await h.request('desktop:file-read', project.id, inWorkspace.id, null)) as { text: string }).text, 'read in the workspace')
  // The tab still names the folder, which stays the cautious reading for a discard in a workspace opened on it.
  assert.equal(facts(standalone.id).busy, true)

  // Meetings. The patch of a worktree session is read in the worktree, after the same check, every time.
  const inFeature = h.wslHost(project.id, tabId, feature.path, intent)
  await assert.rejects(inFeature.changes(), /no longer a worktree/)
  assert.equal(asked.some(request => request.op === 'meeting-changes'), false)
  confirmed = [feature]
  asked.length = 0
  assert.equal(await inFeature.changes(), `patch of ${feature.path}`)
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'meeting-changes', root: feature.path }])
  assert.deepEqual(facts().worktrees, [feature.path], 'confirmed again for the tab that runs there')
  const rootIntent = new WslReviewIntent()
  const rootTab = await h.createWslCopilot(project.id, rootIntent)
  const atRoot = h.wslHost(project.id, rootTab, undefined, rootIntent)
  asked.length = 0
  assert.equal(await atRoot.changes(), 'patch of the workspace')
  assert.deepEqual(asked, [{ op: 'meeting-changes', root: undefined }])

  // A manual meeting still asks, even with old saved WSL choices on disk.
  const dialogs = h.answerMessageBoxes(1)
  const share = { command: 'share-changes' as const, meetingId: 'M1', wanted: () => true }
  assert.equal(await inFeature.approve(share, () => true), true)
  assert.equal(dialogs.length, 1)
  assert.ok(dialogs[0]!.detail.includes(feature.path))

  // The tab closes: the worktree leaves the list, and with it the Git panel and the approvals for that folder.
  await h.request('desktop:close-tab', tabId)
  assert.deepEqual(facts().worktrees, [])
}))

test('a new session can start in an existing worktree of the project, and restarts and restores there', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    // Even in a project whose sessions get a new worktree, an existing one is never combined with --worktree.
    profile.launch = { ...profile.launch, worktree: true }
    const feature = await linkedWorktree(directory, 'feature', 'feature/login')
    await harness.createMain()
    const listed = await harness.request('desktop:list-session-worktrees', profile.id) as { path: string; name: string; branch: string | null }[]
    assert.deepEqual(listed.map((entry) => [entry.path.toLowerCase(), entry.name, entry.branch]), [[feature.toLowerCase(), 'feature', 'feature/login']])
    await harness.request('desktop:create-tab', null, profile.id, 'On the feature', { worktreePath: feature })
    const started = harness.spawns.at(-1)!
    assert.ok(sameFolderText(started.cwd, feature), `runs in the worktree: ${started.cwd}`)
    assert.ok(!started.args.some((arg) => arg.startsWith('--worktree')), started.args.join(' '))
    assert.ok(started.args.some((arg) => arg.startsWith('--session-id=')), 'an ordinary fresh session, with its own id')
    const tab = (await harness.request('desktop:get-state')).tabs.at(-1)!
    assert.ok(sameFolderText(tab.launchWorktreePath ?? '', feature))
    assert.equal(tab.launchWorktree, false)
    assert.equal(profile.launch.worktree, true, 'the project setting is unchanged')
    await harness.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, feature), 'a restart runs there again')
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.ok(sameFolderText(saved.profiles[0]!.tabs.find((entry) => entry.title === 'On the feature')?.launchWorktreePath ?? '', feature))
    // Only a listed linked worktree is accepted: not the main checkout, not some other folder, not with a new worktree too.
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Main', { worktreePath: directory }), /no longer a worktree/)
    await mkdir(join(directory, 'plain'))
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Plain', { worktreePath: join(directory, 'plain') }), /no longer a worktree/)
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Both', { worktree: true, worktreePath: feature }), /Invalid session options/)
  })
})

test('a chosen worktree stays valid when more worktrees than the start-in list shows are added later', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const chosen = await linkedWorktree(directory, 'zz-chosen', 'chosen')
    await harness.createMain()
    await harness.request('desktop:create-tab', null, profile.id, 'Chosen', { worktreePath: chosen })
    for (let index = 0; index < 50; index++) await linkedWorktree(directory, `aa-${String(index).padStart(2, '0')}`, `branch-${index}`)
    const listed = await harness.request('desktop:list-session-worktrees', profile.id) as { path: string }[]
    assert.equal(listed.length, 50)
    assert.ok(!listed.some((entry) => sameFolderText(entry.path, chosen)), 'the chosen worktree is past the list cap now')
    const tab = (await harness.request('desktop:get-state')).tabs.at(-1)!
    await harness.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, chosen), `a restart still runs there: ${harness.spawns.at(-1)!.cwd}`)
  })
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const chosen = await linkedWorktree(directory, 'zz-chosen', 'chosen')
    for (let index = 0; index < 50; index++) await linkedWorktree(directory, `aa-${String(index).padStart(2, '0')}`, `branch-${index}`)
    profile.tabs = [{ title: 'Chosen', lastSessionId: null, launchWorktree: false, launchWorktreePath: chosen }]
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
    await harness.restoreSaved()
    assert.ok(sameFolderText(harness.spawns[0]!.cwd, chosen), `a restore still runs there: ${harness.spawns[0]!.cwd}`)
  })
})

test('a restored tab whose worktree is gone is not started elsewhere, keeps its binding, and a replacement changes only that session', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const feature = await linkedWorktree(directory, 'feature', 'feature')
  const gone = await linkedWorktree(directory, 'gone', 'gone')
  await rm(join(directory, '.git', 'worktrees', 'gone'), { recursive: true })
  profile.tabs = [
    { title: 'Feature', lastSessionId: null, launchWorktree: false, launchWorktreePath: feature },
    { title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.restoreSaved()
  // The shown tab would have started first: it is not started in the project folder instead.
  assert.equal(harness.spawns.length, 0)
  let goneTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Gone')!
  assert.equal(goneTab.status, 'dormant')
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', gone), 'the saved binding is kept')
  assert.equal(goneTab.folderMissing?.kind, 'worktree')
  assert.equal(goneTab.folderMissing?.reason, 'unusable')
  // Check again refuses the same way, and nothing starts.
  await assert.rejects(async () => harness.request('desktop:restart-tab', goneTab.id), /cannot be used as a worktree of this project/)
  assert.equal(harness.spawns.length, 0)
  const featureTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Feature')!
  await harness.request('desktop:restart-tab', featureTab.id)
  assert.ok(sameFolderText(harness.spawns[0]!.cwd, feature), harness.spawns[0]!.cwd)

  // A folder that is not a worktree of the project is refused; a cancelled confirmation changes nothing.
  await mkdir(join(directory, 'plain'))
  harness.chooseFolder(join(directory, 'plain'))
  await assert.rejects(async () => harness.request('desktop:choose-tab-folder', goneTab.id), /cannot be used as a worktree of this project/)
  harness.chooseFolder(feature)
  const cancelled = harness.answerMessageBoxes(1)
  await harness.request('desktop:choose-tab-folder', goneTab.id)
  assert.equal(cancelled.length, 1)
  assert.match(cancelled[0]!.detail, /for this session only/)
  goneTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Gone')!
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', gone), 'a cancelled choice keeps the binding')
  assert.equal(harness.spawns.length, 1)

  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', goneTab.id)
  assert.equal(harness.spawns.length, 2)
  assert.ok(sameFolderText(harness.spawns[1]!.cwd, feature), `it starts in the chosen worktree: ${harness.spawns[1]!.cwd}`)
  const tabs = (await harness.request('desktop:get-state')).tabs
  goneTab = tabs.find((tab) => tab.title === 'Gone')!
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', feature))
  assert.equal(goneTab.folderMissing, undefined)
  assert.ok(sameFolderText(tabs.find((tab) => tab.title === 'Feature')!.launchWorktreePath ?? '', feature), 'the sibling is unchanged')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.path, directory), 'the project folder is unchanged')
  assert.ok(sameFolderText(saved.profiles[0]!.tabs.find((entry) => entry.title === 'Gone')?.launchWorktreePath ?? '', feature))
}))

/** A workspace whose folder is `project` inside the fixture, which the test removes and restores. */
function configureMovable(harness: Harness, directory: string, tabs: RestoredTab[], extra: Partial<typeof EMPTY_COPILOT_CAPABILITIES> = {}) {
  const project = join(directory, 'project')
  const profile = createWorkspaceProfile(project, 'default')
  profile.defaultResumeMode = 'new'
  profile.tabs = tabs
  const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
    supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'], ...extra }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  return { project, profile }
}

test('a workspace whose folder is missing starts nothing, and Check again starts it once the folder is back without changing settings', async () => fixture(async (harness, directory) => {
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'One', lastSessionId: null, launchWorktree: false },
    { title: 'Two', lastSessionId: null, launchWorktree: false },
  ])
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0, 'nothing starts in another folder')
  const state = await harness.request('desktop:get-state')
  const shown = state.tabs.find((tab) => tab.title === 'Two')!
  assert.equal(shown.status, 'dormant')
  assert.deepEqual(shown.folderMissing, { kind: 'workspace', path: project, reason: 'missing', sessions: 2 })
  // A new session in that workspace is refused too.
  await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'New', {}), /no longer exists/)
  assert.equal(harness.spawns.length, 0)

  await harness.flushConfig()
  const before = await readFile(join(directory, 'desktop.json'), 'utf8').catch(() => null)
  await mkdir(project)
  await harness.request('desktop:restart-tab', shown.id)
  assert.equal(harness.spawns.length, 1)
  assert.ok(sameFolderText(harness.spawns[0]!.cwd, project))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === shown.id)?.folderMissing, undefined)
  await harness.flushConfig()
  const after = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(after.profiles[0]!.path, project))
  assert.equal(after.profiles[0]!.id, profile.id)
  if (before) assert.equal((JSON.parse(before) as DesktopConfig).profiles[0]!.path, after.profiles[0]!.path)
}))

test('a replacement workspace folder repairs every session of the workspace, keeps its id, and moves a Copilot session there with -C', async () => fixture(async (harness, directory) => {
  const sessionId = '0f0f0f0f-1111-4222-8333-444444444444'
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'Other', lastSessionId: null, launchWorktree: false },
    { title: 'Stored', lastSessionId: sessionId, launchWorktree: false },
  ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  // Copilot keeps the folder it last ran the session in.
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: project } } })}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0)
  const stored = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')!
  assert.equal(stored.folderMissing?.kind, 'workspace')

  // A folder that does not exist is refused and changes nothing.
  harness.chooseFolder(join(directory, 'nowhere'))
  await assert.rejects(async () => harness.request('desktop:choose-tab-folder', stored.id), /not a folder that exists/)
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', stored.id)
  assert.match(asked[0]!.detail, /all 2 saved sessions of this workspace/)
  assert.match(asked[0]!.detail, /git worktree repair/)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, renamed), started.cwd)
  assert.ok(started.args.includes(`--resume=${sessionId}`), started.args.join(' '))
  const moved = started.args.indexOf('-C')
  assert.ok(moved >= 0 && sameFolderText(started.args[moved + 1]!, renamed), `the session is moved to the new folder: ${started.args.join(' ')}`)
  // Copilot reports the resume in the new folder: the tab follows it, not the folder the session started in.
  await appendFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.resume', data: { resumeTime: new Date().toISOString(), context: { cwd: renamed } } })}\n`)
  started.emitData('ready\r\n')
  await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')?.sessionCwd ?? null,
    (cwd) => cwd !== null && sameFolderText(cwd, renamed), 'the tab shows the folder the session runs in')

  const state = await harness.request('desktop:get-state')
  assert.equal(state.profiles[0]!.id, profile.id, 'the workspace keeps its id')
  assert.ok(sameFolderText(state.profiles[0]!.path, renamed))
  assert.equal(state.profiles[0]!.name, 'renamed')
  assert.equal(state.tabs.find((tab) => tab.title === 'Other')?.folderMissing, undefined, 'its other session is repaired too')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.id, profile.id)
  assert.ok(sameFolderText(saved.profiles[0]!.path, renamed))
  assert.deepEqual(saved.profiles[0]!.tabs.map((tab) => tab.lastSessionId), [null, sessionId], 'the sessions keep their identity')

  // Until Copilot records the new folder (it may exit first), the move stays pending and the next resume moves it again.
  await harness.request('desktop:restart-tab', stored.id)
  assert.ok(harness.spawns.at(-1)!.args.includes('-C'), `still moved: ${harness.spawns.at(-1)!.args.join(' ')}`)
  await harness.flushConfig()
  const pending = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(pending.profiles[0]!.tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, true)
  // Once Copilot records the new folder, the move is done: the next restart resumes without -C.
  await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${renamed}\n`)
  await harness.request('desktop:restart-tab', stored.id)
  assert.ok(!harness.spawns.at(-1)!.args.includes('-C'), harness.spawns.at(-1)!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, undefined)
  await harness.flushConfig()
  const done = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(done.profiles[0]!.tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, undefined)
}))

test('a session in a worktree the desktop made is not resumed in the project folder once that worktree is gone', async () => fixture(async (harness, directory) => {
  const sessionId = '1a1a1a1a-2222-4333-8444-555555555555'
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.tabs = [{ title: 'Made', lastSessionId: sessionId, launchWorktree: true }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id },
    { ...capabilities, changeDirectory: true, supportedOptions: [...capabilities.supportedOptions, '--resume'] })
  // Copilot last ran it in a worktree that has since been removed.
  const removed = join(directory, '..', `${profile.name}.worktrees`, 'made')
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: removed } } })}\n`)
  await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${removed}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0)
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.deepEqual(tab.folderMissing, { kind: 'folder', path: removed, reason: 'missing', sessions: 1 })
  // Choosing the project folder runs it there on purpose, moved with -C, and it is no longer a desktop-made worktree session.
  harness.chooseFolder(directory)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', tab.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, directory), started.cwd)
  assert.ok(started.args.includes(`--resume=${sessionId}`) && started.args.includes('-C'), started.args.join(' '))
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(after.launchWorktree, false, "it runs in the folder chosen, never in a new worktree")
  assert.equal(after.lastSessionId, sessionId)
}))

test('a workspace repair moves the sessions that run in the workspace folder, and never one in its own worktree', async () => fixture(async (harness, directory) => {
  const root = '2b2b2b2b-1111-4222-8333-444444444444'
  const sibling = '3c3c3c3c-1111-4222-8333-444444444444'
  const made = '4d4d4d4d-1111-4222-8333-444444444444'
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'Sibling', lastSessionId: sibling, launchWorktree: false },
    { title: 'Made', lastSessionId: made, launchWorktree: true },
    { title: 'Root', lastSessionId: root, launchWorktree: false, active: true },
  ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  // The worktree the desktop made sits next to the project, so it survives the project's rename.
  const worktree = join(directory, 'project.worktrees', 'desktop-made')
  await mkdir(worktree, { recursive: true })
  for (const [id, cwd] of [[root, project], [sibling, project], [made, worktree]] as const) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd } } })}\n`)
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\n`)
  }
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  // Repaired from the tab whose session runs in its own worktree: it stays there, without -C.
  await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Made')!.id)
  const started = harness.spawns.at(-1)!
  assert.ok(started.args.includes(`--resume=${made}`), started.args.join(' '))
  assert.ok(!started.args.includes('-C'), `a session in its own worktree is not moved: ${started.args.join(' ')}`)
  // The sessions in the workspace folder are moved on their next resume, even after a restart of the app.
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map((tab) => [tab.title, tab.moveOnResume ?? false]), [['Sibling', true], ['Made', false], ['Root', true]])
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  const sib = harness.spawns.at(-1)!
  const moved = sib.args.indexOf('-C')
  assert.ok(moved >= 0 && sameFolderText(sib.args[moved + 1]!, renamed), sib.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Sibling')?.moveOnResume, true, 'pending until Copilot records the folder')
  await writeFile(join(directory, 'session-state', sibling, 'workspace.yaml'), `cwd: ${renamed}\n`)
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  assert.ok(!harness.spawns.at(-1)!.args.includes('-C'), harness.spawns.at(-1)!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Sibling')?.moveOnResume, undefined, 'moved')
  assert.equal(profile.id, (await harness.request('desktop:get-state')).profiles[0]!.id)
}))

test('without -C, a moved session is not resumed while the folder Copilot recorded for it exists again', async () => fixture(async (harness, directory) => {
  const sibling = '5e5e5e5e-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Sibling', lastSessionId: sibling, launchWorktree: false },
    { title: 'Fresh', lastSessionId: null, launchWorktree: false, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(join(directory, 'session-state', sibling), { recursive: true })
  await writeFile(join(directory, 'session-state', sibling, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: project } } })}\n`)
  await writeFile(join(directory, 'session-state', sibling, 'workspace.yaml'), `cwd: ${project}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  // Repaired from a session with nothing stored, so the picker had no recorded folder to refuse.
  await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Fresh')!.id)
  const spawned = harness.spawns.length
  // The old folder is back: Copilot would resume the sibling there, so the restart is refused before anything starts.
  await mkdir(project)
  await assert.rejects(async () => harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id), /resumes the conversation in its recorded folder/)
  assert.equal(harness.spawns.length, spawned)
  // With the old folder gone again, Copilot falls back to the folder it is started in.
  await rm(project, { recursive: true })
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, renamed) && started.args.includes(`--resume=${sibling}`) && !started.args.includes('-C'), started.args.join(' '))
}))

test('a pending move is decided for the session that resumes, even when the running CLI switches sessions during the restart', async () => fixture(async (harness, directory) => {
  const first = '6f6f6f6f-1111-4222-8333-444444444444'
  const second = '7a7a7a7a-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: first, launchWorktree: false, moveOnResume: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const old = join(directory, 'old-project')
  const store = (id: string) => join(directory, 'session-state', id)
  for (const id of [first, second]) {
    await mkdir(store(id), { recursive: true })
    await writeFile(join(store(id), 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
    await writeFile(join(store(id), 'workspace.yaml'), `cwd: ${old}\n`)
  }
  harness.createTestWindow()
  // The old folder is gone, so Copilot falls back to the folder it is started in, and the move stays pending.
  await harness.restoreSaved()
  const id = (await harness.request('desktop:get-state')).activeTabId!
  assert.equal(harness.spawns.length, 1)
  assert.ok(harness.spawns[0]!.args.includes(`--resume=${first}`), harness.spawns[0]!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs[0]!.moveOnResume, true)
  harness.configureBinding(id, 7700, [7700])
  await writeFile(join(store(first), 'inuse.7700.lock'), '')
  await harness.refreshRecords(id)
  // Copilot has recorded the new folder for the first session; the second one still points at the old folder, which is back.
  await writeFile(join(store(first), 'workspace.yaml'), `cwd: ${project}\n`)
  await mkdir(old)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((done) => { release = done }))
  const restarted = harness.request('desktop:restart-tab', id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    // While the restart is planned, the running CLI switches to the second session (as a native /resume reports it).
    await writeFile(join(store(second), 'inuse.7700.lock'), '')
    await appendFile(join(store(second), 'events.jsonl'), `${JSON.stringify({ type: 'session.resume', data: { resumeTime: new Date().toISOString() } })}\n${JSON.stringify({ type: 'user.message', data: { content: 'next', interactionId: 'in-second' } })}\n`)
    const switched = await harness.meetingCommand(id, 'start', second)
    assert.equal(switched.ok, true, switched.message)
    assert.equal((await harness.request('desktop:get-state')).tabs[0]!.lastSessionId, second)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'the second session is not resumed in its old folder')
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(after.moveOnResume, true, 'the move stays pending')
  assert.notEqual(after.status, 'running')
}))

test('a pending move is decided again when the same session first gets a stored record during the restart', async () => fixture(async (harness, directory) => {
  const id = '8b8b8b8b-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: id, launchWorktree: false, moveOnResume: true, withholdAutoStart: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.status, 'dormant')
  assert.equal(tab.moveOnResume, true)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((done) => { release = done }))
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    // Copilot's first record of the session appears only now, in the old folder, which exists again.
    const old = join(directory, 'old-project')
    await mkdir(old)
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${old}\n`)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 0, 'the session is not resumed in its old folder')
}))

test('a pending move is decided again when the old folder comes back while the running session stops', async () => fixture(async (harness, directory) => {
  const id = '1e1e1e1e-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: id, launchWorktree: false, moveOnResume: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const old = join(directory, 'old-project')
  await mkdir(join(directory, 'session-state', id), { recursive: true })
  await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
  await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${old}\n`)
  harness.createTestWindow()
  // The old folder is gone: Copilot falls back to the folder it is started in, and the move stays pending.
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(harness.spawns.length, 1)
  assert.equal(tab.moveOnResume, true)
  let release!: () => void
  let stopping!: () => void
  const stopStarted = new Promise<void>((done) => { stopping = done })
  harness.blockSessionStop(tab.id, new Promise<void>((done) => { release = done }), () => stopping())
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    await stopStarted
    await mkdir(old)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'the session is not resumed in its old folder')
}))

test('a workspace repair never moves a conversation Copilot runs in a surviving linked worktree of the project', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { execFileSync } = await import('node:child_process')
    const globalConfig = join(directory, 'gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
    const run = (cwd: string, ...args: string[]): void => { execFileSync(git.path, args, { cwd, env, stdio: 'ignore' }) }
    const inWorktree = randomSessionId()
    const below = randomSessionId()
    const throughLink = randomSessionId()
    const { project } = configureMovable(harness, directory, [
      { title: 'Root', lastSessionId: null, launchWorktree: false, active: true },
      // No worktree launch setting: Copilot's own record puts this conversation in a linked worktree.
      { title: 'Feature', lastSessionId: inWorktree, launchWorktree: false },
      // Recorded in a folder below that worktree's root.
      { title: 'Deeper', lastSessionId: below, launchWorktree: false },
      // Recorded through a link to that worktree.
      { title: 'Linked', lastSessionId: throughLink, launchWorktree: false },
    ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
    await mkdir(project)
    run(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n')
    run(project, 'add', '.')
    run(project, 'commit', '-q', '-m', 'init')
    // More worktrees than the picker lists, all sorted before the one the conversations run in.
    for (let index = 0; index < 50; index++) {
      const name = `a${String(index).padStart(2, '0')}`
      run(project, 'worktree', 'add', '-q', '-b', name, join(directory, 'project.worktrees', name), 'HEAD')
    }
    const worktree = join(directory, 'project.worktrees', 'feature')
    run(project, 'worktree', 'add', '-q', '-b', 'feature', worktree, 'HEAD')
    const subfolder = join(worktree, 'src')
    await mkdir(subfolder)
    const link = join(directory, 'link-to-feature')
    await symlink(worktree, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const [id, cwd] of [[inWorktree, worktree], [below, subfolder], [throughLink, link]] as const) {
      await mkdir(join(directory, 'session-state', id), { recursive: true })
      await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd } } })}\n`)
      await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\n`)
    }
    // The project is renamed and its worktree links repaired, as the recovery notice suggests.
    const renamed = join(directory, 'renamed')
    await rename(project, renamed)
    run(renamed, 'worktree', 'repair')
    harness.createTestWindow()
    await harness.restoreSaved()
    const tabs = (await harness.request('desktop:get-state')).tabs
    harness.chooseFolder(renamed)
    harness.answerMessageBoxes(0)
    await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Root')!.id)
    for (const [title, id] of [['Feature', inWorktree], ['Deeper', below], ['Linked', throughLink]] as const) {
      await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === title)!.id)
      const started = harness.spawns.at(-1)!
      assert.ok(started.args.includes(`--resume=${id}`), started.args.join(' '))
      assert.ok(!started.args.includes('-C'), `${title} stays in its worktree: ${started.args.join(' ')}`)
      assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === title)?.moveOnResume, undefined, 'nothing left to move')
    }
  })
})

test('a worktree the desktop made that is removed while the running session stops is reported, not swapped for the project folder', async () => fixture(async (harness, directory) => {
  const id = '2f2f2f2f-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Made', lastSessionId: id, launchWorktree: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const worktree = join(directory, 'project.worktrees', 'made')
  await mkdir(worktree, { recursive: true })
  await mkdir(join(directory, 'session-state', id), { recursive: true })
  await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: worktree } } })}\n`)
  await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${worktree}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(harness.spawns.length, 1)
  let release!: () => void
  let stopping!: () => void
  const stopStarted = new Promise<void>((done) => { stopping = done })
  harness.blockSessionStop(tab.id, new Promise<void>((done) => { release = done }), () => stopping())
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted)
  try {
    await stopStarted
    await rm(worktree, { recursive: true })
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'nothing starts in the project folder instead')
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.deepEqual(after.folderMissing, { kind: 'folder', path: worktree, reason: 'missing', sessions: 1 })
  assert.equal(after.lastSessionId, id, 'the session binding is kept')
}))

test('a session repaired to the project folder keeps its worktree binding when the project folder is gone by the write', async () => fixture(async (harness, directory) => {
  const gone = join(directory, 'gone-worktree')
  const { project } = configureMovable(harness, directory, [{ title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone }])
  await mkdir(project)
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.folderMissing?.kind, 'worktree')
  harness.chooseFolder(project)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists, so the folder was not changed/)
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    await rm(project, { recursive: true })
  } finally {
    release()
  }
  await refused
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.tabs[0]!.launchWorktreePath ?? '', gone), JSON.stringify(saved.profiles[0]!.tabs[0]))
}))

test('a failed repair does not undo a workspace name saved while it waited', async () => fixture(async (harness, directory) => {
  const { profile } = configureMovable(harness, directory, [{ title: 'One', lastSessionId: null, launchWorktree: false }])
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists/)
  let named: Promise<unknown> = Promise.resolve()
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    // The person renames the workspace in Settings while the repair waits.
    named = harness.requestSettings('desktop-settings:update-workspace-profile', profile.id, 'Kept name', profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined)
    await pause(200)
    await rm(renamed, { recursive: true })
  } finally {
    release()
  }
  await refused
  await named
  assert.equal((await harness.request('desktop:get-state')).profiles[0]!.name, 'Kept name')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.name, 'Kept name')
}))

test('a repaired folder that is gone by the time the settings are written leaves the saved folder as it was', async () => fixture(async (harness, directory) => {
  const { project } = configureMovable(harness, directory, [{ title: 'One', lastSessionId: null, launchWorktree: false }])
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists, so the folder was not changed/)
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    await rm(renamed, { recursive: true })
  } finally {
    release()
  }
  await refused
  const state = await harness.request('desktop:get-state')
  assert.ok(sameFolderText(state.profiles[0]!.path, project), state.profiles[0]!.path ?? 'missing folder')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.path, project), saved.profiles[0]!.path ?? 'missing folder')
  assert.equal(harness.spawns.length, 0)
}))

test('a workspace repair never moves a saved tab from an older release that runs in a worktree by the workspace setting', async () => fixture(async (harness, directory) => {
  const project = join(directory, 'project')
  const profile = createWorkspaceProfile(project, 'default')
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  profile.tabs = [
    { title: 'Root', lastSessionId: null, launchWorktree: false, active: true },
    ...Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, index) => ({ title: `Filler ${index}`, lastSessionId: null, launchWorktree: false })),
    // Held back by the tab limit; this one was saved before launchWorktree was recorded.
    { title: 'Legacy', lastSessionId: '9c9c9c9c-1111-4222-8333-444444444444' },
    { title: 'Plain', lastSessionId: '0d0d0d0d-1111-4222-8333-444444444444', launchWorktree: false },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, changeDirectory: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.ok(!(await harness.request('desktop:get-state')).tabs.some((tab) => tab.title === 'Legacy' || tab.title === 'Plain'), 'both are held back')
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', (await harness.request('desktop:get-state')).tabs[0]!.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.filter((tab) => !tab.title.startsWith('Filler')).map((tab) => [tab.title, tab.moveOnResume ?? false]),
    [['Root', false], ['Legacy', false], ['Plain', true]])
}))

test('a session repaired to the project folder never starts in a new worktree, even where the project makes one for each session', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  const gone = join(directory, 'gone-worktree')
  profile.tabs = [{ title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.folderMissing?.reason, 'missing')
  harness.chooseFolder(directory)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', tab.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, directory), started.cwd)
  assert.ok(!started.args.some((arg) => arg.startsWith('--worktree')), started.args.join(' '))
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.tabs[0]!.launchWorktree, false)
  assert.equal(saved.profiles[0]!.tabs[0]!.launchWorktreePath, undefined)
}))

test('two workspaces repaired at once cannot both take one folder', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(join(directory, 'first-gone'), 'default')
  const second = createWorkspaceProfile(join(directory, 'second-gone'), 'default')
  first.tabs = [{ title: 'First', lastSessionId: null, launchWorktree: false }]
  second.tabs = [{ title: 'Second', lastSessionId: null, launchWorktree: false }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const shared = join(directory, 'shared')
  await mkdir(shared)
  harness.chooseFolder(shared)
  harness.answerMessageBoxes(0)
  const results = await Promise.allSettled(['First', 'Second'].map((title) => harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === title)!.id)))
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok')))
  assert.match(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason), /already the folder of another workspace/)
  const profiles = (await harness.request('desktop:get-state')).profiles
  assert.equal(profiles.filter((profile) => sameFolderText(profile.path, shared)).length, 1)
}))

test('two replacement dialogs of one workspace cannot both change it', async () => fixture(async (harness, directory) => {
  configureMovable(harness, directory, [
    { title: 'One', lastSessionId: null, launchWorktree: false },
    { title: 'Two', lastSessionId: null, launchWorktree: false },
  ])
  harness.createTestWindow()
  await harness.restoreSaved()
  const [one, two] = (await harness.request('desktop:get-state')).tabs
  const first = join(directory, 'first')
  await mkdir(first)
  harness.chooseFolder(first)
  harness.answerMessageBoxes(0)
  const results = await Promise.allSettled([harness.request('desktop:choose-tab-folder', one!.id), harness.request('desktop:choose-tab-folder', two!.id)])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok')))
  assert.match(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason), /changed while the dialog was open/)
  assert.ok(sameFolderText((await harness.request('desktop:get-state')).profiles[0]!.path, first))
}))

test('saved tool tab metadata skips malformed entries while restoring valid tabs', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory)
  const id='01234567-89ab-cdef-0123-456789abcdef'
  await writeFile(join(directory,'workspace-tool-tabs-v2.json'),JSON.stringify({version:2,projects:[{
    profileId:profile.id,browserProfileId:'01234567-89ab-4def-8123-456789abcdee',
    tabs:[null,{id,kind:'local',label:'Build shell',color:'#58a6ff'}],activeId:id,visible:false,width:420,
  }]}))
  harness.createTestWindow()
  const state=await harness.request<any>('desktop:tools-state')
  assert.equal(state.projects.length,1)
  assert.equal(state.projects[0].tabs.length,1)
  assert.equal(state.projects[0].tabs[0].label,'Build shell')
  assert.equal(state.projects[0].tabs[0].color,'#58a6ff')
  await harness.request('desktop:tools-action',profile.id,{type:'metadata',id,label:'Renamed shell'})
  assert.equal(await harness.flushToolPersistence(),false)
  assert.ok((await readFile(join(directory,'workspace-tool-tabs-v2.json'),'utf8')).includes('Renamed shell'))
}))

test('project Local Overrides are separate from legacy CLI tab preferences', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  await harness.request('desktop:tools-action',profile.id,{type:'overrides',mode:'private'});
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  assert.equal(harness.browserConfigs[0]!.options.devtoolsPartition,`persist:browser-devtools:${tools.projects[0].browserProfileId}`);
  await harness.createMain();await harness.createMain();
  assert.equal(harness.browserConfigs.length,1,'CLI launches do not create browser groups');
}))


// Preparing a worktree launch and discovering its folder can each be slow on a busy runner.
// The app's folder deadline starts only once the tab has been created.
const FAN_OUT_TEST_WAIT_MS = 30_000

function startTestFanOut(harness: Harness, directory: string, profile: WorkspaceProfile, label: string, count: number,
  holdPlan: Promise<void> = Promise.resolve()) {
  const before = harness.spawns.length
  const memberFolders = async () => (await harness.request('desktop:get-state')).tabs
    .filter(tab => tab.fanOutLabel === label).map(tab => tab.sessionCwd)
  const foldersAtPlan: ReturnType<typeof memberFolders>[] = []
  harness.blockSpawnPlanWhen(candidate => {
    if (!candidate.launch.worktree) return false
    // Snapshot at plan entry. By the time the PTY actually spawns, a late report could hide a premature launch.
    foldersAtPlan.push(memberFolders())
    return true
  }, holdPlan)
  const result = harness.request<FanOutResult>('desktop:fan-out', profile.id, label, count)
  let ended: string | undefined
  void result.then(value => { ended = value.stopped ?? 'Fan-out finished before all folders were reported' },
    error => { ended = String(error) })
  const waitForProgress = <T>(read: () => T | Promise<T>, done: (value: T) => boolean, description: string) =>
    waitFor(read, value => {
      if (done(value)) return true
      if (ended !== undefined) assert.fail(ended)
      return false
    }, description, FAN_OUT_TEST_WAIT_MS)

  async function reportFolders(): Promise<string[]> {
    const folders: string[] = []
    for (let index = 0; index < count; index++) {
      // Keep spawn environments out of timeout messages.
      const { names, registered } = await waitForProgress(async () => ({
        names: harness.spawns.slice(before).flatMap(spawn => spawn.args.filter(arg => arg.startsWith('--worktree='))),
        registered: (await memberFolders()).length,
      }), state => state.names.length > index && state.registered > index, `fan-out launch ${index + 1} of ${count}`)
      assert.equal(names.length, index + 1)
      assert.equal(registered, index + 1)
      assert.deepEqual(await foldersAtPlan[index], folders, 'each previous folder was known before the next launch')
      if (index === 0) {
        // Hold the first report back for more than two polls after registration.
        await pause(600)
        assert.equal(foldersAtPlan.length, 1, 'the second waits for the first to report its folder')
      }
      const cwd = join(directory, 'project.worktrees', names[index]!.slice('--worktree='.length))
      const sessionId = randomUUID()
      const sessionDirectory = join(directory, 'session-state', sessionId)
      await mkdir(sessionDirectory, { recursive: true })
      await writeFile(join(sessionDirectory, 'events.jsonl'), JSON.stringify({
        type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd } },
      }) + '\n')
      await waitForProgress(async () => (await memberFolders())[index], folder => folder === cwd, `folder for session ${index + 1}`)
      folders.push(cwd)
    }
    return folders
  }
  const waitForFirstPlan = () => waitForProgress(() => foldersAtPlan.length, n => n > 0, 'first worktree plan')
  return { result, reportFolders, waitForFirstPlan }
}

test('a fan-out starts sessions one after another in their own worktrees, each only after the previous one reported its folder', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = String(FAN_OUT_TEST_WAIT_MS)
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      const before = harness.spawns.length
      const fanOut = startTestFanOut(harness, directory, profile, 'fan-out · fix login', 3)
      const folders = await fanOut.reportFolders()
      const result = await fanOut.result
      assert.equal(result.stopped, null, result.stopped ?? '')
      assert.equal(result.tabIds.length, 3)
      assert.equal(result.requested, 3)
      assert.equal(harness.spawns.length, before + 3)
      assert.equal(new Set(folders).size, 3, 'three distinct worktree names')
      for (const spawn of harness.spawns.slice(before)) {
        assert.ok(spawn.args.some((arg) => arg.startsWith('--worktree=desktop-')), spawn.args.join(' '))
        assert.ok(!spawn.args.some((arg) => arg.startsWith('--session-id=')))
        assert.ok(!spawn.args.some((arg) => arg.includes('fix login')), 'the task is never passed on the command line')
      }
      const state = await harness.request('desktop:get-state')
      const started = state.tabs.filter((tab) => result.tabIds.includes(tab.id))
      assert.deepEqual(started.map((tab) => tab.fanOutLabel), ['fan-out · fix login', 'fan-out · fix login', 'fan-out · fix login'])
      assert.deepEqual(started.map((tab) => tab.title), ['desktop-lifecycle-unit 1/3', 'desktop-lifecycle-unit 2/3', 'desktop-lifecycle-unit 3/3'].map((title) => title.replace('desktop-lifecycle-unit', profile.name)))
      assert.deepEqual(started.map(tab => tab.sessionCwd), folders, 'every session reported its own folder')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})

test('a fan-out stops, and says so, when a session does not report its folder in time; bad requests start nothing', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = '700'
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      const before = harness.spawns.length
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 1), /2 to 5 sessions/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 6), /2 to 5 sessions/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, '', 2), /Invalid fan-out label/)
      await assert.rejects(async () => harness.request('desktop:fan-out', profile.id, 'task', 20), /2 to 5 sessions/)
      assert.equal(harness.spawns.length, before, 'nothing started')
      const result = await (harness.request('desktop:fan-out', profile.id, 'fan-out · slow', 2) as Promise<{ tabIds: string[]; stopped: string | null }>)
      assert.equal(harness.spawns.length, before + 1, 'the second was never started blind')
      assert.equal(result.tabIds.length, 1)
      assert.match(result.stopped ?? '', /Session 1 of 2 did not report where it runs within 1 seconds?/)
      const state = await harness.request('desktop:get-state')
      assert.equal(state.tabs.find((tab) => tab.id === result.tabIds[0])?.fanOutLabel, 'fan-out · slow')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})

test('a fan-out labels and waits on exactly the tabs it created, even when an ordinary tab is created at the same time', async () => {
  const previousWait = process.env.DESKTOP_FAN_OUT_WAIT_MS
  process.env.DESKTOP_FAN_OUT_WAIT_MS = String(FAN_OUT_TEST_WAIT_MS)
  try {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      profile.defaultResumeMode = 'new'
      harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
        supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
      await harness.createMain()
      // Only the fan-out's worktree launch waits on its spawn plan; an ordinary New session, started while it waits,
      // registers first. A member chosen as "the first tab not seen before" would be that ordinary tab.
      const known = new Set((await harness.request('desktop:get-state')).tabs.map((tab) => tab.id))
      let release!: () => void
      const holdPlan = new Promise<void>(resolve => { release = resolve })
      const fanOut = startTestFanOut(harness, directory, profile, 'fan-out · exact', 2, holdPlan)
      let ordinaryId: string
      try {
        await fanOut.waitForFirstPlan()
        const ordinaryState = await harness.request('desktop:create-tab', 'new', profile.id)
        const ordinaryTab = ordinaryState.tabs.find(tab => !known.has(tab.id))
        assert.ok(ordinaryTab && !ordinaryTab.title.includes('/'), 'the ordinary tab registered while the fan-out member was still being prepared')
        ordinaryId = ordinaryTab.id
      } finally { release() }
      const folders = await fanOut.reportFolders()
      const result = await fanOut.result
      assert.equal(result.stopped, null, result.stopped ?? '')
      assert.equal(result.tabIds.length, 2)
      assert.ok(!result.tabIds.includes(ordinaryId), 'the ordinary tab is not a member')
      const state = await harness.request('desktop:get-state')
      assert.equal(state.tabs.find((tab) => tab.id === ordinaryId)?.fanOutLabel ?? null, null, 'the ordinary tab carries no label')
      const members = state.tabs.filter((tab) => result.tabIds.includes(tab.id))
      assert.deepEqual(members.map((tab) => [tab.title, tab.fanOutLabel]), [[`${profile.name} 1/2`, 'fan-out · exact'], [`${profile.name} 2/2`, 'fan-out · exact']])
      assert.deepEqual(members.map(tab => tab.sessionCwd), folders, 'both members reported their own folders')
    })
  } finally {
    if (previousWait === undefined) delete process.env.DESKTOP_FAN_OUT_WAIT_MS
    else process.env.DESKTOP_FAN_OUT_WAIT_MS = previousWait
  }
})

async function worktreeRepository(directory: string, git: string) {
  const globalConfig = join(directory, 'gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
  const plain = (cwd: string, ...args: string[]): string => execFileSync(git, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const repo = join(directory, 'project')
  await mkdir(repo, { recursive: true })
  if (!(await access(join(repo, '.git')).then(() => true, () => false))) {
    plain(repo, 'init', '-q')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    plain(repo, 'add', '.')
    plain(repo, 'commit', '-q', '-m', 'init')
  }
  return { repo, plain }
}

/**
 * A worktree session as the desktop starts one, with real git: the project folder holds a repository, the CLI is told
 * `--worktree=<name>`, and the worktree it would make is made here, at `<repo>.worktrees\<name>`, before the session
 * reports running there.
 */
async function startWorktreeSession(harness: Harness, directory: string, git: string): Promise<{ tabId: string; repo: string; worktree: string; name: string }> {
  const { repo, plain } = await worktreeRepository(directory, git)
  const before = harness.spawns.length
  const opened = await harness.request('desktop:create-tab', 'new', (await harness.request('desktop:get-state')).activeProfileId, 'Fix it', { worktree: true }) as DesktopState
  const tabId = opened.activeTabId!
  const name = harness.spawns[before]!.args.find((arg) => arg.startsWith('--worktree='))!.slice('--worktree='.length)
  const worktree = join(`${repo}.worktrees`, name)
  plain(repo, 'worktree', 'add', '-q', '-b', name, worktree, 'HEAD')
  const sessionId = randomSessionId()
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'),
    JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } }) + '\n')
  await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === tabId)?.worktree?.name, (value) => value === name, 'the tab shows its worktree')
  return { tabId, repo, worktree, name }
}

function randomSessionId(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

test('a worktree a dormant tab resumes in is kept even while its saved folder is still being read', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const savedId = randomSessionId()
    profile.tabs = [{ title: 'Saved there', lastSessionId: savedId }, { title: 'Shown', lastSessionId: null }]
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    let releaseReads!: () => void
    harness.blockDormantFolderReads(new Promise<void>((resolve) => { releaseReads = resolve }))
    await harness.restore()
    const shared = await startWorktreeSession(harness, directory, git.path)
    // The saved session started in that worktree; the dormant tab has not read so yet.
    await mkdir(join(directory, 'session-state', savedId), { recursive: true })
    await writeFile(join(directory, 'session-state', savedId, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId: savedId, startTime: new Date().toISOString(), context: { cwd: shared.worktree } } }) + '\n')
    const asked = harness.answerMessageBoxes(0)
    await harness.request('desktop:close-tab', shared.tabId)
    // Without waiting for the read, the cleanup would finish here and remove the worktree.
    await Promise.race([harness.worktreeCleanups(), new Promise((resolve) => setTimeout(resolve, 1_000))])
    releaseReads()
    await harness.worktreeCleanups()
    assert.equal(asked.length, 0)
    assert.equal(await access(shared.worktree).then(() => true, () => false), true, 'the dormant tab resumes there')
    const dormant = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Saved there')!
    assert.equal(dormant.status, 'dormant')
    assert.equal(dormant.worktree?.name, shared.name)
  })
})

test('closing a worktree session reports failed cleanup without promising the folder was kept', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    await harness.createMain()
    const notices = harness.captureWorkflowNotifications()
    const first = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(first.worktree, 'notes.txt'), 'unsaved')
    harness.answerMessageBoxes(0, () => { throw new Error('prompt failed') })
    await harness.request('desktop:close-tab', first.tabId)
    await harness.worktreeCleanups()
    const warning = notices.find(n => n.title === 'Worktree cleanup failed')
    assert.match(warning?.body ?? '', /prompt failed/)
    assert.doesNotMatch(warning!.body, /was kept/)
    assert.ok(existsSync(first.worktree))

    const second = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(second.worktree, 'notes.txt'), 'unsaved')
    harness.answerMessageBoxes(0)
    // Lock after the final inspection so Git refuses to unregister the now-missing worktree.
    harness.beforeTrash(() => { execFileSync(git.path, ['worktree', 'lock', second.worktree], { cwd: second.repo }) })
    await harness.request('desktop:close-tab', second.tabId)
    await harness.worktreeCleanups()
    const latest = notices.filter(n => n.title === 'Worktree cleanup failed').at(-1)
    const { plain } = await worktreeRepository(directory, git.path)
    assert.match(latest?.body ?? '', supportsNulWorktreeList(plain, second.repo) ? /^Git still lists the worktree\./ : /^Git registration is unknown\./)
    assert.match(latest!.body, /The path is missing\..*Branch cleanup was skipped\..*Could not remove worktree/)
    assert.doesNotMatch(latest!.body, /was kept/)
    assert.equal(existsSync(second.worktree), false)
  })
})

test('closing a worktree session removes its worktree and branch when nothing is lost, and asks before discarding changes', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    await harness.createMain()
    const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
    const { execFileSync } = await import('node:child_process')
    const branches = (repo: string): string[] => execFileSync(git.path, ['branch', '--format=%(refname:short)'], { cwd: repo, encoding: 'utf8' }).split('\n').filter(Boolean)

    // Clean: removed without a prompt, branch and all.
    const asked = harness.answerMessageBoxes(1)
    const clean = await startWorktreeSession(harness, directory, git.path)
    await harness.request('desktop:close-tab', clean.tabId)
    await harness.worktreeCleanups()
    assert.equal(asked.length, 0, 'nothing to lose, nothing asked')
    assert.equal(await exists(clean.worktree), false)
    assert.ok(!branches(clean.repo).includes(clean.name))

    // Changes: asked; keeping leaves everything as it was.
    const dirty = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(dirty.worktree, 'notes.txt'), 'unsaved\n')
    await harness.request('desktop:close-tab', dirty.tabId)
    await harness.worktreeCleanups()
    assert.equal(asked.length, 1)
    assert.match(asked[0]!.detail, /1 uncommitted change/)
    assert.equal(await exists(join(dirty.worktree, 'notes.txt')), true)
    assert.ok(branches(dirty.repo).includes(dirty.name))

    // Changes, confirmed: the folder goes to the Recycle Bin and git forgets it.
    const confirmed = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(confirmed.worktree, 'notes.txt'), 'unsaved\n')
    // Git names the folder by its real path (macOS: /private/var for /var).
    const confirmedReal = realpathSync.native(confirmed.worktree).toLowerCase()
    let accepted = harness.answerMessageBoxes(0)
    await harness.request('desktop:close-tab', confirmed.tabId)
    await harness.worktreeCleanups()
    assert.equal(accepted.length, 1)
    assert.ok(harness.shellCalls.some((call) => call.action === 'trash' && call.target.toLowerCase() === confirmedReal))
    assert.equal(await exists(confirmed.worktree), false)
    assert.ok(!execFileSync(git.path, ['worktree', 'list', '--porcelain'], { cwd: confirmed.repo, encoding: 'utf8' }).includes(confirmed.name))

    // Locked while the confirmation was open: kept, folder, registration and branch.
    const lockedLate = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(lockedLate.worktree, 'notes.txt'), 'unsaved\n')
    const trashesBefore = harness.shellCalls.filter((call) => call.action === 'trash').length
    const lockedAsked = harness.answerMessageBoxes(0, () => {
      execFileSync(git.path, ['worktree', 'lock', lockedLate.worktree], { cwd: lockedLate.repo })
    })
    await harness.request('desktop:close-tab', lockedLate.tabId)
    await harness.worktreeCleanups()
    assert.equal(lockedAsked.length, 1)
    assert.equal(harness.shellCalls.filter((call) => call.action === 'trash').length, trashesBefore, 'a locked worktree is never trashed')
    assert.equal(await exists(join(lockedLate.worktree, 'notes.txt')), true)
    assert.ok(branches(lockedLate.repo).includes(lockedLate.name))
    accepted = harness.answerMessageBoxes(0)

    // Another open tab runs there: kept, without asking.
    const shared = await startWorktreeSession(harness, directory, git.path)
    const other = (await harness.request('desktop:create-tab', 'new', profile.id, 'Also there')) as DesktopState
    const otherId = harness.spawns.at(-1)!.args.find((arg) => arg.startsWith('--session-id='))!.slice('--session-id='.length)
    await mkdir(join(directory, 'session-state', otherId), { recursive: true })
    await writeFile(join(directory, 'session-state', otherId, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId: otherId, startTime: new Date().toISOString(), context: { cwd: shared.worktree } } }) + '\n')
    await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === other.activeTabId)?.sessionCwd, Boolean, 'the other tab reports its folder')
    const before = accepted.length
    await harness.request('desktop:close-tab', shared.tabId)
    await harness.worktreeCleanups()
    assert.equal(accepted.length, before)
    assert.equal(await exists(shared.worktree), true, 'still in use by another tab')

    // Keep: never touched.
    await harness.requestSettings('desktop-settings:update-preferences', { worktreeCleanup: 'keep' })
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { worktreeCleanup: 'always' }), /Invalid desktop preferences/)
    const kept = await startWorktreeSession(harness, directory, git.path)
    await harness.request('desktop:close-tab', kept.tabId)
    await harness.worktreeCleanups()
    assert.equal(await exists(kept.worktree), true)
  })
})

test('a workspace with a session open or still starting cannot be removed, and one without can', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const thirdPath = join(directory, 'third'); await mkdir(thirdPath)
  const second = createWorkspaceProfile(secondPath), third = createWorkspaceProfile(thirdPath)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second, third], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
  await harness.createMain()

  // Its tab is registered only after the launch is planned: removal must not slip in before.
  let release!: () => void
  harness.blockSpawnPlanWhen((candidate) => candidate.id === second.id, new Promise<void>((resolve) => { release = resolve }))
  const starting = harness.request('desktop:create-tab', null, second.id)
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(async () => harness.request('desktop:remove-profile', second.id), /A session is starting in second/)
  release()
  const started = await starting
  const tab = started.tabs.find((candidate) => candidate.workspaceProfileId === second.id)!
  assert.ok(started.profiles.some((profile) => profile.id === second.id))
  await assert.rejects(async () => harness.request('desktop:remove-profile', second.id), /Close the session open in second/)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:remove-workspace-profile', second.id), /Close the session open in second/)

  await harness.request('desktop:close-tab', tab.id)
  const removed = await harness.request('desktop:remove-profile', second.id)
  assert.deepEqual(removed.profiles.map((profile) => profile.id), [first.id, third.id])
  const viaSettings = await harness.requestSettings('desktop-settings:remove-workspace-profile', third.id) as { profiles: WorkspaceProfile[] }
  assert.deepEqual(viaSettings.profiles.map((profile) => profile.id), [first.id])
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.deepEqual(saved.profiles.map((profile: WorkspaceProfile) => profile.id), [first.id])
  assert.equal(harness.spawns.length, 2)
}))

test('a History session whose workspace is removed while its worktree is looked up opens no orphan tab', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { execFileSync } = await import('node:child_process')
    // Outside the first project, so History finds this one only through its linked worktree.
    const repo = `${directory}-repo`, worktree = `${directory}-repo.worktrees`
    t.after(() => Promise.all([rm(repo, { recursive: true, force: true }), rm(worktree, { recursive: true, force: true })]))
    const globalConfig = join(directory, 'gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
    const run = (cwd: string, ...args: string[]): void => { execFileSync(git.path, args, { cwd, env, stdio: 'ignore' }) }
    await mkdir(repo)
    run(repo, 'init', '-q')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-q', '-m', 'init')
    run(repo, 'worktree', 'add', '-q', '-b', 'side', worktree, 'HEAD')
    const first = createWorkspaceProfile(directory), second = createWorkspaceProfile(repo)
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
    await harness.createMain()
    const sessionId = randomSessionId()
    await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
    await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${worktree}\nname: Side work\nuser_named: true\nbranch: side\n`)
    await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), [
      { type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } },
      { type: 'user.message', data: { content: 'tidy the side branch' } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n')

    let release!: () => void, looking!: () => void
    const lookedUp = new Promise<void>((resolve) => { looking = resolve })
    harness.blockWorktreeLookups(new Promise<void>((resolve) => { release = resolve }), () => looking())
    const opening = harness.request('desktop:open-session-history', sessionId)
    const refused = assert.rejects(opening, /The workspace .* was removed while the session was opening/)
    // Settles early only if the open never reached the lookup, which the assertion then reports.
    await Promise.race([lookedUp, opening.catch(() => {})])
    // Nothing of the session is registered yet, so the removal itself is allowed.
    await harness.request('desktop:remove-profile', second.id)
    release()
    await refused
    const state = await harness.request('desktop:get-state')
    assert.ok(state.profiles.every((profile) => profile.id !== second.id))
    assert.ok(state.tabs.every((tab) => tab.workspaceProfileId !== second.id && tab.lastSessionId !== sessionId))
  })
})


test('automatic paste uses production draft gates and rechecks authorization before Enter without losing held person input',async()=>fixture(async(h,directory)=>{
  configure(h,directory)
  const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:write-tab',tab,'draft')
  assert.equal(h.automaticPaste(tab,()=>true).result,'busy')
  assert.deepEqual(spawn.written,['draft'])
  await h.request('desktop:write-tab',tab,'\x03')
  await pause(2_100)
  let authorized=true
  assert.equal(h.automaticPaste(tab,()=>authorized).result,'sent')
  await h.request('desktop:write-tab',tab,'next person draft')
  authorized=false
  await pause(350)
  assert.deepEqual(spawn.written.slice(-3),['\x1b[200~bounded automatic continuation\x1b[201~','\x03','next person draft'])
  assert.ok(!spawn.written.includes('\r'),'revocation prevents submission')
}))

for(const cli of ['copilot','codex','antigravity'] as const)test('issue delivery launches an isolated '+cli+' tab with a fixed skill prompt',async t=>fixture(async(h,directory)=>{
  const git=await findGitForTests();if(!git){t.skip('Git unavailable');return}
  const {repo,plain}=await worktreeRepository(directory,git.path)
  plain(repo,'remote','add','origin','https://github.com/owner/repo.git')
  const head=plain(repo,'rev-parse','HEAD').trim()
  const {capabilities}=configure(h,directory),profile=createWorkspaceProfile(repo,'default')
  h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
  h.mockSwitchClis();h.mockOtherCliSideChat();h.mockMeetingArgs(['--mcp-config','fixture'])
  let body='original',assigned=true,otherHidden=false
  h.setGithubApi(async path=>{
    if(path==='user')return {id:8,login:'viewer'}
    if(path==='users/assigner')return {id:7,login:'assigner'}
    if(path==='repos/owner/repo')return {default_branch:'main'}
    if(path.endsWith('/commits/main'))return {sha:head}
    const issue=()=>{
      const previous=body;body='edited-untrusted-text'
      return {number:1,repository_url:'https://api.github.com/repos/owner/repo',updated_at:new Date().toISOString(),state:'open',title:'untrusted-title',body:previous,assignees:[{id:8}]}
    }
    if(path.includes('issues?'))return [assigned?[issue(),...(otherHidden?[{...issue(),number:2}]:[])]:[]]
    if(path.includes('/issues/2/'))throw new Error('GitHub hides the other issue')
    if(path.endsWith('/issues/1'))return issue()
    if(path.includes('/events?'))return [[{id:1,event:'assigned',actor:{id:7},assignee:{id:8},created_at:new Date().toISOString()}]]
    throw new Error('Unexpected GitHub read')
  })
  if(cli==='codex'){
    h.mockMeetingArgs([])
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/Codex MCP/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    h.mockMeetingArgs(['-c','fixture'])
  }
  if(cli==='antigravity'){
    const config=join(directory,'config','mcp_config.json')
    await mkdir(join(directory,'config'),{recursive:true})
    const serverUrl='http://127.0.0.1:10000/mcp'
    const disabled=JSON.stringify({mcpServers:{'copilot-meeting':{serverUrl, disabled:true}}})
    await writeFile(config,disabled)
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/Antigravity MCP/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    assert.equal(await readFile(config,'utf8'),disabled)
    await writeFile(config,JSON.stringify({mcpServers:{'copilot-meeting':{serverUrl}}}))
  }
  await assert.rejects(h.launchIssue(profile.id,cli,'0'.repeat(40)),{name:'Error',message:/clean, current/})
  assert.equal(h.spawns.length,0)
  if(cli==='copilot'){
    plain(repo,'config','core.hooksPath','.husky/_')
    await h.trustIssueRepo(repo)
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/separate approval/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    assert.equal(h.spawns.length,0)
    plain(repo,'config','--unset','core.hooksPath')
  }
  body='original'
  let result:{deliveryBranch:string}
  if(cli==='copilot'){
    h.configureMaintenance()
    const controller=await h.issueController()
    try{
      assigned=false
      await controller.configure(profile.id,'owner/repo','assigned-issue',['assigner'],undefined,{cli,model:'model',reasoningEffort:'high',requireMergeApproval:false})
      const rule=controller.rules()[0]!
      await controller.setMode(rule.id,'automatic',rule.revision)
      assigned=true
      let finish!:()=>void
      h.holdMaintenance(new Promise<void>(resolve=>{finish=resolve}))
      const updating=h.maintain('update')
      try{
        await controller.tick()
        assert.equal(controller.previews()[0]?.state,'preview')
        assert.match(controller.previews()[0]?.refusal??'',/being installed or updated/)
        assert.equal(controller.rules()[0]?.launches,0)
        assert.equal(controller.rules()[0]?.dayLaunches,0)
        assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
        assert.equal(h.spawns.length,0)
      }finally{finish();await updating}
      const preview=controller.previews()[0]!.id
      const retryRefused=async(reason:RegExp)=>{
        await controller.startPreview(preview)
        assert.equal(controller.previews()[0]?.state,'preview')
        assert.match(controller.previews()[0]?.refusal??'',reason)
        assert.equal(controller.rules()[0]?.launches,0)
        assert.equal(controller.rules()[0]?.dayLaunches,0)
        assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
        assert.equal(h.spawns.length,0)
      }
      const config={...DEFAULT_DESKTOP_CONFIG,activeProfileId:profile.id}
      h.configure({...config,profiles:[{...profile,reviewerOverride:true,reviewerEntries:[]}]},capabilities)
      await retryRefused(/no reviewers/)
      h.configure({...config,profiles:[profile]},capabilities)
      plain(repo,'config','remote.origin.pushurl','https://github.com/owner/repo.git')
      plain(repo,'config','--add','remote.origin.url','https://github.com/owner/other.git')
      await retryRefused(/one fetch and one push/)
      plain(repo,'config','--unset','remote.origin.url','other')
      // From the reservation to the session, only the issue that starts may matter.
      otherHidden=true
      await controller.startPreview(preview)
      otherHidden=false
      assert.equal(controller.previews()[0]?.state,'started')
      assert.equal(controller.rules()[0]?.launches,1)
      result={deliveryBranch:controller.previews()[0]!.deliveryBranch!}
    }finally{controller.close()}
    // Simulate the v1 state after moving the rule, leaving the original delivery tab open.
    const {DatabaseSync}=await import('node:sqlite')
    const db=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
    try{
      db.exec(`UPDATE rules SET value=json_remove(json_set(value,'$.projectId','moved','$.revision','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),'$.dailyLimit');
        PRAGMA user_version=1; DROP TABLE observations; DROP TABLE project_limits;`)
    }finally{db.close()}
    const lock=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
    try{
      lock.exec('BEGIN IMMEDIATE')
      await assert.rejects(h.issueController(),/locked/)
    }finally{lock.close()}
    const migrated=await h.issueController()
    try{
      assert.equal(migrated.rules()[0]?.projectId,'moved')
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated,true),{active:1,canStart:false,stopped:0,canRestart:true},'restart after a failed upgrade')
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true})
      const history=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
      try{
        history.exec('CREATE TEMP TABLE old AS SELECT * FROM previews; DELETE FROM previews')
        assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true},'pruned receipt')
        history.exec('INSERT INTO previews SELECT * FROM old')
      }finally{history.close()}
      await migrated.remove(migrated.rules()[0]!.id)
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true},'deleted rule')
    }finally{migrated.close()}
  }else{
    result=await h.launchIssue(profile.id,cli,head)
    const empty=await h.issueController()
    try{
      assert.deepEqual(h.checkDeliverySlots(profile.id,empty,true),{active:1,canStart:false,stopped:0,canRestart:true},'legacy delivery without history')
    }finally{empty.close()}
  }
  assert.equal(h.spawns.length,1)
  const spawned=h.spawns[0]!
  assert.notEqual(spawned.cwd,repo)
  assert.deepEqual(h.checkDeliverySlots(profile.id),{active:1,canStart:false,sameTab:true,otherTab:false,stopped:0,restored:1})
  assert.equal(plain(spawned.cwd,'branch','--show-current').trim(),result.deliveryBranch)
  assert.equal(plain(spawned.cwd,'rev-parse','HEAD').trim(),head)
  assert.match(spawned.args.at(-1)!,/^(--(?:prompt-)?interactive=\/|\$)deliver-pr Fix https:\/\/github.com\/owner\/repo\/issues\/1 /)
  assert.match(spawned.args.at(-1)!,cli==='copilot'?/deliver through merge/:/Stop before merging/)
  assert.doesNotMatch(spawned.args.join(' '),/untrusted-title|edited-untrusted-text|--dangerously|--allow-all/)
  if(cli!=='antigravity')assert.match(spawned.args.join(' '),/high/)
  if(cli==='codex'){
    h.mockMeetingArgs(['-c','fixture'],[])
    await assert.rejects(h.launchIssue(profile.id,cli,head),error=>error instanceof Error&&error.constructor.name!=='AutomationLaunchRefused'&&/meeting tools/.test(error.message))
    assert.equal(h.spawns.length,1)
  }
}))

/** GitHub for a rule on new pull requests: `open` adds one that opened just now. */
function pullRequestGithub(h: Harness, head: () => string) {
  const pulls: { id: number; number: number; state: string; title: string; draft: boolean; created_at: string; user: { id: number }; head: { repo: { id: number } } }[] = []
  let read = (): void => {}
  h.setGithubApi(async path => {
    if (path === 'user') return { id: 8, login: 'viewer' }
    if (path === 'users/author') return { id: 7, login: 'author' }
    if (path === 'repos/owner/repo') return { default_branch: 'main' }
    if (path === 'repos/owner/repo/commits/main') return { sha: head() }
    if (path === 'repos/owner/repo/pulls?state=open&per_page=100') { read(); return [structuredClone(pulls)] }
    throw new Error('Unexpected GitHub read ' + path)
  })
  return { pulls, onRead(work: () => void) { read = work }, open(...numbers: number[]) {
    for (const number of numbers) pulls.push({ id: number, number, state: 'open', title: 'untrusted-title', draft: false,
      created_at: new Date(Date.now() + 5_000).toISOString(), user: { id: 7 }, head: { repo: { id: 99 } } })
  } }
}
async function automaticReviews(rules: import('./workflow-automations.js').WorkflowAutomations, projectId: string, cli: 'copilot' | 'codex', slots = 1) {
  await rules.configure(projectId, 'owner/repo', 'opened-pr', ['author'], undefined, undefined, { cli, model: 'model', reasoningEffort: 'high' })
  const rule = rules.rules()[0]!
  if (slots !== 1) rules.setLimits(rule.id, rule.revision, '', 3, slots, true)
  await rules.setMode(rule.id, 'automatic', rule.revision, rules.projectLimits(projectId).version, true)
}
const REVIEW_PROMPT = /^(--interactive=\/|\$)review-pr https:\/\/github\.com\/owner\/repo\/pull\/(\d+) once, at its current head/

for (const cli of ['copilot', 'codex'] as const) test(`a new pull request starts one ${cli} review in its own worktree of the default branch`, async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  // The project is on a contributor's branch, with uncommitted work.
  plain(repo, 'switch', '-q', '-c', 'fork-code')
  await writeFile(join(repo, 'a.txt'), 'fork\n')
  plain(repo, 'commit', '-qam', 'fork')
  await writeFile(join(repo, 'a.txt'), 'uncommitted\n')
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'full-access')
  profile.otherCli = { codex: { approval: 'allow-all' } }
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, cli, 2)
  const worktrees = () => plain(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length

  // Refused before anything exists: refunded, and it waits for the person.
  plain(repo, 'config', 'remote.origin.pushurl', 'https://github.com/other/repo.git')
  github.open(1)
  await rules.tick(); await rules.tick()
  assert.deepEqual([rules.previews()[0]!.state, rules.previews()[0]!.needsPerson, rules.rules()[0]!.launches], ['preview', 'start', 0])
  assert.match(rules.previews()[0]!.refusal!, /one fetch URL and one push URL/)
  assert.equal(worktrees(), 1)
  assert.equal(h.spawns.length, 0)
  plain(repo, 'config', '--unset', 'remote.origin.pushurl')
  h.setReviewSkillBundled(false)
  await rules.startPreview(rules.previews()[0]!.id)
  assert.match(rules.previews()[0]!.refusal!, /needs its own review-pr skill/)
  assert.deepEqual([rules.previews()[0]!.state, rules.rules()[0]!.launches, worktrees(), h.spawns.length], ['preview', 0, 1, 0])
  h.setReviewSkillBundled(true)
  await rules.startPreview(rules.previews()[0]!.id)

  const [preview] = rules.previews()
  assert.equal(preview!.state, 'started', preview!.refusal ?? '')
  assert.equal(h.spawns.length, 1)
  const spawn = h.spawns[0]!
  assert.equal(spawn.args.at(-1)!.match(REVIEW_PROMPT)?.[2], '1')
  assert.doesNotMatch(spawn.args.join(' '), /untrusted-title|--allow-all|--dangerously|--yolo/)
  assert.match(spawn.args.join(' '), /model/)
  assert.equal(plain(spawn.cwd, 'branch', '--show-current').trim(), preview!.worktreeName)
  assert.equal(plain(spawn.cwd, 'rev-parse', 'HEAD').trim(), main, 'never the code the project is on')
  const state = await h.request('desktop:get-state'), tab = state.tabs.find(item => item.title === 'Review PR #1')!
  assert.ok(!tab.issueDelivery)

  // The slot is held until the review was seen working and then idle.
  assert.equal(h.reviewSlots(profile.id), 1)
  h.sessionActivity(tab.id, 'idle')
  assert.equal(h.reviewSlots(profile.id), 1, 'idle before it worked is not a finished review')
  h.sessionActivity(tab.id, 'working'); h.sessionActivity(tab.id, null)
  assert.equal(h.reviewSlots(profile.id), 1, 'waiting for an approval still holds it')
  h.sessionActivity(tab.id, 'idle')
  assert.equal(h.reviewSlots(profile.id), 0)
  h.sessionActivity(tab.id, 'working')
  assert.equal(h.reviewSlots(profile.id), 0, 'what the person asks in that tab later is their own')
  // A restart is an ordinary session: no prompt, no slot.
  await h.request('desktop:restart-tab', tab.id)
  assert.equal(h.spawns.length, 2)
  assert.doesNotMatch(h.spawns[1]!.args.join(' '), /review-pr/)
  assert.equal(h.reviewSlots(profile.id), 0)
}))

test('a pause while the review worktree is being checked starts nothing, keeps its name and is not tried again', async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, 'copilot')
  github.open(1)
  let paused = false
  h.blockWorktreeLookups(Promise.resolve(), () => { if (!paused) { paused = true; void rules.setPaused(true, profile.id) } })
  await rules.tick()
  assert.equal(paused, true)
  assert.equal(h.spawns.length, 0)
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.ok(plain(repo, 'branch', '--list', preview!.worktreeName!).includes(preview!.worktreeName!), 'the panel names what was left behind')
  assert.equal(h.reviewSlots(profile.id), 0)
}))

for (const cli of ['copilot', 'codex'] as const) test(`a review guide edited after its first check stops the ${cli} review before the CLI starts`, async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, cli)
  github.open(1)
  let edited = false
  h.blockWorktreeLookups(Promise.resolve(), () => { edited = true; h.setReviewSkillBundled(false) })
  await rules.tick()
  assert.equal(edited, true)
  assert.equal(h.spawns.length, 0)
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.ok(plain(repo, 'branch', '--list', preview!.worktreeName!).includes(preview!.worktreeName!), 'the panel names what was left behind')
  assert.equal(h.reviewSlots(profile.id), 0)
  h.setReviewSkillBundled(true)
  await rules.tick()
  assert.equal(h.spawns.length, 0, 'it is not tried again by itself')
}))

/** A WSL project whose Linux answers for the review's steps; `answers` replaces one. */
async function linuxReviews(h: Harness, directory: string, preset: 'default' | 'full-access' = 'default') {
  const { profile: active, capabilities } = configure(h, directory)
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, preset, 'continue')
  project.name = 'repo'
  project.otherCli = { codex: { approval: 'allow-all' } }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [active, project], activeProfileId: active.id }, capabilities)
  const start = 'b'.repeat(40), tip = 'c'.repeat(40)
  const guide = bundledGuideHash(await readWslSkillBundle(resolve('resources', 'pr-workflows'), false), 'review-pr')
  const asked: { op: string; root?: string; request: Record<string, unknown> }[] = []
  const answers: Record<string, (request: Record<string, unknown>) => unknown> = {}
  const nameOf = (path: unknown) => String(path).split('/').at(-1)!
  const usual: typeof answers = {
    'rule-preflight': () => ({ repository: 'owner/repo', start }),
    worktree: ({ name }) => ({ path: '/home/u/repo.worktrees/' + name }),
    worktrees: ({ path }) => path === undefined ? [] : [{ path, name: nameOf(path), branch: nameOf(path) }],
    'rule-worktree': ({ root }) => ({ repository: 'owner/repo', head: start, branch: nameOf(root), guide }),
    launch: ({ session }) => {
      const { cli } = session as { cli: string }
      return { program: '/usr/bin/' + cli, args: ['--linux'], version: '1.0.105', warning: null, sessionId: null,
        workflows: { tools: '/home/u/.copilot-desktop-workflows/' + 'd'.repeat(64), installed: ['review-pr'] } }
    },
  }
  h.stubWsl((id, request, root) => {
    assert.equal(id, project.id)
    asked.push({ op: request.op, ...(root ? { root } : {}), request: request as unknown as Record<string, unknown> })
    const answer = answers[request.op] ?? usual[request.op]
    if (!answer) throw new Error('No Linux here')
    return answer({ ...request, root })
  }, path => path)
  h.startableWsl()
  const github = pullRequestGithub(h, () => tip), rules = await h.reviewRules()
  return { active, project, asked, answers, github, rules, start, tip, guide }
}

for (const cli of ['copilot', 'codex'] as const) test(`a new pull request starts one ${cli} review in a WSL project, in the background`, async () => fixture(async (h, directory) => {
  const { active, project, asked, github, rules, start, tip } = await linuxReviews(h, directory, 'full-access')
  await automaticReviews(rules, project.id, cli)
  assert.equal(asked.length, 0, 'saving and enabling a rule start no distribution')
  github.open(1)
  await rules.tick()
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'started', preview!.refusal ?? '')
  const folder = '/home/u/repo.worktrees/' + preview!.worktreeName
  const steps = asked.map(item => item.op)
  assert.equal(steps[0], 'rule-preflight', 'everything is checked before a worktree exists')
  assert.deepEqual(asked.filter(item => item.op === 'worktree').map(item => [item.request.name, item.request.start]), [[preview!.worktreeName, start]])
  assert.deepEqual([asked[0]!.request.head, asked[0]!.request.branch], [tip, 'main'])
  assert.equal(steps.at(-1), 'rule-worktree', 'the folder is looked at last')
  assert.equal(asked.at(-1)!.root, folder)
  assert.equal(asked.at(-1)!.request.cli, cli)
  for (const item of asked.filter(item => ['rule-preflight', 'launch'].includes(item.op))) {
    const session = item.request.session as import('./wsl-protocol.js').WslSession
    if (cli === 'codex') assert.deepEqual([session.config?.approval, session.config?.model], ['on-request', 'model'])
    else assert.deepEqual([session.preset, session.launch.model, session.launch.reasoningEffort], ['default', 'model', 'high'])
    assert.equal(session.launch.worktree, false)
  }
  assert.equal(h.spawns.length, 1)
  assert.equal(h.spawns[0]!.args.at(-1)!.match(REVIEW_PROMPT)?.[2], '1')
  assert.ok(h.spawns[0]!.args.includes('--linux'))

  const state = await h.request('desktop:get-state'), tab = state.tabs.find(item => item.title === 'Review PR #1')!
  assert.equal(state.activeProfileId, active.id, 'the person stays where they are')
  assert.notEqual(state.activeTabId, tab.id)
  assert.equal(tab.wslWorktree?.path, folder)
  assert.equal(h.reviewSlots(project.id), 1)
  await h.request('desktop:restart-tab', tab.id)
  assert.equal(h.spawns.length, 2)
  assert.doesNotMatch(h.spawns[1]!.args.join(' '), /review-pr/)
  assert.equal(h.reviewSlots(project.id), 0)
}))

test('a WSL review waits for a free slot without asking Linux, and the next one starts when a review is done', async () => fixture(async (h, directory) => {
  const { project, asked, github, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot', 2)
  github.open(1, 2, 3)
  await rules.tick()
  assert.equal(h.spawns.length, 2)
  asked.length = 0
  await rules.tick()
  assert.deepEqual(asked, [])
  assert.deepEqual(rules.previews().map(item => item.state).sort(), ['preview', 'started', 'started'])
  const tab = (await h.request('desktop:get-state')).tabs.find(item => item.title === 'Review PR #1')!
  h.sessionActivity(tab.id, 'working'); h.sessionActivity(tab.id, 'idle')
  await rules.tick()
  assert.equal(h.spawns.length, 3)
}))

test('what Linux refuses or cannot answer is refunded and waits for Start', async () => fixture(async (h, directory) => {
  const { project, asked, answers, github, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot')
  github.open(1)
  const refusals: [() => unknown, RegExp, 'start' | 'rule'][] = [
    [() => ({ problem: 'gh-auth' }), /gh auth login/, 'start'],
    [() => ({ problem: 'settings' }), /does not accept the model/, 'rule'],
    [() => ({ problem: '/home/u/secret' }), /Install or update Git/, 'start'],
    [() => null, /Install or update Git/, 'start'],
    [() => { throw new Error('WSL disconnected') }, /did not answer/, 'start'],
    [() => ({ repository: 'other/repo', start: 'b'.repeat(40) }), /one fetch URL and one push URL/, 'start'],
  ]
  for (const [answer, message, needsPerson] of refusals) {
    answers['rule-preflight'] = answer
    asked.length = 0
    if (rules.previews().length) await rules.startPreview(rules.previews()[0]!.id)
    else await rules.tick()
    const [preview] = rules.previews()
    assert.equal(preview!.state, 'preview')
    assert.match(preview!.refusal!, message)
    assert.equal(preview!.needsPerson, needsPerson)
    assert.deepEqual(asked.map(item => item.op), ['rule-preflight'])
    await rules.tick()
    assert.equal(asked.length, 1, 'it is not retried by itself')
  }
  assert.equal(rules.rules()[0]!.launches, 0)
  assert.equal(h.spawns.length, 0)
  // A draft again while Linux was checking: it can still start later.
  answers['rule-preflight'] = () => { github.pulls[0]!.draft = true; return { repository: 'owner/repo', start: 'b'.repeat(40) } }
  await rules.startPreview(rules.previews()[0]!.id)
  assert.match(rules.previews()[0]!.refusal!, /became a draft/)
  assert.deepEqual([rules.previews()[0]!.state, rules.previews()[0]!.needsPerson], ['preview', undefined])
  // Closed while Linux was checking: it does not come back when it reopens.
  const [pull] = github.pulls
  pull!.draft = false
  answers['rule-preflight'] = () => { github.pulls.length = 0; return { repository: 'owner/repo', start: 'b'.repeat(40) } }
  await rules.startPreview(rules.previews()[0]!.id)
  assert.equal(asked.some(item => item.op === 'worktree'), false)
  assert.match(rules.previews()[0]!.refusal!, /closed while Desktop checked/)
  assert.deepEqual([rules.previews()[0]!.state, rules.rules()[0]!.launches], ['stale', 0])
  github.pulls.push(pull!)
  await assert.rejects(rules.startPreview(rules.previews()[0]!.id))
  assert.equal(h.spawns.length, 0)
}))

test('removing a project turns off its “review new PRs”, so a rule elsewhere can be Automatic', async () => fixture(async (h, directory) => {
  const queue = (id: string) => ({ [id]: { enabled: true, repository: 'owner/repo', activatedAt: 1, seen: [], waiting: [], expected: [], lastError: null } })
  const file = join(directory, 'pr-review-queue.json')
  const { active, project, rules } = await linuxReviews(h, directory)
  await writeFile(file, JSON.stringify({ ...queue(active.id), ...queue('removed-by-an-older-version') }))
  await assert.rejects(automaticReviews(rules, project.id, 'copilot'), /already on for this repository/)
  await h.request('desktop:remove-profile', active.id)
  const rule = rules.rules()[0]!
  await rules.setMode(rule.id, 'automatic', rule.revision, rules.projectLimits(project.id).version, true)
  assert.equal(rules.rules()[0]!.mode, 'automatic')
  await waitFor(async () => JSON.parse(await readFile(file, 'utf8'))[active.id].enabled as boolean, enabled => !enabled, 'the removed project’s queue was not saved as off')
}))

for (const [what, change] of Object.entries({
  'a pause after the worktree is made': { op: 'worktrees', pause: true },
  'a pause during the last look': { op: 'rule-worktree', pause: true },
  'a closure that saving another rule saw while the worktree is made': { op: 'worktrees', now: 'closed' },
  'a closure that saving another rule saw during the last look': { op: 'rule-worktree', now: 'closed' },
  'a draft that saving another rule saw while the worktree is made': { op: 'worktrees', now: 'draft' },
  'a draft that saving another rule saw during the last look': { op: 'rule-worktree', now: 'draft' },
  'a worktree on another commit': { op: 'rule-worktree', answer: { repository: 'owner/repo', head: 'e'.repeat(40), branch: '' } },
  'a skill that could not be installed for the session': { op: 'launch', answer: { program: '/usr/bin/copilot', args: [], version: '1', warning: null, sessionId: null } },
  'a Copilot review guide edited during the start': { op: 'rule-worktree', guide: 'f'.repeat(64) },
  'a Codex review guide edited during the start': { op: 'rule-worktree', guide: 'f'.repeat(64), cli: 'codex' },
  'a review guide removed during the start': { op: 'rule-worktree', guide: null },
} as Record<string, { op: string; pause?: boolean; now?: 'closed' | 'draft'; answer?: unknown; guide?: string | null; cli?: 'codex' }>)) test(`${what} starts no WSL review`, async () => fixture(async (h, directory) => {
  const { active, project, answers, github, rules, start, guide } = await linuxReviews(h, directory)
  const cli = change.cli ?? 'copilot'
  await automaticReviews(rules, project.id, cli)
  github.open(1)
  answers[change.op] = request => {
    if (change.pause) void rules.setPaused(true, project.id)
    if (change.answer) return change.answer
    const path = String(request.path ?? request.root), name = path.split('/').at(-1)!
    const usual = change.op === 'worktrees' ? [{ path, name, branch: name }] : { repository: 'owner/repo', head: start, branch: name, guide: change.guide === undefined ? guide : change.guide }
    if (!change.now) return usual
    if (change.now === 'closed') github.pulls.length = 0
    else github.pulls[0]!.draft = true
    return rules.configure(project.id, 'owner/repo', 'opened-pr', ['author'], undefined, undefined, { cli: 'copilot', model: '', reasoningEffort: '' }).then(() => usual)
  }
  await rules.tick()
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.match(preview!.worktreeName!, /^desktop-review-pr-1-/)
  assert.equal(h.spawns.length, 0)
  assert.equal(h.reviewSlots(project.id), 0)
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeProfileId, active.id)
  await rules.tick()
  assert.equal(rules.previews().length, 1)
}))

for(const unverifiedBeforeEnter of [false,true])test(`a rule investigation through a filesystem alias ${unverifiedBeforeEnter?'refuses Enter for an unverifiable recipient':'submits its verified recipient'}`,async t=>fixture(async(h,directory)=>{
  const git=await findGitForTests();if(!git){t.skip('Git unavailable');return}
  const {execFileSync}=await import('node:child_process')
  const repo=join(directory,'project');await mkdir(repo)
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(directory,'gitconfig'),GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com'}
  await writeFile(join(directory,'gitconfig'),'[init]\n defaultBranch = main\n')
  const plain=(...args:string[]):string=>execFileSync(git.path,args,{cwd:repo,env,encoding:'utf8',stdio:['ignore','pipe','ignore']})
  plain('init','-q');await writeFile(join(repo,'a.txt'),'one');plain('add','.');plain('commit','-qm','init');plain('remote','add','origin','https://github.com/owner/repo.git')
  const {capabilities}=configure(h,directory),profile=createWorkspaceProfile(repo,'default')
  h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
  await writeFile(join(repo,'a.txt'),'dirty')
  await assert.rejects(h.launchInvestigation(profile.id,plain('rev-parse','HEAD').trim(),()=>true),error=>error instanceof Error&&error.constructor.name==='AutomationLaunchRefused')
  assert.equal(h.spawns.length,0,'a checkout refusal is proven before session/worktree creation')
  await writeFile(join(repo,'a.txt'),'one')
  let authorized=true
  if(unverifiedBeforeEnter)h.deferTaskEnter()
  const launch=h.launchInvestigation(profile.id,plain('rev-parse','HEAD').trim(),()=>authorized)
  void launch.catch(()=>{})
  // Ensure a failed fixture cannot leave its production wait loop running for 90 seconds.
  try {
    await waitFor(async()=>h.spawns.length,n=>n===1,'the investigation starts one CLI')
    const spawn=h.spawns[0]!,tabId=(await h.request('desktop:get-state')).activeTabId!
    assert.ok(spawn.args.includes('--available-tools=view,glob,grep,ask_user'))
    const name=spawn.args.find(a=>a.startsWith('--worktree='))!.slice('--worktree='.length),worktree=join(`${repo}.worktrees`,name)
    plain('worktree','add','-q','-b',name,worktree,'HEAD')
    const alias=join(directory,'worktrees-alias')
    await symlink(dirname(worktree),alias,process.platform==='win32'?'junction':'dir')
    const reportedCwd=join(alias,name)
    assert.equal(await realPathNative(reportedCwd),await realPathNative(worktree))
    const sessionId=SOURCE,log=join(directory,'session-state',sessionId,'events.jsonl')
    await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId,startTime:new Date().toISOString(),context:{cwd:reportedCwd}}})+'\n')
    await writeFile(join(dirname(log),'inuse.7700.lock'),'')
    h.configureBinding(tabId,7700,[7700]);spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    let launchTimeout:NodeJS.Timeout|undefined
    const receipt=await Promise.race([launch,new Promise<never>((_resolve,reject)=>{launchTimeout=setTimeout(()=>reject(new Error('The verified alias did not receive the investigation')),15000);launchTimeout.unref()})]).finally(()=>clearTimeout(launchTimeout))
    assert.equal(receipt.sessionId,sessionId)
    const snapshot=await h.request('desktop:get-state')
    assert.notEqual(snapshot.tabs[0]?.sessionCwd,snapshot.tabs[0]?.worktree?.path,'fixture exercises distinct raw and canonical spellings')
    assert.equal(snapshot.tabs[0]?.sessionPermissionPreset,'read-only')
    assert.equal(snapshot.workflowTasks?.[0]?.id,receipt.taskId)
    assert.equal(snapshot.workflowDeliveries?.[0]?.state,'submitted')
    assert.ok(!JSON.stringify(snapshot.workflowTasks).includes('fixture-secret'))
    assert.ok(!JSON.stringify(snapshot.workflowDeliveries).includes('fixture-secret'))
    if(unverifiedBeforeEnter){
      h.makeBindingUnreadable(tabId);await h.refreshRecords(tabId);h.flushTaskEnter()
      assert.ok(!spawn.written.includes('\r'),'automatic Enter still requires a verified recipient')
      assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
    }else{await pause(350);assert.equal(spawn.written.at(-1),'\r')}
    assert.equal((await h.meetingCommand(tabId,'start',sessionId)).ok,false,'a rule turn is not person authorization')
  }finally{authorized=false;await launch.catch(()=>{})}
}))

test('meeting material is retried before Copilot receives the queued post after a file error', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE, startTime: new Date().toISOString() } }) + '\n')
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  h.configureBinding(tab, 10, [10, 11])
  await h.refreshRecords(tab)
  const spawn = h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  h.meetingWriteTime(0)
  const post = join(directory, 'meetings', 'TEST', 'round-1', 'post.md')
  await mkdir(post, { recursive: true })
  assert.equal(await h.meetingWrite('TEST', post, 'private material'), true)
  h.queueMeetingDelivery(tab, 'post', 'queued reviewer message')
  await h.pumpMeetingDelivery()
  assert.match(h.meetingBlockReason(tab)!, /meeting file.*retry/)
  assert.doesNotMatch(h.meetingBlockReason(tab)!, /post\.md|private material/)
  assert.equal(spawn.written.some(text => text.includes('queued reviewer message')), false)
  await rm(post, { recursive: true })
  h.meetingWriteTime(1000)
  await h.pumpMeetingDelivery()
  assert.equal(await readFile(post, 'utf8'), 'private material')
  await h.pumpMeetingDelivery()
  assert.equal(spawn.written.filter(text => text.includes('queued reviewer message')).length, 1)
}))

test('a successful write to another meeting file cannot clear a failed snapshot/material write',async()=>fixture(async(h,directory)=>{
  configure(h,directory)
  const folder=join(directory,'meetings','K7QF'),blocked=join(folder,'post.md')
  await mkdir(blocked,{recursive:true})
  assert.equal(await h.meetingWrite('K7QF',blocked,'material'),true)
  assert.equal(await h.meetingWrite('K7QF',join(folder,'meeting.json'),'{}'),true)
  await rm(blocked,{recursive:true})
  assert.equal(await h.meetingWrite('K7QF',blocked,'material'),false)
}))
test('a native conversation switch before delayed Enter sends neither Enter nor cancellation to its replacement',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=(id:string)=>join(directory,'session-state',id,'events.jsonl'),line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  for(const id of [SOURCE,FORK]){await mkdir(dirname(path(id)),{recursive:true});await writeFile(path(id),line('session.start',{sessionId:id,startTime:new Date().toISOString()}))}
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(path(SOURCE)),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  h.deferTaskEnter();h.queueMeetingDelivery(tab,'post','Automatic work intended for A');await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text=>text.includes('Automatic work intended for A')))
  const before=spawn.written.length
  await h.request('desktop:write-tab',tab,'held draft for A')
  await writeFile(join(dirname(path(FORK)),'inuse.7700.lock'),'')
  await appendFile(path(FORK),line('session.resume',{resumeTime:new Date().toISOString()})+line('user.message',{content:'Start a review meeting in B',interactionId:'person-in-B'}))
  const started=await h.meetingCommand(tab,'start',FORK)
  assert.equal(started.ok,true,started.message)
  assert.equal((await h.request('desktop:get-state')).tabs.find(t=>t.id===tab)?.lastSessionId,FORK)
  await h.request('desktop:write-tab',tab,'new B draft')
  h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(before),['new B draft'],'neither Ctrl+C, Enter nor A’s held keys reach B; B’s own draft is untouched')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.sessionId===SOURCE)?.state,'uncertain')
}))

for(const unverifiedBeforeEnter of [false,true])test(`long meeting code proposals ${unverifiedBeforeEnter?'wait when their recipient becomes unverifiable':'reach the verified CLI unchanged'}`,async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Restored',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true})
  await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  const code='interface Login { user: string; password: string }\nconst API_KEY = process.env.SERVICE_KEY\nconst url = `${base}?token=${token}`\n'+'// ordinary review material\n'.repeat(500)
  assert.ok(code.length>12000)
  if(unverifiedBeforeEnter)h.deferTaskEnter()
  h.queueMeetingDelivery(tab,'post',code);await h.pumpMeetingDelivery()
  assert.ok(spawn.written.includes('\x1b[200~'+code+'\x1b[201~'),'review material is neither redacted nor truncated')
  const state=await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveryError,null)
  assert.equal(state.workflowDeliveries?.[0]?.state,'submitted')
  assert.ok(!JSON.stringify(state.workflowDeliveries).includes('interface Login'),'the journal does not duplicate executable material')
  if(unverifiedBeforeEnter){
    h.makeBindingUnreadable(tab);await h.refreshRecords(tab);h.flushTaskEnter()
    assert.ok(!spawn.written.includes('\r'),'automatic meeting Enter waits for a verified recipient')
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
  }else{await pause(350);assert.equal(spawn.written.at(-1),'\r')}
}))

test('legacy handoff reconciliation reaches the renderer while the CLI stays silent',async()=>fixture(async(h,directory)=>{
  configure(h,directory);h.createTestWindow();const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  const before=h.windowFor().messages.length
  h.queueLegacyMeeting(tab);await h.pumpMeetingDelivery()
  const updates=h.windowFor().messages.slice(before).filter(m=>m.channel==='desktop:state-changed')
  assert.ok(updates.some(m=>m.payload.workflowDeliveries?.some((d:{state:string})=>d.state==='uncertain')),'recovery is visible without a PTY activity event or reload')
  assert.deepEqual(spawn.written,[],'legacy prompts wait for a person')
}))
test('a rejected meeting intake leaves other destinations and person recovery controls available',async()=>fixture(async(h,directory)=>{
  configure(h,directory);h.createTestWindow()
  const first=(await h.createMain()).activeTabId!,second=(await h.createMain()).activeTabId!,spawn=h.spawns[1]!
  h.queueRejectedMeeting(first);await h.pumpMeetingDelivery()
  assert.match((await h.request('desktop:get-state')).workflowDeliveryError!,/1 meeting handoff/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  h.queueMeetingDelivery(second,'post','Valid other destination');await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text=>text.includes('Valid other destination')))
  h.interruptOwnedTurn(first,true)
  const item=(await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.source==='github/interrupt')
  assert.equal(item?.state,'uncertain')
  await h.request('desktop:delivery-action',item!.id,'discard')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.id===item!.id)?.state,'cancelled')
}))

for(const foreign of [false,true])test(`automatic interruption ${foreign?'does not type into a newly bound conversation':'stops the verified original recipient'}`,async()=>fixture(async(h,directory)=>{
  configure(h,directory);const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  h.interruptOwnedTurn(tab,foreign)
  assert.deepEqual(spawn.written,foreign?[]:['\x03'])
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
}))

test('desktop input keeps delayed cancellation with its original native conversation',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=(id:string)=>join(directory,'session-state',id,'events.jsonl'),line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  for(const id of [SOURCE,FORK]){await mkdir(dirname(path(id)),{recursive:true});await writeFile(path(id),line('session.start',{sessionId:id,startTime:new Date().toISOString()}))}
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(path(SOURCE)),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  let authorized=true
  h.deferTaskEnter();assert.equal(h.automaticPaste(tab,()=>authorized).result,'sent')
  const before=spawn.written.length
  await h.request('desktop:write-tab',tab,'held draft for A')
  await writeFile(join(dirname(path(FORK)),'inuse.7700.lock'),'')
  await appendFile(path(FORK),line('session.resume',{resumeTime:new Date().toISOString()})+line('user.message',{content:'Start a review meeting in B',interactionId:'person-in-B'}))
  const started=await h.meetingCommand(tab,'start',FORK)
  assert.equal(started.ok,true,started.message)
  assert.equal((await h.request('desktop:get-state')).tabs.find(t=>t.id===tab)?.lastSessionId,FORK)
  authorized=false;await h.request('desktop:write-tab',tab,'new B draft');h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(before),['new B draft'],'old Enter, Ctrl+C and held keys never reach B')
}))

test('follow-up readiness checks actual drafts and unresolved receipts before source refresh',async()=>fixture(async(h,directory)=>{
  configure(h,directory);const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  assert.equal(h.followupReadyFor(tab),true)
  await h.request('desktop:write-tab',tab,'draft');assert.equal(h.followupReadyFor(tab),false)
  await h.request('desktop:write-tab',tab,'\x03');await pause(2100);assert.equal(h.followupReadyFor(tab),true)
  h.corruptHandoff(tab,false);assert.equal(h.followupReadyFor(tab),false)
}))

test('unverifiable binding without an identity change preserves manual task submission and held keys',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);h.makeBindingUnreadable(tab);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  h.deferTaskEnter();assert.equal(h.composedPaste(tab).result,'sent');await h.request('desktop:write-tab',tab,'typed during the hold');h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(-2),['\r','typed during the hold'])
  assert.equal((await h.request('desktop:get-state')).workflowError,null)
}))
for(const kind of ['post','add-dir'] as const)test(`a journal decode failure blocks automatic meeting ${kind} without blocking manual input`,async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  h.corruptHandoff(tab);h.queueMeetingDelivery(tab,kind);await h.pumpMeetingDelivery();await pause(350)
  assert.deepEqual(spawn.written,[],'an empty fallback is not proof of an empty journal')
  assert.match((await h.request('desktop:get-state')).workflowDeliveryError!,/unavailable/)
  await h.request('desktop:write-tab',tab,'manual input');assert.equal(spawn.written.at(-1),'manual input')
}))

test('task reports require the owned current assignment and cannot complete tasks', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId: SOURCE, startTime: new Date().toISOString(), context: { cwd: directory } }))
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  harness.enableTasks(tabId, '2.0.0-beta.3')
  harness.configureBinding(tabId, 7700, [7700])
  await writeFile(join(dirname(path), 'inuse.7700.lock'), '')
  await harness.meetingCommand(tabId, 'task-status', SOURCE)
  const warnings = async () => (await harness.request('desktop:get-state')).taskWarnings!
  assert.deepEqual(await warnings(), [], 'no active task is a normal status result')
  assert.equal((await harness.request('desktop:get-state')).workflowTasks?.length, 0, 'history is not a new task')
  assert.equal((await harness.meetingCommand(tabId, 'task-status', FORK)).ok, false)
  assert.deepEqual(await warnings(), [], 'a stale hint never warns the current session')
  assert.equal((await harness.meetingCommand(tabId, 'task-status')).ok, false)
  assert.match((await warnings())[0]!.message, /verify/)
  await appendFile(path, line('user.message', { content: ['private-malformed'] }))
  await harness.refreshRecords(tabId)
  assert.match((await warnings())[0]!.message, /read a submitted prompt/)
  await appendFile(path, line('user.message', { content: 'Fix token=fixture-secret', interactionId: 'work' }) + line('assistant.turn_start', { turnId: 'work' }))
  const status = await harness.meetingCommand(tabId, 'task-status', SOURCE)
  assert.equal(status.ok, true, status.message)
  const binding = JSON.parse(status.message)
  const report = { ...binding, outcome: 'ready', summary: 'Ready', question:'Review the rounding policy',artifacts:[{kind:'url',label:'PR',value:'https://github.com/owner/repo/pull/1'}],validation: [{name:'unit checks',status:'passed',revision:'abc123'}] }
  assert.deepEqual(await warnings(), [])
  assert.equal(harness.canFollowUp(SOURCE), false, 'reporting does not authorize automatic follow-ups')
  harness.enableTasks(tabId, '1.0.105')
  assert.equal(harness.canFollowUp(SOURCE), true)
  harness.enableTasks(tabId, '2.0.0-beta.3')
  for (let n = 0; n < 2; n++) {
    const rejected = JSON.stringify({...report, assignmentId:'foreign', summary:'private-rejected'})
    assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, rejected)).ok, false)
    assert.equal((await harness.meetingCommand(tabId, 'task-status', SOURCE)).ok, true)
    assert.match((await warnings())[0]!.message, /accept the task report/)
  }
  await harness.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.equal(log.split('Task tracking: report (Copilot CLI 2.0.0)').length - 1, 1)
  assert.doesNotMatch(log, /private-rejected|fixture-secret|private-malformed/)
  assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, '\uFEFF' + JSON.stringify(report))).ok, true)
  assert.deepEqual(await warnings(), [])
  const tasks = (await harness.request('desktop:get-state')).workflowTasks!
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0]!.outcome, 'ready')
  assert.equal(tasks[0]!.request, 'Fix token=[REDACTED]')
  assert.equal(tasks[0]!.repositoryPath,profile.path)
  assert.equal(tasks[0]!.question,'Review the rounding policy')
  assert.equal(tasks[0]!.artifacts?.[0]?.value,'https://github.com/owner/repo/pull/1')
  assert.equal(tasks[0]!.reports?.[0]?.validation[0]?.revision,'abc123')
  assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, JSON.stringify({...report,outcome:'completed'}))).ok, false)
  await harness.request('desktop:task-action', tasks[0]!.id, 'completed')
  assert.equal((await harness.request('desktop:get-state')).workflowTasks?.[0]?.outcome, 'completed')
}))


test('task tracking isolates failures by conversation and recovers on a new submission', async () => fixture(async (h, directory) => {
  const {profile} = configure(h, directory)
  const path = (id:string) => join(directory, 'session-state', id, 'events.jsonl')
  const line = (type:string, data:object) => JSON.stringify({type, data}) + '\n'
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  for (const sessionId of [SOURCE, FORK]) {
    await mkdir(dirname(path(sessionId)), {recursive:true})
    await writeFile(path(sessionId), line('session.start', {sessionId, startTime:new Date().toISOString()}) + line('user.message', {}))
  }
  await h.restoreSaved()
  const state = () => h.request('desktop:get-state')
  const tabs = (await state()).tabs
  const a = tabs.find(t => t.lastSessionId === SOURCE)!.id, b = tabs.find(t => t.lastSessionId === FORK)!.id
  const dormant = tabs.find(t => t.status === 'dormant')
  assert.ok(dormant)
  await h.request('desktop:activate-tab', dormant.id)
  await h.request('desktop:restart-tab', dormant.id)
  for (const [tab, id, pid] of [[a, SOURCE, 7700], [b, FORK, 7800]] as const) {
    h.enableTasks(tab, 'private-banner/secret')
    h.configureBinding(tab, pid, [pid])
    await writeFile(join(dirname(path(id)), 'inuse.' + pid + '.lock'), '')
    await h.refreshRecords(tab)
  }
  assert.deepEqual((await state()).taskWarnings, [], 'malformed history is ignored')
  await appendFile(path(SOURCE), line('user.message', {parentToolCallId:'child'}) + line('future.event', {}))
  await h.refreshRecords(a)
  assert.deepEqual((await state()).taskWarnings, [])
  const submit = async (tab:string, id:string, content:string) => {
    await appendFile(path(id), line('user.message', {content, interactionId:content}))
    await h.refreshRecords(tab)
  }
  h.failNextTaskSave()
  await submit(a, SOURCE, 'private-request')
  assert.match((await state()).taskWarnings![0]!.message, /save/)
  await submit(b, FORK, 'second')
  assert.equal((await state()).workflowTasks![0]!.title, 'second')
  assert.equal((await state()).taskWarnings![0]!.tabId, a)
  await submit(a, SOURCE, 'retry')
  assert.equal((await state()).workflowTasks!.length, 2)
  assert.deepEqual((await state()).taskWarnings, [])
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.match(log, /Task tracking: save \(Copilot CLI unknown\)/)
  assert.doesNotMatch(log, /private-request|private-banner|private-write-error/)
  h.setTemporaryReviewer(a)
  await assert.rejects(async () => h.request('desktop:task-create', a, 'hidden', false), /local Copilot/)
  assert.equal((await h.meetingCommand(a, 'task-status', SOURCE)).ok, false)
  assert.deepEqual((await state()).taskWarnings, [])
}))

test('task binding failures warn without disclosing diagnostics or surviving a session switch', async () => fixture(async (h,directory) => {
  const {profile} = configure(h,directory)
  profile.tabs = [{title:'Restored',lastSessionId:SOURCE}]
  const log = join(directory,'session-state',SOURCE,'events.jsonl')
  await mkdir(dirname(log),{recursive:true})
  await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  h.enableTasks(tab,'1.0.129')
  h.configureBinding(tab, 7700, [])
  const result = await h.meetingCommand(tab,'task-status',SOURCE)
  assert.equal(result.ok,false)
  assert.doesNotMatch(result.message, /Diagnostics|ownership/)
  assert.match((await h.request('desktop:get-state')).taskWarnings![0]!.message, /verify/)
  await h.flushAppLog()
  const entries = await readFile(join(directory,'logs','app.log'),'utf8')
  assert.match(entries, /Task tracking: binding/)
  assert.doesNotMatch(entries, /Meeting request binding rejected|ownership/)
  h.updateSessionId(tab,FORK)
  assert.deepEqual((await h.request('desktop:get-state')).taskWarnings, [])
}))

test('manual task controls adopt without input and replace only at an idle empty prompt',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Existing',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  h.enableTasks(tab,false)
  h.workflowNotice('Review loop started for PR #42.')
  await h.request('desktop:task-create',tab,'Existing work',false)
  const created = await h.request('desktop:get-state')
  assert.equal(created.workflowError, null)
  assert.equal(created.workflowNotice, 'Review loop started for PR #42.')
  let tasks=(await h.request('desktop:get-state')).workflowTasks!;const old=tasks[0]!
  assert.equal(old.outcome,'unknown');assert.equal(spawn.written.length,0)
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'Duplicate',false),/state changed/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)
  await h.request('desktop:write-tab',tab,'unsubmitted draft')
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'Another',true),/idle/)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.id,old.id)
  await h.request('desktop:write-tab',tab,'\x03');await pause(2100)
  await appendFile(log,JSON.stringify({type:'user.message',data:{content:'Old work',interactionId:'old'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'old'}})+'\n'+JSON.stringify({type:'assistant.message',data:{content:'Old work finished',toolRequests:[]}})+'\n'+JSON.stringify({type:'assistant.turn_end',data:{turnId:'old'}})+'\n');await h.refreshRecords(tab)
  const before=spawn.written.length
  await h.request('desktop:task-create',tab,'Another',true)
  tasks=(await h.request('desktop:get-state')).workflowTasks!;const next=tasks.find(task=>task.id!==old.id)!
  assert.equal(next.outcome,'unknown');assert.equal(tasks.find(task=>task.id===old.id)?.outcome,'cancelled')
  assert.equal(spawn.written.length,before,'task bookkeeping sends no input')
  await h.request('desktop:task-action',next.id,'blocked')
  assert.equal((await h.request('desktop:get-state')).workflowTasks!.find(task=>task.id===next.id)?.outcome,'blocked')
  await h.request('desktop:task-action',old.id,'delete')
  assert.equal((await h.request('desktop:get-state')).workflowTasks!.length,1)
  await assert.rejects(async()=>h.request('desktop:task-action',next.id,'delete'),/Only/)
}))



test('production task report notifications contain only a redacted title and app reason and baseline restored evidence',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'token=fixture-tab',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab);h.enableTasks(tab)
  const notices=h.captureWorkflowNotifications()
  await h.request('desktop:task-create',tab,'Tracked work',false)
  await appendFile(log,JSON.stringify({type:'user.message',data:{content:'New verified work',interactionId:'new-work'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'new-work'}})+'\n');await h.refreshRecords(tab)
  const binding=JSON.parse((await h.meetingCommand(tab,'task-status',SOURCE)).message)
  const report=await h.meetingCommand(tab,'task-report',SOURCE,JSON.stringify({...binding,outcome:'needs-input',summary:'Private summary',question:'Private question token=fixture-question',artifacts:[{kind:'url',label:'Private artifact',value:'https://example.com/?token=fixture-url'}]}))
  assert.equal(report.ok,true,report.message);h.flushWorkflowNotifications()
  assert.equal(notices.length,1)
  assert.match(notices[0]!.body,/token=\[REDACTED\].*Task needs input/)
  assert.doesNotMatch(JSON.stringify(notices),/fixture-(tab|question|url)|Private|example.com/)
  h.captureWorkflowNotifications()
  const task=(await h.request('desktop:get-state')).workflowTasks![0]!
  await h.request('desktop:task-action',task.id,'needs-input');h.flushWorkflowNotifications()
  assert.equal(notices.length,1,'a restored outcome and an unchanged manual outcome do not replay notices')
  await h.request('desktop:close-tab',tab)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.resources?.session,'closed')
}))

test('assignment replacement refuses an unverifiable old worker while normal manual input remains available',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Existing',lastSessionId:SOURCE}]
  const line=(type:string,data:object)=>JSON.stringify({type,data})+'\n',log=join(directory,'session-state',SOURCE,'events.jsonl')
  await mkdir(dirname(log),{recursive:true});await writeFile(log,line('session.start',{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}))
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab);h.enableTasks(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await appendFile(log,line('user.message',{content:'Old work',interactionId:'old'})+line('assistant.turn_start',{turnId:'old'}));await h.refreshRecords(tab);await pause(1600)
  const old=(await h.request('desktop:get-state')).workflowTasks![0]!
  h.makeBindingUnreadable(tab);await h.refreshRecords(tab)
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'New task',true),/verified|idle/)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.id,old.id)
  await h.request('desktop:write-tab',tab,'person draft');assert.equal(spawn.written.at(-1),'person draft')
}))


test('a production attention broadcast reads task history once even with notifications disabled',async()=>fixture(async(h,directory)=>{
  const {profile,capabilities}=configure(h,directory);h.createTestWindow()
  const tab=(await h.createMain()).activeTabId!;h.enableTasks(tab);h.seedWorkflowHistory(30)
  h.captureWorkflowNotifications()
  h.configure({...DEFAULT_DESKTOP_CONFIG,notifications:false,profiles:[profile],activeProfileId:profile.id},capabilities)
  assert.equal(h.workflowBroadcastReads(false),1,'the ordinary snapshot is the baseline read')
  assert.equal(h.workflowBroadcastReads(true),1,'attention shares that snapshot instead of decoding it again')
}))


test('natural CLI exit revokes its browser bridge while keeping project pages', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const id=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser',sessionId:id});
  const resource=tools.projects[0].tabs[0].resource;
  const endpoint=harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE!;
  await access(endpoint);harness.spawns[0]!.emitExit();
  for(let attempt=0;attempt<100 && (await harness.request<any>('desktop:get-state')).tabs.find((tab:any)=>tab.id===id).status==='running';attempt++) await pause(10);
  assert.equal((await harness.request<any>('desktop:get-state')).tabs.find((tab:any)=>tab.id===id).status,'completed');
  assert.equal((await harness.request<any>('desktop:tools-state')).connections.length,0);
  for(let attempt=0;attempt<100 && await access(endpoint).then(()=>true,()=>false);attempt++) await pause(10);
  await assert.rejects(access(endpoint));
  await harness.request('desktop:browser-state',resource);
  assert.equal(harness.browserConfigs.length,1);
  await harness.request('desktop:pop-out-tab',id);
  await harness.requestIn(id,'desktop:browser-show-main',id);
  const after=await harness.request<any>('desktop:tools-state');
  assert.equal(after.connections.length,0);
  assert.equal(after.projects[0].tabs.length,2,'completed CLI can open an unbound browser');
}))

test('retrying an uncertain meeting digest from Handoffs re-enqueues and delivers it after an aborted send', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  // Let the host's /add-dir setup command settle (200 ms Enter + 2 s quiet window).
  await h.pumpMeetingDelivery()
  await pause(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')
  // Defer Enter before the reviewer finishes so the automatic pump of the host digest pauses before Enter.
  h.deferTaskEnter()
  const beforeAttempt = hostSpawn.written.length
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host', 'meeting moved to host stage')

  // First attempt to deliver the round-1 digest to the host aborts before Enter, leaving it uncertain.
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeAttempt).some(chunk => chunk.includes('Four agreed findings.')))
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  const uncertain = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(uncertain?.state, 'uncertain')

  // Restoring the host binding and clicking Send again in Handoffs must re-enqueue and deliver the digest.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(2100)
  const beforeRetry = hostSpawn.written.length
  await h.request('desktop:delivery-action', uncertain!.id, 'retry')
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeRetry).some(chunk => chunk.includes('Four agreed findings.')), 'Send again re-enqueues and pastes the digest')
  h.flushTaskEnter()
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === uncertain!.id)?.state, 'submitted')
}))

test('host manually proposing to close after an uncertain digest clears the block so the closing vote result reaches the host', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  await pause(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')
  h.deferTaskEnter()
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host', 'meeting moved to host stage')

  // Round-1 digest fails to reach host and becomes uncertain.
  await h.pumpMeetingDelivery()
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  const stale = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(stale?.state, 'uncertain')

  // Host manually retrieves the reply and sends the four agreed findings for a closing vote.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Four agreed findings')).ok, true)
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state, 'cancelled', 'resolved round-1 digest stops blocking the host')

  // Reviewer votes AGREE on round 2; the closing agreed message must reach the host tab automatically.
  await pause(2100)
  await h.pumpMeetingDelivery()
  h.flushTaskEnter()
  const beforeClose = hostSpawn.written.length
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nVote`, interactionId: 'rev-r2' }) +
    line('assistant.turn_start', { turnId: 'rev-r2' }) +
    line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
    line('assistant.turn_end', { turnId: 'rev-r2' }))
  await h.refreshRecords(reviewerId)

  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(2100)
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeClose).some(chunk => chunk.includes('All 1 reviewers agreed.')), 'closing vote result reaches the host automatically')
  h.flushTaskEnter()
}))

for (const [label, request, outcome] of [
  ['Desktop approval starts one follow-up from the original meeting\'s agreed close',
    'Start a hidden-reviewer meeting to review the plan. After the meeting agrees, implement and test the change, then start a separate hidden-reviewer meeting for the uncommitted patch.', 'approved'],
  ['a meeting agenda request supplies no authority to start a follow-up',
    'Start a plan review meeting. Then open a separate meeting agenda for the patch.', 'declined'],
  ['an old follow-up request cannot borrow authority from a new person turn',
    'Start a plan review meeting. I already have a design review meeting scheduled for Friday. Once that meeting agrees, start a separate review meeting for the patch.', 'superseded'],
  ['a disconnected helper cannot start a follow-up even if the dialog returns approval',
    "Start a plan review meeting. After the first meeting agrees, start a separate review meeting for the patch during tomorrow's release window.", 'disconnected'],
  ['a verified conversation switch can start a meeting after declining a follow-up',
    'Start a plan review meeting, then ask me to confirm the patch review after the plan agrees.', 'switched'],
] as const) {
  test(label, async () => fixture(async (h, directory) => {
    const checkout = join(directory, 'Workspace  for follow-up')
    await mkdir(checkout)
    const { profile } = configure(h, checkout)
    h.createTestWindow()
    profile.defaultResumeMode = 'new'
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
    const writeSession = async (id: string, events = ''): Promise<void> => {
      await mkdir(dirname(sessionPath(id)), { recursive: true })
      await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
    }

    const host = await h.createMain()
    const hostId = host.activeTabId!
    const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
    const hostSpawn = h.spawns[0]!
    await writeSession(hostSessionId, line('user.message', { content: request, interactionId: 'host-start' }))
    await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
    h.configureBinding(hostId, 7700, [7700])
    await h.refreshRecords(hostId)
    assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
    const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
    await appendFile(sessionPath(hostSessionId),
      line('assistant.turn_start', { turnId: 'host-1' }) +
      line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
      line('assistant.turn_end', { turnId: 'host-1' }))
    await h.refreshRecords(hostId)
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await pause(1600)
    await h.pumpMeetingDelivery()
    await pause(2300)

    const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
    const reviewerId = reviewer.activeTabId!
    const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
    const reviewerSpawn = h.spawns[1]!
    await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
    await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
    h.configureBinding(reviewerId, 7701, [7701])
    await h.refreshRecords(reviewerId)
    assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
    await appendFile(sessionPath(reviewerSessionId),
      line('assistant.turn_start', { turnId: 'rev-join-1' }) +
      line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
      line('assistant.turn_end', { turnId: 'rev-join-1' }))
    await h.refreshRecords(reviewerId)
    reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await pause(1600)
    await h.pumpMeetingDelivery()
    await pause(2300)
    await h.pumpMeetingDelivery()
    await pause(350)
    h.deferTaskEnter()
    await appendFile(sessionPath(reviewerSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
      line('assistant.turn_start', { turnId: 'rev-r1' }) +
      line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Looks right.' }) +
      line('assistant.turn_end', { turnId: 'rev-r1' }))
    await h.refreshRecords(reviewerId)

    // The round-1 digest reaches the host, which answers it by proposing to close. (A monitor reset on the way, as in the
    // closing-vote test above, would rightly clear the grant.)
    const beforeDigest = hostSpawn.written.length
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await pause(2100)
    await h.pumpMeetingDelivery()
    assert.ok(hostSpawn.written.slice(beforeDigest).some(chunk => chunk.includes('Looks right.')), 'the digest reaches the host')
    h.flushTaskEnter()
    await appendFile(sessionPath(hostSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 1 · replies · from the desktop]\nLooks right.`, interactionId: 'host-digest' }) +
      line('assistant.turn_start', { turnId: 'host-digest' }))
    await h.refreshRecords(hostId)
    assert.equal((await h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Agreed plan')).ok, true)
    await appendFile(sessionPath(hostSessionId),
      line('assistant.message', { interactionId: 'host-digest', phase: 'final_answer', content: 'Proposed to close.' }) +
      line('assistant.turn_end', { turnId: 'host-digest' }))
    await h.refreshRecords(hostId)

    await pause(2100)
    await h.pumpMeetingDelivery()
    h.flushTaskEnter()
    await appendFile(sessionPath(reviewerSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nVote`, interactionId: 'rev-r2' }) +
      line('assistant.turn_start', { turnId: 'rev-r2' }) +
      line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
      line('assistant.turn_end', { turnId: 'rev-r2' }))
    await h.refreshRecords(reviewerId)
    const beforeClose = hostSpawn.written.length
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await pause(2100)
    await h.pumpMeetingDelivery()
    const deliveredCloseChunk = hostSpawn.written.slice(beforeClose).find(chunk => chunk.includes('All 1 reviewers agreed.'))
    assert.ok(deliveredCloseChunk, 'the agreed close reaches the host')
    const deliveredCloseText = deliveredCloseChunk.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '')
    h.flushTaskEnter()
    // The host's CLI records the exact agreed close text it was given, and is answering it.
    await appendFile(sessionPath(hostSessionId),
      line('user.message', { content: deliveredCloseText, interactionId: 'host-agreed' }) +
      line('assistant.turn_start', { turnId: 'host-agreed' }))
    await h.refreshRecords(hostId)

    let dialogShown!: () => void
    let answerDialog!: () => void
    const shown = new Promise<void>(resolve => { dialogShown = resolve })
    const answer = new Promise<void>(resolve => { answerDialog = resolve })
    const declined = outcome === 'declined' || outcome === 'switched'
    const boxes = h.answerMessageBoxes(declined ? 0 : 1, () => { dialogShown(); return answer })
    const invalid = await h.meetingCommand(hostId, 'start', hostSessionId, ' ')
    assert.match(invalid.message, /A meeting needs something to discuss/)
    assert.equal(boxes.length, 0, 'an invalid request never opens the dialog or spends the attempt')

    if (outcome === 'approved') {
      hostSpawn.emitData('The previous pull request is waiting for approval.')
      assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.id === hostId)?.status, 'running')
    }
    const connection = new AbortController()
    const start = h.meetingCommand(hostId, 'start', hostSessionId, 'Review the tested patch', {
      topic: 'Patch review\nfor the agreed plan', changes: 'Test patch', signal: connection.signal,
      reviewers: outcome === 'disconnected',
    })
    await Promise.race([shown, start.then(result => assert.fail(result.message))])
    assert.equal(boxes.length, 1)
    assert.equal(boxes[0]!.defaultId, 0)
    assert.equal(boxes[0]!.cancelId, 0)
    assert.match(boxes[0]!.message, new RegExp(meetingId))
    assert.ok(boxes[0]!.detail.split('\n\n').includes(`Workspace: ${checkout}`))
    assert.match(boxes[0]!.detail, /Patch review for the agreed plan/)
    assert.match(boxes[0]!.detail, /patch will be shared with meeting reviewers/)
    assert.match(boxes[0]!.detail, outcome === 'disconnected' ? /configured hidden reviewers/ : /No hidden reviewers requested/)
    assert.equal((await h.request('desktop:get-state')).meetings!.length, 1, 'the proposed meeting does not exist before approval')
    const duplicate = await h.meetingCommand(hostId, 'start', hostSessionId, 'Concurrent request')
    assert.match(duplicate.message, /already asking about a follow-up/)
    assert.equal((await h.meetingCommand(hostId, 'status', hostSessionId)).ok, true, 'status can run while the dialog is open')

    if (outcome === 'superseded') {
      // Leave the new prompt on disk. The approval path must read it before deciding whether to start.
      await appendFile(sessionPath(hostSessionId),
        line('user.message', { content: 'Start a fresh meeting.', interactionId: 'host-fresh' }) +
        line('assistant.turn_start', { turnId: 'host-fresh' }))
    }
    if (outcome === 'disconnected') {
      connection.abort()
      assert.equal(boxes[0]!.signal?.aborted, true, 'the dialog closes with the transport')
      const disconnected = await start
      assert.equal(disconnected.ok, false)
      assert.match(disconnected.message, /no longer current/)
    }
    answerDialog()
    const result = await start
    assert.equal(result.ok, outcome === 'approved', result.message)
    const meetings = (await h.request('desktop:get-state')).meetings!
    const started = meetings.find(meeting => meeting.id !== meetingId)
    if (outcome === 'approved') {
      assert.equal(started?.hostTabId, hostId, 'the approved follow-up is open')
      assert.match(result.message, /Meeting [A-Z0-9]+ is open/)
    } else {
      assert.equal(started, undefined, 'without current approval there is no follow-up or patch publication')
      assert.match(result.message, declined ? /did not approve/ : /no longer current/)
    }
    assert.equal(boxes.length, 1)

    const next = await h.meetingCommand(hostId, 'start', hostSessionId, 'Another review')
    if (outcome === 'superseded') {
      assert.equal(next.ok, true, 'a fresh request from the new person turn can still start')
    } else {
      assert.equal(next.ok, false, 'a spent attempt cannot start a meeting or prompt again')
      assert.match(next.message, outcome === 'approved' ? /already in meeting/ : /Desktop-generated turn/)
    }
    if (outcome === 'declined') {
      let statusReading!: () => void, finishReading!: () => void
      const statusStarted = new Promise<void>(resolve => { statusReading = resolve })
      const resumeStatus = new Promise<void>(resolve => { finishReading = resolve })
      const binding = h.bindingReader(hostId)
      const read = binding.read.bind(binding)
      binding.read = async (...args) => {
        if (args[1] === hostSessionId) {
          statusReading()
          await resumeStatus
        }
        return read(...args)
      }
      try {
        const status = h.meetingCommand(hostId, 'status', hostSessionId)
        await statusStarted
        const stale = h.meetingCommand(hostId, 'start', hostSessionId, 'Old request before the user prompt')
        const earlyReceipt = h.captureMeetingStart(hostId)
        assert.equal(earlyReceipt.agreed?.wake.meetingId, meetingId)
        await appendFile(sessionPath(hostSessionId),
          line('user.message', { content: 'Start a new meeting after all.', interactionId: 'host-recovery' }) +
          line('assistant.turn_start', { turnId: 'host-recovery' }))
        const delayed = h.meetingCommand(hostId, 'start', hostSessionId, 'Earlier request with delayed body', { startReceipt: earlyReceipt })
        const fresh = h.meetingCommand(hostId, 'start', hostSessionId, 'New request after decline')
        finishReading()
        assert.equal((await status).ok, true)
        assert.match((await stale).message, /no longer current/, 'the earlier command cannot use the later prompt')
        assert.match((await delayed).message, /no longer current/, 'a delayed body cannot use a prompt recorded after its headers')
        const recovered = await fresh
        assert.equal(recovered.ok, true, recovered.message)
      } finally {
        finishReading()
        binding.read = read
      }
    }
    if (outcome === 'switched') {
      await mkdir(dirname(sessionPath(FORK)), { recursive: true })
      await writeFile(sessionPath(FORK),
        line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' }) +
        line('user.message', { content: 'Start an old meeting.', interactionId: 'resumed-history' }))
      await writeFile(join(dirname(sessionPath(FORK)), 'inuse.7700.lock'), '')
      const earlyReceipt = h.captureMeetingStart(hostId, FORK)
      assert.equal(earlyReceipt.agreed?.sessionId, hostSessionId)
      assert.equal(earlyReceipt.agreed?.wake.meetingId, meetingId)
      assert.equal(earlyReceipt.agreed?.destinationSessionId, FORK)
      await appendFile(sessionPath(FORK),
        line('session.resume', { resumeTime: new Date().toISOString() }) +
        line('user.message', { content: 'Start a meeting for this conversation.', interactionId: 'resumed-live' }))
      // Both receipts were taken while the tab still monitored the original conversation.
      const freshReceipt = h.captureMeetingStart(hostId, FORK)
      const delayed = await h.meetingCommand(hostId, 'start', FORK, 'Earlier request in resumed conversation', { startReceipt: earlyReceipt })
      assert.equal(delayed.ok, false)
      assert.match(delayed.message, /no longer current/, 'the destination prompt arrived after the earlier request')
      const resumed = await h.meetingCommand(hostId, 'start', FORK, 'New meeting in resumed conversation', { startReceipt: freshReceipt })
      assert.equal(resumed.ok, true, resumed.message)
      const state = await h.request('desktop:get-state')
      assert.equal(state.tabs.find(tab => tab.id === hostId)?.lastSessionId, FORK)
      assert.equal(state.meetings!.filter(meeting => meeting.stage !== 'closed').length, 1)
    }
    assert.equal(boxes.length, 1)
  }))
}

test('a live conversation turn clears uncertain command state so dialog-like assistant text does not block meeting delivery', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const log = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(log), { recursive: true })
  await writeFile(log, line('session.start', { sessionId: SOURCE, startTime: new Date().toISOString() }))
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  const spawn = h.spawns[0]!
  await writeFile(join(dirname(log), 'inuse.7700.lock'), '')
  h.configureBinding(tab, 7700, [7700])
  await h.refreshRecords(tab)

  // User edits a normal prompt with Left Arrow before pressing Enter, then Copilot replies with text containing dialog hints.
  await h.request('desktop:write-tab', tab, 'start a meeting')
  await h.request('desktop:write-tab', tab, '\x1b[D')
  await h.request('desktop:write-tab', tab, '\r')
  spawn.emitData('\x1b[?2004hPress Esc to cancel if needed.\r\n')
  await appendFile(log,
    line('user.message', { content: 'start a meeting', interactionId: 'u1' }) +
    line('assistant.turn_start', { turnId: 't1' }) +
    line('assistant.message', { interactionId: 'u1', phase: 'final_answer', content: 'Press Esc to cancel if needed.' }) +
    line('assistant.turn_end', { turnId: 't1' }))
  await h.refreshRecords(tab)
  await pause(2100)

  h.queueMeetingDelivery(tab, 'post', 'Reviewer reply digest')
  await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(chunk => chunk.includes('Reviewer reply digest')), 'meeting delivery is not blocked by a false-positive dialog check')
}))

for (const repair of [false, true]) test('manual host post waits for durable snapshot before cancelling prior digest and preserves recovery ' +
  (repair ? 'after a successful retry' : 'across restart if snapshot write fails'), async () => fixture(async (h, directory) => {
  h.meetingWriteTime(0)
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  await pause(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')

  // Round-1 digest fails to reach host and becomes uncertain; ensure the round-1 snapshot is on disk.
  h.deferTaskEnter()
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  await h.pumpMeetingDelivery()
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  await h.flushMeetingWrites(meetingId)
  const stale = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(stale?.state, 'uncertain')

  // Defer the round-2 meeting.json write, verify the prior digest is not cancelled while the write is pending,
  // then fail the snapshot write and verify the prior digest stays uncertain for restart recovery.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  let snapshotStarted!: () => void
  const started = new Promise<void>(resolve => { snapshotStarted = resolve })
  let rejectSnapshot!: (error: Error) => void
  const deferredSnapshot = new Promise<void>((_resolve, reject) => { rejectSnapshot = reject })
  h.holdMeetingWrite(path => path.endsWith('meeting.json'), () => deferredSnapshot, snapshotStarted)

  const post = h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Four agreed findings')
  await started
  assert.equal(
    (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state,
    'uncertain',
    'prior host digest stays uncancelled until the new round snapshot lands on disk',
  )
  rejectSnapshot(new Error('ENOSPC: snapshot write failed'))
  assert.equal((await post).ok, true)
  assert.equal(
    (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state,
    'uncertain',
    'failed snapshot write preserves uncertain host handoff for restart recovery',
  )

  if (repair) {
    h.meetingWriteTime(1000)
    await h.pumpMeetingDelivery()
    const snapshot = JSON.parse(await readFile(join(directory, 'meetings', meetingId, 'meeting.json'), 'utf8'))
    assert.equal(snapshot.round, 2)
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state, 'cancelled')
    return
  }
  // Verify the restart boundary: shut down the first instance and restore from the on-disk snapshot + SQLite journal.
  const meetingFolder = join(directory, 'meetings', meetingId)
  const saved = JSON.parse(await readFile(join(meetingFolder, 'meeting.json'), 'utf8'))
  assert.equal(saved.stage, 'host', 'on-disk snapshot remains on the old host round')
  assert.equal(saved.round, 1)
  const transcript = await readFile(join(meetingFolder, 'transcript.md'), 'utf8')
  await h.cleanup()

  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const { MeetingHub } = await import('./meeting.js')
  const { MeetingOutbox } = await import('./meeting-delivery.js')
  const restoredJournal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  try {
    let clock = 0
    const typed: Array<{ tabId: string; text: string }> = []
    const sessionsByTab: Record<string, string> = { host: hostSessionId, reviewer: reviewerSessionId }
    const outbox = new MeetingOutbox({
      settled: (tabId, delivery) => {
        if (hub.superseded(tabId, delivery)) return true
        if (delivery.kind === 'add-dir') return false
        const item = journalMeetingDelivery(restoredJournal, sessionsByTab[tabId]!, delivery)
        return item !== null && ['answered', 'cancelled'].includes(item.state)
      },
      sendTask: (tabId, text, delivery) => {
        const item = journalMeetingDelivery(restoredJournal, sessionsByTab[tabId]!, delivery)
        if (!item || item.state !== 'queued') return { result: 'busy', message: 'waiting for reconciliation' }
        restoredJournal.begin(item.id, () => true)
        typed.push({ tabId, text })
        return { result: 'sent' }
      },
      sendCommand: () => true,
      sent: () => {},
      refused: () => {},
      now: () => clock,
    })
    const hub = new MeetingHub(() => join(directory, 'meetings'), {
      deliver: (tabId, delivery) => outbox.enqueue(tabId, delivery),
      cancel: (id, tabId) => outbox.cancel(id, tabId),
      write: () => {},
      changed: () => {},
      notify: () => {},
      sessionIdOf: tabId => sessionsByTab[tabId] ?? null,
    }, () => ({ maxRounds: 6, roundTimeoutMinutes: 10 }))

    hub.restore(saved, transcript, sessionId => sessionId === hostSessionId
      ? { tabId: 'host', title: 'Host', folder: directory }
      : sessionId === reviewerSessionId ? { tabId: 'reviewer', title: 'Reviewer', folder: directory } : null)
    assert.equal(hub.views()[0]?.stage, 'host')
    assert.equal(hub.views()[0]?.round, 1)

    // Let /add-dir settle, then pump the restored digest: it must stay queued for recovery, not be dropped as cancelled.
    outbox.pump()
    clock += 2_000
    outbox.pump()
    assert.equal(restoredJournal.get(stale!.id)?.state, 'uncertain')
    assert.equal(typed.length, 0)
    assert.equal(outbox.next('host')?.kind, 'digest', 'restored digest stays available in the outbox instead of being dropped')

    // Retrying from Handoffs after restart delivers the round-1 digest cleanly.
    restoredJournal.retry(stale!.id)
    outbox.pump()
    assert.equal(typed.length, 1)
    assert.ok(typed[0]!.text.includes('Four agreed findings.'), 'retried host digest is delivered after restart')
  } finally {
    restoredJournal.close()
  }
}))

test('discarding a restored co-work host handoff makes manual recovery available', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE, active: true }]
  const sessionFolder = join(directory, 'session-state', SOURCE)
  await mkdir(sessionFolder, { recursive: true })
  await writeFile(join(sessionFolder, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE } }) + '\n')
  const meetingId = 'RZFW'
  const meetingFolder = join(directory, 'meetings', meetingId)
  await mkdir(meetingFolder, { recursive: true })
  const digest = {
    meetingId, round: 1, kind: 'digest' as const, text: 'Round replies',
    id: '44444444-4444-4444-8444-444444444444',
  }
  const usage = { nanoAiu: 0, premiumRequests: 0 }
  await writeFile(join(meetingFolder, 'meeting.json'), JSON.stringify({
    version: 1, id: meetingId, coWork: true, topic: 'Fixture work',
    host: { sessionId: SOURCE, title: 'Host', folder: directory, role: null, counted: usage },
    participants: [], stage: 'host', round: 1, maxRounds: 6, post: 'Prepare the fixture.',
    cost: usage, hostBlock: 'delivery', outstanding: [{ sessionId: SOURCE, delivery: digest }],
  }))
  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const journal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  const handoff = journalMeetingDelivery(journal, SOURCE, digest)!
  try {
    journal.begin(handoff.id, () => true)
    journal.uncertain(handoff.id)
  } finally { journal.close() }

  await h.restoreSaved()
  assert.equal((await h.request('desktop:get-state')).meetings?.[0]?.hostBlock, 'delivery')
  await h.request('desktop:delivery-action', handoff.id, 'discard')
  const state = await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveries?.find(item => item.id === handoff.id)?.state, 'cancelled')
  assert.equal(state.meetings?.[0]?.stage, 'host')
  assert.equal(state.meetings?.[0]?.hostBlock, 'discarded')
}))

test('restoring a meeting whose new-round snapshot landed before journal settlement retires only the superseded host digest', async () => fixture(async (h, directory) => {
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  for (const [id, pid] of [[SOURCE, 7700], [FORK, 7701]] as const) {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
    await writeFile(join(dirname(sessionPath(id)), `inuse.${pid}.lock`), '')
  }

  // Simulate process exit right after the round-2 propose-close snapshot landed on disk, before settleHostDelivery ran.
  const meetingId = 'RZFW'
  const meetingFolder = join(directory, 'meetings', meetingId)
  await mkdir(join(meetingFolder, 'round-2'), { recursive: true })
  await writeFile(join(meetingFolder, 'transcript.md'), `# Meeting ${meetingId}\n`)
  await writeFile(join(meetingFolder, 'round-2', 'post.md'), 'Four agreed findings\n')
  const voteDeliveryId = '33333333-3333-4333-8333-333333333333'
  const staleDigestId = '44444444-4444-4444-8444-444444444444'
  await writeFile(join(meetingFolder, 'meeting.json'), JSON.stringify({
    version: 1,
    id: meetingId,
    topic: 'Test proposal',
    host: { sessionId: SOURCE, title: 'Host', folder: directory, role: null, counted: { nanoAiu: 0, premiumRequests: 0 } },
    participants: [{
      sessionId: FORK, title: 'Reviewer', folder: directory, role: null, counted: { nanoAiu: 0, premiumRequests: 0 },
      joinedRound: 1, reply: null, awaited: true, missed: 0,
    }],
    stage: 'reviewing',
    round: 2,
    maxRounds: 6,
    vote: true,
    post: 'Four agreed findings',
    hasChanges: false,
    late: [],
    discussing: false,
    reviewed: null,
    held: null,
    pauseReason: null,
    remindedHost: false,
    outcome: null,
    cost: { nanoAiu: 0, premiumRequests: 0 },
    outstanding: [{
      sessionId: FORK,
      delivery: {
        meetingId,
        round: 2,
        kind: 'vote',
        text: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nFour agreed findings`,
        id: voteDeliveryId,
      },
    }],
  }))

  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const preCrashJournal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  let staleRowId: string
  let otherMeetingRowId: string
  try {
    const staleRow = journalMeetingDelivery(preCrashJournal, SOURCE, { meetingId, round: 1, kind: 'digest', text: 'R1 replies', id: staleDigestId })!
    preCrashJournal.begin(staleRow.id, () => true)
    preCrashJournal.submitted(staleRow.id)
    preCrashJournal.uncertain(staleRow.id)
    staleRowId = staleRow.id

    // An unrelated non-meeting uncertain handoff for the reviewer session must not be touched by RZFW's restore.
    const otherRow = preCrashJournal.enqueue({ sessionId: FORK, source: 'github/1', revision: 'v1', scope: 'grant-1', text: 'Unrelated handoff' })
    preCrashJournal.begin(otherRow.id, () => true)
    preCrashJournal.uncertain(otherRow.id)
    otherMeetingRowId = otherRow.id
  } finally {
    preCrashJournal.close()
  }

  // Configure and restore the new app instance over the pre-crash SQLite journal and round-2 snapshot.
  const { profile } = configure(h, directory)
  profile.tabs = [
    { title: 'Host', lastSessionId: SOURCE, active: true },
    { title: 'Reviewer', lastSessionId: FORK },
  ]
  await h.restoreSaved()
  const state = await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveries?.find(d => d.id === staleRowId)?.state, 'cancelled', 'superseded round-1 host digest is retired on restore')
  assert.equal(state.workflowDeliveries?.find(d => d.id === otherMeetingRowId)?.state, 'uncertain', 'unrelated uncertain handoff stays untouched')

  const hostTab = state.tabs.find(tab => tab.lastSessionId === SOURCE)!
  const reviewerTab = state.tabs.find(tab => tab.lastSessionId === FORK)!
  // Wait for both restored tabs' PTY spawns to start.
  await waitFor(async () => h.spawns.length, n => n === 2, 'both restored tabs started')
  const hostSpawn = h.spawns[0]!
  const reviewerSpawn = h.spawns[1]!
  h.configureBinding(hostTab.id, 7700, [7700])
  h.configureBinding(reviewerTab.id, 7701, [7701])
  await h.refreshRecords(hostTab.id)
  await h.refreshRecords(reviewerTab.id)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await pause(1600)
  // Pump /add-dir for the unblocked host tab, then unblock FORK's unrelated handoff so FORK receives /add-dir and its round-2 vote.
  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.request('desktop:delivery-action', otherMeetingRowId, 'discard')
  await h.pumpMeetingDelivery()
  await pause(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Four agreed findings')), 'reviewer received restored round-2 vote')

  const beforeClose = hostSpawn.written.length
  await appendFile(sessionPath(FORK),
    line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nFour agreed findings`, interactionId: 'rev-r2' }) +
    line('assistant.turn_start', { turnId: 'rev-r2' }) +
    line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
    line('assistant.turn_end', { turnId: 'rev-r2' }))
  await h.refreshRecords(reviewerTab.id)
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeClose).some(chunk => chunk.includes('All 1 reviewers agreed.')), 'closing agreed message reaches host automatically without being blocked by superseded round-1 digest')
}))

test('an overlapping pumpMeetingOutbox call coalesces and delivers work queued while the first pass is awaiting prepareMeetingDelivery', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const firstState = await h.createMain()
  const first = firstState.activeTabId!
  const firstSessionId = firstState.tabs.find(tab => tab.id === first)!.lastSessionId!
  const secondState = await h.request('desktop:create-tab', 'new', profile.id)
  const second = secondState.activeTabId!
  const secondSessionId = secondState.tabs.find(tab => tab.id === second)!.lastSessionId!
  const firstSpawn = h.spawns[0]!
  const secondSpawn = h.spawns[1]!

  for (const [tabId, sessionId, pid, spawn] of [
    [first, firstSessionId, 7710, firstSpawn],
    [second, secondSessionId, 7711, secondSpawn],
  ] as const) {
    await mkdir(dirname(sessionPath(sessionId)), { recursive: true })
    await writeFile(sessionPath(sessionId), line('session.start', { sessionId, startTime: new Date().toISOString() }))
    await writeFile(join(dirname(sessionPath(sessionId)), `inuse.${pid}.lock`), '')
    h.configureBinding(tabId, pid, [pid])
    await h.refreshRecords(tabId)
    spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  }
  await pause(1600)

  // Hold the first pump inside first's prepareMeetingDelivery() after pass 1 has already captured readyTabs().
  const reader = h.bindingReader(first)
  const originalRead = reader.read.bind(reader)
  let readStarted!: () => void
  const started = new Promise<void>(resolve => { readStarted = resolve })
  let releaseRead!: () => void
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  reader.read = async (...args) => {
    readStarted()
    await gate
    reader.read = originalRead
    return originalRead(...args)
  }

  h.queueMeetingDelivery(first, 'post', 'First tab delivery')
  const firstPump = h.pumpMeetingDelivery()
  await started

  // Queue work for the second tab and start an overlapping pump while pass 1 is still suspended.
  h.queueMeetingDelivery(second, 'post', 'Second tab delivery queued mid-pump')
  const secondPump = h.pumpMeetingDelivery()
  releaseRead()
  await Promise.all([firstPump, secondPump])

  assert.ok(firstSpawn.written.some(chunk => chunk.includes('First tab delivery')), 'first pass delivered to the first tab')
  assert.ok(secondSpawn.written.some(chunk => chunk.includes('Second tab delivery queued mid-pump')), 'overlapping pump coalesced and delivered mid-pump work without a third pump')
}))

test('tempReviewer activation redirects to peek without changing activeTabId, tool panel ownership, or lastDockedToolSession, and rejects popout/browser/gitCursorContext', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.focusMainWindow(true)
  const first = await h.createMain()
  const tab1Id = first.activeTabId!
  const second = await h.request('desktop:create-tab', 'new', profile.id)
  const tab2Id = second.activeTabId!
  const tab2BrowserProfileId = second.tabs.find(tab => tab.id === tab2Id)!.browserProfileId!

  // Open a session-owned Git tool tab on tab-2:
  await h.request('desktop:tools-state', 420)
  const toolsBefore = await h.request<{ projects: Array<{ profileId: string; ownerId?: string; visible: boolean; tabs: Array<{ kind: string; ownerId?: string }> }> }>('desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  const pBefore = toolsBefore.projects.find(project => project.profileId === profile.id)!
  assert.equal(pBefore.ownerId, tab2BrowserProfileId)
  assert.equal(pBefore.visible, true)

  // Spawn a profile-scoped (hostTabId: null) temporary reviewer in the same workspace:
  const revId = await h.addBackgroundReviewer(profile.id, null)
  const revSpawn = h.spawns[h.spawns.length - 1]!
  revSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')

  // Attempting to activate the reviewer (e.g. notification click or direct IPC) must keep tab-2 active (not revId, not tab-1),
  // preserve tab-2's right-side panel ownership, and emit desktop:peek-reviewer-request with the resolved peekKey:
  const win = h.windowFor()
  const beforeMessages = win.messages.length
  const afterActivate = await h.request('desktop:activate-tab', revId)
  assert.equal(afterActivate.activeTabId, tab2Id, 'activeTabId stays on tab-2, never moving to reviewer or tab-1')
  assert.ok(
    win.messages.slice(beforeMessages).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === revId && msg.payload?.peekKey === tab2Id),
    'main sends desktop:peek-reviewer-request with tabId and resolved peekKey',
  )
  const toolsAfter = await h.request<{ projects: Array<{ profileId: string; ownerId?: string; visible: boolean }> }>('desktop:tools-state', 420)
  const pAfter = toolsAfter.projects.find(project => project.profileId === profile.id)!
  assert.equal(pAfter.ownerId, tab2BrowserProfileId, 'right-side panel stays owned by tab-2')
  assert.equal(pAfter.visible, true)
  assert.equal(afterActivate.tabs.find(tab => tab.id === revId)?.browserProfileId, undefined, 'tempReviewer does not allocate a browserProfileId')

  // Clicking File -> Close Session Tab (non-accelerator) while a hosted peek is focused must hide the peek via
  // desktop:hide-peek-request instead of closing the host session or routing through desktop:tab-shortcut-request,
  // and Restart/Unload Active Session must be disabled while the reviewer peek has focus:
  h.refreshAppMenu()
  await h.request('desktop:focused-peek-tab', revId)
  const findFileMenuItem = (label: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: (i: unknown, w: unknown, e?: { triggeredByAccelerator?: boolean }) => void }> }>
    const fileMenu = menu.find(item => item.label === 'File')!
    return fileMenu.submenu!.find(item => item.label === label)!
  }
  assert.equal(findFileMenuItem('Restart Active Session').enabled, false, 'Restart Active Session is disabled while a temporary reviewer peek has focus')
  assert.equal(findFileMenuItem('Unload Active Session').enabled, false, 'Unload Active Session is disabled while a temporary reviewer peek has focus')
  // Help -> Show Active Session Log targets the focused reviewer while a peek has focus:
  const findHelpMenuItem = (label: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: () => void }> }>
    const helpMenu = menu.find(item => item.label === 'Help')!
    return helpMenu.submenu!.find(item => item.label === label)!
  }
  const beforeLogShellCalls = h.shellCalls.length
  const showLogItem = findHelpMenuItem('Show Active Session Log')
  assert.equal(showLogItem.enabled, true, 'Show Active Session Log stays enabled while a temporary reviewer peek has focus')
  showLogItem.click?.()
  await waitFor(
    () => h.shellCalls.slice(beforeLogShellCalls).some(call => call.action === 'reveal' && call.target.endsWith(`${revId}.log`)),
    Boolean,
    'Show Active Session Log opens the focused reviewer log, not the host log',
  )
  const beforeHostedClose = win.messages.length
  findFileMenuItem('Close Session Tab').click?.({}, {}, { triggeredByAccelerator: false })
  await pause(50)
  assert.ok(
    win.messages.slice(beforeHostedClose).some(msg => msg.channel === 'desktop:hide-peek-request'),
    'hosted focused peek menu click sends dedicated desktop:hide-peek-request',
  )
  assert.equal(
    win.messages.slice(beforeHostedClose).some(msg => msg.channel === 'desktop:tab-shortcut-request'),
    false,
    'hosted focused peek menu click does not reuse desktop:tab-shortcut-request',
  )
  const afterHostedClose = await h.request('desktop:get-state')
  assert.ok(afterHostedClose.tabs.some(tab => tab.id === tab2Id), 'host tab-2 survives File -> Close Session Tab while hosted peek is focused')

  // While the peeked reviewer has focus in a focused main window, notifications from the regular host tab still fire
  // (only the focused reviewer's own notifications are suppressed), and clicking/activating the host transfers focus
  // back to the host in both main and renderer even when activeTabId is already tab2Id:
  ;(win as unknown as { isFocused: () => boolean }).isFocused = () => true
  await exitAndWaitForCompletionNotice(h, 1, 'regular host session completion still notifies while peeked reviewer has focus')
  const beforeHostRefocus = win.messages.length
  await h.request('desktop:activate-tab', tab2Id)
  assert.ok(
    win.messages.slice(beforeHostRefocus).some(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === tab2Id),
    'explicit activation of the already-active host clears reviewer focus in the renderer',
  )
  assert.equal(findFileMenuItem('Restart Active Session').enabled, true, 'Restart Active Session re-enables once focus returns to host')
  assert.equal(findFileMenuItem('Unload Active Session').enabled, true, 'Unload Active Session re-enables once focus returns to host')

  // Even when main already saw focusedPeekTabId === null (e.g. after switching to an intervening tab), explicit
  // regular-tab activation still emits desktop:clear-peek-focus-request so stale renderer focus cannot revive:
  const beforeSecondSelect = win.messages.length
  await h.request('desktop:activate-tab', tab1Id)
  assert.ok(
    win.messages.slice(beforeSecondSelect).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    'explicit regular-tab activation always emits desktop:clear-peek-focus-request',
  )
  await h.request('desktop:activate-tab', tab2Id)

  // Popped-out host A + active tab B: activating A's hosted reviewer selects A in the main window (so A + peeked reviewer
  // display in main instead of only raising A's detached window) and keeps tab-2's docked panel ownership:
  const revOf1 = await h.addBackgroundReviewer(profile.id, tab1Id)
  await h.request('desktop:pop-out-tab', tab1Id)
  await h.request('desktop:activate-tab', tab2Id)
  const beforePopoutRev = win.messages.length
  const afterPopoutRev = await h.request('desktop:activate-tab', revOf1)
  assert.equal(afterPopoutRev.activeTabId, tab1Id, 'activating reviewer of popped-out host A selects host A in main window')
  assert.ok(
    win.messages.slice(beforePopoutRev).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === revOf1 && msg.payload?.peekKey === tab1Id),
    'main emits desktop:peek-reviewer-request anchored to popped-out host A',
  )
  const toolsWithPopoutHost = await h.request<{ projects: Array<{ profileId: string; ownerId?: string }> }>('desktop:tools-state', 420)
  assert.equal(toolsWithPopoutHost.projects.find(project => project.profileId === profile.id)?.ownerId, tab2BrowserProfileId, 'docked right-side panel remains on tab-2 while popped-out host A is selected')
  await h.request('desktop:activate-tab', tab2Id)

  // Reject pop-out and show-browser-in-main for tempReviewer tabs:
  await assert.rejects(async () => h.request('desktop:pop-out-tab', revId), /cannot be opened in a separate window/)
  await assert.rejects(async () => h.request('desktop:browser-show-main', revId), /do not have a tools panel or browser/)

  // Pressing Enter in a tempReviewer must not attach the host's gitCursorContext:
  const writeResult = await h.request<{ gitCursorContextAttached: boolean }>('desktop:write-tab', revId, '\r', 'host diff excerpt')
  assert.equal(writeResult.gitCursorContextAttached, false)
  assert.equal(revSpawn.written.some(chunk => chunk.includes('host diff excerpt')), false)

  // Persisted tool layouts never include the tempReviewer:
  await h.flushToolPersistence()
  const savedTools = JSON.parse(await readFile(join(directory, 'workspace-tool-tabs-v2.json'), 'utf8')) as {
    projects: Array<{ profileId: string; layouts: Record<string, unknown> }>
  }
  const savedProject = savedTools.projects.find(project => project.profileId === profile.id)!
  assert.equal(revId in savedProject.layouts, false, 'tempReviewer id is never persisted as a tool panel layout owner')
  assert.equal(tab2BrowserProfileId in savedProject.layouts, true, 'host tab-2 layout is persisted')
}))

test('foreign-workspace activeTabId survives Close Session Tab menu while standalone focused peek enables shortcut, and activateProfile ignores tempReviewer when restoring', async () => fixture(async (h, directory) => {
  const ws1Dir = join(directory, 'ws1')
  const ws2Dir = join(directory, 'ws2')
  const ws3Dir = join(directory, 'ws3')
  await Promise.all([mkdir(ws1Dir, { recursive: true }), mkdir(ws2Dir, { recursive: true }), mkdir(ws3Dir, { recursive: true })])
  const ws1 = createWorkspaceProfile(ws1Dir)
  const ws2 = createWorkspaceProfile(ws2Dir)
  const ws3 = createWorkspaceProfile(ws3Dir)
  ws3.tabs = [{ title: 'Saved WS3', lastSessionId: SOURCE, active: true }]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws1.id }, { ...EMPTY_COPILOT_CAPABILITIES, supportedOptions: ['--resume', '--add-dir'] })
  h.createTestWindow()
  h.focusMainWindow(true)

  const ws1State = await h.createMain()
  const ws1TabId = ws1State.activeTabId!
  const ws2RevId = await h.addBackgroundReviewer(ws2.id, null)
  const ws3RevId = await h.addBackgroundReviewer(ws3.id, null)

  // With Copilot unresolved, switching to ws2 (which only has a standalone reviewer) retains ws1TabId as activeTabId.
  // activateProfile must refresh the native menu itself (no manual refreshAppMenu call here):
  h.refreshAppMenu()
  h.setUnresolvedCopilot()
  await h.request('desktop:activate-profile', ws2.id)
  const findMenuItem = (menuLabel: string, itemLabel: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: (i: unknown, w: unknown, e?: { triggeredByAccelerator?: boolean }) => void }> }>
    const top = menu.find(item => item.label === menuLabel)!
    return top.submenu!.find(item => item.label === itemLabel)!
  }
  const closeBeforeFocus = findMenuItem('File', 'Close Session Tab')
  assert.equal(closeBeforeFocus.enabled, false, 'activateProfile refreshes menu: Close Session Tab is disabled with foreign activeTabId and no focused peek')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'Restart Active Session is disabled with foreign activeTabId in an empty workspace')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, false, 'Unload Active Session is disabled with foreign activeTabId in an empty workspace')
  assert.equal(findMenuItem('Help', 'Show Active Session Log').enabled, false, 'Show Active Session Log is disabled with foreign activeTabId and no focused peek')
  closeBeforeFocus.click?.({}, {}, { triggeredByAccelerator: false })
  await pause(50)
  const afterDirectClick = await h.request('desktop:get-state')
  assert.ok(afterDirectClick.tabs.some(tab => tab.id === ws1TabId), 'retained foreign-workspace session survives Close Session Tab')

  // While the main window is focused on empty workspace ws2 (retaining ws1TabId as activeTabId), a completion event from
  // the hidden ws1 session is not treated as focused and still delivers its notification:
  const ws2Win = h.windowFor()
  ;(ws2Win as unknown as { isFocused: () => boolean }).isFocused = () => true
  await exitAndWaitForCompletionNotice(h, 0, 'completion from inactive workspace session notifies while main window is focused on an empty workspace')

  // Reporting focused standalone peek enables Close Session Tab (sending desktop:hide-peek-request) and Show Active
  // Session Log (targeting the standalone reviewer) while keeping Restart/Unload disabled and ws1TabId untouched:
  await h.request('desktop:focused-peek-tab', ws2RevId)
  const closeWithPeek = findMenuItem('File', 'Close Session Tab')
  assert.equal(closeWithPeek.enabled, true, 'Close Session Tab is enabled when standalone peek is focused')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'Restart stays disabled for focused standalone peek')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, false, 'Unload stays disabled for focused standalone peek')
  const standaloneLogItem = findMenuItem('Help', 'Show Active Session Log')
  assert.equal(standaloneLogItem.enabled, true, 'Show Active Session Log enables for focused standalone peek')
  const beforeStandaloneLog = h.shellCalls.length
  standaloneLogItem.click?.({}, {})
  await waitFor(
    () => h.shellCalls.slice(beforeStandaloneLog).some(call => call.action === 'reveal' && call.target.endsWith(`${ws2RevId}.log`)),
    Boolean,
    'Show Active Session Log opens the focused standalone reviewer log',
  )
  const win = h.windowFor()
  const beforeShortcut = win.messages.length
  closeWithPeek.click?.({}, {}, { triggeredByAccelerator: false })
  assert.ok(
    win.messages.slice(beforeShortcut).some(msg => msg.channel === 'desktop:hide-peek-request'),
    'standalone focused peek sends dedicated desktop:hide-peek-request to renderer',
  )
  const afterPeekShortcut = await h.request('desktop:get-state')
  assert.ok(afterPeekShortcut.tabs.some(tab => tab.id === ws1TabId), 'foreign-workspace session still survives standalone peek close shortcut')

  // Activating a ws1 reviewer while on empty ws2 switches back to ws1 and emits desktop:peek-reviewer-request
  // without emitting desktop:clear-peek-focus-request:
  const ws1RevId = await h.addBackgroundReviewer(ws1.id, ws1TabId)
  const beforeCrossWsPeek = win.messages.length
  const afterCrossWsPeek = await h.request('desktop:activate-tab', ws1RevId)
  assert.equal(afterCrossWsPeek.activeProfileId, ws1.id, 'cross-workspace reviewer click switches activeProfileId to ws1')
  assert.equal(afterCrossWsPeek.activeTabId, ws1TabId, 'cross-workspace reviewer click keeps ws1TabId as activeTabId')
  assert.ok(
    win.messages.slice(beforeCrossWsPeek).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws1RevId && msg.payload?.peekKey === ws1TabId),
    'cross-workspace reviewer click emits desktop:peek-reviewer-request',
  )
  assert.equal(
    win.messages.slice(beforeCrossWsPeek).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    false,
    'cross-workspace reviewer click does not emit desktop:clear-peek-focus-request',
  )

  // Switching back to ws2 and deliberately selecting ws1 via activateProfile emits desktop:clear-peek-focus-request
  // with ws1TabId (even though ws1TabId already belonged to ws1) and re-enables session menu items automatically:
  await h.request('desktop:activate-profile', ws2.id)
  const beforeDeliberateReturn = win.messages.length
  await h.request('desktop:activate-profile', ws1.id)
  assert.ok(
    win.messages.slice(beforeDeliberateReturn).some(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === ws1TabId),
    'deliberate activateProfile back to ws1 emits desktop:clear-peek-focus-request with ws1TabId',
  )
  assert.equal(findMenuItem('File', 'Close Session Tab').enabled, true, 'switching back to ws1 refreshes Close Session Tab back to enabled')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, true, 'switching back to ws1 re-enables Restart Active Session')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, true, 'switching back to ws1 re-enables Unload Active Session')
  assert.equal(findMenuItem('Help', 'Show Active Session Log').enabled, true, 'switching back to ws1 re-enables Show Active Session Log')

  // Overlap case: with a side chat focused in ws1, switch to a new empty ws2, then select ws1 while its
  // config write is still pending and immediately click ws1's reviewer. The clear-peek-focus-request must precede
  // desktop:peek-reviewer-request so the earlier workspace switch cannot cancel the later reviewer selection:
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws1.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, supportedOptions: ['--resume', '--add-dir', '--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
  const ws1SideState = await h.createSide(ws1, ws1TabId)
  const ws1SideTabId = ws1SideState.activeTabId!
  assert.notEqual(ws1SideTabId, ws1TabId)
  ws2.manualSessionStart = true
  h.setUnresolvedCopilot()
  assert.equal((await h.request('desktop:activate-profile', ws2.id)).activeTabId, null)
  let releaseConfigWrite!: () => void
  h.holdConfigWrite(new Promise<void>((resolve) => { releaseConfigWrite = resolve }))
  const beforeOverlap = win.messages.length
  const pendingProfileSwitch = h.request('desktop:activate-profile', ws1.id)
  await h.request('desktop:activate-tab', ws1RevId)
  releaseConfigWrite()
  await pendingProfileSwitch
  const overlapMessages = win.messages.slice(beforeOverlap)
  const clearIdx = overlapMessages.findIndex(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === ws1SideTabId)
  const peekIdx = overlapMessages.findIndex(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws1RevId && msg.payload?.peekKey === ws1TabId)
  assert.ok(clearIdx >= 0, 'overlap switch emits desktop:clear-peek-focus-request for retained side chat')
  assert.ok(peekIdx > clearIdx, 'reviewer peek request arrives after the earlier workspace switch clear-peek-focus-request')
  assert.equal(
    overlapMessages.slice(peekIdx + 1).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    false,
    'no delayed clear-peek-focus-request arrives after the reviewer peek request once persistConfig resolves',
  )

  // Switching to ws3 with Copilot resolved restores ws3's saved regular tab instead of activating ws3RevId.
  // If the user selects ws3's standalone reviewer while the workspace save is still pending, restoration carries that
  // peek synchronously when the restored host tab is published (before dormant-tab startup finishes), so a second
  // reviewer chosen via Reviewer Bar during saved-tab startup is never overwritten when startup completes:
  const ws3Rev2Id = await h.addBackgroundReviewer(ws3.id, null)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws2.id }, { ...EMPTY_COPILOT_CAPABILITIES, supportedOptions: ['--resume', '--add-dir'] })
  let releaseWs3Save!: () => void
  h.holdConfigWrite(new Promise<void>((resolve) => { releaseWs3Save = resolve }))
  let releaseWs3Spawn!: () => void
  h.blockSpawnPlan(new Promise<void>((resolve) => { releaseWs3Spawn = resolve }))
  const beforeWs3Restore = win.messages.length
  const pendingWs3 = h.request('desktop:activate-profile', ws3.id)
  await h.request('desktop:activate-tab', ws3RevId)
  assert.ok(
    win.messages.slice(beforeWs3Restore).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws3RevId && msg.payload?.peekKey === `profile:${ws3.id}`),
    'selecting standalone reviewer while ws3 save is pending initially peeks under profile:<ws3>',
  )
  releaseWs3Save()
  const restoredHostTab = await waitFor(
    async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.workspaceProfileId === ws3.id && !tab.tempReviewer),
    Boolean,
    'the restored host tab is published',
  )
  assert.equal(restoredHostTab?.title, 'Saved WS3', 'saved regular tab in ws3 is published before startup finishes')
  assert.ok(
    win.messages.slice(beforeWs3Restore).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws3RevId && msg.payload?.peekKey === restoredHostTab!.id),
    'restoring ws3 saved tab carries the pending standalone reviewer peek synchronously before startup completes',
  )
  // User selects a second reviewer via Reviewer Bar while the restored host tab is still starting:
  await h.request('desktop:focused-peek-tab', ws3Rev2Id)
  const afterSecondSeat = win.messages.length
  releaseWs3Spawn()
  const ws3State = await pendingWs3
  assert.notEqual(ws3State.activeTabId, ws3RevId, 'activateProfile never activates a background tempReviewer')
  assert.equal(ws3State.activeTabId, restoredHostTab!.id, 'saved regular tab in ws3 remains active')
  assert.equal(
    win.messages.slice(afterSecondSeat).some(msg => msg.channel === 'desktop:peek-reviewer-request'),
    false,
    'completing restored host startup does not reissue desktop:peek-reviewer-request for the earlier reviewer',
  )
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'focused second reviewer stays focused after ws3 tab startup')
  const beforeSecondLog = h.shellCalls.length
  findMenuItem('Help', 'Show Active Session Log').click?.({}, {})
  await waitFor(
    () => h.shellCalls.slice(beforeSecondLog).some(call => call.action === 'reveal' && call.target.endsWith(`${ws3Rev2Id}.log`)),
    Boolean,
    'Show Active Session Log targets the second reviewer selected during startup',
  )
}))

test('concurrent automation runs under one rule isolate single-run cancellation and send Ctrl+C to both on project pause', async () => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return
  const repo = join(directory, 'auto-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'a.txt'), 'one')
  plain('add', '.')
  plain('commit', '-qm', 'init')
  plain('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const head = plain('rev-parse', 'HEAD').trim()

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)

  const sharedRule = { id: randomUUID(), revision: randomUUID(), projectId: profile.id, repository: 'owner/repo' }
  const sessionIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']

  const waitForSpawnOrLaunchError = async (expectedCount: number, launchPromise: Promise<unknown>, label: string): Promise<void> => {
    let launchError: unknown = null
    let failed = false
    void launchPromise.catch((error) => {
      failed = true
      launchError = error
    })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (failed) throw launchError
      if (h.spawns.length === expectedCount) return
      await pause(20)
    }
    if (failed) throw launchError
    assert.fail(`Timed out waiting for ${label}`)
  }

  const startOneRun = async (idx: number, pid: number) => {
    let authorized = true
    const launch = h.launchRuleEvent(
      sharedRule,
      `github/owner/repo/issue/${idx + 1}`,
      String(idx + 1).repeat(64),
      `Investigate #${idx + 1}`,
      head,
      () => authorized,
    )
    void launch.catch(() => {})
    try {
      await waitForSpawnOrLaunchError(idx + 1, launch, `spawn ${idx + 1}`)
      const spawn = h.spawns[idx]!
      const stateNow = await h.request('desktop:get-state')
      const tabId = stateNow.tabs[idx]!.id
      const wtName = spawn.args.find((a) => a.startsWith('--worktree='))!.slice('--worktree='.length)
      const worktree = join(`${repo}.worktrees`, wtName)
      plain('worktree', 'add', '-q', '-b', wtName, worktree, 'HEAD')
      const sessionId = sessionIds[idx]!
      const log = join(directory, 'session-state', sessionId, 'events.jsonl')
      await mkdir(dirname(log), { recursive: true })
      await writeFile(log, JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } }) + '\n')
      await writeFile(join(dirname(log), `inuse.${pid}.lock`), '')
      h.configureBinding(tabId, pid, [pid])
      spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
      const receipt = await launch
      await pause(350)
      return { tabId, spawn, receipt, stopAuth: () => { authorized = false } }
    } catch (error) {
      authorized = false
      await launch.catch(() => {})
      throw error
    }
  }

  // (a) Two concurrent runs under the same rule.revision: interrupting run 1 leaves run 2 untouched.
  const run1 = await startOneRun(0, 7801)
  const run2 = await startOneRun(1, 7802)
  const beforeCancel1 = run1.spawn.written.length
  const beforeCancel2 = run2.spawn.written.length

  h.interruptAutomaticTurn(run1.tabId)
  assert.deepEqual(run1.spawn.written.slice(beforeCancel1), ['\x03'], 'timed-out/cancelled run 1 receives Ctrl+C')
  assert.deepEqual(run2.spawn.written.slice(beforeCancel2), [], 'sibling run 2 under the same rule is not cancelled')
  const afterSingleCancel = await h.request('desktop:get-state')
  assert.equal(afterSingleCancel.workflowDeliveries?.find((d) => d.sessionId === sessionIds[0])?.state, 'uncertain')
  assert.equal(afterSingleCancel.workflowDeliveries?.find((d) => d.sessionId === sessionIds[1])?.state, 'submitted')

  // (b) Project pause sends Ctrl+C to BOTH concurrent runs using each run's own sessionId.
  const sessionIdsB = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
  sessionIds[0] = sessionIdsB[0]!
  sessionIds[1] = sessionIdsB[1]!
  // End run2's previous turn first so project has 2 free automatic slots again:
  h.pauseAutomaticProject(profile.id)
  assert.deepEqual(run2.spawn.written.slice(beforeCancel2), ['\x03'], 'project pause sends Ctrl+C to active run 2')

  // Launch two fresh concurrent runs under one rule and pause the project while both are active:
  await h.request('desktop:close-tab', run1.tabId)
  await h.request('desktop:close-tab', run2.tabId)
  h.spawns.length = 0
  const runA = await startOneRun(0, 7803)
  const runB = await startOneRun(1, 7804)
  const beforePauseA = runA.spawn.written.length
  const beforePauseB = runB.spawn.written.length
  h.pauseAutomaticProject(profile.id)
  assert.deepEqual(runA.spawn.written.slice(beforePauseA), ['\x03'], 'project pause interrupts concurrent run A')
  assert.deepEqual(runB.spawn.written.slice(beforePauseB), ['\x03'], 'project pause interrupts concurrent run B')
  runA.stopAuth()
  runB.stopAuth()
}))

test('a sweep while a PR review is saving its reservation leaves that review alone, and a failed save forgets it', async () => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return
  const bare = join(directory, 'origin.git')
  const repo = join(directory, 'review-project')
  await mkdir(bare, { recursive: true })
  await mkdir(repo, { recursive: true })
  execFileSync(gitExe.path, ['init', '--bare', '-q', bare])
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'file.txt'), 'base\n')
  plain('add', '.')
  plain('commit', '-qm', 'base')
  const baseSha = plain('rev-parse', 'HEAD').trim()
  plain('checkout', '-qb', 'pr-42')
  await writeFile(join(repo, 'file.txt'), 'pr change\n')
  plain('add', '.')
  plain('commit', '-qm', 'pr head')
  const headSha = plain('rev-parse', 'HEAD').trim()
  plain('push', '-q', bare, 'main:refs/heads/main', 'pr-42:refs/pull/42/head')
  execFileSync(gitExe.path, ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: bare })
  plain('checkout', '-q', 'main')
  plain('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  h.setProjectOriginOverride(bare)
  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await h.createMain()
  h.setGithubApi(async (path) => {
    if (path === 'user') return { id: 77, login: 'me' }
    if (path === 'repos/owner/repo/pulls/42') {
      return { state: 'open', merged: false, user: { id: 77, login: 'me' },
        head: { sha: headSha, ref: 'pr-42', repo: { full_name: 'owner/repo' } }, base: { sha: baseSha, ref: 'main', repo: { full_name: 'owner/repo' } } }
    }
    return [[]]
  })
  const waitFor = async (probe: () => boolean | Promise<boolean>, label: string): Promise<void> => {
    const deadline = Date.now() + 30_000
    while (!(await probe())) { if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`); await pause(20) }
  }

  // The reservation is recorded in memory, then saved: the sweep runs while that save is held.
  const release = h.holdReservationSaveForTest()
  const review = h.startPrReviewForTest('https://github.com/owner/repo/pull/42', profile.id)
  void review.catch(() => {})
  await waitFor(() => h.reviewReservationIdsForTest().length === 1, 'the reservation is recorded')
  const [launchId] = h.reviewReservationIdsForTest()
  await h.sweepReviewerAreasForTest()
  assert.deepEqual(h.reviewReservationIdsForTest(), [launchId], 'the sweep left the starting review its reservation')
  assert.ok(h.reviewLaunchIdsForTest().live.includes(launchId!))
  release()
  await waitFor(() => h.spawns.length === 2, 'the review session starts')
  const reviewTab = (await h.request('desktop:get-state')).tabs.find((tab) => tab.reviewer)!
  await h.request('desktop:close-tab', reviewTab.id)
  await assert.rejects(review)
  await waitFor(() => h.reviewReservationIdsForTest().length === 0, 'the closed review is swept')

  // A save that fails leaves the launch in neither set, so nothing is held for a review that never started.
  const before = h.reviewLaunchIdsForTest()
  const fail = h.holdReservationSaveForTest(true)
  const failing = h.startPrReviewForTest('https://github.com/owner/repo/pull/42', profile.id)
  void failing.catch(() => {})
  await waitFor(() => h.reviewReservationIdsForTest().length === 1, 'the second reservation is recorded')
  fail()
  await assert.rejects(failing, /The disk is full/)
  assert.deepEqual(h.reviewReservationIdsForTest(), [])
  assert.deepEqual(h.reviewLaunchIdsForTest(), before)
}))

test('sandboxed PR review tabs enforce full isolation, provenance checks, close cleanup, and legacy startup filtering', async () => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return
  const bare = join(directory, 'origin.git')
  const repo = join(directory, 'review-project')
  await mkdir(bare, { recursive: true })
  await mkdir(repo, { recursive: true })
  execFileSync(gitExe.path, ['init', '--bare', '-q', bare])
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'file.txt'), 'base\n')
  plain('add', '.')
  plain('commit', '-qm', 'base')
  const baseSha = plain('rev-parse', 'HEAD').trim()
  plain('checkout', '-qb', 'pr-42')
  await writeFile(join(repo, 'file.txt'), 'pr change\n')
  plain('add', '.')
  plain('commit', '-qm', 'pr head')
  const headSha = plain('rev-parse', 'HEAD').trim()
  plain('push', '-q', bare, 'main:refs/heads/main', 'pr-42:refs/pull/42/head')
  execFileSync(gitExe.path, ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: bare })
  plain('checkout', '-q', 'main')
  plain('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  h.setProjectOriginOverride(bare)

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await h.startTestDesktopControl()

  // Open a normal host tab first so we can verify persistProfileTabs active fallback and tool isolation:
  const hostState = await h.createMain()
  const hostTabId = hostState.activeTabId!
  assert.ok(hostState.tabs[0]?.browserProfileId, 'normal tab allocates a browserProfileId')

  h.setGithubApi(async (path) => {
    if (path === 'user') return { id: 77, login: 'me' }
    if (path === 'repos/owner/repo/pulls/42') {
      return {
        state: 'open',
        merged: false,
        user: { id: 77, login: 'me' },
        head: { sha: headSha, ref: 'pr-42', repo: { full_name: 'owner/repo' } },
        base: { sha: baseSha, ref: 'main', repo: { full_name: 'owner/repo' } },
      }
    }
    return [[]]
  })

  const waitSlow = async <T>(probe: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> => {
    const deadline = Date.now() + 30_000
    for (;;) {
      const value = await probe()
      if (accept(value)) return value
      if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`)
      await pause(40)
    }
  }

  try {
    const reviewPromise = h.startPrReviewForTest('https://github.com/owner/repo/pull/42', profile.id)
    void reviewPromise.catch(() => {})
    await waitSlow(async () => h.spawns.length, (n) => n === 2, 'sandboxed PR review spawns CLI')
    const revSpawn = h.spawns[1]!
    const midState = await h.request('desktop:get-state')
    const revTab = midState.tabs.find((t) => t.id !== hostTabId)!
    const reviewSessionId = revTab.lastSessionId!
    assert.ok(reviewSessionId, 'sandboxed reviewer receives a deterministic sessionId')
    assert.equal(revTab.reviewer, true, 'startPrReview marks tab.reviewer = true')
    assert.equal(revTab.canFork, false, 'sandboxed reviewer sets canFork = false')
    assert.equal(revTab.browserProfileId, undefined, 'sandboxed reviewer never allocates a browserProfileId')

    // Bind the reviewer session inside its own reviewer COPILOT_HOME so startPrReview completes enrollment:
    const reviewerHome = revSpawn.env?.COPILOT_HOME!
    assert.ok(reviewerHome, 'sandboxed reviewer uses isolated COPILOT_HOME')
    const revLog = join(reviewerHome, 'session-state', reviewSessionId, 'events.jsonl')
    await mkdir(dirname(revLog), { recursive: true })
    await writeFile(revLog, JSON.stringify({ type: 'session.start', data: { sessionId: reviewSessionId, startTime: new Date().toISOString(), context: { cwd: revSpawn.cwd } } }) + '\n')
    await writeFile(join(dirname(revLog), 'inuse.8842.lock'), '')
    h.configureBinding(revTab.id, 8842, [8842], revSpawn.env)
    await h.refreshRecords(revTab.id)
    revSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await reviewPromise
    await pause(350)

    // No browser bridge endpoint file was created for the sandboxed reviewer tab:
    const bridgeFiles = await readdir(join(directory, 'browser-sessions')).catch(() => [] as string[])
    assert.equal(bridgeFiles.some((entry) => entry.includes(revTab.id)), false, 'sandboxed reviewer never starts a browser bridge')

    // Persisted desktop.json omits tab.reviewer and falls back active=true onto the surviving regular host tab:
    await h.flushConfig()
    const savedConfig = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    const savedTabs = savedConfig.profiles.find((p) => p.id === profile.id)!.tabs
    assert.equal(savedTabs.length, 1, 'sandboxed reviewer tab is never persisted to desktop.json')
    assert.equal(savedTabs[0]?.active, true, 'persistProfileTabs falls back active=true to regular workspace tab')

    // Reject restart, unload (preserving held input!), forkSideChat (both reviewer and tempReviewer), popOut, browser-show-main, desktop-control, and gitCursorContext:
    h.seedHeldInputForTest(revTab.id, ['buffered-key'])
    await assert.rejects(() => h.request('desktop:unload-tab', revTab.id), /cannot be unloaded/)
    assert.deepEqual(h.readHeldInputForTest(revTab.id), ['buffered-key'], 'rejected unload-tab does not cancel held input')
    h.seedHeldInputForTest(revTab.id, [])

    await assert.rejects(() => h.request('desktop:restart-tab', revTab.id), /cannot be restarted/)
    await assert.rejects(() => h.request('desktop:fork-side-chat', revTab.id, reviewSessionId, 'Fork'), /Select a local main Copilot, Claude Code or Codex session/)
    const tempRevId = await h.addBackgroundReviewer(profile.id, hostTabId)
    await assert.rejects(() => h.request('desktop:fork-side-chat', tempRevId, reviewSessionId, 'Fork'), /Select a local main Copilot, Claude Code or Codex session/)
    await assert.rejects(async () => h.request('desktop:pop-out-tab', revTab.id), /cannot be opened in a separate window/)
    await assert.rejects(async () => h.request('desktop:browser-show-main', revTab.id), /do not have a tools panel or browser/)
    await assert.rejects(async () => h.request('desktop:desktop-control-set', revTab.id, true), /sandboxed|Allow desktop control/i)
    const writeRes = await h.request<{ gitCursorContextAttached: boolean }>('desktop:write-tab', revTab.id, '\r', 'secret host diff')
    assert.equal(writeRes.gitCursorContextAttached, false)
    assert.equal(revSpawn.written.some((chunk) => chunk.includes('secret host diff')), false)

    // Menu items Restart Active Session and Unload Active Session are disabled when the sandboxed reviewer is active:
    h.focusMainWindow(true)
    await h.request('desktop:activate-tab', revTab.id)
    h.refreshAppMenu()
    const findMenuItem = (menuLabel: string, itemLabel: string) => {
      const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean }> }>
      return menu.find((item) => item.label === menuLabel)!.submenu!.find((item) => item.label === itemLabel)!
    }
    assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false)
    assert.equal(findMenuItem('File', 'Unload Active Session').enabled, false)

    // Follow-up provenance guard: followups.authorized(grant) is true while bound to the exact sandboxed tab/session,
    // and immediately becomes false + revokes grant & cleans up the reviewer area when the reviewer tab is closed:
    const followups = await h.openFollowupsForTest()
    const revGrant = followups.list().find((g) => g.role === 'reviewer')!
    assert.ok(revGrant?.enabled)
    assert.equal(followups.authorized(revGrant), true)
    const reservationsBeforeClose = h.reservationList()
    assert.equal(reservationsBeforeClose.length, 1)
    const reviewerCheckoutPath = reservationsBeforeClose[0]!.checkout

    await h.request('desktop:close-tab', revTab.id)
    assert.equal(h.reviewerTaskHas(revGrant.taskId), false, 'closing tab.reviewer immediately clears reviewerTasks provenance')
    assert.equal(followups.grant(revGrant.id)?.enabled, false, 'closing tab.reviewer immediately disables its reviewer grant')
    assert.equal(followups.authorized(revGrant), false, 'reviewer grant is no longer authorized after tab close')

    // Wait for sweepReviewerAreas triggered by closeSessionTab to remove the reviewer checkout and release the reservation:
    await waitSlow(async () => h.reservationList().length, (n) => n === 0, 'sweepReviewerAreas releases closed reviewer reservation')
    assert.equal(existsSync(reviewerCheckoutPath), false, 'closed reviewer worktree directory is removed')

    // Provenance guard after tab close: even if a regular tab reuses reviewSessionId in the reviewer checkout path,
    // followupPermission and role:'reviewer' re-enrollment are rejected because reviewerTasks no longer authorizes it:
    await h.request('desktop:close-tab', tempRevId)
    await h.request('desktop:close-tab', hostTabId)

    // Legacy startup provenance filter: if an older version persisted a reviewer sessionId in desktop.json (both in an
    // active workspace that becomes empty and an inactive workspace), restoreSavedWorkspaceTabs filters them out,
    // opens a fresh default tab ONLY for the emptied active workspace, leaves the emptied inactive workspace without
    // spawning a tab, and persists cleaned empty profile.tabs!
    const inactiveRepo = join(directory, 'inactive-project')
    await mkdir(inactiveRepo, { recursive: true })
    const inactiveProfile = createWorkspaceProfile(inactiveRepo, 'default')
    profile.tabs = [{ title: 'Review #42', lastSessionId: reviewSessionId, active: true }]
    inactiveProfile.tabs = [{ title: 'Review #42', lastSessionId: reviewSessionId, active: true }]
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, inactiveProfile], activeProfileId: profile.id }, capabilities)
    const spawnsBeforeRestore = h.spawns.length
    await h.restoreSaved()
    await h.flushConfig()

    const afterLegacyRestore = await h.request('desktop:get-state')
    assert.equal(
      afterLegacyRestore.tabs.some((t) => t.lastSessionId === reviewSessionId || t.title === 'Review #42'),
      false,
      'legacy saved reviewer tabs are filtered out on startup restore',
    )
    assert.equal(
      afterLegacyRestore.tabs.filter((t) => t.workspaceProfileId === profile.id).length,
      1,
      'emptied active workspace falls through to opening one fresh default tab',
    )
    assert.equal(
      afterLegacyRestore.tabs.filter((t) => t.workspaceProfileId === inactiveProfile.id).length,
      0,
      'emptied inactive workspace does not spawn a live tab during background restore',
    )
    assert.equal(h.spawns.length - spawnsBeforeRestore, 1, 'only the active workspace spawned a fresh session')
    const cleanedConfig = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(cleanedConfig.profiles.find((p) => p.id === inactiveProfile.id)?.tabs, [], 'cleaned inactive profile.tabs is persisted')
    assert.equal(
      cleanedConfig.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === reviewSessionId),
      false,
      'cleaned active profile.tabs no longer contains the legacy reviewer sessionId',
    )

    // Unbound pre-beforePaste legacy crash handling:
    // 1) An unbound reservation whose isolated <root>/home/session-state/<uuid> exists has reviewer-specific evidence
    //    and is removed on startup restore.
    // 2) An ambiguous same-title saved tab ("Review #99" with autoTitle: false, launchWorktree: false, and no
    //    events.jsonl yet — e.g., an ordinary New Session tab saved before its first prompt alongside an unbound PR #99
    //    reservation) is RETAINED in the saved profile as dormant while withholding automatic launch on startup.
    // 3) A genuine user session stored in normal COPILOT_HOME/session-state/<uuid>/events.jsonl named "Review #99"
    //    is preserved and still eligible for automatic startup launch!
    for (const openTab of (await h.request('desktop:get-state')).tabs) {
      await h.request('desktop:close-tab', openTab.id)
    }
    const isolatedUnboundUuid = '11111111-2222-4333-8444-555555555555'
    const ambiguousSameTitleUuid = '22222222-3333-4444-8555-666666666666'
    const genuineUserUuid = '33333333-4444-4555-8666-777777777777'

    // First verify:
    // - Launch 0 where saveSettingsAtStartup FAILS (ENOSPC): sweepReviewerAreas preserves BOTH a task-bound
    //   reservation without a follow-up grant AND an unbound reservation on disk while desktop.json remains unsaved.
    // - Launch 1 where Copilot CLI resolution FAILS (restoreSaved does nothing) and saveSettingsAtStartup succeeds:
    //   desktop.json removes both the task-bound and isolated-home reviewer tabs and persists withholdAutoStart: true
    //   BEFORE sweepReviewerAreas releases all three reservations!
    const boundNoFollowupUuid = '44444444-5555-4666-8777-888888888888'
    profile.tabs = [
      { title: 'Review #97', lastSessionId: boundNoFollowupUuid, autoTitle: false, launchWorktree: false },
      { title: 'Review #98', lastSessionId: isolatedUnboundUuid, autoTitle: false, launchWorktree: false },
      { title: 'Review #99', lastSessionId: ambiguousSameTitleUuid, autoTitle: false, launchWorktree: false, active: true },
    ]
    await (await import('./desktop-config.js')).writeDesktopConfig(join(directory, 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG,
      profiles: [profile],
      activeProfileId: profile.id,
    })
    await h.resetRuntimeForColdStartForTest()
    await h.seedUnboundReviewReservationForTest({ number: 97, projectPath: repo, boundTaskSessionId: boundNoFollowupUuid, profileId: profile.id })
    await h.seedUnboundReviewReservationForTest({ number: 98, projectPath: repo, isolatedSessionId: isolatedUnboundUuid })
    await h.seedUnboundReviewReservationForTest({ number: 99, projectPath: repo, isolatedSessionId: null })

    // First verify mid-run sweep gap: if backup is restored & removed while Desktop is still running,
    // periodic sweep still holds reservations until startup/reload reads and saves the sanitized config.
    const validRawConfig = await readFile(join(directory, 'desktop.json'), 'utf8')
    await writeFile(join(directory, 'desktop.json'), validRawConfig + '\n<<<corrupt-tail>>>')
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnCorruptLaunch = await h.runStartupConfigAndSweepForTest({ earlySweepBeforeConfigRead: true })
    assert.ok(recoveryOnCorruptLaunch.hold, 'corrupt desktop.json was preserved under a settings recovery hold')
    assert.equal(recoveryOnCorruptLaunch.writesBlocked, false, 'settings writes are allowed while recovery hold is active')
    assert.equal(h.reservationList().length, 3, 'early pre-read sweep and recovery-hold launch both preserve all reviewer reservations')

    // Re-create the active recovery-hold state (fallback desktop.json with current lastRunVersion + backup file + marker)
    // and test TWO recovery paths:
    // Path A: Mid-run sweep after backup removal holds reservations until restart.
    const fallbackSavedOnCorruptLaunch = await readFile(join(directory, 'desktop.json'), 'utf8')
    await writeFile(join(directory, 'desktop.json'), validRawConfig)
    await rm(recoveryOnCorruptLaunch.hold!, { force: true })
    await h.sweepReviewerAreasForTest()
    assert.equal(h.reservationList().length, 3, 'mid-run sweep after backup removal still holds reservations until config is reloaded')

    // Path B: Overlap during startup itself — fallback desktop.json (already recording current app version!) is read first,
    // then between readDesktopConfig and resolveConfigRecovery the user replaces desktop.json with the repaired config
    // (also recording current app version, so saveSettingsAtStartup would skip writing if not re-read & sanitized!) and
    // removes the backup:
    await writeFile(join(directory, 'desktop.json'), validRawConfig + '\n<<<corrupt-tail-2>>>')
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnCorruptLaunch2 = await h.runStartupConfigAndSweepForTest()
    assert.ok(recoveryOnCorruptLaunch2.hold, 'second corrupt launch established recovery hold with current-version fallback desktop.json')
    const repairedSameVersionRaw = JSON.stringify({
      ...JSON.parse(fallbackSavedOnCorruptLaunch),
      profiles: [profile],
      activeProfileId: profile.id,
    }, null, 2) + '\n'

    // Simulate Launch 0 where restoration happens BETWEEN readDesktopConfig and resolveConfigRecovery, AND save fails (ENOSPC):
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    h.setUnresolvedCopilot()
    await h.runStartupConfigAndSweepForTest({
      failSave: true,
      betweenReadAndRecovery: async () => {
        await writeFile(join(directory, 'desktop.json'), repairedSameVersionRaw)
        await rm(recoveryOnCorruptLaunch2.hold!, { force: true })
      },
    })
    assert.equal(h.reservationList().length, 3, 'failed startup settings write after mid-startup recovery overlap keeps all 3 reservations')

    // Verify BOTH post-backup partial-restore transitions when the live file matches the backup:
    // (1) After a move (`rename`), recreating desktop.json from the backup (identical corrupt bytes) before
    //     repairing it still blocks settings writes instead of overwriting the recreated file with defaults:
    const corruptBeforeMove = validRawConfig + '\n<<<corrupt-tail-3>>>'
    await writeFile(join(directory, 'desktop.json'), corruptBeforeMove)
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnMovedSameBytes = await h.runStartupConfigAndSweepForTest({
      afterBackupRename: async () => {
        await writeFile(join(directory, 'desktop.json'), corruptBeforeMove)
      },
    })
    assert.ok(recoveryOnMovedSameBytes.hold, 'moved backup is held')
    assert.equal(recoveryOnMovedSameBytes.writesBlocked, true, 'settings writes are blocked when desktop.json is recreated from backup after move')
    assert.equal(recoveryOnMovedSameBytes.newlyPreserved, false)
    assert.equal(await readFile(join(directory, 'desktop.json'), 'utf8'), corruptBeforeMove, 'recreated desktop.json remains untouched on disk')
    assert.equal(h.reservationList().length, 3, 'all 3 reviewer reservations remain held after post-move recreation')
    await rm(recoveryOnMovedSameBytes.hold!, { force: true })

    // (2) When `rename` fails transiently (`EBUSY`) and fallback `copyFile` captures new incomplete restore
    //     bytes (so live file == backup, yet both differ from pre-move bytes), startup still blocks writes:
    const partialPostRenameRaw = '{\n  "profiles": [\n    { "path": "incomplete'
    await writeFile(join(directory, 'desktop.json'), validRawConfig + '\n<<<corrupt-tail-4>>>')
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnCorruptLaunch3 = await h.runStartupConfigAndSweepForTest({
      beforeFallbackCopy: async () => {
        await writeFile(join(directory, 'desktop.json'), partialPostRenameRaw)
      },
    })
    assert.ok(recoveryOnCorruptLaunch3.hold, 'copied backup is held')
    assert.equal(recoveryOnCorruptLaunch3.writesBlocked, true, 'settings writes are blocked when fallback copy captures new partial restore bytes')
    assert.equal(recoveryOnCorruptLaunch3.newlyPreserved, false)
    assert.equal(await readFile(join(directory, 'desktop.json'), 'utf8'), partialPostRenameRaw, 'in-progress partial restore bytes remain untouched on disk')
    assert.equal(h.reservationList().length, 3, 'all 3 reviewer reservations remain held while partial restore is in progress')

    // (2b) Distinct malformed UTF-8 byte sequences (`7b 80` vs `7b 81`) both decode to `"{\uFFFD"` in UTF-8,
    //      yet raw Buffer comparison detects the replacement before fallback `copyFile` and blocks writes:
    await rm(recoveryOnCorruptLaunch3.hold!, { force: true })
    await writeFile(join(directory, 'desktop.json'), Buffer.from([0x7b, 0x80]))
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnMalformedByteShift = await h.runStartupConfigAndSweepForTest({
      beforeFallbackCopy: async () => {
        await writeFile(join(directory, 'desktop.json'), Buffer.from([0x7b, 0x81]))
      },
    })
    assert.ok(recoveryOnMalformedByteShift.hold, 'copied backup for 7b 81 is held')
    assert.equal(recoveryOnMalformedByteShift.writesBlocked, true, 'raw byte comparison blocks fallback write on 7b 80 -> 7b 81')
    assert.equal((await readFile(join(directory, 'desktop.json'))).equals(Buffer.from([0x7b, 0x81])), true, 'live 7b 81 bytes are not overwritten with defaults')
    assert.equal(h.reservationList().length, 3, 'all 3 reviewer reservations remain held after malformed-byte change')
    await rm(recoveryOnMalformedByteShift.hold!, { force: true })

    // (2c) If a valid restore arrives AFTER `loadDesktopConfigWithRecovery` moved the corrupt file aside
    //      and BEFORE `saveSettingsAtStartup` publishes fallback defaults, exclusive create (`COPYFILE_EXCL`)
    //      refuses to clobber the restored file, retains the recovery hold, and reloads & sanitizes the restore:
    const lateRestoredWithCustomTabsRaw = JSON.stringify({
      ...JSON.parse(repairedSameVersionRaw),
      lastRunVersion: null,
      maxSessionTabs: 17,
    }, null, 2) + '\n'
    await writeFile(join(directory, 'desktop.json'), validRawConfig + '\n<<<corrupt-tail-5>>>')
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnLateRestoreBeforeSave = await h.runStartupConfigAndSweepForTest({
      betweenLoadAndStartupSave: async () => {
        await writeFile(join(directory, 'desktop.json'), lateRestoredWithCustomTabsRaw)
      },
    })
    assert.ok(recoveryOnLateRestoreBeforeSave.hold, 'moved backup hold is retained when late restore wins before startup save')
    assert.equal(recoveryOnLateRestoreBeforeSave.writesBlocked, false)
    const savedAfterLateRestore = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(savedAfterLateRestore.maxSessionTabs, 17, 'restored maxSessionTabs=17 was preserved instead of default 20')
    assert.equal(savedAfterLateRestore.activeProfileId, profile.id, 'late restore profile was reloaded into desktopConfig')
    assert.equal(
      savedAfterLateRestore.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === ambiguousSameTitleUuid && t.withholdAutoStart === true),
      true,
      'late restore tabs were sanitized before saving',
    )
    assert.equal(h.reservationList().length, 3, 'recovery hold stays active until the moved corrupt backup is removed')
    await rm(recoveryOnLateRestoreBeforeSave.hold!, { force: true })

    // (2d) When `rename` fails with `EBUSY` so the copy fallback leaves an existing destination, startup
    //      defers publishing defaults and retains the recovery hold, so a restore arriving after recovery
    //      (`maxSessionTabs: 17`) is never overwritten with defaults (`20`):
    await writeFile(join(directory, 'desktop.json'), validRawConfig + '\n<<<corrupt-tail-6>>>')
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const recoveryOnCopyThenLateRestore = await h.runStartupConfigAndSweepForTest({
      beforeFallbackCopy: async () => {},
      betweenLoadAndStartupSave: async () => {
        await writeFile(join(directory, 'desktop.json'), lateRestoredWithCustomTabsRaw)
      },
    })
    assert.ok(recoveryOnCopyThenLateRestore.hold, 'copied backup hold is retained when copy fallback leaves destination')
    assert.equal(recoveryOnCopyThenLateRestore.writesBlocked, true, 'publishing defaults is deferred when copy fallback leaves destination')
    const onDiskAfterCopyLateRestore = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(onDiskAfterCopyLateRestore.maxSessionTabs, 17, 'restored maxSessionTabs=17 was not replaced with default 20')
    assert.equal(h.reservationList().length, 3, 'all 3 reviewer reservations remain held under copy-fallback hold')

    await writeFile(join(directory, 'desktop.json'), partialPostRenameRaw)
    await h.resetRuntimeForColdStartForTest()
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    h.setUnresolvedCopilot()
    const spawnsBeforeUnresolvedLaunch = h.spawns.length
    const recoveryAfterCompletedRestore = await h.runStartupConfigAndSweepForTest({
      afterRecoveryRevalidation: async () => {
        await writeFile(join(directory, 'desktop.json'), repairedSameVersionRaw)
        await rm(recoveryOnCopyThenLateRestore.hold!, { force: true })
      },
    })
    assert.deepEqual(
      recoveryAfterCompletedRestore,
      { hold: null, writesBlocked: false, newlyPreserved: false },
      'completed restore is not moved into a new .corrupt backup',
    )
    assert.deepEqual(
      (await readdir(directory)).filter((name) => name.includes('.corrupt-')),
      [],
      'no .corrupt backup files remain after completed restore',
    )
    await h.restoreSaved()
    await h.flushConfig()
    assert.equal(h.spawns.length, spawnsBeforeUnresolvedLaunch, 'unresolved Launch 1 spawns zero CLI processes')
    assert.equal(h.reservationList().length, 0, 'Launch 1 sweep released reservations after settings write succeeded')
    const savedAfterUnresolvedLaunch = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(savedAfterUnresolvedLaunch.activeProfileId, profile.id, 'restored activeProfileId was loaded instead of defaults')
    assert.equal(
      savedAfterUnresolvedLaunch.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === boundNoFollowupUuid),
      false,
      'Launch 1 removed task-bound reviewer tab without follow-up grant after surviving Launch 0 failed save',
    )
    assert.equal(
      savedAfterUnresolvedLaunch.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === isolatedUnboundUuid),
      false,
      'unresolved Launch 1 removed confirmed isolated-home reviewer tab before sweep',
    )
    assert.equal(
      savedAfterUnresolvedLaunch.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === ambiguousSameTitleUuid && t.withholdAutoStart === true),
      true,
      'unresolved Launch 1 persisted withholdAutoStart: true onto desktop.json before sweep',
    )

    // Cold Launch 2 when Copilot CLI resolution SUCCEEDS (after reservations are already gone on disk):
    // the persisted withholdAutoStart restriction keeps the tab dormant with zero CLI spawns,
    // until the person explicitly clicks Resume (desktop:restart-tab), which clears withholdAutoStart!
    await h.resetRuntimeForColdStartForTest()
    await h.runStartupConfigAndSweepForTest()
    const reloadedConfig = await (await import('./desktop-config.js')).readDesktopConfig(join(directory, 'desktop.json'))
    h.configure(reloadedConfig, capabilities)
    const spawnsBeforeSecondColdStart = h.spawns.length
    await h.restoreSaved()
    await h.flushConfig()
    const afterSecondColdStart = await h.request('desktop:get-state')
    const secondColdTab = afterSecondColdStart.tabs.find((t) => t.lastSessionId === ambiguousSameTitleUuid)
    assert.ok(secondColdTab, 'ambiguous tab remains listed on second cold start after reservation sweep')
    assert.equal(secondColdTab?.status, 'dormant', 'second cold start keeps tab dormant even after reservation was swept on unresolved Launch 1')
    assert.equal(h.spawns.length, spawnsBeforeSecondColdStart, 'second cold start spawns zero CLI processes without explicit Resume')
    await h.request('desktop:restart-tab', secondColdTab!.id)
    await h.flushConfig()
    assert.equal(h.spawns.length - spawnsBeforeSecondColdStart, 1, 'explicit Resume launches the session')
    const savedAfterExplicitResume = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(
      savedAfterExplicitResume.profiles.find((p) => p.id === profile.id)?.tabs.find((t) => t.lastSessionId === ambiguousSameTitleUuid)?.withholdAutoStart,
      undefined,
      'explicit Resume clears withholdAutoStart in desktop.json',
    )

    // Next verify mixed restore alongside a genuine stored user session named "Review #99":
    for (const openTab of (await h.request('desktop:get-state')).tabs) {
      await h.request('desktop:close-tab', openTab.id)
    }
    await h.seedUnboundReviewReservationForTest({ number: 99, projectPath: repo, isolatedSessionId: null })
    const genuineLog = join(directory, 'session-state', genuineUserUuid, 'events.jsonl')
    await mkdir(dirname(genuineLog), { recursive: true })
    await writeFile(genuineLog, JSON.stringify({ type: 'session.start', data: { sessionId: genuineUserUuid, startTime: new Date().toISOString(), context: { cwd: repo } } }) + '\n')

    profile.tabs = [
      { title: 'Review #99', lastSessionId: ambiguousSameTitleUuid, autoTitle: false, launchWorktree: false, active: true },
      { title: 'Review #99', lastSessionId: genuineUserUuid, autoTitle: false, launchWorktree: false },
    ]
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
    const spawnsBeforeMixed = h.spawns.length
    await h.restoreSaved()
    await h.flushConfig()
    const afterMixedRestore = await h.request('desktop:get-state')
    assert.equal(afterMixedRestore.tabs.find((t) => t.lastSessionId === ambiguousSameTitleUuid)?.status, 'dormant', 'ambiguous tab stays dormant')
    assert.equal(afterMixedRestore.tabs.some((t) => t.lastSessionId === genuineUserUuid), true, 'genuine stored user session titled Review #99 is preserved')
    assert.equal(h.spawns.length - spawnsBeforeMixed, 1, 'non-ambiguous stored user session starts automatically')
    await h.sweepReviewerAreasForTest()

    // Finally verify startup resilience when `workflows.sqlite` contains a malformed unrelated task row
    // alongside a valid bound reviewer reservation (and when task session lookup itself fails):
    for (const openTab of (await h.request('desktop:get-state')).tabs) {
      await h.request('desktop:close-tab', openTab.id)
    }
    await h.flushConfig()
    const boundMalformedTestUuid = '88888888-8888-4888-8888-888888888888'
    await h.seedUnboundReviewReservationForTest({
      number: 96,
      projectPath: repo,
      boundTaskSessionId: boundMalformedTestUuid,
      profileId: profile.id,
    })
    profile.tabs = [
      { title: 'Review #96', lastSessionId: boundMalformedTestUuid, autoTitle: false, launchWorktree: false },
      { title: 'Review #99', lastSessionId: genuineUserUuid, autoTitle: false, launchWorktree: false },
    ]
    await writeFile(
      join(directory, 'desktop.json'),
      JSON.stringify({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, null, 2) + '\n',
    )
    await h.resetRuntimeForColdStartForTest()
    const { DatabaseSync } = await import('node:sqlite')
    const workflowDbPath = join(directory, 'workflows.sqlite')
    const rawWorkflowDb = new DatabaseSync(workflowDbPath)
    try {
      rawWorkflowDb.prepare('INSERT INTO tasks(id, session, active, value) VALUES (?, ?, 1, ?)')
        .run(randomUUID(), randomUUID(), '{malformed-unrelated-task-payload')
    } finally {
      rawWorkflowDb.close()
    }
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    const seededFixtureBeforeStartup = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(
      seededFixtureBeforeStartup.profiles.find((p) => p.id === profile.id)?.tabs.map((t) => t.lastSessionId),
      [boundMalformedTestUuid, genuineUserUuid],
      'cold-start fixture retains both seeded tab session IDs before startup runs',
    )
    await h.runStartupConfigAndSweepForTest()
    const savedAfterMalformedTaskStartup = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(
      savedAfterMalformedTaskStartup.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === boundMalformedTestUuid),
      false,
      'direct session column lookup sanitized bound reviewer tab despite malformed unrelated workflow task',
    )
    assert.equal(
      savedAfterMalformedTaskStartup.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === genuineUserUuid),
      true,
      'genuine user session tab survived startup with malformed unrelated workflow task',
    )
    assert.equal(h.reservationList().length, 0, 'bound reservation swept cleanly after sanitization succeeded')

    // Also verify that if the reserved task session lookup itself fails (unreadable/corrupt workflows.sqlite),
    // startup continues cleanly, holds the affected reservation, and once a subsequent sweep resolves the
    // session ID it removes the tab from live restore state and keeps it out of later tab saves:
    const unverifiedLookupUuid = '99999999-9999-4999-8999-999999999999'
    await h.seedUnboundReviewReservationForTest({
      number: 95,
      projectPath: repo,
      boundTaskSessionId: unverifiedLookupUuid,
      profileId: profile.id,
    })
    profile.tabs = [
      { title: 'Review #95', lastSessionId: unverifiedLookupUuid, autoTitle: false, launchWorktree: false },
      { title: 'Review #99', lastSessionId: genuineUserUuid, autoTitle: false, launchWorktree: false, active: true },
    ]
    await writeFile(
      join(directory, 'desktop.json'),
      JSON.stringify({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, null, 2) + '\n',
    )
    await h.resetRuntimeForColdStartForTest()
    const validWorkflowDbBytes = await readFile(workflowDbPath)
    await writeFile(workflowDbPath, 'corrupt-sqlite-header')
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [], activeProfileId: null }, capabilities)
    await h.runStartupConfigAndSweepForTest()
    assert.equal(
      h.reservationList().some((r) => r.number === 95),
      true,
      'affected reservation is held when workflows.sqlite lookup fails at startup',
    )
    await h.restoreSaved()
    await h.flushConfig()
    assert.equal(
      (await h.request('desktop:get-state')).tabs.some((t) => t.lastSessionId === unverifiedLookupUuid && t.status === 'dormant'),
      true,
      'unverified same-title tab stays dormant while provenance lookup is unavailable',
    )

    // Restore valid workflows.sqlite so the next sweep resolves `unverifiedLookupUuid`, removes the live tab,
    // releases the reservation, and keeps `unverifiedLookupUuid` out of subsequent tab saves:
    await writeFile(workflowDbPath, validWorkflowDbBytes)
    await h.sweepReviewerAreasForTest()
    await h.flushConfig()
    const stateAfterLateLookupSweep = await h.request('desktop:get-state')
    assert.equal(
      stateAfterLateLookupSweep.tabs.some((t) => t.lastSessionId === unverifiedLookupUuid),
      false,
      'late-resolved reviewer tab is removed from live tabsState before reservation release',
    )
    assert.equal(h.reservationList().some((r) => r.number === 95), false, 'reservation released after live and saved state were sanitized')
    const remainingUserTab = stateAfterLateLookupSweep.tabs.find((t) => t.lastSessionId === genuineUserUuid)
    assert.ok(remainingUserTab)
    await h.request('desktop:activate-tab', remainingUserTab!.id)
    await h.flushConfig()
    const savedAfterSubsequentTabSave = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(
      savedAfterSubsequentTabSave.profiles.find((p) => p.id === profile.id)?.tabs.some((t) => t.lastSessionId === unverifiedLookupUuid),
      false,
      'subsequent tab save never writes the purged reviewer session back into desktop.json',
    )
  } finally {
    h.setGithubApi(null)
    h.setProjectOriginOverride(null)
  }
}))

test('hidden meeting reviewers link desktopTabId without tab tags, release held Round 1 on 0-seat dismiss, and serialize overlapping close-tab + stop teardown', async () => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return
  const repo = join(directory, 'meeting-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'doc.md'), 'v1\n')
  plain('add', '.')
  plain('commit', '-qm', 'init')
  const head = plain('rev-parse', 'HEAD').trim()

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  // 1. Dismissing the last remaining seat during `'preparing'` ends the group, releases Round 1 (`isGathering === false`),
  //    and leaves the meeting itself open!
  const consentRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: null })
  assert.equal(h.meetingIsGathering(consentRun.meetingId), true, 'Round 1 starts held while hidden reviewers are in consent')
  const afterDismissConsent = await h.request('desktop:temp-reviewer-action', consentRun.groupId, 'dismiss', consentRun.seatId)
  assert.equal(h.meetingIsGathering(consentRun.meetingId), false, 'dismissing last seat releases held Round 1 immediately')
  const endedGroupView = afterDismissConsent.tempReviewerGroups?.find((g) => g.id === consentRun.groupId)
  assert.equal(endedGroupView?.stage, 'ended')
  assert.equal(endedGroupView?.outcome, 'stopped')
  assert.equal(afterDismissConsent.meetings?.find((m) => m.id === consentRun.meetingId)?.stage, 'waiting', 'meeting stays open after all hidden reviewers are dismissed')
  await h.request('desktop:meeting-action', consentRun.meetingId, 'stop')
  await h.request('desktop:temp-reviewer-action', consentRun.groupId, 'dismiss-ended')

  // 2. Live hidden non-Copilot reviewer links `participant.desktopTabId` via `meetingReviewers.seatByGuest`,
  //    and overlapping `desktop:close-tab` + `desktop:temp-reviewer-action` `'stop'` completes without deadlock or orphaned worktrees:
  const liveRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  const liveState = await h.request('desktop:get-state')
  const meetingView = liveState.meetings!.find((m) => m.id === liveRun.meetingId)!
  const participantView = meetingView.participants.find((p) => p.tabId === liveRun.guestSeatId)!
  assert.equal(participantView.desktopTabId, liveRun.tabId, 'tabOfSeat falls back to meetingReviewers.seatByGuest(partyId)?.seat.tabId')
  assert.equal(existsSync(liveRun.checkoutPath!), true)

  // Fire manual tab close AND the strip's Stop reviewers concurrently:
  await Promise.all([
    h.request('desktop:close-tab', liveRun.tabId!),
    h.request('desktop:temp-reviewer-action', liveRun.groupId, 'stop'),
  ])
  const afterOverlap = await h.request('desktop:get-state')
  assert.equal(afterOverlap.tabs.some((t) => t.id === liveRun.tabId), false, 'reviewer tab closed cleanly')
  assert.equal(existsSync(liveRun.checkoutPath!), false, 'reviewer worktree removed cleanly without race failure')
  assert.equal(h.reservationList().length, 0, 'reviewer reservation released cleanly')
  await h.request('desktop:meeting-action', liveRun.meetingId, 'stop')

  // 3. Delayed tab close during Retry overlapping with Stop (both meetingReviewers and tempReviewers):
  //    Stop must await the in-flight tab closure before removing the reviewer checkout or resolving!
  const delayedMeetingRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  let releaseMeetingStop!: () => void
  let meetingStopEntered = false
  const holdMeetingStop = new Promise<void>((resolveHold) => { releaseMeetingStop = resolveHold })
  h.blockSessionStop(delayedMeetingRun.tabId!, holdMeetingStop, () => { meetingStopEntered = true })
  const meetingRetry = h.request('desktop:temp-reviewer-action', delayedMeetingRun.groupId, 'retry', delayedMeetingRun.seatId)
  void meetingRetry.catch(() => {})
  await waitFor(async () => meetingStopEntered, Boolean, 'meeting Retry entered session.stop')
  let meetingStopDone = false
  const meetingStop = h.request('desktop:temp-reviewer-action', delayedMeetingRun.groupId, 'stop').then((res) => { meetingStopDone = true; return res })
  await pause(80)
  assert.equal(meetingStopDone, false, 'meeting Stop waits for Retry in-flight tab close before resolving')
  assert.equal(existsSync(delayedMeetingRun.checkoutPath!), true, 'meeting checkout is not removed while Retry tab close is still in flight')
  releaseMeetingStop()
  await Promise.allSettled([meetingRetry, meetingStop])
  assert.equal(meetingStopDone, true)
  assert.equal(existsSync(delayedMeetingRun.checkoutPath!), false, 'meeting checkout removed after in-flight tab close finishes')
  await h.request('desktop:meeting-action', delayedMeetingRun.meetingId, 'stop')

  const delayedTempRun = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  let releaseTempStop!: () => void
  let tempStopEntered = false
  const holdTempStop = new Promise<void>((resolveHold) => { releaseTempStop = resolveHold })
  h.blockSessionStop(delayedTempRun.tabId, holdTempStop, () => { tempStopEntered = true })
  const tempRetry = h.request('desktop:temp-reviewer-action', delayedTempRun.groupId, 'retry', delayedTempRun.seatId)
  void tempRetry.catch(() => {})
  await waitFor(async () => tempStopEntered, Boolean, 'temp Retry entered session.stop')
  let tempStopDone = false
  const tempStop = h.request('desktop:temp-reviewer-action', delayedTempRun.groupId, 'stop').then((res) => { tempStopDone = true; return res })
  await pause(80)
  assert.equal(tempStopDone, false, 'temp Stop waits for Retry in-flight tab close before resolving')
  assert.equal(existsSync(delayedTempRun.checkoutPath), true, 'temp checkout is not removed while Retry tab close is still in flight')
  releaseTempStop()
  await Promise.allSettled([tempRetry, tempStop])
  assert.equal(tempStopDone, true)
  assert.equal(existsSync(delayedTempRun.checkoutPath), false, 'temp checkout removed after in-flight tab close finishes')
  assert.equal(h.reservationList().length, 0, 'all reviewer reservations released cleanly')
}))

test('MCP PR reviewers use an explicit nested checkout under a non-Git workspace, without expanding meeting access', async () => fixture(async (h, directory) => {
  const workspace = join(directory, 'project')
  const repo = join(workspace, 'team', 'repo')
  const linked = join(workspace, 'task')
  const outside = join(directory, 'project-other')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  for (const root of [repo, outside]) {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-q')
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  }
  git(repo, 'worktree', 'add', '-q', '--detach', linked)
  const foreign = join(workspace, 'foreign')
  git(outside, 'worktree', 'add', '-q', '--detach', foreign)
  const subdir = join(repo, 'src')
  await mkdir(subdir)
  const escape = join(workspace, 'escape')
  await symlink(outside, escape, process.platform === 'win32' ? 'junction' : 'dir')
  const fake = join(workspace, 'copied')
  await mkdir(fake)
  await writeFile(join(fake, '.git'), await readFile(join(linked, '.git')))
  const redirected = join(workspace, 'redirected')
  await mkdir(join(redirected, '.git'), { recursive: true })
  await writeFile(join(redirected, '.git', 'commondir'), join(outside, '.git'))
  const separate = join(workspace, 'separate')
  await mkdir(separate)
  await writeFile(join(separate, '.git'), `gitdir: ${join(outside, '.git')}\n`)

  const { profile, capabilities } = configure(h, workspace)
  profile.tabs = [{ title: 'Parent', cli: 'antigravity', lastSessionId: null }]
  h.mockOtherCliSideChat()
  h.createTestWindow()
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).tabs.find(t => t.title === 'Parent')!
  const tag = '5'.repeat(32)
  h.guestMeetingForTest().tagTab(tab.id, tag)
  const helpers = h.concurrentReviewerHelpersForTest()
  for (const caller of [tag, null]) {
    for (const folder of [repo, linked]) {
      const selected = await helpers.resolveMcp(caller, folder, 'pr')
      assert.equal(selected.profileId, profile.id)
      assert.equal(selected.checkoutFolder, await realPathNative(folder))
      assert.equal(selected.hostTabId, caller ? tab.id : null)
      assert.equal((await helpers.resolveMcp(caller, folder)).ok, false, 'meetings still require their workspace')
    }
    for (const folder of [undefined, workspace, 'team/repo', subdir, outside, escape, foreign, fake, redirected, separate]) {
      assert.equal((await helpers.resolveMcp(caller, folder, 'pr')).ok, false, String(folder))
    }
  }

  // A tagged tab stays in the parent. Round 2 must resolve HEAD in the linked checkout before checking the missing base.
  const group = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: linked, commit: git(linked, 'rev-parse', 'HEAD') })
  const round = await helpers.roundFromParent(group.groupId, tag, workspace)
  assert.match(round.message, /Could not resolve base revision "missing-base"/)
  await h.request('desktop:temp-reviewer-action', group.groupId, 'stop')

  const team = createWorkspaceProfile(dirname(repo))
  const direct = createWorkspaceProfile(repo)
  const profiles = [profile, team]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles, activeProfileId: profile.id }, capabilities)
  assert.equal((await helpers.resolveMcp(null, repo, 'pr')).ok, false, 'ambiguous containing workspaces')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [...profiles, direct], activeProfileId: profile.id }, capabilities)
  for (const folder of [repo, linked]) {
    assert.equal((await helpers.resolveMcp(null, folder, 'pr')).profileId, direct.id, 'direct registration takes precedence')
  }
  const fixtureRepo = join(repo, 'fixture')
  git(repo, 'init', '-q', fixtureRepo)
  assert.equal((await helpers.resolveMcp(null, fixtureRepo, 'pr')).ok, false)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [direct], activeProfileId: direct.id }, capabilities)
  assert.equal((await helpers.resolveMcp(null, fixtureRepo, 'pr')).ok, false, 'Git workspace does not opt in to nested checkouts')
}))

for (const scenario of ['subfolder', 'switch', 'close']) {
  const nested = scenario !== 'close'
  test(scenario === 'switch' ? 'native reviewer preflight cannot carry changes into another conversation on the same PTY'
    : nested ? 'native reviewer accepts a checkout root from its subfolder but rejects a sibling worktree'
    : 'native reviewer cancels a PR launch when its host closes during metadata lookup', async t => {
    const git = await findGitForTests()
    if (!git) return t.skip('Git unavailable')
    await fixture(async (h, directory) => {
      const { repo, plain } = await worktreeRepository(directory, git.path)
      const head = plain(repo, 'rev-parse', 'HEAD').trim()
      plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
      plain(repo, 'update-ref', 'refs/remotes/origin/main', head)
      const folder = nested ? join(repo, 'modules') : repo
      await mkdir(folder, { recursive: true })
      const { profile } = configure(h, folder)
      profile.defaultResumeMode = 'new'
      h.createTestWindow()
      const host = await h.createMain()
      const tab = host.activeTabId!
      const sessionId = host.tabs[0]!.lastSessionId!
      const path = join(directory, 'session-state', sessionId, 'events.jsonl')
      const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() })
        + line('user.message', { content: nested ? '/review-meeting review changes' : '/review-and-fix-pr 42', interactionId: 'first' }))
      await writeFile(join(dirname(path), 'inuse.11.lock'), '')
      h.configureBinding(tab, 10, [10, 11])
      const prompts = h.answerMessageBoxes(0)
      if (nested) {
        const other = join(directory, 'other')
        plain(repo, 'worktree', 'add', '-q', '--detach', other, 'HEAD')
        const start = (changesRoot: string) => h.meetingCommand(tab, 'start', sessionId, 'Review changes',
          { reviewers: true, changes: 'patch', changesRoot })
        if (scenario === 'switch') {
          await h.refreshRecords(tab)
          const runner = (await h.meetingGitRunner())!
          const run = runner.run.bind(runner)
          runner.run = async options => {
            if (options.args.includes('--show-toplevel')) {
              runner.run = run
              const next = join(directory, 'session-state', FORK, 'events.jsonl')
              await mkdir(dirname(next), { recursive: true })
              await writeFile(next, line('session.start', { sessionId: FORK, startTime: new Date().toISOString() }))
              await rename(join(dirname(path), 'inuse.11.lock'), join(dirname(next), 'inuse.11.lock'))
              await appendFile(next, line('session.resume', { resumeTime: new Date().toISOString(), context: { cwd: other } })
                + line('user.message', { content: 'New conversation', interactionId: 'next' }))
              await h.refreshRecords(tab)
            }
            return run(options)
          }
          const result = await start(repo)
          const state = await h.request('desktop:get-state')
          assert.equal(state.tabs.find(t => t.id === tab)?.lastSessionId, FORK, result.message)
          assert.equal(result.ok, false, result.message)
          assert.match(result.message, /meeting host changed/)
          assert.equal(state.meetings?.length ?? 0, 0)
          assert.equal(prompts.length, 0)
          return
        }
        assert.match((await start(other)).message, /host checkout/)
        const opened = await start(repo)
        assert.ok(opened.ok, opened.message)
        await h.meetingCommand(tab, 'end', sessionId)
      } else {
        let closed = false
        h.setGithubApi(async () => {
          await h.request('desktop:close-tab', tab)
          closed = !(await h.request('desktop:get-state')).tabs.some(t => t.id === tab)
          const owner = { full_name: 'owner/repo' }
          return { state: 'open', user: { id: 77 }, head: { sha: head, ref: 'task', repo: owner }, base: { sha: head, ref: 'main', repo: owner } }
        })
        const result = await h.meetingCommand(tab, 'pr-reviewers', sessionId, '', { action: 'start', pr: '42', head, base: head })
        assert.ok(closed, result.message)
        assert.equal(result.ok, false)
        assert.match(result.message, /review host changed/)
        assert.equal((await h.request('desktop:get-state')).tempReviewerGroups?.length ?? 0, 0)
      }
      assert.equal(prompts.length, 0)
    })
  })
}

test('configured PR reviewers start without prompts and reject unsafe startup changes before launch', async () => fixture(async (h, directory) => {
  const repo = join(directory, 'repo')
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  git('commit', '--allow-empty', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', base)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const helpers = h.concurrentReviewerHelpersForTest()
  let account: number | null = 77
  let author: number | null = 77
  let head = base
  const feedback: string[] = []
  h.setGithubApi(async path => {
    if (path === 'user' && account !== null) return { id: account }
    if (path === 'repos/owner/repo/pulls/42') {
      const repo = { full_name: 'owner/repo' }
      return { state: 'open', user: { id: author }, head: { sha: head, ref: 'feature', repo }, base: { sha: base, ref: 'main', repo } }
    }
    if (path !== 'user') feedback.push(path)
    throw new Error('Unavailable')
  })
  const start = async (url = 'https://github.com/owner/repo/pull/42') => {
    const asked = h.answerMessageBoxes(0)
    const result = await helpers.startUrlOnlyPrOnHost(null, profile.id, repo, url, head, base)
    assert.ok(result.ok, result.message)
    const { group } = JSON.parse(result.message)
    await waitFor(() => helpers.consentGranted(group.id) || asked.length > 0, Boolean, 'consent decision')
    assert.equal(helpers.consentGranted(group.id), asked.length === 0)
    await h.request('desktop:temp-reviewer-action', group.id, 'stop')
    return asked
  }
  for (const suffix of ['.git', '/', '.git/']) {
    git('remote', 'set-url', 'origin', 'https://github.com/owner/repo' + suffix)
    assert.deepEqual(await start(), [])
  }
  assert.deepEqual(feedback, [])
  account = null
  author = null
  assert.deepEqual(await start(), [])
  author = 78
  assert.deepEqual(await start(), [])
  const refused = async (url = 'https://github.com/owner/repo/pull/42') => {
    const asked = h.answerMessageBoxes(0)
    const result = await helpers.startUrlOnlyPrOnHost(null, profile.id, repo, url, head, base)
    assert.equal(result.ok, false)
    assert.deepEqual(asked, [])
    return result.message
  }
  assert.match(await refused('https://github.com/other/repo/pull/42'), /does not match/)
  assert.match(await refused('https://github.com/other/repo/pull/99'), /does not match/)
  assert.deepEqual(feedback, [], 'URL mismatch is rejected before the unavailable metadata call')
  git('remote', 'set-url', 'origin', 'https://bitbucket.org/owner/repo.git')
  assert.match(await refused('https://bitbucket.org/other/repo/pull-requests/42'), /does not match/)
  assert.deepEqual(await start('https://bitbucket.org/owner/repo/pull-requests/42'), [])
  for (const [origin, url] of [
    ['ssh://git@ssh.github.com:443/proj/repo.git', 'https://github.com/proj/repo/pull/42'],
    ['ssh://git@altssh.gitlab.com:443/proj/repo.git', 'https://gitlab.com/proj/repo/-/merge_requests/42'],
    ['ssh://git@altssh.bitbucket.org:443/proj/repo.git', 'https://bitbucket.org/proj/repo/pull-requests/42'],
    ['git@ssh.dev.azure.com:v3/org/proj/repo', 'https://dev.azure.com/org/proj/_git/repo/pullrequest/42'],
    ['https://bitbucket.example.com/scm/proj/repo.git', 'https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/42/overview'],
  ] as const) {
    git('remote', 'set-url', 'origin', origin)
    assert.match(await refused(url.replace(/\/proj\//i, '/other/')), /does not match/)
    assert.deepEqual(await start(url), [])
  }
  git('remote', 'set-url', 'origin', 'https://github.com/owner/repo.git')
  await writeFile(join(repo, '.mcp.json'), '{}')
  git('add', '.mcp.json')
  git('commit', '-qm', 'add config')
  head = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/feature', head)
  assert.match(await refused(), /startup configuration.*mcp/ )
  // No common ancestor means the changed paths cannot be scanned, even with an empty tree.
  head = git('commit-tree', git('rev-parse', base + '^{tree}'), '-m', 'unrelated')
  git('update-ref', 'refs/remotes/origin/feature', head)
  assert.match(await refused(), /Could not inspect/)
  head = base
  git('remote', 'set-url', 'origin', directory)
  assert.deepEqual(await start('https://custom.forge.local/reviews/alpha'), [])
}))

for (const exited of [false, true]) {
  test(`PR reviewer timeout releases the host when verification stalls with a ${exited ? 'completed' : 'running'} session`, async () => fixture(async (h, directory) => {
    const repo = join(directory, 'project')
    await mkdir(repo, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
    git('init', '-q')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
    const { profile } = configure(h, repo)
    h.createTestWindow()
    const run = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: repo, commit: git('rev-parse', 'HEAD') })
    const { first, settled: status, reads, claims, verdict } = JSON.parse(await h.waitForReviewerTimeout(run.groupId, exited))
    assert.equal(first.allSeatsSettledForRound, exited)
    assert.equal(first.group.seats[0].verdict, 'timed-out')
    assert.equal(reads, exited ? 1 : 2, 'expired queued checks skip the forge')
    assert.equal(verdict, 'timed-out', 'a late response cannot overwrite the timeout')
    assert.deepEqual(claims, exited ? [] : ['review:2'])
    if (!exited) assert.equal(status.group.seats[1].verdict, 'approved')
    assert.equal(status.allSeatsSettledForRound, true)
    assert.equal(status.allApprovedCurrentHead, false)
    assert.equal(status.group.seats[0].verdict, 'timed-out')
    assert.equal(status.group.seats[0].tabId, null)
    await waitFor(() => h.request('desktop:get-state'), state => !state.tabs.some(tab => tab.id === run.tabId), 'reviewer tab closed')
    await h.request('desktop:temp-reviewer-action', run.groupId, 'stop')
  }))
}

test('PR verification rotates in place on the same Copilot tab and sweeps stale copies beside a kept checkout', async () => fixture(async (h, directory) => {
  const repo = join(directory, 'project')
  await mkdir(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  const { profile, capabilities } = configure(h, repo)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const run = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: repo, commit: git('rev-parse', 'HEAD'), cli: 'copilot' })
  const helpers = h.concurrentReviewerHelpersForTest()
  const root = dirname(run.checkoutPath)
  const config = async () => JSON.parse(await readFile(join(root, 'helper', 'seat-receipt.json'), 'utf8'))
  const brief = () => readFile(join(root, 'helper', 'reviewer-brief.md'), 'utf8')
  const post = async ({ port, verificationMode, ...identity }: Awaited<ReturnType<typeof config>>) => {
    const report = { sequence: 1, identified: 1, verifying: 1, confirmed: 0, disproved: 0, inconclusive: 0, tests: [] }
    const res = await fetch('http://127.0.0.1:' + port + '/pr-seat-progress', {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ ...identity, report }),
    })
    await res.text()
    return res.status
  }
  const previousOverride = process.env.COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS
  const budget = async (override: string, nextRound: boolean) => {
    try {
      process.env.COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS = override
      const snapshot = await h.requestSettings('desktop-settings:get') as { prReviewerTimeoutOverrideMs: number | null }
      const timeoutMs = await helpers.writeCopilotBrief(run.groupId, nextRound)
      return { override: snapshot.prReviewerTimeoutOverrideMs, timeoutMs }
    } finally {
      if (previousOverride === undefined) delete process.env.COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS
      else process.env.COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS = previousOverride
    }
  }
  await h.requestSettings('desktop-settings:update-preferences', { prReviewerTimeoutMinutes: 15 })
  assert.deepEqual(await budget('500', false), { override: 500, timeoutMs: 500 })
  await h.requestSettings('desktop-settings:update-preferences', { prReviewerTimeoutMinutes: 25 })
  assert.match(await brief(), /a 1 second budget/)
  const first = await config()
  assert.ok((await brief()).includes(first.attempt + ' report'))
  const previous = join(root, 'v-' + first.attempt)
  await writeFile(join(previous, 'temporary-test'), 'first')
  assert.equal(await post(first), 200)
  assert.deepEqual(await budget('2147483648', true), { override: null, timeoutMs: 25 * 60_000 })
  assert.match(await brief(), /a 1500 second budget/)
  const second = await config()
  assert.equal(second.generation, first.generation)
  assert.equal(second.round, 2)
  assert.notEqual(second.attempt, first.attempt)
  assert.ok(second.seatToken !== first.seatToken)
  assert.ok((await brief()).includes(second.attempt + ' prepare head'))
  assert.equal(existsSync(previous), false)
  assert.equal(await post(first), 400)
  assert.equal(await post({ ...second, attempt: first.attempt }), 400)
  assert.equal(await post(second), 200)
  const keep = join(run.checkoutPath, 'personal-edit')
  await writeFile(keep, 'keep')
  await h.request('desktop:temp-reviewer-action', run.groupId, 'stop')
  const scratch = join(root, 'v-' + second.attempt)
  assert.equal(existsSync(scratch), false)
  await mkdir(scratch) // A previously locked folder remains after an interrupted teardown.
  await h.sweepReviewerAreasForTest()
  assert.equal(existsSync(scratch), false)
  assert.equal(await readFile(keep, 'utf8'), 'keep')
}))

test('concurrent hidden reviewer runs in one workspace work across meetings and PRs with slot and host binding checks', async () => fixture(async (h, directory) => {
  const repo = join(directory, 'repo')
  const linkedWorktree = join(directory, 'linked-wt')
  const upstream = join(directory, 'upstream.git')
  await mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '--bare', upstream], { stdio: 'ignore' })
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
  await writeFile(join(repo, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', upstream], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['push', '-u', 'origin', 'HEAD:main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['fetch', 'origin'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['worktree', 'add', '-q', '--detach', linkedWorktree, 'HEAD'], { cwd: repo, stdio: 'ignore' })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  const { profile, capabilities } = configure(h, directory)
  profile.path = repo
  profile.tabs = [{ title: 'Agy Main', cli: 'antigravity', lastSessionId: null }]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockOtherCliSideChat()
  h.createTestWindow()
  await h.restoreSaved()

  const helpers = h.concurrentReviewerHelpersForTest()
  const agyTab = (await h.request('desktop:get-state')).tabs.find((t) => t.title === 'Agy Main')!

  // 1. Untagged Antigravity attribution matches idle tab in same checkout, NOT a different worktree or busy tab.
  const matchedMain = await helpers.resolveMcp(null, repo)
  assert.equal(matchedMain.ok, true)
  assert.equal(matchedMain.hostTabId, agyTab.id, 'idle Antigravity tab in main checkout matches main folder')
  const mismatchedWt = await helpers.resolveMcp(null, linkedWorktree)
  assert.equal(mismatchedWt.ok, true)
  assert.equal(mismatchedWt.hostTabId, null, 'linked worktree call must not bind to Antigravity tab in main checkout')

  // Inference is for display only. Only the live tab can share, and only from its own checkout.
  const tag = '7'.repeat(32)
  h.guestMeetingForTest().tagTab(agyTab.id, tag)
  const prompts = h.answerMessageBoxes(0)
  assert.equal(await helpers.canStartReview(null, repo), false)
  assert.equal(await helpers.canStartReview('0'.repeat(32), repo), false)
  assert.equal(await helpers.canStartReview(tag, linkedWorktree), false)
  assert.equal(await helpers.canStartReview(tag, repo), true)
  assert.equal(prompts.length, 0)

  // 2. Concurrent meeting+meeting AND meeting+PR runs in the SAME workspace profile succeed.
  const m1 = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  const m2 = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  const pr1 = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  assert.equal(helpers.slotsInUse(), 3)

  // Binding m1 to agyTab makes agyTab busy, so another untagged call in main checkout gets hostTabId === null.
  helpers.setMeetingGroupHostTab(m1.groupId, agyTab.id)
  const busyMain = await helpers.resolveMcp(null, repo)
  assert.equal(busyMain.ok, true)
  assert.equal(busyMain.hostTabId, null, 'busy Antigravity tab must not absorb another untagged run')

  // 3. Temp-PR retry reserves its slot synchronously across delayed tab teardown (no slot drop mid-retry).
  let releaseStop!: () => void
  let stopEntered = false
  const holdStop = new Promise<void>((r) => { releaseStop = r })
  h.blockSessionStop(pr1.tabId, holdStop, () => { stopEntered = true })
  const retryPromise = h.request('desktop:temp-reviewer-action', pr1.groupId, 'retry', pr1.seatId)
  void retryPromise.catch(() => {})
  await waitFor(async () => stopEntered, Boolean, 'temp Retry entered session.stop')
  assert.ok(helpers.slotsInUse() >= 3, 'retry keeps its slot reserved while awaiting tab teardown')
  releaseStop()
  await Promise.allSettled([retryPromise])

  // 5. advanceGroupTempReviewers checks global slot capacity before relaunching tabless failed seats.
  helpers.makeTempSeatTablessFailed(pr1.groupId, pr1.seatId)
  const fillerGroups = helpers.fillHiddenSlots(profile.id, repo, 8 - helpers.slotsInUse())
  assert.equal(helpers.slotsInUse(), 8)
  const blockedAdvance = await helpers.advanceTempRound(pr1.groupId, head, head)
  assert.equal(blockedAdvance.ok, false)
  assert.match(blockedAdvance.message, /hidden reviewer slots are already in use/)

  // Clean up all groups.
  for (const fillerId of fillerGroups) await h.request('desktop:temp-reviewer-action', fillerId, 'stop').catch(() => {})
  await h.request('desktop:temp-reviewer-action', pr1.groupId, 'stop')

  // 6. Retrying a seat on an ended temp-PR group is a clean no-op: does not mutate seat verdict/error or check slots.
  const endedFillers = helpers.fillHiddenSlots(profile.id, repo, 8 - helpers.slotsInUse())
  assert.equal(helpers.slotsInUse(), 8)
  const endedBefore = (await h.request('desktop:get-state')).tempReviewerGroups?.find((g) => g.id === pr1.groupId)
  assert.equal(endedBefore?.stage, 'ended')
  const seatBefore = endedBefore?.seats.find((s) => s.id === pr1.seatId)
  assert.equal(seatBefore?.verdict, 'failed')
  assert.equal(seatBefore?.error, 'failed before launch')
  const afterEndedRetry = await h.request('desktop:temp-reviewer-action', pr1.groupId, 'retry', pr1.seatId)
  const seatAfter = afterEndedRetry.tempReviewerGroups?.find((g) => g.id === pr1.groupId)?.seats.find((s) => s.id === pr1.seatId)
  assert.equal(seatAfter?.verdict, 'failed', 'retry on ended group must not overwrite seat verdict to starting')
  assert.equal(seatAfter?.error, 'failed before launch', 'retry on ended group must preserve original seat error')
  for (const fillerId of endedFillers) await h.request('desktop:temp-reviewer-action', fillerId, 'stop').catch(() => {})

  // 7. Same-host idempotency for URL-only PRs (prNumber === null) matches by normalized URL, not null === null.
  await h.request('desktop:temp-reviewer-action', m2.groupId, 'stop')
  await h.request('desktop:temp-reviewer-action', m1.groupId, 'stop')
  await h.request('desktop:meeting-action', m2.meetingId, 'stop')
  await h.request('desktop:meeting-action', m1.meetingId, 'stop')
  const dialogs = h.answerMessageBoxes(0)
  {
    const urlPrA = await helpers.startUrlOnlyPrOnHost(agyTab.id, profile.id, repo, 'https://custom.forge.local/reviews/alpha', head, head)
    assert.equal(urlPrA.ok, true, urlPrA.message)
    const urlPrAGroupId = (JSON.parse(urlPrA.message) as { group: { id: string } }).group.id
    const urlPrASame = await helpers.startUrlOnlyPrOnHost(agyTab.id, profile.id, repo, 'https://custom.forge.local/reviews/alpha/', head, head)
    assert.equal(urlPrASame.ok, true, 'same normalized URL-only PR on same host returns idempotent status')
    assert.equal(
      (JSON.parse(urlPrASame.message) as { group: { id: string } }).group.id,
      urlPrAGroupId,
      'same normalized URL-only PR on same host returns the existing active group',
    )
    const urlPrBDiff = await helpers.startUrlOnlyPrOnHost(agyTab.id, profile.id, repo, 'https://custom.forge.local/reviews/beta', head, head)
    assert.equal(urlPrBDiff.ok, false, 'different URL-only PR on same busy host must not match null === null')
    assert.match(urlPrBDiff.message, /already running temporary reviewers/)
    await h.request('desktop:temp-reviewer-action', urlPrAGroupId, 'stop')
  }
  assert.deepEqual(dialogs, [])
}))

test('restarting another CLI tab preserves a resize that arrives while quota setup is pending', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), showCliUsage: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  let quotaSetupEntered = false
  let releaseQuotaSetup: () => void = () => {}
  const holdQuotaSetup = new Promise<void>((resolveHold) => { releaseQuotaSetup = resolveHold })
  h.mockOtherCliForQuotaRestart({
    holdQuotaSetup,
    onQuotaSetupEntered: () => { quotaSetupEntered = true },
  })

  try {
    const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
    const tabId = created.activeTabId!
    assert.equal(h.spawns.length, 1)

    await h.request('desktop:resize-tab', tabId, 100, 30)
    const restarting = h.request('desktop:restart-tab', tabId)
    await waitFor(async () => quotaSetupEntered, Boolean, 'restart entered quota setup')

    // Resize arrives after the old session was removed from managedTabs and while quota setup is awaiting:
    await h.request('desktop:resize-tab', tabId, 150, 42)
    releaseQuotaSetup()
    await restarting

    assert.equal(h.spawns.length, 2)
    assert.deepEqual([h.spawns[1]!.cols, h.spawns[1]!.rows], [150, 42])
  } finally {
    releaseQuotaSetup()
  }
}))

const CODEX_FORK = '33333333-3333-4333-8333-333333333333'
const CLAUDE_RESTRICTIONS = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config']

function assertSideChatEnvironment(env: NodeJS.ProcessEnv | undefined): void {
  assert.ok(!env?.COPILOT_DESKTOP_PR_TOOLS, 'a side chat gets no PR workflow helpers')
  assert.ok(!env?.COPILOT_DESKTOP_PR_STATE)
}

test('a Claude Code tab forks a side chat that keeps its restrictions, its fork and its folder on every restart', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.otherCli = { claude: { approval: 'allow-all', model: 'opus' } }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const mainId = created.activeTabId!
  const main = created.tabs.find((tab) => tab.id === mainId)!
  const source = main.lastSessionId!
  assert.equal(main.canFork, true)
  assert.ok(h.spawns[0]!.args.includes('--dangerously-skip-permissions'))

  // An unstored id that is not the tab's own may be mistyped: it is refused, never opened empty.
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, CODEX_FORK, 'Side'), /has not stored session .* yet/)
  folders.set(`claude:${source}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, source, 'Side'), /ran in .*elsewhere, not in/)
  folders.set(`claude:${source}`, directory)
  // The tab's own id in another case is looked up, and forked, as the desktop spelled it.
  const opened = await h.request('desktop:fork-side-chat', mainId, source.toUpperCase(), 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  const child = side.lastSessionId!
  assert.notEqual(child, source)
  assert.equal(side.cli, 'claude')
  assert.equal(side.sideParentTabId, mainId)
  assert.equal(side.sideForkSourceId, source)
  assert.equal(side.canFork, false)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only; no MCP servers/)
  assert.deepEqual(side.otherCliConfig, { model: 'opus' }, 'only the model reaches the side chat, never the approval mode')
  assert.equal(opened.tabs.find((tab) => tab.id === mainId)!.canFork, true)
  const forkArgs = ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', source, '--fork-session', '--session-id', child]
  assert.deepEqual(h.spawns.at(-1)!.args, forkArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, source, 'Again'), /already has a side chat/)

  // Never used: it forks again into the same id. Once stored, it resumes it.
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, forkArgs)
  folders.set(`claude:${child}`, directory)
  profile.otherCli = { claude: { approval: 'allow-all' } }
  const restarted = await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', child])
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  const after = restarted.tabs.find((tab) => tab.id === side.id)!
  assert.equal(after.canFork, false)
  assert.match(after.permissionWarning ?? '', /Read, Grep and Glob only/)
  assert.equal(restarted.tabs.find((tab) => tab.id === mainId)!.canFork, true)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  const savedSide = saved.profiles[0]!.tabs.find((tab) => tab.sideChat)!
  assert.equal(savedSide.cli, 'claude')
  assert.equal(savedSide.sideForkSourceId, source)
  assert.equal(savedSide.sideParentSessionId, source)
  assert.deepEqual(savedSide.otherCliConfig, { model: 'opus' })

  // A session filed under another folder is never resumed or forked into.
  const spawned = h.spawns.length
  folders.set(`claude:${child}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:restart-tab', side.id), /ran in .*elsewhere/)
  assert.equal(h.spawns.length, spawned)
  folders.set(`claude:${child}`, null)
  await assert.rejects(h.request('desktop:restart-tab', side.id), /Could not read which folder/)
  assert.equal(h.spawns.length, spawned)

  // Never used, and its source is gone: it is refused, never started empty.
  folders.delete(`claude:${child}`)
  folders.delete(`claude:${source}`)
  await assert.rejects(h.request('desktop:restart-tab', side.id), /never used and its source session is no longer stored/)
  assert.equal(h.spawns.length, spawned)
}))

test('a Claude Code tab with no prompt yet forks an empty side chat that stays empty until used', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.otherCli = { claude: { approval: 'allow-all', model: 'opus' } }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const mainId = created.activeTabId!
  const source = created.tabs.find((tab) => tab.id === mainId)!.lastSessionId!

  const opened = await h.request('desktop:fork-side-chat', mainId, source, 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  const child = side.lastSessionId!
  assert.notEqual(child, source)
  assert.equal(side.sideParentTabId, mainId)
  assert.equal(side.sideForkSourceId, undefined, 'an empty side chat never forks the parent later')
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only; no MCP servers/)
  const emptyArgs = ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--session-id', child]
  assert.deepEqual(h.spawns.at(-1)!.args, emptyArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)

  // Never used: it starts empty again under the same id, even once the parent has stored its session.
  folders.set(`claude:${source}`, directory)
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, emptyArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  // Once used, it resumes its own session, and only one stored in its folder.
  folders.set(`claude:${child}`, directory)
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', child])
  const spawned = h.spawns.length
  folders.set(`claude:${child}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:restart-tab', side.id), /ran in .*elsewhere/)
  assert.equal(h.spawns.length, spawned)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  const savedSide = saved.profiles[0]!.tabs.find((tab) => tab.sideChat)!
  assert.equal(savedSide.sideParentSessionId, source)
  assert.equal('sideForkSourceId' in savedSide, false)
}))

test('a restored Claude Code side chat that was opened empty starts empty again beside its parent', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  profile.tabs = [
    { title: 'Claude', lastSessionId: SOURCE, cli: 'claude' },
    { title: 'Side', lastSessionId: FORK, cli: 'claude', sideChat: true, sideParentSessionId: SOURCE, otherCliConfig: { model: 'opus' } },
  ]
  await h.restore()
  const state = await h.request('desktop:get-state')
  const main = state.tabs.find((tab) => tab.lastSessionId === SOURCE)!
  const side = state.tabs.find((tab) => tab.sideChat)!
  assert.equal(side.sideParentTabId, main.id)
  assert.equal(side.lastSessionId, FORK)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only/)
  const sideSpawn = h.spawns.find((spawn) => spawn.args.includes(FORK))!
  assert.deepEqual(sideSpawn.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--session-id', FORK])
  assertSideChatEnvironment(sideSpawn.env)
}))

for (const inlineHelp of ['supported', 'missing', 'unavailable'] as const) {
  test(`a fresh or resumed Codex tab launches with ${inlineHelp} inline-mode help`, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat(inlineHelp)
    profile.tabs = [{ title: 'Saved Codex', lastSessionId: SOURCE, cli: 'codex' }]
    await h.restore()
    const inlineArgs = inlineHelp === 'unavailable' ? [] : ['--no-daemon', ...(inlineHelp === 'supported' ? ['--no-alt-screen'] : [])]
    assert.deepEqual(h.spawns.at(-1)!.args, [...inlineArgs, 'resume', SOURCE])
    await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'codex' })
    assert.deepEqual(h.spawns.at(-1)!.args, inlineArgs)
  }))
}

test('a Codex side chat forks without the TUI flag and always resumes the fork inline', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders, codex } = h.mockOtherCliSideChat()
  profile.tabs = [{ title: 'Codex', lastSessionId: SOURCE, cli: 'codex', otherCliConfig: { approval: 'allow-all', model: 'gpt-x' } }]
  await h.restore()
  const main = (await h.request('desktop:get-state')).tabs[0]!
  assert.equal(main.canFork, true)
  assert.ok(h.spawns[0]!.args.includes('--dangerously-bypass-approvals-and-sandbox'))
  folders.set(`codex:${SOURCE}`, directory)

  codex.fork = async () => { throw new Error('Codex could not fork the session: thread not found') }
  await assert.rejects(h.request('desktop:fork-side-chat', main.id, SOURCE, 'Side'), /thread not found/)
  assert.equal((await h.request('desktop:get-state')).tabs.some((tab) => tab.sideChat), false)
  assert.equal(h.spawns.length, 1)

  codex.fork = async () => CODEX_FORK
  codex.calls.length = 0
  const opened = await h.request('desktop:fork-side-chat', main.id, SOURCE, 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  assert.equal(side.lastSessionId, CODEX_FORK)
  assert.equal(side.cli, 'codex')
  assert.equal(side.sideForkSourceId, undefined)
  assert.match(side.permissionWarning ?? '', /Read-only sandbox; approval requests refused/)
  const [probe, forked] = codex.calls
  assert.deepEqual(codex.calls.map((call) => call.kind), ['probe', 'fork'])
  assert.deepEqual(probe!.configArgs, ['--model', 'gpt-x'], 'the parent\'s approval mode never reaches the side chat')
  assert.equal(probe!.cwd, directory)
  assert.equal(forked!.source, SOURCE)
  assert.equal(forked!.model, 'gpt-x')
  assert.equal(forked!.cwd, directory)
  assert.ok(!probe!.prTools)
  assert.ok(!forked!.prTools)
  assert.ok(!forked!.rootArgs!.includes('--no-alt-screen'))
  assert.deepEqual(h.spawns.at(-1)!.args, [...forked!.rootArgs!, '--no-alt-screen', 'resume', CODEX_FORK])
  assertSideChatEnvironment(h.spawns.at(-1)!.env)

  codex.calls.length = 0
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(codex.calls.map((call) => call.kind), ['probe'], 'a restart checks the MCP servers again and never forks again')
  assert.deepEqual(codex.calls[0]!.configArgs, [], 'the fork keeps its own model')
  assert.deepEqual(h.spawns.at(-1)!.args, [...forked!.rootArgs!.slice(2), '--no-alt-screen', 'resume', CODEX_FORK], 'the flags that were checked are the flags that run')
}))

test('a restored Claude Code side chat keeps its restrictions and pairing, and Antigravity cannot fork one', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.tabs = [
    { title: 'Agy', lastSessionId: CODEX_FORK, cli: 'antigravity' },
    { title: 'Claude', lastSessionId: SOURCE, cli: 'claude', otherCliConfig: { approval: 'allow-all' } },
    { title: 'Side', lastSessionId: FORK, cli: 'claude', sideChat: true, sideParentSessionId: SOURCE, sideForkSourceId: SOURCE, otherCliConfig: { model: 'opus' } },
  ]
  folders.set(`claude:${SOURCE}`, directory)
  await h.restore()
  const state = await h.request('desktop:get-state')
  const main = state.tabs.find((tab) => tab.lastSessionId === SOURCE)!
  const side = state.tabs.find((tab) => tab.sideChat)!
  const agy = state.tabs.find((tab) => tab.cli === 'antigravity')!
  assert.equal(side.sideParentTabId, main.id)
  assert.equal(side.canFork, false)
  assert.equal(main.canFork, true)
  assert.equal(agy.canFork, false)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only/)
  // On screen with its parent, it starts at once; never used, it forks again from its source.
  const sideSpawn = h.spawns.find((spawn) => spawn.args.includes(FORK))!
  assert.deepEqual(sideSpawn.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', SOURCE, '--fork-session', '--session-id', FORK])
  assertSideChatEnvironment(sideSpawn.env)
  await assert.rejects(h.request('desktop:fork-side-chat', agy.id, CODEX_FORK, 'Side'), /Select a local main Copilot, Claude Code or Codex session/)
  await assert.rejects(h.request('desktop:fork-side-chat', side.id, FORK, 'Side'), /Select a local main Copilot, Claude Code or Codex session/)
}))

/** Isolated CLI stores. `record` writes the end of a Claude Code transcript. */
async function resumeFixture(run: (h: Harness, root: string, profile: WorkspaceProfile, record: (id: string, effort: string) => Promise<void>) => Promise<void>) {
  await withoutModelVariables(() => switchFixture((h, root, profile) => run(h, root, profile, async (id, effort) => {
    const folder = join(root, 'CLAUDE_CONFIG_DIR', 'projects', 'project')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, `${id}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: id, cwd: root, effort, message: { model: 'claude-sonnet-5-5' } }) + '\n')
  })))
}

const CLAUDE_SAVED = { approval: 'allow-all', model: 'opus', reasoningEffort: 'low' }
const CLAUDE_ALLOW = '--dangerously-skip-permissions'

test('a restarted Claude Code tab keeps the model and effort its conversation last used (#580)', () => resumeFixture(async (h, root, profile, record) => {
  profile.otherCli = { claude: CLAUDE_SAVED }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const tabId = created.activeTabId!
  const id = created.tabs[0]!.lastSessionId!
  const fresh = [CLAUDE_ALLOW, '--model', 'opus', '--effort', 'low', '--session-id', id]
  assert.deepEqual(h.spawns.at(-1)!.args, fresh)
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(h.spawns.at(-1)!.args, fresh, 'a conversation that was never stored starts with the saved settings')

  // Its first prompt reaches the store only as the process ends.
  h.blockSessionStop(tabId, record(id, 'high'), () => {})
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(h.spawns.at(-1)!.args, [CLAUDE_ALLOW, '--effort', 'high', '--resume', id])
  await record(id, 'max')
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(h.spawns.at(-1)!.args, [CLAUDE_ALLOW, '--effort', 'max', '--resume', id])

  // Claude Code would resume on the variable's model instead of the one that the session moved to.
  process.env.ANTHROPIC_MODEL = 'haiku'
  try { await h.request('desktop:restart-tab', tabId) } finally { delete process.env.ANTHROPIC_MODEL }
  assert.deepEqual(h.spawns.at(-1)!.args, [CLAUDE_ALLOW, '--model', 'claude-sonnet-5-5', '--effort', 'max', '--resume', id])

  // The flags are built again after the stop, but not the meeting address, which can run the CLI.
  const meeting = h.mockMeetingArgs(['--mcp-config', 'tab.json'])
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(h.spawns.at(-1)!.args, [CLAUDE_ALLOW, '--effort', 'max', '--mcp-config', 'tab.json', '--resume', id])
  assert.equal(meeting.count, 1)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(root, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs[0]!.otherCliConfig, CLAUDE_SAVED, 'the saved settings do not change')
}))

for (const cli of ['claude', 'codex', 'antigravity'] as const) {
  test(`a ${cli} tab restored at launch, and one opened from History, resumes with its own model and effort`, () => resumeFixture(async (h, root, profile, record) => {
    const { folders } = h.mockOtherCliSideChat()
    const config = {
      claude: CLAUDE_SAVED,
      codex: { approval: 'never', model: 'gpt-x', reasoningEffort: 'high' },
      antigravity: { approval: 'allow-all', model: 'gemini-x' },
    }[cli]
    if (cli === 'claude') await record(SOURCE, 'high')
    if (cli === 'antigravity') {
      const store = join(root, 'ANTIGRAVITY_GEMINI_DIR', 'antigravity-cli')
      await mkdir(join(store, 'conversations'), { recursive: true })
      await writeFile(join(store, 'conversations', `${SOURCE}.db`), 'conversation')
      await writeFile(join(store, 'history.jsonl'), JSON.stringify({ conversationId: SOURCE, workspace: root }) + '\n')
    }
    folders.set(`${cli}:${SOURCE}`, root)
    const expected = {
      claude: [CLAUDE_ALLOW, '--effort', 'high', '--resume', SOURCE],
      codex: ['--ask-for-approval', 'never', '--no-daemon', '--no-alt-screen', 'resume', SOURCE],
      antigravity: [CLAUDE_ALLOW, '--model', 'gemini-x', '--conversation', SOURCE],
    }[cli]
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, cli, otherCliConfig: config }]
    await h.restore()
    await waitFor(async () => h.spawns.length, (count) => count === 1, 'the saved tab started')
    assert.deepEqual(h.spawns[0]!.args, expected)

    await h.request('desktop:close-tab', (await h.request('desktop:get-state')).tabs[0]!.id)
    const query = { text: '', workspaceId: profile.id, cli: null, status: 'closed', offset: 0 }
    const { rows } = await h.request('desktop:list-desktop-sessions', query) as unknown as DesktopSessionsPage
    await h.request('desktop:open-desktop-session', rows[0]!.id)
    assert.equal(h.spawns.length, 2)
    assert.deepEqual(h.spawns[1]!.args, expected)
  }))
}

test('a saved effort this build does not know blocks a new conversation, never a stored one; a saved approval blocks both', () => resumeFixture(async (h, _root, profile, record) => {
  await record(SOURCE, 'ultra9')
  const stale = { model: 'gpt-x', reasoningEffort: 'ultra9' }
  profile.tabs = [
    { title: 'Stored Claude', lastSessionId: SOURCE, cli: 'claude', otherCliConfig: stale },
    { title: 'Unstored Claude', lastSessionId: FORK, cli: 'claude', otherCliConfig: stale },
    { title: 'Codex', lastSessionId: SOURCE, cli: 'codex', otherCliConfig: stale },
    { title: 'Approval', lastSessionId: FORK, cli: 'codex', otherCliConfig: { approval: 'sometimes' } },
  ]
  await h.restore()
  const tab = async (title: string) => (await h.request('desktop:get-state')).tabs.find((candidate) => candidate.title === title)!
  const restart = async (title: string) => h.request('desktop:restart-tab', (await tab(title)).id)
  await restart('Stored Claude')
  assert.deepEqual(h.spawns.at(-1)!.args, ['--resume', SOURCE])
  await restart('Codex')
  assert.deepEqual(h.spawns.at(-1)!.args, ['--no-daemon', '--no-alt-screen', 'resume', SOURCE])
  const spawned = h.spawns.length
  await assert.rejects(restart('Unstored Claude'), /Reasoning effort "ultra9"/)
  await assert.rejects(restart('Approval'), /Approval "sometimes"/)
  assert.equal(h.spawns.length, spawned)
  assert.deepEqual((await tab('Approval')).otherCliBlocked?.map((field) => field.key), ['approval'])
}))

test('a model read from the conversation never stops a Claude Code tab from restarting', () => resumeFixture(async (h, _root, profile, record) => {
  process.env.ANTHROPIC_MODEL = 'haiku'
  try {
    const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
    const tabId = created.activeTabId!
    const id = created.tabs[0]!.lastSessionId!
    // The first turn reaches the store only as the process ends, after the settings were checked.
    h.mockOtherCliHelp('--resume --effort --dangerously-skip-permissions')
    let recorded!: () => void
    h.blockSessionStop(tabId, new Promise<void>((resolve) => { recorded = resolve }), () => { void record(id, 'high').then(recorded) })
    let state = await h.request('desktop:restart-tab', tabId)
    assert.deepEqual(h.spawns.at(-1)!.args, ['--effort', 'high', '--resume', id])
    assert.equal(state.tabs[0]!.status, 'running')
    // Nothing is saved that the user could clear to get past it.
    h.mockOtherCliHelp(null)
    state = await h.request('desktop:restart-tab', tabId)
    assert.deepEqual(h.spawns.at(-1)!.args, ['--resume', id])
    assert.equal(state.tabs[0]!.otherCliBlocked, undefined)
  } finally { delete process.env.ANTHROPIC_MODEL }
}))

// Keep going and scheduled prompts (docs/keep-going.md, docs/scheduled-prompts.md).
async function desktopSendSession(h:Harness,directory:string){
  const {profile}=configure(h,directory);profile.tabs=[{title:'Worker',lastSessionId:SOURCE}]
  const line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true})
  await writeFile(log,line('session.start',{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}))
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  h.enableTasks(tab)
  /** One recorded turn: the prompt as the CLI saw it, an optional tool, and the final answer. */
  const turn=async(id:string,prompt:string,answer:string,tool=false)=>{
    await appendFile(log,line('user.message',{content:prompt,interactionId:id})+line('assistant.turn_start',{turnId:id})
      +(tool?line('tool.execution_start',{toolCallId:`${id}-tool`,toolName:'bash'}):'')
      +line('assistant.message',{interactionId:id,phase:'final_answer',content:answer,toolRequests:[]})+line('assistant.turn_end',{turnId:id}))
    await h.refreshRecords(tab)
  }
  const ready=async()=>{spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await pause(1600)}
  /** The pasted desktop text whose first line names `kind`, as it went to the terminal. */
  const typed=(kind:string):string[]=>spawn.written.filter(chunk=>chunk.startsWith(`\x1b[200~[Copilot CLI Desktop · ${kind} · `)).map(chunk=>chunk.slice(6,-6))
  return {tab,spawn,turn,ready,typed,log,line}
}
const promptLine=(text:string)=>text.split('\n')[0]

test('keep-going controls and handlers use the same session eligibility while scheduling remains available during a pause', async () => fixture(async (h, directory) => {
  const { tab } = await desktopSendSession(h, directory)
  const availability = async () => (await h.request('desktop:get-state')).desktopSendAvailability![tab]!
  const schedule = { text: 'Check the build', kind: 'once', at: Date.now() + 60_000 }
  assert.deepEqual(await availability(), { start: null, allowMore: null, schedule: null })

  h.enableTasks(tab, false)
  const blocked = await availability()
  assert.match(blocked.start!, /CLI version is unknown.*1\.0\.105/)
  assert.equal(blocked.schedule, blocked.start)
  await assert.rejects(async () => h.request('desktop:keep-going-set', tab, true), { message: blocked.start! })
  await assert.rejects(async () => h.request('desktop:schedule-create', tab, schedule), { message: blocked.schedule! })

  h.enableTasks(tab)
  await h.request('desktop:automation-pause', true)
  assert.deepEqual(await availability(), { start: 'Automatic work is paused.', allowMore: null, schedule: null })
  await assert.rejects(async () => h.request('desktop:keep-going-set', tab, true), { message: 'Automatic work is paused.' })
  await h.request('desktop:schedule-create', tab, schedule)
  assert.equal((await h.request('desktop:get-state')).schedules?.length, 1)
}))

test('keep going nudges a bound idle session with a nonce, continues after tool work, and stops on the done marker',async()=>fixture(async(h,directory)=>{
  const {tab,spawn,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20,budget:10})
  let loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'waiting');assert.ok(loop.dueAt!>Date.now()+15_000,'the first nudge waits its delay')
  h.desktopSendTick();assert.equal(typed('keep going').length,0,'nothing is typed before the delay')
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the first nudge is pasted')
  await waitFor(()=>spawn.written,written=>written.at(-1)==='\r','and submitted')
  const first=typed('keep going')[0]!
  assert.match(first,/^\[Copilot CLI Desktop · keep going · [0-9a-f]{12}\]\n/);assert.match(first,/KEEP-GOING: DONE/)
  let rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.deepEqual(rows.map(d=>d.state),['submitted'])
  await turn('n1',first,'Item two is done.',true);await ready()
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'waiting');assert.equal(loop.used,1)
  rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.deepEqual(rows.map(d=>d.state),['answered'])
  // The app ticks every second; a nudge that finds the prompt still settling backs off and is tried again.
  await waitFor(()=>{h.keepGoingDue(tab);h.desktopSendTick();return typed('keep going')},texts=>texts.length===2,'the second nudge is pasted')
  await pause(400)
  const second=typed('keep going')[1]!
  assert.notEqual(promptLine(second),promptLine(first),'each nudge has its own nonce')
  await turn('n2',second,'Everything on the list is finished.\nKEEP-GOING: DONE',true);await ready()
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'stopped');assert.equal(loop.stopReason,'marker');assert.equal(loop.needsAttention,true,'the person learns the list is finished')
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400)
  assert.equal(typed('keep going').length,2,'a stopped loop never nudges again')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).length,0,'its answered scope is retired')
}))

test('keep going stops for the person: typing turns it off, and a person prompt during a nudge takes it over',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  await h.request('desktop:write-tab',tab,'x')
  let loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.stopReason,'person-typed');assert.equal(loop.needsAttention,false)
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400);assert.equal(typed('keep going').length,0)
  await h.request('desktop:write-tab',tab,'\x03');await pause(2100)
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted')
  await pause(400)
  // The person's own prompt is what the session records and answers: the nudge is theirs to have replaced.
  await turn('p1','Actually, stop and summarise','Summary.')
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.stopReason,'person-typed')
  const rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.equal(rows.length,0,'the replaced nudge is discarded and its scope retired, not left uncertain')
}))

test('a keep-going nudge the session never records becomes uncertain and stops the loop for the person',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted');await pause(400)
  h.expireDesktopSend(tab)
  const state=await h.request('desktop:get-state')
  const loop=state.keepGoing![0]!
  assert.equal(loop.stopReason,'lost');assert.equal(loop.needsAttention,true)
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).map(d=>d.state),['uncertain'])
  await assert.rejects(async()=>h.request('desktop:delivery-action',state.workflowDeliveries!.find(d=>d.scope.startsWith('keep-going:'))!.id,'retry'),/Discard/)
}))

test('a scheduled prompt is sent once at its time into the idle session and ends as sent',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Check the build token=fixture-secret',kind:'once',at:Date.now()})
  let schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'active');assert.doesNotMatch(JSON.stringify(schedule),/fixture-secret/)
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const sent=typed('scheduled')[0]!
  assert.match(sent,/^\[Copilot CLI Desktop · scheduled · [0-9a-f]{12}\]\n/);assert.match(sent,/Check the build/)
  await turn('s1',sent,'The build is green.',true);await ready()
  schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'sent');assert.equal(schedule.sent,1)
  h.desktopSendTick();await pause(400);assert.equal(typed('scheduled').length,1,'a one-shot is sent once')
}))

test('a scheduled prompt for a closed session waits for the person in Needs you, who can discard it',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  await h.request('desktop:close-tab',tab)
  h.desktopSendTick();h.desktopSendTick();await pause(200)
  const state=await h.request('desktop:get-state')
  assert.equal(state.schedules![0]!.pending?.hold,'target')
  const {workflowAttention}=await import('./workflow-attention.js')
  const items=workflowAttention(state.tabs,state.meetings??[],state.workflowTasks??[],[],state.workflowDeliveries??[],[],Date.now(),{keepGoing:state.keepGoing??[],schedules:state.schedules??[]})
  const item=items.find(candidate=>candidate.reasons.includes('Scheduled prompt not sent'))
  assert.ok(item,'the held prompt is listed');assert.deepEqual(item.held!.map(held=>held.preview),['Nightly check'])
  await h.request('desktop:schedule-occurrence',state.schedules![0]!.pending!.id,'discard')
  const after=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(after.pending,null);assert.equal(after.state,'ended');assert.equal(typed('scheduled').length,0)
}))

test('a repeating prompt ends on the done marker, saved before the journal acknowledges the answer',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Pull and rerun the failing tests',kind:'every',at:Date.now(),everyMinutes:30,end:{kind:'marker'}})
  const answers=h.watchJournalAnswers()
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const sent=typed('scheduled')[0]!
  assert.match(sent,/KEEP-GOING: DONE/,'a marker-ended schedule asks for the marker')
  await turn('s1',sent,'All tests pass.\nKEEP-GOING: DONE',true);await ready()
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'done')
  assert.deepEqual(answers,[['done']],'a crash after the journal write could not lose the marker')
}))

test('restarting the session ends keep going, and an unanswered nudge of the old process becomes uncertain',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted');await pause(400)
  await h.request('desktop:restart-tab',tab)
  const state=await h.request('desktop:get-state')
  assert.equal(state.keepGoing![0]!.stopReason,'closed')
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).map(d=>d.state),['uncertain'])
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400)
  assert.equal(typed('keep going').length,1,'nothing is sent to the new process')
}))

test('a scheduled prompt the person typed over before Enter is discarded when the process restarts before its paste settles',async()=>fixture(async(h,directory)=>{
  const {tab,spawn,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.deferTaskEnter()
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted')
  await h.request('desktop:write-tab',tab,'x')
  await h.request('desktop:restart-tab',tab)
  h.flushTaskEnter();await pause(200)
  assert.ok(!spawn.written.includes('\r'),'Enter never went out')
  const state=await h.request('desktop:get-state')
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('schedule:')).map(d=>d.state),[],'no submitted row is left to block the conversation')
  assert.equal(state.schedules![0]!.state,'ended');assert.equal(state.schedules![0]!.endReason,'skipped')
}))

test('a scheduled prompt the session recorded counts even when its process ends before the answer',async()=>fixture(async(h,directory)=>{
  const {tab,ready,typed}=await desktopSendSession(h,directory)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:'Start',interactionId:'w1'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'w1'}})+'\n'+JSON.stringify({type:'assistant.message',data:{interactionId:'w1',phase:'final_answer',content:'Started.',toolRequests:[]}})+'\n'+JSON.stringify({type:'assistant.turn_end',data:{turnId:'w1'}})+'\n')
  await h.refreshRecords(tab);await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  // The CLI records the prompt, then the process restarts before any answer.
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'s1'}})+'\n')
  await h.refreshRecords(tab)
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,1,'counted when the session recorded it')
  await h.request('desktop:restart-tab',tab)
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('discarding a scheduled handoff counts a prompt the CLI recorded while Desktop was not reading its log',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  // The CLI records the prompt, but the tab restarts before Desktop reads that record.
  await h.request('desktop:restart-tab',tab)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n')
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,0,'Desktop missed the live record')
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.sent,1);assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('Send now refuses a confirmation for a session other than the one it would send to, even the scheduled one',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    const original=(db.prepare('SELECT snapshot FROM schedules').get() as {snapshot:string}).snapshot
    // The session no longer matches the schedule: the prompt is held for the person.
    db.prepare('UPDATE schedules SET snapshot=?').run('0'.repeat(64))
    h.desktopSendTick();h.desktopSendTick();await pause(200)
    const pending=(await h.request('desktop:get-state')).schedules![0]!.pending!
    assert.equal(pending.hold,'target')
    const shown=await h.request('desktop:schedule-recipient',pending.id) as {change:string;token:string}
    assert.equal(shown.token,original,'the token names the session as it is now')
    // The schedule's recipient returns to the scheduled session; a confirmation for another one is still refused.
    db.prepare('UPDATE schedules SET snapshot=?').run(original)
    await assert.rejects(async()=>h.request('desktop:schedule-occurrence',pending.id,'send-now-here','f'.repeat(64)),/changed again/)
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.hold,'target','the prompt stays held')
    await h.request('desktop:schedule-occurrence',pending.id,'send-now-here',original)
    h.desktopSendTick();h.desktopSendTick()
    await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the confirmed prompt is pasted')
  }finally{db.close()}
}))

test('a scheduled handoff whose schedule cannot be saved stays to be discarded again, and its recorded prompt still counts',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  await h.request('desktop:restart-tab',tab)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n')
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await assert.rejects(async()=>h.request('desktop:delivery-action',row.id,'discard'),/could not be updated/)
    lock.exec('ROLLBACK')
  }finally{lock.close()}
  const kept=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.id===row.id)!
  assert.equal(kept.state,'uncertain','the handoff is still there to discard')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.sent,1);assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('a failed schedule begin under a persistent write lock leaves no queued rows and retries without a duplicate paste',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:automation-pause',true)
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick()
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.state,'minted')
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  const journal=new DatabaseSync(join(directory,'workflow-deliveries.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await h.request('desktop:automation-pause',false)
    h.desktopSendTick();await pause(2_150)
    h.desktopSendTick();await pause(280)
    assert.deepEqual(journal.prepare('SELECT state FROM deliveries').all(),[],'repeated attempts do not accumulate cancelled rows')
    assert.deepEqual(typed('scheduled'),[])
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.state,'minted')
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return typed('scheduled')},texts=>texts.length===1,'the unlocked schedule retries its single occurrence')
    await pause(400);h.desktopSendTick()
    assert.equal(typed('scheduled').length,1)
  }finally{journal.close();lock.close()}
}))

test('a refused journal begin with a locked schedule rollback stays visible and unblocks automatically',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    h.refuseNextDesktopJournalBegin(()=>lock.exec('BEGIN IMMEDIATE'))
    h.desktopSendTick()
    const state=await waitFor(()=>h.request('desktop:get-state'),value=>value.workflowDeliveries!.some(d=>d.state==='queued'),'the recoverable queued handoff')
    assert.equal(state.schedules![0]!.pending?.state,'begun')
    assert.deepEqual(typed('scheduled'),[])
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return typed('scheduled')},texts=>texts.length===1,'unbegin and journal cleanup allow a fresh attempt')
    const recovered=await h.request('desktop:get-state')
    assert.deepEqual(recovered.workflowDeliveries!.filter(d=>d.scope.startsWith('schedule:')).map(d=>d.state),['submitted'])
  }finally{lock.close()}
}))

test('a locked target hold is retried without disabling scheduled prompts',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:automation-pause',true)
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick()
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.prepare('UPDATE schedules SET snapshot=?').run('0'.repeat(64))
    lock.exec('BEGIN IMMEDIATE')
    await h.request('desktop:automation-pause',false)
    h.desktopSendTick()
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.hold,null)
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return h.request('desktop:get-state')},state=>state.schedules![0]!.pending?.hold==='target','the target hold retries after unlocking')
    assert.deepEqual(typed('scheduled'),[])
  }finally{lock.close()}
}))

for (const lockTakeover of [false,true]) test(`a recorded prompt survives a locked early count write${lockTakeover?' and takeover settlement':''}`,async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed,log,line}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:lockTakeover?{kind:'marker'}:{kind:'count',count:1}})
  h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await appendFile(log,line('user.message',{content:typed('scheduled')[0]!,interactionId:'s1'})+line('assistant.turn_start',{turnId:'s1'}))
    await h.refreshRecords(tab)
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,0)
    if (!lockTakeover) lock.exec('ROLLBACK')
    await turn('person','My own request','My answer.\nKEEP-GOING: DONE')
    if (lockTakeover) {
      const state=await h.request('desktop:get-state')
      const row=state.workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
      assert.equal(row.state,'uncertain');assert.equal(state.schedules![0]!.sent,0)
      lock.exec('ROLLBACK')
      await h.request('desktop:delivery-action',row.id,'discard')
    }
    const state=await h.request('desktop:get-state')
    const schedule=state.schedules![0]!
    assert.equal(schedule.sent,1)
    assert.equal(schedule.state,lockTakeover?'active':'ended')
    assert.equal(schedule.endReason,lockTakeover?null:'count')
    assert.equal(state.workflowDeliveries!.some(d=>d.scope.startsWith('schedule:')),false)
  }finally{lock.close()}
}))

for (const outcome of ['legacy','subagent','abort','error'] as const) test(`a locked scheduled answer recovers the correct marker (${outcome})`,async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed,log,line}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Pull and rerun the failing tests',kind:'every',at:Date.now(),everyMinutes:30,end:{kind:'marker'}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    const answer={interactionId:'s1',content:'All tests pass.\nKEEP-GOING: DONE',toolRequests:[]}
    const rootMessage=line('assistant.message',outcome==='subagent'?{...answer,content:'More work remains.'}:answer)
    const subagent=JSON.stringify({type:'assistant.message',agentId:'child',data:{...answer,phase:'final_answer'}})+'\n'
    const end=outcome==='abort'?line('abort',{}):line('assistant.turn_end',{turnId:'s1'})
    const response=outcome==='error'
      ? line('assistant.message',{...answer,phase:'final_answer'})+line('tool.execution_start',{toolCallId:'tool'})+end+line('session.error',{message:'Model failed'})
      : rootMessage+(outcome==='subagent'?subagent:'')+end
    await appendFile(log,line('user.message',{content:typed('scheduled')[0]!,interactionId:'s1'})+line('assistant.turn_start',{turnId:'s1'})+response)
    await h.refreshRecords(tab)
    lock.exec('ROLLBACK')
  }finally{lock.close()}
  let state=await h.request('desktop:get-state')
  const row=state.workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain','the answer is not acknowledged before the schedule saved it')
  assert.equal(state.schedules![0]!.state,'active')
  await h.request('desktop:delivery-action',row.id,'discard')
  state=await h.request('desktop:get-state')
  assert.equal(state.schedules![0]!.sent,1)
  assert.equal(state.schedules![0]!.state,outcome==='legacy'?'ended':'active')
  assert.equal(state.schedules![0]!.endReason,outcome==='legacy'?'done':null)
}))

test('discarding a scheduled handoff that is still being answered is refused and leaves its schedule alone',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'submitted')
  await assert.rejects(async()=>h.request('desktop:delivery-action',row.id,'discard'),/not waiting for a decision/)
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'active');assert.equal(schedule.pending?.state,'begun')
}))

test('the meeting strip removes a closed meeting with its runs in one request, refuses anything still open, and keeps the records', async () => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return
  const repo = join(directory, 'strip-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'doc.md'), 'v1\n')
  plain('add', '.')
  plain('commit', '-qm', 'init')

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  const run = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: null })
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: [] }), /Only a closed meeting/)
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [], groups: [run.groupId] }), /Only a finished reviewer run/)
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [], groups: [] }), /Nothing to remove/)

  await h.request('desktop:meeting-action', run.meetingId, 'stop')
  const closed = await h.request('desktop:get-state')
  assert.equal(closed.meetings?.find((m) => m.id === run.meetingId)?.stage, 'closed')
  assert.equal(closed.tempReviewerGroups?.find((g) => g.id === run.groupId)?.stage, 'ended')
  assert.equal(typeof closed.tempReviewerGroups?.find((g) => g.id === run.groupId)?.endedAt, 'number')

  // All or nothing: an unknown member refuses the whole request, and the closed meeting stays shown.
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: ['00000000-0000-4000-8000-000000000000'] }), /no longer listed/)
  assert.ok((await h.request('desktop:get-state')).meetings?.some((m) => m.id === run.meetingId))

  await h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: [run.groupId] })
  const hidden = await h.request('desktop:get-state')
  assert.equal(hidden.meetings?.some((m) => m.id === run.meetingId), false, 'the closed meeting leaves the strip')
  assert.equal(hidden.tempReviewerGroups?.some((g) => g.id === run.groupId), false, 'and so does its run')
  // Display only: the run's record is still there, so the existing delete action still finds it.
  await h.request('desktop:temp-reviewer-action', run.groupId, 'dismiss-ended')
}))

test('PR verification IPC validates, preserves legacy workspace saves, resets and rolls back independently', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async () => h.requestSettings('desktop-settings:get') as Promise<import('../renderer/global.js').DesktopSettingsSnapshot>
  const global = (mode: unknown) => h.requestSettings('desktop-settings:update-preferences', { prVerificationMode: mode })
  const save = (mode?: unknown) => h.requestSettings('desktop-settings:update-workspace-profile', profile.id,
    profile.name, profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined, undefined, undefined, {}, undefined, mode)
  assert.equal((await get()).prVerificationMode, 'verified')
  await assert.rejects(global('invalid'), /Invalid desktop preferences/)
  await assert.rejects(save(false), /Invalid PR verification mode/)
  await global('deep')
  await save('quick')
  await save()
  assert.equal((await get()).profiles[0]!.prVerificationMode, 'quick')
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(save(null), /disk full/)
  assert.equal(profile.prVerificationMode, 'quick')
  await save(null)
  assert.equal(profile.prVerificationMode, undefined)
  assert.equal((await get()).prVerificationMode, 'deep')
}))

test('Desktop defaults IPC updates only inherited launches, rejects stale edits, and rolls back on failure', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const get = async () => h.requestSettings('desktop-settings:get') as Promise<import('../renderer/global.js').DesktopSettingsSnapshot>
  const initial = await get()
  const edit = { revision: initial.workspaceRevision, changes: { 'launch.agent': { value: 'shared' }, permissionPreset: { value: 'read-only' } } }
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', edit), /disk full/)
  assert.equal((await get()).workspaceRevision, initial.workspaceRevision)
  assert.equal(profile.launch.agent, '')
  await h.requestSettings('desktop-settings:update-workspace-defaults', edit)
  assert.equal(profile.launch.agent, 'shared')
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', edit), /changed/)
  const save = (changes: object) => h.requestSettings('desktop-settings:update-workspace-profile', profile.id,
    'Name', 'default', 'auto-resume', initial.workspaceDefaults.launch, undefined, undefined, undefined, changes)
  await save({})
  assert.deepEqual(profile.overriddenFields, [])
  assert.equal(profile.permissionPreset, 'read-only')
  await save({ 'launch.agent': { value: '' } })
  const changed = await get()
  await h.requestSettings('desktop-settings:update-workspace-defaults', {
    revision: changed.workspaceRevision, changes: { 'launch.agent': { value: 'new' } },
  })
  assert.equal(profile.launch.agent, '')
  await save({ 'launch.agent': 'reset' })
  assert.equal(profile.launch.agent, 'new')
  assert.deepEqual(profile.overriddenFields, [])
  await h.createMain()
  assert.ok(h.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
  assert.ok(h.spawns[0]!.args.includes('--agent=new') || h.spawns[0]!.args.includes('new'))
  await h.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.launch.agent, 'new')
}))

test('installed upgrade respects late restores, retries failed publication and protects a newer file from all later saves', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const file = join(directory, 'desktop.json')
  const legacy = (name: string) => JSON.stringify({ trayEnabled: false, profiles: [{ path: directory, name, launch: { agent: 'local' } }] })
  await writeFile(file, legacy('first'))
  await h.runStartupConfigAndSweepForTest({ betweenLoadAndStartupSave: () => writeFile(file, legacy('restored')) })
  const restored = await readDesktopConfig(file)
  assert.equal(restored.profiles[0]?.name, 'restored')
  assert.deepEqual(restored.profiles[0]?.overriddenFields, ['launch.agent'])
  assert.equal(JSON.parse(await readFile(file, 'utf8')).workspaceDefaultsVersion, 1)
  const backups = () => readdir(directory).then(files => files.filter(name => name.startsWith('desktop.json.pre-defaults-')))
  const count = (await backups()).length
  await h.runStartupConfigAndSweepForTest()
  assert.equal((await backups()).length, count)
  await writeFile(file, legacy('retry'))
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('ENOSPC') })
  await h.runStartupConfigAndSweepForTest()
  assert.equal(await readFile(file, 'utf8'), legacy('retry'))
  const save = () => h.requestSettings('desktop-settings:update-preferences', { notifications: false })
  await save()
  assert.equal(JSON.parse(await readFile(file, 'utf8')).workspaceDefaultsVersion, 1)
  assert.equal((await backups()).length, count + 1)
  const newer = JSON.stringify({ ...restored, workspaceDefaultsVersion: 42 })
  await writeFile(file, newer)
  assert.equal((await h.runStartupConfigAndSweepForTest()).writesBlocked, true)
  const blocked = await h.requestSettings('desktop-settings:get') as import('../renderer/global.js').DesktopSettingsSnapshot
  assert.equal(blocked.settingsReadOnly, true)
  assert.equal(blocked.profiles[0]?.launch.agent, 'local')
  await assert.rejects(save(), /newer version/)
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', {
    revision: blocked.workspaceRevision, changes: { permissionPreset: { value: 'full-access' } },
  }), /newer version/)
  await h.flushConfig()
  assert.equal(await readFile(file, 'utf8'), newer)
}))

test('workspace launch switch rolls back both directions and retains future selectors across a legacy rename', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.otherCli = { claude: { approval: 'future-level' } }
  profile.launch.agent = 'mine'
  profile.overriddenFields = ['launch.agent', 'otherCli.claude.approval']
  const own = structuredClone(profile)
  const save = (follow: boolean, changes = {}, shown = follow ? DEFAULT_DESKTOP_CONFIG.workspaceDefaults : own) =>
    h.requestSettings('desktop-settings:update-workspace-profile',
      profile.id, 'Project', shown.permissionPreset, shown.defaultResumeMode, shown.launch, shown.otherCli,
      undefined, undefined, changes, follow)
  await assert.rejects(save(true, {}, own), /Launch settings changed/)
  const fail = () => h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  fail()
  await assert.rejects(save(true), /disk full/)
  assert.equal(profile.launch.agent, 'mine')
  assert.equal(profile.useDesktopDefaults, undefined)
  assert.equal(profile.inactiveLaunchPins, undefined)
  await save(true)
  assert.equal(profile.launch.agent, '')
  assert.equal(profile.otherCli, undefined)
  const hidden = structuredClone(profile)
  await h.requestSettings('desktop-settings:update-workspace-profile', profile.id, 'Renamed',
    profile.permissionPreset, profile.defaultResumeMode, profile.launch, profile.otherCli)
  assert.deepEqual(profile.inactiveLaunchPins, hidden.inactiveLaunchPins)
  fail()
  await assert.rejects(save(false), /disk full/)
  assert.deepEqual(profile, { ...hidden, name: 'Renamed' })
  await assert.rejects(save(false, { 'otherCli.claude.approval': { value: 'unknown' } }), /does not support/)
  await save(false)
  const restored = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!
  assert.equal(restored.otherCli?.claude?.approval, 'future-level')
  assert.equal(restored.launch.agent, 'mine')
  assert.equal(restored.inactiveLaunchPins, undefined)
}))

// The local review commands exist in the PowerShell helper only, so Desktop serves them on Windows only.
test('a Windows Copilot tab hosts a verified local review through its helper, with a hidden Copilot reviewer counted by served pages', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const repo = await repository()
  try {
    const root = await realPathNative(repo.folder)
    await writeFile(join(root, 'login.cfg'), 'retry = 3\n')
    await writeFile(join(root, 'new.txt'), 'line\n'.repeat(9000))
    const untracked = ['new.txt']
    const { snapshot, manifest } = repo.snapshot(untracked)
    const localReview = { snapshot, untracked }
    const profile = createWorkspaceProfile(root, 'default')
    profile.defaultResumeMode = 'new'
    const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] }
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id, reviewerEntries: [{ id: 'seat-copilot', cli: 'copilot' }] }, capabilities)
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const bind = async (tabId: string, sessionId: string, prompt: string, pid = 10): Promise<string> => {
      const path = join(directory, 'session-state', sessionId, 'events.jsonl')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() }) + line('user.message', { content: prompt, interactionId: 'first' }))
      await writeFile(join(dirname(path), `inuse.${pid + 1}.lock`), '')
      h.configureBinding(tabId, pid, [pid, pid + 1])
      return path
    }
    h.createTestWindow()
    const created = await h.createMain()
    const tabId = created.activeTabId!
    const sessionId = created.tabs.find(tab => tab.id === tabId)!.lastSessionId!
    const events = await bind(tabId, sessionId, 'Start a review meeting')
    const asked = h.answerMessageBoxes(1) as Array<{ title?: string; message?: string; detail?: string; buttons?: string[] }>
    const local = h.localReviewForTest()
    const start = () => h.meetingCommand(tabId, 'start', sessionId, 'Scope and snapshot', { topic: 'Private local review', reviewers: true, localReview })

    // Only the person's own /review-and-fix-local message opens one, and only with reviewers and no helper patch.
    const unasked = await start()
    assert.equal(unasked.ok, false)
    assert.match(unasked.message, /begins with \/review-and-fix-local/)
    await appendFile(events, line('user.message', { content: '/review-and-fix-local review my changes', interactionId: 'local' }))
    assert.match((await h.meetingCommand(tabId, 'start', sessionId, 'Scope', { localReview })).message, /-Reviewers and -LocalReview/)
    assert.match((await h.meetingCommand(tabId, 'start', sessionId, 'Scope', { reviewers: true, localReview, changes: 'patch' })).message, /without -Changes/)
    assert.match((await h.meetingCommand(tabId, 'start', undefined, 'Scope', { reviewers: true, localReview })).message, /verified, running Copilot conversation/)
    assert.equal((await h.meetingCommand(tabId, 'next', sessionId)).ok, false, 'nothing to poll before a review exists')
    assert.equal(asked.length, 0)
    assert.equal(local.hostSeat(tabId), null)
    assert.match((await start()).message, /Desktop is still starting/)
    local.ready()

    const opened = await start()
    assert.ok(opened.ok, opened.message)
    assert.match(opened.message, new RegExp(`Meeting \\w+ is open\\. Local snapshot ${snapshot}\\..*Only configured reviewers count`))
    assert.equal(asked.length, 0)
    const seat = local.hostSeat(tabId)!
    assert.equal(seat.native, true)
    assert.equal(seat.folder, root)
    assert.doesNotMatch(local.savedSeats(), new RegExp(seat.id))
    const meetingId = seat.meetingId
    const state = await h.request('desktop:get-state')
    assert.equal(state.meetings?.find(meeting => meeting.id === meetingId)?.hostDesktopTabId, tabId, 'the strip shows the meeting on the hosting tab')

    // While it hosts, the tab starts and joins nothing else, and only its own conversation speaks for the seat.
    assert.match((await h.meetingCommand(tabId, 'start', sessionId)).message, /hosts a local review/)
    assert.match((await start()).message, new RegExp(`Finish meeting ${meetingId} first`))
    const guests = h.guestMeetingForTest()
    const other = guests.startHost('Other host', null, false, 'Another meeting', 'Plan')
    await assert.rejects(h.request('desktop:meeting-action', other.meetingId, 'join', tabId), /hosts a local review/)
    guests.endHost(other.seatId)
    assert.equal((await h.meetingCommand(tabId, 'status', FORK)).message.includes(meetingId), false, 'another conversation learns nothing of it')
    const status = await h.meetingCommand(tabId, 'status', sessionId)
    assert.ok(status.ok && status.message.includes(meetingId), status.message)

    // A hidden Copilot reviewer in a second tab. Its round message names the helper call, not the patch file.
    const second = await h.request('desktop:create-tab', 'new', profile.id)
    const reviewerTab = second.tabs.find(tab => tab.id !== tabId)!
    const reviewerSession = reviewerTab.lastSessionId!
    await bind(reviewerTab.id, reviewerSession, 'READY', 20)
    local.seedCopilotReviewer(meetingId, tabId, reviewerTab.id, profile.id, root, manifest.head)
    const message = guests.pendingNativeDelivery(reviewerTab.id)!
    assert.match(message, /Read it only with: & "\$env:COPILOT_DESKTOP_MEETING_HELPER" show -Name changes -Round 1\n/)
    assert.doesNotMatch(message.slice(0, message.indexOf('\n-----\n')), /changes\.patch/)

    const show = (tab: string, session: string, round: number, offset: number, verifySnapshot?: string) =>
      h.meetingCommand(tab, 'show', session, '', { show: { name: 'changes', round, offset, ...(verifySnapshot ? { verifySnapshot } : {}) } })
    const readAll = async (tab: string, session: string, round: number, pages = Number.MAX_SAFE_INTEGER): Promise<string> => {
      let text = ''
      for (let offset = 0, read = 0; read < pages; read++) {
        const page = await show(tab, session, round, offset)
        assert.ok(page.ok, page.message)
        const body = page.message.slice(0, page.message.lastIndexOf('\n['))
        text += body
        offset += body.length
        if (page.message.endsWith('[end]')) break
        assert.match(page.message, tab === tabId ? /more characters: show -Name changes -Round \d+ -Offset \d+\]$/
          : /more characters: & "\$env:COPILOT_DESKTOP_MEETING_HELPER" show -Name changes -Round \d+ -Offset \d+\]$/)
      }
      return text
    }
    const turn = (verified: boolean) => (delivery: { id?: string; meetingId: string; round: number }): CompletedTurn => ({
      content: `[meeting ${delivery.meetingId} · round ${delivery.round} · from the desktop]\nYou are a reviewer.`, desktop: true,
      confirmedDeliveryId: verified ? delivery.id ?? null : null, reply: 'No findings.', failure: null, end: 'final', nonce: null, interactionId: 'review', rootTool: true, finalMessage: 'No findings.',
    })
    const receipt = async (round: number, id: string) => {
      const result = await show(tabId, sessionId, round, 0, id)
      assert.ok(result.ok, result.message)
      return JSON.parse(result.message) as { complete: boolean; hostRead: boolean; head: string; reviewers: Array<{ id: string; delivered: boolean }> }
    }

    // Round 1: host and reviewer read every page, and the reviewer's answer is provably this round's.
    const hostPatch = await readAll(tabId, sessionId, 1)
    assert.ok(hostPatch.startsWith(`# Desktop local review v1 ${snapshot}\n`))
    assert.ok(hostPatch.length > 40_000, 'several pages')
    assert.equal(await readAll(reviewerTab.id, reviewerSession, 1), hostPatch)
    assert.equal((await show(reviewerTab.id, reviewerSession, 1, 0, snapshot)).ok, false, 'a reviewer verifies nothing')
    assert.equal((await show(reviewerTab.id, FORK, 1, 0)).ok, false, 'another conversation in the reviewer tab reads nothing')
    assert.equal((await show(reviewerTab.id, reviewerSession, 1, 0)).ok, true)
    local.answer(reviewerTab.id, 'No findings.', turn(true))
    const first = await receipt(1, snapshot)
    assert.deepEqual(first.reviewers, [{ id: 'seat-copilot', label: 'Copilot CLI', delivered: true }])
    assert.equal(first.hostRead, true)
    assert.equal(first.head, manifest.head)
    assert.equal(first.complete, true)

    // Round 2: the same reading, but the answer cannot be tied to the round (as after a manual "use this answer").
    await writeFile(join(root, 'login.cfg'), 'retry = 5\n')
    const next = repo.snapshot(untracked).snapshot as string
    assert.match((await h.meetingCommand(tabId, 'round', sessionId, 'Fixed')).message, /fresh descriptor/)
    const posted = await h.meetingCommand(tabId, 'round', sessionId, 'Fixed', { localReview: { snapshot: next, untracked } })
    assert.ok(posted.ok, posted.message)
    assert.equal(asked.filter(question => question.title === 'Private local review').length, 0, 'the same selection is not asked about again')
    assert.match(guests.pendingNativeDelivery(reviewerTab.id)!, /show -Name changes -Round 2\n/)
    await readAll(tabId, sessionId, 2)
    await readAll(reviewerTab.id, reviewerSession, 2)
    local.answer(reviewerTab.id, 'No findings.', turn(false))
    const second2 = await receipt(2, next)
    assert.equal(second2.reviewers[0]!.delivered, false)
    assert.equal(second2.hostRead, true)
    assert.equal(second2.complete, false)

    // Round 3: a provable answer after one page only.
    const third = await h.meetingCommand(tabId, 'round', sessionId, 'Again', { localReview: { snapshot: next, untracked } })
    assert.ok(third.ok, third.message)
    await readAll(tabId, sessionId, 3)
    await readAll(reviewerTab.id, reviewerSession, 3, 1)
    local.answer(reviewerTab.id, 'No findings.', turn(true))
    assert.equal((await receipt(3, next)).reviewers[0]!.delivered, false)

    // The host retries a reviewer that left through its own seat: once, and only from its own conversation.
    local.failReviewer(meetingId, 'seat-copilot')
    assert.match((await h.meetingCommand(tabId, 'status', sessionId)).message, /Copilot CLI: left .*\(The session ended\.\) \[seat_id: seat-copilot\]/)
    const retry = (session: string) => h.meetingCommand(tabId, 'retry-reviewer', session, '', { seatId: 'seat-copilot' })
    assert.equal((await retry(FORK)).ok, false, 'another conversation cannot retry for the host')
    const [accepted, duplicate] = await Promise.all([retry(sessionId), retry(sessionId)])
    assert.equal(accepted.ok, true, accepted.message)
    assert.match(accepted.message, /Retry started for seat seat-copilot/)
    assert.equal(duplicate.ok, false, 'a concurrent retry cannot replace the launch')

    // Closing the hosting tab ends the review it hosted.
    assert.ok(local.meetingOpen(meetingId))
    await h.request('desktop:close-tab', tabId)
    assert.equal(local.meetingOpen(meetingId), false)
    assert.equal(local.hostSeat(tabId), null)
  } finally { await repo.cleanup() }
}))
