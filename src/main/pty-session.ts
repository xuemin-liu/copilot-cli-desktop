import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { killWindowsProcessTree } from './process-tree.js'
import { approvalOutsideIdleComposer, detectApprovalPrompt, extractSessionId } from './approval-heuristic.js'
import { copilotSessionRoot } from './session-fork.js'
import { SessionPermissionMonitor, readSessionLogBoundary, statSessionLog } from './session-permission-monitor.js'
import { isValidSessionId } from './session-id.js'
import { SessionStoreDiscovery } from './session-store-discovery.js'
import type { StoreDiscoveryOptions } from './session-store-discovery.js'
import type { SessionIdDiscovery } from './agent-cli.js'
import type { PtyLike, SpawnPtyFn } from './pty-backend.js'
import type { SessionLifecycleStatus } from './types.js'
import type { SessionCli } from './session-cli.js'
import { TerminalActivity } from './terminal-activity.js'
import { isConsoleAnswer } from './program-status.js'
import type { SessionActivity } from './session-activity.js'
import type { ActivityDetail } from './activity-label.js'
import { startupTrustPromptOnScreen, visibleTerminalText } from './bundled-skills.js'
import { BracketedPasteTracker, dialogOnScreen, isPassiveTerminalInput, isTerminalReply } from './session-task.js'
import { SessionBindingReader, sessionResumeOffset, type SessionBinding } from './session-binding.js'
import { sessionToolsSpawnEnvironment } from './session-tools-policy.js'

// Copilot may include the current mode and approval policy between the navigation hints.
const PROMPT_FOOTER = /(?:^|\s)open sidebar · (?:[\w -]{1,40} · ){0,2}\/ commands · \? help · tab next tab(?: [\w./:-]{1,80}(?: \(\d+(?:\.\d+)?x\))?)?$/i

const MAX_OUTPUT_LINES = 500
// Bounds on top of the line count: a single newline-free burst (or one very
// long line) could otherwise grow `pendingLine`/`outputLines` without limit
// regardless of MAX_OUTPUT_LINES.
const MAX_LINE_CHARS = 8_000
const MAX_PENDING_CHARS = 64_000
const MAX_HEURISTIC_CHARS = 16_000

function boundedOutputLine(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…[truncated]` : line
}

export interface PtySessionOptions {
  file: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  closeSummaryLaunch?: import('./session-close-summary.js').CloseSummaryLaunch
  /** Tool endpoints prepared for this process, supplied separately from the inherited shell environment. */
  toolEnv?: NodeJS.ProcessEnv
  cols?: number
  rows?: number
  spawnPty: SpawnPtyFn
  /** Called only for a started process. Cleanup survives removal of tab event listeners. */
  onProcessStarted?: () => () => void
  ruleCheckout?: import('./checkout-git.js').CheckoutContext
  worktreeTimeoutMinutes?: number
  /** The full commit a new worktree starts from, for a rule. Without it, that is the project's own `HEAD`. */
  worktreeStart?: string
  forceKillTimeoutMs?: number
  sessionId?: string | null
  discoverSessionIdFromOutput?: boolean
  /** Watch the session store for the new session's directory (a worktree launch cannot be given an id). */
  discoverSessionIdFromStore?: StoreDiscoveryOptions
  monitorSessionPermissions?: boolean
  /** Only new interactive Copilot seats, until their first input. */
  watchMeetingTrust?: boolean
  /** Opt in only interactive other-CLI and remote Copilot tabs. */
  screenCli?: SessionCli
  /** The program can report its own status, for display. */
  reportsStatus?: boolean
  /** Another CLI's own way to find the id of the session it started; used instead of the Copilot store watch. */
  sessionIdDiscovery?: SessionIdDiscovery
  /** Local providers can still identify a conversation after its process has exited. */
  discoverOnExit?: () => boolean
  /** False for a CLI other than Copilot: the approval-prompt patterns are Copilot's, and would misfire on its output. */
  detectApprovals?: boolean
  /** The program's name in the message shown when it exits unexpectedly. Defaults to `copilot`. */
  processLabel?: string
  /** A backend may provide verified session ownership; the native backend defaults to CLI PID/registry evidence. */
  sessionBindingReader?: Pick<SessionBindingReader, 'read'> & Partial<Pick<SessionBindingReader, 'diagnostic' | 'initialRecipientReady'>>
}

type InputSource = 'add-dir' | 'rename' | 'wsl-rename' | 'folder-trust' | 'empty-enter' | 'empty-enter-no-relay'

export interface PtySessionExit {
  exitCode: number
  signal: number | undefined
  expected: boolean
}

/**
 * Owns exactly one spawned `copilot` process (via either the real `node-pty`
 * backend or the headless child-process backend — see pty-backend.ts) and
 * tracks its best-effort lifecycle status. Mirrors the reference project's
 * EventEmitter-based process supervisor: 'status', 'log', 'desktop-event', and
 * 'exit' events, with a bounded ring buffer of recent output for diagnostics.
 */
export class PtySession extends EventEmitter {
  private readonly options: Required<Pick<PtySessionOptions, 'cols' | 'rows' | 'forceKillTimeoutMs'>> & PtySessionOptions
  private pty: PtyLike | null = null
  private statusValue: SessionLifecycleStatus = 'starting'
  private activityValue: SessionActivity | null = null
  private activityDetailValue: ActivityDetail | null = null
  private sessionCwdValue: string | null = null
  private stopping = false
  private readonly startupAbort = new AbortController()
  private pendingSpawn?: Promise<void>
  private stopPromise?: Promise<void>
  private readonly outputLines: string[] = []
  private pendingLine = ''
  private heuristicBuffer = ''
  private readonly bracketedPasteTracker = new BracketedPasteTracker()
  private lastKnownSessionId: string | null
  private permissionMonitor: SessionPermissionMonitor | null = null
  private monitoredSession: { sessionId: string; logPath: string; replayHistory: boolean | number } | null = null
  private bindingReader: PtySessionOptions['sessionBindingReader'] | null = null
  private bindingState: SessionBinding = { kind: 'unavailable' }
  private bindingRefresh: Promise<void> | null = null
  private bindingTimer: NodeJS.Timeout | null = null
  private bindingStartedAt = 0
  private editBoundary = { since: 0, tick: 0 }
  private freshSessionVersionValue: string | null = null
  private deliveryRevision = 0
  private initialDeliverySessionId: string | null
  private pendingSessionId: string | null = null
  private readonly bindingPositions = new Map<string, { position: number; identity: string }>()
  private storeDiscovery: SessionIdDiscovery | null = null
  private exitHandled = false
  private naturalExit = false
  private finalDiscovery: Promise<void> | null = null
  private exitCompletion: Promise<void> | null = null
  private permissionDrain: Promise<void> | null = null

  private releaseProcess: (() => void) | undefined
  private processEnded(): void {
    const release = this.releaseProcess
    this.releaseProcess = undefined
    release?.()
  }

  constructor(options: PtySessionOptions) {
    super()
    this.options = {
      ...options,
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      forceKillTimeoutMs: options.forceKillTimeoutMs ?? 3_000,
    }
    this.lastKnownSessionId = options.sessionId ?? null
    this.on('session-record-reset', reason => {
      if (reason !== 'monitor-attached') this.invalidatePendingEdit()
    })
    // Only Desktop's explicit launch target can anchor first delivery; persisted ids or output hints alone cannot.
    this.initialDeliverySessionId = options.sessionId && options.args.some(arg => arg === `--resume=${options.sessionId}` || arg === `--session-id=${options.sessionId}`)
      ? options.sessionId : null
  }

  private screen?: TerminalActivity
  get screenActivity() { return this.screen?.activity ?? null }
  get reportedActivity() { return this.screen?.reportedActivity ?? null }
  answeredByConsole(data: string, fromParser = false): boolean {
    return this.screen?.answersConsole === true && isConsoleAnswer(data, fromParser)
  }
  get idleScreenVisible() { return this.screen?.idleScreenVisible === true }
  get codexVoiceFrame() { return this.screen?.codexVoiceFrame ?? null }
  get currentScreenRows(): string[] | null { return (this.screen ?? this.composerScreen)?.currentRows() ?? null }
  get screenDiagnostic() {
    if (this.screen) return `activity=${this.screen.diagnostic}` as const
    if (this.composerScreen) return `composer=${this.composerScreen.diagnostic}` as const
    return 'none' as const
  }

  get idleCopilotPrompt() { return this.screen?.idleCopilotPrompt ?? null }
  get settledCopilotPrompt() { return this.screen?.settledCopilotPrompt ?? null }
  get emptyCopilotInput() { return this.screen?.emptyCopilotInput === true }
  get wslPasteComposer() { return this.screen?.wslPasteComposer ?? null }
  get copilotApprovalVisible() { return (this.screen ?? this.composerScreen)?.copilotApprovalVisible === true }
  get copilotQuestionStep() { return (this.screen ?? this.composerScreen)?.copilotQuestionStep ?? null }
  get copilotInputFrame() { return this.screen?.copilotInputFrame ?? null }
  private get approvalFrame() { return this.composerScreen?.copilotInputFrame ?? this.copilotInputFrame }
  /** A split repaint can show an old quote alone or above an empty box. This only permits waiting. */
  get copilotApprovalEchoPending(): boolean {
    const screen = this.composerScreen ?? this.screen
    if (!screen) return false
    if (screen.activity === null) return true
    const frame = this.approvalFrame
    const outside = frame?.outside ?? screen.currentRows()?.join('\n')
    return outside === undefined || (detectApprovalPrompt(outside) && !approvalOutsideIdleComposer(outside, frame?.controls ?? ''))
  }
  get copilotApprovalOutsidePrompt(): boolean {
    const frame = this.approvalFrame
    return !!frame && approvalOutsideIdleComposer(frame.outside, frame.controls)
  }
  /** Only after verifying the paste in the idle composer. A long question may already have scrolled out of its box. */
  clearEchoApproval(verifiedQuestion?: string): boolean {
    const activity = verifiedQuestion && this.composerScreen ? this.composerScreen.activity : this.screenActivity
    if (this.statusValue !== 'approval-needed' || activity !== 'idle' || this.copilotApprovalVisible) return false
    const frame = this.approvalFrame
    if (!frame || approvalOutsideIdleComposer(frame.outside, frame.controls)) return false
    // A verified paste can repaint earlier transcript text as well as the draft.
    if (!detectApprovalPrompt([...frame.body, frame.outside].join('\n'))
      && !(verifiedQuestion && detectApprovalPrompt(verifiedQuestion))) return false
    this.heuristicBuffer = ''
    this.setStatus('running')
    return true
  }
  /** Requires a quiet screen and idle activity from the host monitor or a fresh Linux log read. */
  clearStaleApproval(confirmedReceipt = false): boolean {
    if (this.statusValue !== 'approval-needed' || (this.composerScreen && this.activity !== 'idle')) return false
    const frame = this.approvalFrame
    if (!frame?.empty || this.copilotApprovalVisible || approvalOutsideIdleComposer(frame.outside, frame.controls)) return false
    // A fast reply can skip the sampled working frame. Retire the Enter
    // only after excluding an actual approval and verifying its receipt.
    if (confirmedReceipt) this.confirmEmptyCopilotPrompt()
    if ((this.composerScreen?.idleCopilotPrompt ?? this.idleCopilotPrompt) !== 'empty') return false
    this.heuristicBuffer = ''
    this.setStatus('running')
    return true
  }
  /** The other CLIs replace their prompt box with a real question. An idle box that holds nothing, or only what Desktop typed,
   * means that the wording came from the conversation. */
  clearQuotedApproval(): boolean {
    if (this.statusValue !== 'approval-needed' || !this.options.screenCli || this.options.screenCli === 'copilot'
      || this.screenActivity !== 'idle') return false
    this.heuristicBuffer = ''
    this.setStatus('running')
    return true
  }
  confirmEmptyCopilotPrompt(): void { this.screen?.confirmEmptyCopilotPrompt() }

  /** Host Copilot's screen, read only to check its prompt box. Its status comes from the event log, never from here. */
  private composerScreen: TerminalActivity | undefined
  get composer() { return (this.composerScreen ?? this.screen)?.composer ?? null }

  private trustScreen: TerminalActivity | undefined
  get meetingFolderTrust(): 'once' | 'peek' | null {
    if (!this.acceptsInput) return null
    const rows = this.trustScreen?.currentRows()
    if (!rows) return null
    const lines = rows.map(row => row.trim().replace(/^│\s*|\s*│$/g, '')).filter(Boolean)
    const start = lines.indexOf('Confirm folder trust')
    if (start < 0) return null
    const dialog = lines.slice(start)
    const folder = dialog[3]?.match(/^│ (.+?) +│$/)?.[1]
    // Require the full path on one line and the one-time option selected. Do not guess
    // about wrapped, truncated or redesigned dialogs, or text left above the composer.
    return folder === this.options.cwd && /^╭─+╮$/.test(dialog[2]!) && /^╰─+╯$/.test(dialog[4]!)
      && dialog.at(-6) === 'Do you trust the files in this folder?'
      && dialog.at(-5) === '❯ 1. Yes'
      && dialog.at(-4) === '2. Yes, and remember this folder for future sessions'
      && dialog.at(-3) === '3. No (Esc)'
      && dialog.at(-2) === '↑/↓ to navigate · enter to select · esc to cancel'
      && /^╰─+╯$/.test(dialog.at(-1)!) ? 'once' : 'peek'
  }

  async settledMeetingFolderTrust(): Promise<'once' | 'peek' | null> {
    // ConPTY can deliver the title first and the choices in a later write, even without
    // synchronized output. Give an incomplete frame a chance to finish before offering Peek.
    if (this.meetingFolderTrust === 'peek') await new Promise(resolve => setTimeout(resolve, 300))
    return this.meetingFolderTrust
  }

  stopWatchingMeetingTrust(): void {
    this.trustScreen?.dispose()
    this.trustScreen = undefined
  }

  /** Called only on an explicit user decision. This one key cannot switch conversations. */
  acceptMeetingFolderOnce(): boolean {
    if (this.meetingFolderTrust !== 'once') return false
    this.writeInput('\r', 'meeting-trust')
    return true
  }

  // Display hint for the first local Copilot prompt only. Once submitted, only
  // structured activity can establish idle, even if the footer is redrawn.
  private startupTail: string | null = null
  private promptVisible = false
  get displayReady(): boolean { return this.promptVisible }

  private endStartupPrompt(): void {
    this.startupTail = null
    if (this.promptVisible) {
      this.promptVisible = false
      this.emit('display-ready')
    }
  }

  private observeStartupPrompt(chunk: string): void {
    if (this.startupTail === null) return
    const tail = (this.startupTail + chunk).slice(-4096)
    this.startupTail = tail
    if (startupTrustPromptOnScreen(tail) || dialogOnScreen(tail) || (this.promptVisible && !this.bracketedPaste)) {
      this.endStartupPrompt()
      return
    }
    if (!this.promptVisible && this.bracketedPaste && PROMPT_FOOTER.test(visibleTerminalText(tail))) {
      this.promptVisible = true
      this.emit('display-ready')
    }
  }

  get status(): SessionLifecycleStatus {
    return this.statusValue
  }

  get activity(): SessionActivity | null { return this.activityValue }

  /** Running tools or thinking inside the current turn; null when idle or unknown. */
  get activityDetail(): ActivityDetail | null { return this.activityDetailValue }

  /** The folder the CLI reports the session runs in (a worktree, for a worktree launch); null until its log says. */
  get sessionCwd(): string | null { return this.sessionCwdValue }

  /** Whether the CLI has bracketed paste on (DECSET 2004), as the terminal pane sees it. */
  get bracketedPaste(): boolean { return this.bracketedPasteTracker.on }

  get processId(): number | null {
    return this.pty?.pid ?? null
  }

  get recentOutput(): readonly string[] {
    return this.outputLines
  }

  get freshCopilotLaunch(): boolean {
    return this.options.args.some(arg => arg.startsWith('--session-id='))
  }

  /** The CLI log includes an unfinished prompt. Readiness checks still see only completed lines. */
  recentLogLines(limit: number): string[] {
    if (!Number.isInteger(limit) || limit < 1) return []
    const count = Math.min(limit, MAX_OUTPUT_LINES)
    const lines = this.outputLines.slice(-count)
    if (this.pendingLine) {
      if (lines.length === count) lines.shift()
      lines.push(boundedOutputLine(this.pendingLine))
    }
    return lines
  }

  /**
   * Best-effort reconstruction of the retained output as one string, for a
   * renderer that subscribes to live output after the session has already
   * produced some (e.g. a terminal pane mounting after the pty's startup
   * banner or an approval prompt already streamed). Approximate: lines are
   * rejoined with '\n', which does not perfectly reproduce the original raw
   * chunk boundaries, but is faithful enough for terminal replay.
   */
  get recentOutputText(): string {
    return this.outputLines.map((line) => `${line}\n`).join('') + this.pendingLine
  }

  get lastSessionId(): string | null {
    return this.lastKnownSessionId
  }

  get closeSummaryLaunch(): import('./session-close-summary.js').CloseSummaryLaunch | undefined {
    return this.options.closeSummaryLaunch
  }

  /** Check for a conversation already written to disk without waiting for the background discovery poll. */
  async refreshDiscoveredSessionId(signal: AbortSignal): Promise<void> {
    const discovery = this.storeDiscovery
    if (!discovery?.check || this.lastKnownSessionId !== null || !this.acceptsInput || signal.aborted) return
    const sessionId = await discovery.check()
    if (sessionId !== null && !signal.aborted && this.acceptsInput) this.acceptDiscoveredSessionId(discovery, sessionId)
  }

  private acceptDiscoveredSessionId(discovery: SessionIdDiscovery, sessionId: string): void {
    if (this.storeDiscovery !== discovery || this.lastKnownSessionId !== null || this.exitHandled) return
    this.lastKnownSessionId = sessionId
    this.emit('session-id', sessionId)
    void this.attachPermissionMonitor(sessionId, false)
    void this.refreshSessionBinding()
  }

  /** Also checked synchronously by the provider before it reserves a conversation ID. */
  get canClaimDiscovery(): boolean {
    return this.storeDiscovery !== null && (!this.naturalExit || (this.options.discoverOnExit?.() ?? !!this.options.discoverSessionIdFromStore))
  }

  private async finishDiscovery(): Promise<void> {
    const discovery = this.storeDiscovery
    if (!discovery?.check || this.lastKnownSessionId !== null || !this.canClaimDiscovery) return
    let id: string | null
    try { id = await discovery.check(this.naturalExit) } catch { return }
    // Stop can discard the discovery or a second tab can make it ambiguous during the scan.
    if (id === null || this.storeDiscovery !== discovery || this.lastKnownSessionId !== null || !this.canClaimDiscovery) return
    this.lastKnownSessionId = id
    this.emit('session-id', id)
  }

  get acceptsInput(): boolean { return this.pty !== null && !this.stopping && !this.exitHandled }

  get monitorDiagnostic(): { sessionId: string; logPath: string; replayHistory: boolean | number } | null {
    return this.monitoredSession
  }

  get bindingDiagnostic(): SessionBinding { return this.bindingState }
  /** Do not reopen a journal entry after a response, even before the CLI flushes its completion. */
  get pendingEditBoundary(): Readonly<{ since: number; tick: number }> { return this.editBoundary }

  private invalidatePendingEdit(): void {
    // The local journal uses wall time. Only elapsed time can cross into WSL.
    // A fresh object also invalidates reads spanning two inputs in one clock tick.
    this.editBoundary = { since: Date.now(), tick: performance.now() }
  }

  /** Recheck the already pinned native owner. Reading a preview must never start process discovery or route input. */
  async ownsPendingEdit(id: string, pid: number): Promise<boolean> {
    const owner = this.bindingState
    if (!this.bindingReader || owner.kind !== 'bound' || owner.ownerPid !== pid || !owner.deliveryReady || owner.retained
      || this.deliveryBindingId !== id || this.monitoredSession?.sessionId !== id || !this.acceptsInput) return false
    const proof = await this.bindingReader.read(id, undefined, true)
    return proof.kind === 'bound' && proof.sessionId === id && proof.ownerPid === owner.ownerPid
      && proof.deliveryReady && !proof.retained && this.deliveryBindingId === id && this.acceptsInput
  }
  /** Version reported by a root start record written during this PTY's lifetime. Resumes do not report it. */
  get freshSessionVersion(): string | null { return this.freshSessionVersionValue }
  get bindingOwnershipDiagnostic(): SessionBindingReader['diagnostic'] | null { return this.bindingReader?.diagnostic ?? null }
  get sessionBindingPending(): boolean { return this.pendingSessionId !== null }
  get sessionBindingReady(): boolean { return this.pendingSessionId === null && (this.bindingState.kind === 'unavailable' || (this.bindingState.kind === 'bound' && this.bindingState.deliveryReady)) }

  private get deliveryBindingId(): string | null {
    return this.bindingState.kind === 'bound' && this.sessionBindingReady ? this.bindingState.sessionId : null
  }

  /** A cached monitoring inventory cannot prove the shared terminal's recipient. Verify immediately before each
   * outbox pump, then invalidate the result if any input, output or binding change happens while other tabs await I/O. */
  async prepareMeetingDelivery(sessionId: string): Promise<() => boolean> {
    if (this.bindingRefresh) await this.bindingRefresh
    const revision = this.deliveryRevision
    const unchanged = (): boolean => !this.stopping && !this.exitHandled && this.lastKnownSessionId === sessionId
      && this.pendingSessionId === null && this.deliveryRevision === revision && this.bindingRefresh === null
    if (!unchanged() || !this.sessionBindingReady) return () => false
    if (!this.bindingReader) return () => unchanged() && this.sessionBindingReady
    let verified: SessionBinding
    try { verified = await this.bindingReader.read(sessionId, undefined, true) }
    catch { verified = { kind: 'deferred' } }
    if (!unchanged()) return () => false
    // This check changes delivery readiness only. Monitoring and user-turn authorization keep their own lifecycle.
    const previous = this.deliveryBindingId
    this.bindingState = verified
    if (previous !== this.deliveryBindingId) this.emit('delivery-binding-changed')
    if (verified.kind === 'unavailable' && this.initialDeliverySessionId === sessionId && this.bindingReader.initialRecipientReady) {
      const initialReady = await this.bindingReader.initialRecipientReady(sessionId)
      return () => initialReady && unchanged() && this.initialDeliverySessionId === sessionId && this.bindingState.kind === 'unavailable'
    }
    return () => unchanged() && this.sessionBindingReady && verified.kind === 'bound' && verified.sessionId === sessionId && verified.deliveryReady
  }

  /** Publish a caller-routed binding only after its user-turn authorization passed (or it matches the existing meeting). */
  commitSessionBinding(): void {
    if (this.pendingSessionId === null || this.pendingSessionId !== this.lastKnownSessionId) return
    this.pendingSessionId = null
    this.emit('session-id', this.lastKnownSessionId)
  }

  /** A control command must see complete events already on disk, even before the next output/poll timer. */
  async refreshSessionRecords(requestSessionId?: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.refreshSessionBinding(requestSessionId)
      const monitor = this.permissionMonitor
      if (!monitor) return
      await monitor.start()
      await monitor.poll()
      // poll() may have joined a read with an older size snapshot. Take a fresh one too.
      await monitor.poll()
      await this.refreshSessionBinding(requestSessionId)
      if (this.permissionMonitor === monitor) return
    }
    this.suspendSessionRecords('binding-kept-changing')
  }

  captureSessionRecordBoundary(sessionId: string | null): ((recordEnd: number) => boolean) | null {
    if (!sessionId || !isValidSessionId(sessionId)) return null
    if (sessionId === this.monitoredSession?.sessionId) return this.permissionMonitor?.captureRecordBoundary() ?? null
    // The routing hint selects a log only. The command must independently prove ownership before using the receipt.
    const logPath = join(copilotSessionRoot({ ...process.env, ...this.options.env }), sessionId, 'events.jsonl')
    const boundary = readSessionLogBoundary(logPath)
    if (!boundary) return null
    return (recordEnd) => this.monitoredSession?.sessionId === sessionId
      && this.permissionMonitor?.matchesInitialBoundary(boundary) === true && recordEnd <= boundary.size
  }

  private suspendSessionRecords(reason: string): void {
    this.deliveryRevision++
    this.initialDeliverySessionId = null
    const monitor = this.permissionMonitor
    if (monitor?.checkpoint && this.monitoredSession) this.bindingPositions.set(this.monitoredSession.sessionId, monitor.checkpoint)
    this.permissionMonitor = null
    this.monitoredSession = null
    monitor?.stop()
    this.activityValue = null
    this.activityDetailValue = null
    this.sessionCwdValue = null
    this.emit('session-record-reset', reason)
    this.emit('activity', null)
    this.emit('activity-detail', null)
    this.emit('session-cwd', null)
  }

  private async refreshSessionBinding(requestSessionId?: string): Promise<void> {
    if (!this.bindingReader || this.stopping || this.exitHandled) return Promise.resolve()
    if (this.bindingRefresh) {
      await this.bindingRefresh
      if (requestSessionId === undefined) return
    }
    const previousDeliveryBinding = this.deliveryBindingId
    const work = (async () => {
      let binding: SessionBinding
      try { binding = await this.bindingReader!.read(this.lastKnownSessionId, requestSessionId) }
      catch { binding = { kind: 'unknown' } }
      if (this.stopping || this.exitHandled) return
      this.bindingState = binding
      if (binding.kind === 'unavailable' || binding.kind === 'deferred') return
      if (binding.kind === 'unknown') {
        if (this.permissionMonitor) this.suspendSessionRecords('binding-unverified')
        return
      }
      if (binding.sessionId === this.lastKnownSessionId && this.permissionMonitor) {
        if (requestSessionId === undefined && binding.deliveryReady) this.commitSessionBinding()
        return
      }
      this.suspendSessionRecords('session-binding-changed')
      const environment = { ...process.env, ...this.options.env }
      const path = join(copilotSessionRoot(environment), binding.sessionId, 'events.jsonl')
      const { identity, size } = await statSessionLog(path)
      const previous = this.bindingPositions.get(binding.sessionId)
      const position = previous
        ? previous.identity === identity && previous.position <= size ? previous.position : size
        : await sessionResumeOffset(path, this.bindingStartedAt)
      // Ownership may have changed while history was scanned. Never publish or consume an obsolete binding.
      const confirmed = await this.bindingReader!.read(this.lastKnownSessionId, requestSessionId)
      if (this.stopping || this.exitHandled) return
      if (confirmed.kind !== 'bound' || confirmed.ownerPid !== binding.ownerPid || confirmed.sessionId !== binding.sessionId) {
        this.bindingState = { kind: 'unknown' }
        return
      }
      this.lastKnownSessionId = binding.sessionId
      if (requestSessionId === undefined) { this.pendingSessionId = null; this.emit('session-id', binding.sessionId) }
      else this.pendingSessionId = binding.sessionId
      await this.attachPermissionMonitor(binding.sessionId, position)
    })().catch(() => {
      if (!this.stopping && !this.exitHandled) {
        this.bindingState = { kind: 'unknown' }
        this.suspendSessionRecords('binding-read-failed')
        this.reportPermissionMonitorError('Session binding could not be verified')
      }
    })
    this.bindingRefresh = work
    try { await work } finally {
      if (this.bindingRefresh === work) this.bindingRefresh = null
      if (previousDeliveryBinding !== this.deliveryBindingId) this.emit('delivery-binding-changed')
    }
  }

  private stopBindingWatch(): void {
    if (this.bindingTimer) clearInterval(this.bindingTimer)
    this.bindingTimer = null
  }

  /** The size this session was last told to use — either its construction
   * default or the most recent `resize()` call. A caller that replaces this
   * session (e.g. restarting the underlying process) needs this to spawn the
   * new one at the terminal's actual current size instead of silently
   * reverting to the 80x24 construction default. */
  get dimensions(): { cols: number; rows: number } {
    return { cols: this.options.cols, rows: this.options.rows }
  }

  private setStatus(status: SessionLifecycleStatus): void {
    if (this.statusValue === status) return
    if (status !== 'running') this.endStartupPrompt()
    this.statusValue = status
    this.emit('status', status)
  }

  private pushOutputLine(line: string): void {
    this.outputLines.push(boundedOutputLine(line))
    if (this.outputLines.length > MAX_OUTPUT_LINES) this.outputLines.shift()
  }

  private recordOutput(text: string): void {
    this.deliveryRevision++
    this.pendingLine += text
    const parts = this.pendingLine.split(/\r?\n/)
    this.pendingLine = parts.pop() ?? ''
    for (const line of parts) this.pushOutputLine(line)
    // No newline arrived and the pending fragment kept growing (e.g.
    // newline-free or attacker-influenced tool output) — flush it into the
    // bounded line buffer instead of letting it accumulate without limit.
    while (this.pendingLine.length > MAX_PENDING_CHARS) {
      this.pushOutputLine(this.pendingLine.slice(0, MAX_LINE_CHARS))
      this.pendingLine = this.pendingLine.slice(MAX_LINE_CHARS)
    }
    this.emit('log', text)
    this.permissionMonitor?.notifyActivity()
  }

  private reportPermissionMonitorError(error: unknown): void {
    this.emit('permission-monitor-error', String(error))
  }

  private noteFreshSessionVersion(line: string, sessionId: string): void {
    if (this.freshSessionVersionValue !== null || !line.includes('session.start')) return
    try {
      const record = JSON.parse(line)
      const version: unknown = record.data?.copilotVersion
      if (record.type !== 'session.start' || record.agentId || record.data?.parentToolCallId || record.data?.detachedFromSpawningParentSessionId
        || record.data?.sessionId !== sessionId || !(Date.parse(record.data?.startTime) >= this.bindingStartedAt)
        || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) return
      this.freshSessionVersionValue = version
      this.emit('delivery-binding-changed')
    } catch { /* A malformed record supplies no version evidence. */ }
  }

  private async attachPermissionMonitor(sessionId: string, replayHistory: boolean | number = true): Promise<void> {
    if (this.options.monitorSessionPermissions !== true) return
    this.permissionMonitor?.stop()
    const environment = { ...process.env, ...this.options.env }
    const logPath = join(copilotSessionRoot(environment), sessionId, 'events.jsonl')
    const monitor = new SessionPermissionMonitor(
      logPath,
      (mode) => { if (this.permissionMonitor === monitor && !this.stopping && !this.exitHandled) this.emit('permission-mode', mode) },
      5_000,
      (message) => this.emit('permission-monitor-error', message),
      (activity) => {
        if (this.permissionMonitor !== monitor || this.stopping || this.exitHandled) return
        this.activityValue = activity
        if (activity === 'working') this.composerScreen?.turnStarted()
        if (activity === 'idle' && this.statusValue === 'approval-needed') {
          this.heuristicBuffer = ''
          this.setStatus('running')
        }
        this.emit('activity', activity)
        if (activity === 'idle' && this.bindingReader && this.deliveryBindingId === null) void this.refreshSessionBinding()
      },
      (detail) => {
        if (this.permissionMonitor !== monitor || this.stopping || this.exitHandled) return
        this.activityDetailValue = detail
        this.emit('activity-detail', detail)
      },
      (cwd) => {
        if (this.permissionMonitor !== monitor || this.stopping || this.exitHandled) return
        const firstFolder = this.sessionCwdValue === null && cwd !== null
        this.sessionCwdValue = cwd
        this.emit('session-cwd', cwd)
        // A new conversation may have no CLI lock until its first prompt creates its log.
        if (firstFolder && this.bindingReader && this.deliveryBindingId === null) {
          setTimeout(() => {
            if (this.deliveryBindingId === null) void this.refreshSessionBinding()
          }, 750).unref()
        }
      },
      (line, live, recordEnd) => {
        if (this.permissionMonitor !== monitor || this.stopping || this.exitHandled) return
        if (live) this.noteFreshSessionVersion(line, sessionId)
        this.emit('session-record', line, live, recordEnd)
      },
      replayHistory,
      (reason) => {
        if (this.permissionMonitor === monitor && !this.stopping && !this.exitHandled) this.emit('session-record-reset', reason)
      },
    )
    this.permissionMonitor = monitor
    this.monitoredSession = { sessionId, logPath, replayHistory }
    this.emit('session-record-reset', 'monitor-attached')
    try {
      await monitor.start()
    } catch (error) {
      if (this.permissionMonitor === monitor) { this.permissionMonitor = null; this.monitoredSession = null }
      monitor.stop()
      this.reportPermissionMonitorError(error)
    }
  }

  private drainPermissionMonitor(): Promise<void> {
    if (this.permissionDrain) return this.permissionDrain
    const monitor = this.permissionMonitor
    this.permissionMonitor = null
    this.monitoredSession = null
    return this.permissionDrain = monitor
      ? monitor.finish().catch((error) => this.reportPermissionMonitorError(error))
      : Promise.resolve()
  }

  /** Only fresh local Copilot worktrees use store discovery by worktree name.
   * Abort their checkout without racing the serialized stop of a running process. */
  get preparingWorktree(): boolean {
    return !!this.options.discoverSessionIdFromStore && !this.pty && this.status === 'starting' && !this.startupAbort.signal.aborted
  }

  cancelWorktreeStart(): void {
    if (this.preparingWorktree) this.cancelStart()
  }

  cancelStart(): void {
    if (!this.pty && this.status === 'starting') this.startupAbort.abort(new Error('Session startup cancelled'))
  }

  async start(beforeSpawn?: (cwd: string) => Promise<void>): Promise<void> {
    if (this.pty) throw new Error('This session has already started')
    this.startupAbort.signal.throwIfAborted()
    this.setStatus('starting')
    if (this.lastKnownSessionId) await this.attachPermissionMonitor(this.lastKnownSessionId)
    // The snapshot of what is already in the store must be complete before the spawn, or the new session could be in it.
    if (this.lastKnownSessionId === null && (this.options.sessionIdDiscovery || this.options.discoverSessionIdFromStore)) {
      this.storeDiscovery = this.options.sessionIdDiscovery ?? new SessionStoreDiscovery(this.options.discoverSessionIdFromStore!)
      await this.storeDiscovery.ready()
    }
    const spawnCols = this.options.cols
    const spawnRows = this.options.rows
    let pty: PtyLike
    let settled: (() => void) | undefined
    try {
      // Store discovery can outlive the folder or the source of a reviewed agent switch.
      this.startupAbort.signal.throwIfAborted()
      if (beforeSpawn) await beforeSpawn(this.options.cwd)
      this.startupAbort.signal.throwIfAborted()
      this.bindingStartedAt = Date.now()
      this.invalidatePendingEdit()
      this.pendingSpawn = new Promise(resolve => { settled = resolve })
      pty = await this.options.spawnPty(this.options.file, this.options.args, {
        cwd: this.options.cwd,
        env: sessionToolsSpawnEnvironment({ ...process.env, ...this.options.env }, this.options.toolEnv),
        cols: spawnCols,
        rows: spawnRows,
        signal: this.startupAbort.signal,
        ...(this.options.ruleCheckout ? { ruleCheckout: this.options.ruleCheckout } : {}),
        worktreeTimeoutMinutes: this.options.worktreeTimeoutMinutes,
        ...(this.options.worktreeStart ? { worktreeStart: this.options.worktreeStart } : {}),
        ...(this.options.reportsStatus ? { passQueries: true } : {}),
      })
      if (this.stopping || this.startupAbort.signal.aborted) {
        if (pty.stopTree) await pty.stopTree()
        else pty.kill()
        pty.dispose?.()
        throw new Error('Session startup cancelled')
      }
      if (pty.ready) {
        // A program that never started has no process and no exit. Without waiting here the session would be
        // "running" with no process id, and whoever started it would report success.
        try { await pty.ready } catch (error) {
          pty.dispose?.()
          throw new Error(`${this.options.processLabel ?? 'copilot'} could not be started: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (this.stopping || this.startupAbort.signal.aborted) {
          pty.kill()
          pty.dispose?.()
          throw new Error('Session startup cancelled')
        }
      }
    } catch (error) {
      this.storeDiscovery?.cancel()
      await this.drainPermissionMonitor()
      throw error
    } finally { settled?.() }
    this.pty = pty
    const spawnSize = { cols: spawnCols, rows: spawnRows }
    if (this.options.screenCli && !this.options.monitorSessionPermissions) {
      this.screen = new TerminalActivity(this.options.screenCli, spawnSize, () => this.emit('screen-activity'), () => this.emit('reported-activity'))
      // The console built into Windows would pass the answer on as typed keys.
      if (this.options.reportsStatus && (pty.passesQueries || process.platform !== 'win32')) {
        this.screen.answerWith(reply => this.pty?.write(reply), pty.passesQueries === true)
      }
    } else if (this.options.monitorSessionPermissions) {
      this.composerScreen = new TerminalActivity('copilot', spawnSize, () => {})
    }
    if (this.options.watchMeetingTrust) this.trustScreen = new TerminalActivity('copilot', spawnSize, () => {})
    if (this.options.monitorSessionPermissions && !this.options.args.includes('--resume') && this.activity === null) {
      this.startupTail = ''
      for (const event of ['activity', 'session-record-reset', 'session-id']) {
        this.once(event, () => this.endStartupPrompt())
      }
    }
    if (this.options.monitorSessionPermissions === true) {
      this.bindingReader = this.options.sessionBindingReader ?? (pty.pid && pty.pid > 1
        ? new SessionBindingReader(copilotSessionRoot({ ...process.env, ...this.options.env }), pty.pid) : null)
      if (this.bindingReader) {
        this.bindingTimer = setInterval(() => { void this.refreshSessionBinding() }, 30_000)
        this.bindingTimer.unref()
      }
    }
    if (this.storeDiscovery) {
      const discovery = this.storeDiscovery
      void discovery.find().then((sessionId) => {
        if (sessionId !== null) this.acceptDiscoveredSessionId(discovery, sessionId)
      }).catch((error) => this.emit('permission-monitor-error', `Session store discovery failed: ${String(error)}`))
    }
    // A resize() that arrives while spawnPty() is still resolving updates
    // this.options (so a later restart still reads the latest size) but has
    // no live pty to forward to yet — this.pty is still null at that point.
    // Reconcile now against whatever was actually passed to spawnPty above,
    // so the new pty doesn't stay stuck at a size it was told to abandon
    // before it ever existed.
    if (this.options.cols !== spawnCols || this.options.rows !== spawnRows) {
      this.resizeScreens()
      pty.resize(this.options.cols, this.options.rows)
    }

    pty.onData((data: string) => {
      this.trustScreen?.output(data)
      this.screen?.output(data)
      this.composerScreen?.output(data)
      this.recordOutput(data)
      const hadBracketedPaste = this.bracketedPaste
      this.bracketedPasteTracker.note(data)
      if (!hadBracketedPaste && this.bracketedPaste && this.sessionCwdValue !== null && this.bindingReader && this.deliveryBindingId === null) {
        void this.refreshSessionBinding()
      }
      // PTY reads can split a prompt or session-id banner at any byte boundary.
      // Scan a bounded rolling stream so the heuristics see text spanning
      // adjacent reads rather than treating transport chunks as message lines.
      this.heuristicBuffer = `${this.heuristicBuffer}${data}`.slice(-MAX_HEURISTIC_CHARS)
      if (this.lastKnownSessionId === null && this.options.discoverSessionIdFromOutput === true) {
        const discoveredSessionId = extractSessionId(this.heuristicBuffer)
        if (discoveredSessionId) {
          this.lastKnownSessionId = discoveredSessionId
          this.emit('session-id', discoveredSessionId)
          void this.attachPermissionMonitor(discoveredSessionId)
          void this.refreshSessionBinding()
        }
      }
      if (this.statusValue !== 'approval-needed' && this.options.detectApprovals !== false && detectApprovalPrompt(this.heuristicBuffer)) {
        this.setStatus('approval-needed')
        this.emit('desktop-event', { type: 'approval-needed' })
      } else if (this.statusValue !== 'running' && this.statusValue !== 'approval-needed') {
        // Only transition out of a non-running starting state on ordinary
        // output. An approval-needed badge must stay up until write() (the
        // user actually responded), exit, or another explicit transition —
        // not just because the next output chunk (e.g. a cursor escape code
        // or a split prompt) happened not to match the approval heuristic.
        this.setStatus('running')
      }
      this.observeStartupPrompt(data)
    })

    this.releaseProcess = this.options.onProcessStarted?.()
    pty.onExit(({ exitCode, signal }) => {
      this.processEnded()
      if (this.exitHandled) return
      this.screen?.dispose()
      this.composerScreen?.dispose()
      this.stopWatchingMeetingTrust()
      this.endStartupPrompt()
      this.exitHandled = true
      this.stopBindingWatch()
      this.pty = null
      const expected = this.stopping
      // Stop asks the store before sending a kill. If the CLI exits in that gap, the
      // pre-exit scan can miss its last write just like any earlier background poll.
      const duringStopCheck = expected && this.finalDiscovery !== null && this.status !== 'stopping'
        && !!(this.options.discoverOnExit || this.options.discoverSessionIdFromStore)
      this.naturalExit = !expected || duringStopCheck
      this.storeDiscovery?.cancel()
      pty.dispose?.()
      if (this.naturalExit && this.lastKnownSessionId === null && this.canClaimDiscovery) {
        this.finalDiscovery = this.finalDiscovery
          ? this.finalDiscovery.then(() => this.finishDiscovery())
          : this.finishDiscovery()
      }
      const drained = this.drainPermissionMonitor()
      const done = this.finalDiscovery ? Promise.all([drained, this.finalDiscovery]) : drained
      this.exitCompletion = done.then(() => {
        if (!expected) {
          if (exitCode === 0) {
            this.setStatus('completed')
            this.emit('desktop-event', { type: 'session-completed' })
          } else {
            this.setStatus('crashed')
            this.emit('desktop-event', {
              type: 'session-crashed',
              message: `${this.options.processLabel ?? 'copilot'} exited unexpectedly (code ${exitCode}, signal ${String(signal ?? 'none')})`,
            })
          }
        }
        this.emit('exit', { exitCode, signal, expected } satisfies PtySessionExit)
      })
    })

    // A process that has already exited reported it above; "running" here would hide that until the exit was handled.
    if (!this.exitHandled) this.setStatus('running')
  }

  /** Terminal replies and known non-switching commands preserve the initial recipient. Prompts and all other input revoke
   * that anchor, including the first automatic meeting prompt. Attachment shortcuts do not answer approvals. */
  write(data: string, source?: InputSource): void {
    this.writeInput(data, source)
  }

  private writeInput(data: string, source?: InputSource | 'meeting-trust'): void {
    const desktopCommand = source === 'add-dir' || source === 'rename' || source === 'wsl-rename'
    if (!this.pty || !data || data === '\u001b[200~\u001b[201~') return
    if (this.answeredByConsole(data)) return
    this.deliveryRevision++
    if (!isTerminalReply(data)) {
      this.stopWatchingMeetingTrust()
      if (!desktopCommand && source !== 'meeting-trust') this.initialDeliverySessionId = null
    }
    // What the terminal sends by itself, and a pointer that only moves or scrolls, answers nothing: the badge stays.
    if (data !== '\u001bv' && data !== '\u0016' && !isPassiveTerminalInput(data)) {
      this.invalidatePendingEdit()
      if (/[\r\n]/.test(data)) {
        // An isolated Alt+Enter edits a draft. A known trust answer or empty Enter submits no prompt.
        const answer = source === 'empty-enter' || source === 'empty-enter-no-relay' || source === 'meeting-trust' || source === 'folder-trust'
        if (data !== '\x1b\r' && !(data === '\r' && answer)) this.emit('submit-input')
        this.endStartupPrompt()
      }
      if (this.statusValue === 'approval-needed') this.setStatus('running')
      this.heuristicBuffer = ''
    }
    // A numbered trust selection followed by Enter is not a submitted Copilot prompt.
    if (source !== 'folder-trust') {
      // A verified /rename and a known empty Enter start no turn. Where available, the prompt relay confirms the latter.
      const wait = source === 'empty-enter-no-relay' || source === 'wsl-rename' ? 'redraw'
        : source === 'empty-enter' ? 'receipt' : 'turn'
      this.screen?.input(data, desktopCommand, wait)
      this.composerScreen?.input(data, desktopCommand)
    }
    this.pty.write(data)
  }

  resize(cols: number, rows: number): void {
    // ConPTY can redraw even for an unchanged size. In Copilot's native copy
    // mode that redraw can replace the conversation with clipboard status.
    if (cols === this.options.cols && rows === this.options.rows) return
    this.options.cols = cols
    this.options.rows = rows
    this.resizeScreens()
    this.pty?.resize(cols, rows)
  }

  private resizeScreens(): void {
    this.screen?.resize(this.dimensions)
    this.composerScreen?.resize(this.dimensions)
    this.trustScreen?.resize(this.dimensions)
  }

  stop(options?: { skipDiscovery: boolean }): Promise<void> {
    return this.stopPromise ??= this.stopOnce(options).finally(() => this.processEnded())
  }

  private async stopOnce(options?: { skipDiscovery: boolean }): Promise<void> {
    this.stopping = true
    this.stopWatchingMeetingTrust()
    this.screen?.dispose()
    this.composerScreen?.dispose()
    this.stopBindingWatch()
    this.startupAbort.abort()
    this.storeDiscovery?.cancel()
    // Overlapping fresh tabs in one folder cannot attribute a last-minute discovery to this PTY.
    // Detach the poll too, so a result already in flight is ignored by acceptDiscoveredSessionId.
    if (options?.skipDiscovery) this.storeDiscovery = null
    const pty = this.pty
    if (!pty) {
      if (this.pendingSpawn) await this.pendingSpawn
      await this.exitCompletion
      await this.drainPermissionMonitor()
      this.setStatus('completed')
      return
    }
    if (this.lastKnownSessionId === null && this.storeDiscovery?.check) {
      this.finalDiscovery ??= this.finishDiscovery()
      await this.finalDiscovery
      // The process may have exited on its own while the store was being checked.
      if (this.pty !== pty) {
        await this.exitCompletion
        this.setStatus('completed')
        return
      }
    }
    this.setStatus('stopping')
    const exited = new Promise<void>((resolve) => this.once('exit', resolve))

    if (pty.stopTree) {
      await pty.stopTree()
    } else if (process.platform === 'win32' && pty.pid) {
      if (!await killWindowsProcessTree(pty.pid)) {
        try { pty.kill() } catch { pty.dispose?.() }
      }
    } else {
      pty.kill('SIGTERM')
    }

    const timedOut = await Promise.race([
      exited.then(() => false as const),
      new Promise<true>((resolve) => setTimeout(() => resolve(true), this.options.forceKillTimeoutMs)),
    ])
    if (timedOut && this.pty === pty) {
      try {
        if (process.platform === 'win32') pty.kill()
        else pty.kill('SIGKILL')
      } catch {
        pty.dispose?.()
      }
    }
    // Even a backend that never acknowledges kill must release its monitor.
    await this.drainPermissionMonitor()
    await this.exitCompletion
  }

}
