import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { LIMIT_CHECK_MS } from './auto-cli.js'
import { heldIncludesHash, type GitTrustStore } from './git-trust.js'
import { GIT_SUBSCRIPTION_MISSING, WSL_WRITE_UNKNOWN } from './git-types.js'
import { checkDistribution, wslLaunch } from './wsl-process.js'
import { WslToolDirectoryError } from './wsl-tools.js'
import { WslToolSelection } from './wsl-tool-settings.js'
import { safeRepoSegments } from './git-untracked.js'
import { CheckoutFailure, checkoutFailure, validCheckoutDiagnostic } from './checkout-failure.js'
import { checkoutBudget } from './wsl-checkout.js'
import { normalizeWorktreeTimeoutMinutes } from './worktree-timeout.js'
import { linuxFoldersOverlap } from './wsl-worktree-workspace.js'
import { validLinuxRoot, WSL_RECOVERY, type WslLocation } from './wsl-location.js'
import { MAX_LINUX_REVIEW_STEPS, MAX_TOOL_REPLY, MAX_WSL_SESSION_WORKTREES, WSL_CLONE_PHASES, WSL_WORKTREE_PARTIAL, encodeFrame, FrameReader, linuxMeetingBudget, trustActions, validSessionWorktrees, wslGitCommands, wslGitWrites, wslTurnReads, type TrustAction, type WslClonePhase, type WslRelayResponse, type WslRequest, type WslResponse } from './wsl-protocol.js'

// Report the actual runtime before the host writes the bundle. In particular, let stdout drain
// normally on old Node versions. Only the installed app's bytes may reach the module loader.
const bootstrap = `
const version = process.versions.node
const hello = Buffer.from(JSON.stringify({ event: 'node', version, path: process.execPath }))
const header = Buffer.alloc(4)
header.writeUInt32BE(hello.length)
process.stdout.write(Buffer.concat([header, hello]))
const length = Number(process.argv[1])
const source = Buffer.alloc(length)
let offset = 0
function load(chunk) {
  offset += chunk.copy(source, offset)
  if (offset < length) return
  process.stdin.pause()
  process.stdin.off('data', load)
  import('data:text/javascript;base64,' + source.toString('base64')).then(() => process.stdin.resume(), () => process.exit(1))
}
if (Number(version.split('.')[0]) >= 24) process.stdin.on('data', load)
`

function nodeProblem(reason: string): Error {
  return new Error(`${reason}. Install native Linux Node.js 24 or later. In Add workspace → WSL → Linux tools, `
    + 'add its bin directory before the defaults (~/.local/bin, /usr/local/bin, /usr/bin and /bin). '
    + 'Desktop does not load your shell profile. For nvm, use the bin directory of the installed version.')
}

type GitRequest = Extract<WslRequest, { op: 'git' }>

/** A read that timed out on its own. The channel stays open and the next poll may simply ask again. */
export class WslReadTimeout extends Error {}

/** The worker answered reviewer-close after awaiting its pending turn. Transport errors lack this proof. */
export class WslReviewerCleanupError extends Error {}

/** Linux answered a clone with an error, which it only does before it creates the folder. A lost connection lacks this proof. */
export class WslCloneRefusal extends Error {}

const READ_OPS: ReadonlySet<WslRequest['op']> = new Set([
  'desktop-current', 'prompt-status', 'git-question-readiness', 'packs', 'plugins', 'browse', 'profile-check',
  'list', 'open', 'read', 'file-proof', 'file-worktree', 'file-asset', 'quote-source', 'reveal-size',
  'clis', 'limits', 'session-title', 'session-summary', 'session-folder', 'connect', 'session-export', 'transfer-ready', 'session-name', 'conversation-view',
  'session-model', 'pending-edit', 'switch-read', 'fan-out-base', 'fan-out-inspect',
  'worktrees', 'worktree-prepare', 'worktree-evidence', 'worktree-preview', 'session-worktrees',
  'review-revision', 'meeting-changes', 'local-pin', 'code-pin', 'pull-check', 'workflow-pull-check',
  'rule-worktree', 'issue-checkout', 'workflow-read', 'workflow-observe', 'workflow-checkout',
  'terminal-pr-origin', 'terminal-pr-list', 'terminal-pr-detail', 'terminal-pr-cancel',
])
const READ_GIT = new Set([...wslTurnReads, 'status', 'diff', 'notes-diff', 'log', 'log-page', 'commit-details', 'commit-diff', 'commit-notes-diff', 'head-commit', 'branches', 'worktrees', 'rescan',
  'worktree-storage', 'worktree-storage-cancel'])
/** These end something the panel no longer waits for. They are dropped without a subscription and carry no session list. */
const GIT_ENDINGS = new Set(['close', 'cancel', 'worktree-storage-cancel'])

/** These reads must neither start a distribution nor extend an otherwise idle connection. */
function passiveFileRead(request: WslRequest): boolean {
  return (request.op === 'session-title' && request.automaticProject !== undefined) || request.op === 'session-summary' || request.op === 'session-model'
    || request.op === 'conversation-view' || request.op === 'pending-edit' || request.op === 'file-worktree' || request.op === 'file-asset' || (request.op === 'read' && request.poll === true)
}

// Room for timed-out reads whose answers may still arrive. Past it, the channel is closed as before.
const MAX_EXPIRED = 64

/** What to say when a change was sent and its answer never came: it may have happened in Linux all the same. */
function unknownResult(request: WslRequest, ending: 'timed out' | 'disconnected'): Error {
  if (request.op === 'change-pack' || request.op === 'change-plugin') {
    return new Error(`WSL ${ending}. The result is unknown. Check the Linux installation before trying again.`)
  }
  if (request.op === 'pull-publish') return new Error('Linux reviewer publication was interrupted. Inspect the PR before retrying.')
  if (request.op.startsWith('attachment-')) return new Error('The attachment transfer was interrupted. Select the files again.')
  if (request.op === 'side-fork' || request.op === 'antigravity-fork') {
    return new Error(`WSL ${ending} during the fork. A copy may have been saved: check the Linux CLI's session list before forking again.`)
  }
  if (request.op === 'switch-create') return new Error(`WSL ${ending}. Check the destination CLI's history before switching again.`)
  if (request.op === 'worktree-cleanup') return new Error(`WSL ${ending} while removing the worktree. ${WSL_WRITE_UNKNOWN}`)
  if (request.op === 'worktree') {
    return new Error(`WSL ${ending} while creating the worktree ${request.name}. ${WSL_WORKTREE_PARTIAL}`)
  }
  return new Error(`WSL ${ending} during this change. ${WSL_WRITE_UNKNOWN}`)
}

/** Only these may time out alone: they change nothing, and their late answer can be recognised and dropped. */
function isRead(request: WslRequest): boolean {
  if (request.op === 'inspect-tools' || request.op === 'cli-version') return true
  if (request.op === 'git') return READ_GIT.has(request.channel)
  if (request.op === 'usage' || request.op === 'quota') return true
  if (request.op === 'discovery') return request.action === 'check'
  return READ_OPS.has(request.op)
}

/** Changes in Linux. Losing one leaves its outcome unknown. */
function isWrite(request: WslRequest): boolean {
  if (request.op === 'change-pack' || request.op === 'change-plugin') return true
  if (request.op === 'attachment-stage' || request.op === 'attachment-remove') return true
  if (request.op === 'worktree' || request.op === 'worktree-cleanup') return true
  return request.op === 'pull-publish' || request.op === 'switch-create' || request.op === 'side-fork' || request.op === 'antigravity-fork' || request.op === 'import-skills' || (request.op === 'git' && wslGitWrites.has(request.channel))
}

/** An approval must belong to the repository the person reviewed, with the exact displayed hash.
 * GitService deliberately distinguishes a pending include from the same settings after following it. */
export function permitsWslApproval(request: GitRequest, action: TrustAction, hash: string): boolean {
  if (action === 'approveHooks') return ((request.channel === 'commit' || request.channel === 'amend') && request.args[4] === hash)
    || (request.channel === 'commit-selected' && request.args[5] === hash)
  if (request.channel !== 'trust') return false
  const expected = request.args[2]
  return (action === 'trust' && expected === hash)
    || ((action === 'trust' || action === 'approveIncludes') && expected === heldIncludesHash(hash))
}

export interface WslGitHost {
  idle(profileId: string): boolean
  confirm(sender: number, message: string, detail: string, signal: AbortSignal, kind: 'switch' | 'discard'): Promise<boolean>
}

// File names on Linux can include line breaks, terminal controls and bidi overrides.
function escapeName(path: string): string {
  return path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => '\\u{' + ch.codePointAt(0)!.toString(16) + '}')
}

function displayName(path: string): string {
  const escaped = escapeName(path)
  return escaped.length > 240 ? escaped.slice(0, 110) + '…' + escaped.slice(-120) : escaped
}

function discardDetail(value: unknown, repo: string, count: number): string | null {
  if (!value || typeof value !== 'object' || !('repo' in value) || value.repo !== repo
    || !('tracked' in value) || !('untracked' in value)) return null
  const { tracked, untracked } = value
  if (!Array.isArray(tracked) || !Array.isArray(untracked) || count < 1 || count > 500 || tracked.length + untracked.length !== count) return null
  const paths = [...tracked, ...untracked]
  if (paths.some(path => typeof path !== 'string' || path.length > 4096 || !safeRepoSegments(path))) return null
  const shown = paths.slice(0, 12).map((path, i) => '  ' + displayName(path) + (i >= tracked.length ? ' (untracked)' : ''))
  return displayName(repo) + '\n' + shown.join('\n') + (paths.length > 12 ? '\n  …and ' + (paths.length - 12) + ' more' : '')
    + '\n\n' + (tracked.length ? 'Tracked files return to their staged or committed version. Desktop saves a copy first.\n' : '')
    + (untracked.length ? 'Desktop moves untracked items into recovery.\n' : '')
    + 'Recovery copies stay in ~/' + WSL_RECOVERY + ' in this WSL distribution until you remove them.'
}

function switchPrompt(value: unknown, repo: string, args: unknown[], distro: string) {
  const expected = args[4]
  if (args[2] !== 'switch' || !expected || typeof expected !== 'object' || !('branch' in expected)
    || !value || typeof value !== 'object' || !('repo' in value) || value.repo !== repo
    || !('from' in value) || !('to' in value) || !('changes' in value)) return null
  const { from, to, changes } = value
  const branch = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && name.length <= 255
  if (!branch(to) || to !== args[3] || (from !== null && !branch(from)) || from !== expected.branch
    || typeof changes !== 'number' || !Number.isSafeInteger(changes) || changes < 0) return null
  return {
    message: `Switch to “${escapeName(to)}” in ${escapeName(distro)}?`,
    detail: `${escapeName(repo)} will move from ${from === null ? 'a detached commit' : '“' + escapeName(from) + '”'}. The files in this folder will change to match the new branch.\n\n`
      + (changes ? `Git keeps your ${changes} uncommitted change${changes === 1 ? '' : 's'} and refuses to switch if any would be overwritten.` : 'There are no uncommitted changes.'),
  }
}

interface Pending {
  recheck?: () => void
  reviewStep?: number
  confirmation?: { subscription: symbol; controller: AbortController; prompted: boolean }
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
  request: WslRequest
}

export interface WslRelayEndpoint {
  readonly meetingActive?: boolean
  request(value: unknown, signal: AbortSignal): Promise<WslRelayResponse>
  close(): void
}

/** The private session tools relay of one launch. */
export interface WslToolsEndpoint extends WslRelayEndpoint {
  desktop?: import('./desktop-control.js').WslDesktopEndpoint
  /** Whether this launch gets the terminal helper. Every request is still checked on its own. */
  terminal: boolean
  /** Whether this launch received a positive Desktop settings grant. Every request is still checked on the host. */
  settings?: boolean
  /** Told once whether this launch's Codex took the MCP server. */
  codexTools(ready: boolean): void
}

interface ClientOptions {
  toolSelection?: WslToolSelection
  signal?: AbortSignal
  gitHost?: WslGitHost
  trust?: GitTrustStore
  relay?: WslRelayEndpoint
  notify?(sender: number, event: 'changed' | 'progress' | 'disconnected', value: unknown): void
  disconnected?(): void
  /** A `clone` connection only: what Linux reports while its one clone runs. */
  cloneProgress?(phase: WslClonePhase, percent?: number): void
  /**
   * A workspace's channel only: the worktrees its sessions run in now, each confirmed by the host. The worker is told
   * before a Git request whenever they changed, and Git approvals may name exactly these folders outside the root.
   */
  sessionWorktrees?(): readonly string[]
}

/** One private channel per workspace. Pickers and per-launch relays have no project operations. */
export class WslClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private connecting: Promise<void> | undefined
  private cancelStart: ((error: Error) => void) | undefined
  private stopped: Error | undefined
  private idle: NodeJS.Timeout | undefined
  private readonly repositories = new Map<string, string>()
  private readonly subscriptions = new Map<number, symbol>()
  private readonly discoveries = new Set<string>()
  /** IDs of reads that timed out alone. Each may still receive exactly one late answer. */
  private readonly expired = new Set<number>()
  private relayCall: { id: number; controller: AbortController } | undefined
  /** The session worktrees this connection's worker holds, and a list on its way there. A client is one connection. */
  /** The list the worker is known to hold. Null while that is not known: a message is on its way, or the last one failed. */
  private toldWorktrees: string | null = '[]'
  private tellingWorktrees: { list: string; sent: Promise<void> } | undefined

  readonly toolSelection: WslToolSelection

  constructor(readonly profileId: string, readonly target: WslLocation, private readonly options: ClientOptions = {}) {
    this.toolSelection = options.toolSelection ?? new WslToolSelection([])
    this.toolSelection.register(this)
  }

  /** Only idle, replaceable picker, workspace and worktree connections may be retired on a path change. */
  get usingTools(): boolean {
    return !!this.cancelStart || !!this.options.relay || ['reviewer', 'attachments', 'migration', 'clone'].includes(this.profileId)
      || !!(this.pending.size || this.subscriptions.size || this.discoveries.size || this.liveSessions.size)
  }

  get busy(): boolean {
    return [...this.pending.values()].some(({ request }) => isWrite(request))
  }

  /** Usage, quota and CLI version probes run outside the checkout. Even passive file reads still need it. */
  get inUse(): boolean {
    return this.liveSessions.size > 0 || this.discoveries.size > 0
      || [...this.pending.values()].some(({ request }) => !['usage', 'quota', 'limits', 'cli-version'].includes(request.op))
  }

  /** A closed client never connects again. Callers holding one must fetch the workspace's current client. */
  get closed(): boolean {
    return this.stopped !== undefined
  }

  /** A cached client alone is not a connection. A closed client can never start again. */
  get started(): boolean { return !!this.connecting && !this.closed }

  /** Deliberate workspace open. Share startup with reads arriving as the workspace is shown. */
  async open(): Promise<void> {
    if (this.stopped) throw this.stopped
    try { await (this.connecting ??= this.start()) }
    finally { this.armIdle() }
  }

  private disconnected(status = ''): Error {
    if (this.profileId === 'picker') return new Error(`The WSL folder picker lost its connection to ${this.target.name}${status}. Try again.`)
    return new Error('WSL disconnected. Reopen the tab to reconnect.')
  }

  protected workerLaunch(bytes: number) {
    const { directories } = this.toolSelection
    return wslLaunch({ ...this.target, root: '/' }, 'worker',
      ['--input-type=module', '-e', bootstrap, String(bytes), this.profileId, this.target.root, this.target.guid, String(directories.length)],
      { directories })
  }

  protected verifyDistribution() {
    return checkDistribution(this.target, this.options.signal)
  }

  protected async prepareWorker() {
    const [, bundle] = await Promise.all([
      this.verifyDistribution(),
      readFile(new URL('./wsl-worker.bundle.mjs', import.meta.url))
        .catch(() => { throw new Error('Could not read the bundled WSL workspace helper. Reinstall Desktop and try again.') }),
    ])
    if (bundle.length > 4 * 1024 * 1024) throw new Error('WSL workspace helper exceeds its size limit.')
    const launch = this.workerLaunch(bundle.length)
    return { bundle, spawnWorker: () => spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, shell: false }) }
  }

  private start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.cancelStart = reject
      void this.connect(resolve).catch(error => this.close(error))
    })
  }

  private async connect(resolve: () => void): Promise<void> {
    const { bundle, spawnWorker } = await this.prepareWorker()
    if (this.stopped) return
    const { name } = this.target
    let phase: 'launch' | 'node' | 'helper' | 'ready' = 'launch'
    const failure = (code?: number | null): Error => {
      const status = typeof code === 'number' ? ` (exit code ${code})` : ''
      switch (phase) {
        case 'launch': return new Error(`Desktop could not connect to ${name} through WSL${status}. Check that the distribution opens in WSL and try again.`)
        case 'node': return nodeProblem(`Desktop found node in ${name} but could not run it${status}`)
        case 'helper': return new Error(`The WSL workspace helper could not start in ${name}${status}. Try again.`)
        case 'ready': return this.disconnected(status)
      }
    }
    let child: ChildProcessWithoutNullStreams
    try { child = this.child = spawnWorker() } catch { throw failure() }
    const timer = setTimeout(() => {
      const step = phase === 'launch' ? 'WSL startup' : phase === 'node' ? 'Linux Node.js' : 'the WSL workspace helper'
      this.close(new Error(`Timed out waiting for ${step} in ${name}. Try again.`))
    }, 25_000)
    let pipeTimer: NodeJS.Timeout | undefined
    const cancel = this.cancelStart!
    this.cancelStart = error => { clearTimeout(timer); clearTimeout(pipeTimer); cancel(error) }
    // wsl.exe can report EOF/EPIPE before the last stdout frame and the exit status arrive.
    const pipeError = () => {
      if (this.stopped) return
      if (phase === 'ready') this.close(this.disconnected())
      else pipeTimer ??= setTimeout(() => this.close(failure()), 1000)
    }
    const reader = new FrameReader(message => {
      if (this.stopped) return
      if (message.event === 'invalid-directory' && (phase === 'launch' || phase === 'ready')) {
        const directory = typeof message.index === 'number' && this.toolSelection.directories[message.index]
        if (!directory) return this.close(failure())
        const problem = new WslToolDirectoryError(directory)
        if (phase === 'launch') return this.close(problem)
        return this.receive({ id: message.id, error: problem.message })
      }
      if (phase === 'ready') return this.receive(message)
      if (phase === 'launch' && message.event === 'node-missing') {
        return this.close(nodeProblem(`Desktop could not find Linux Node.js in ${name}`))
      }
      if (phase === 'launch' && message.event === 'node-found') {
        phase = 'node'
        return
      }
      if (phase === 'node' && message.event === 'node') {
        const version = message.version
        if (typeof version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][\w.-]{1,64})?$/.test(version)) return this.close(failure())
        if (Number(version.split('.')[0]) < 24) {
          const path = validLinuxRoot(message.path) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(message.path) ? ' at ' + message.path : ''
          return this.close(nodeProblem(`Desktop found Node.js ${version} in ${name}${path}`))
        }
        if (pipeTimer) return
        phase = 'helper'
        child.stdin.write(bundle)
        return
      }
      if (phase !== 'helper' || message.event !== 'ready') return this.close(failure())
      if (pipeTimer) return
      clearTimeout(timer)
      this.cancelStart = undefined
      phase = 'ready'
      resolve()
    })
    // Launcher and runtime errors can include untrusted paths, shell output or the entire bundle.
    // Only render known startup signals. WSL itself can also emit a UTF-16 diagnostic on stdout.
    child.stderr.on('error', () => {}).resume()
    child.stdout.on('data', (data: Buffer) => {
      if (this.stopped) return
      try { reader.push(data) } catch { this.close(failure()) }
    })
    child.on('error', () => this.close(failure()))
    child.stdin.on('error', pipeError)
    child.stdout.on('error', pipeError)
    child.once('close', code => this.close(failure(code)))
  }

  private rememberRepositories(view: unknown): void {
    if (!view || typeof view !== 'object' || !('repos' in view) || !Array.isArray(view.repos)) return
    this.repositories.clear()
    for (const repo of view.repos) {
      if (typeof repo?.id === 'string' && validLinuxRoot(repo.folder)) this.repositories.set(repo.id, repo.folder)
    }
  }

  private receive(message: Record<string, unknown>): void {
    const { event, sender, id, result, error } = message
    const relay = this.profileId === 'meeting' || this.profileId === 'tools'
    if (event === 'relay' || event === 'cancel' || (relay && event !== undefined)) {
      if (!relay || !this.options.relay || typeof id !== 'number' || !Number.isSafeInteger(id)) {
        throw new Error('Invalid WSL relay event.')
      }
      if (event === 'cancel') {
        if (this.relayCall?.id === id) this.cancelRelayCall()
        return
      }
      if (event !== 'relay' || this.relayCall) throw new Error('Unexpected WSL relay request.')
      void this.answerRelay(this.options.relay, id, message.request)
      return
    }
    if (event === 'review-step' && typeof id === 'number') {
      const turn = this.pending.get(id)
      const step = (turn?.reviewStep ?? 0) + 1
      if (this.profileId === 'reviewer' && turn?.request.op === 'reviewer-turn' && turn.request.turn.mode
        && !linuxMeetingBudget(turn.request) && message.step === step && step < MAX_LINUX_REVIEW_STEPS) {
        turn.reviewStep = step
        clearTimeout(turn.timer)
        turn.timer = this.requestTimer(id, turn.request)
      }
      return
    }
    if (event === 'publish' && typeof message.id === 'number') {
      const check = this.publications.get(message.id)
      const id = message.id
      void (check?.().catch(() => false) ?? Promise.resolve(false)).then(ok => {
        const publishResult = ok && !!check && this.publications.get(id) === check
        if (!this.stopped) this.child?.stdin.write(encodeFrame({ id, publishResult }))
      })
      return
    }
    if (event === 'git-check' || event === 'history-check') { void this.checkRequest(message); return }
    if (event === 'approval') { void this.approval(message); return }
    if (event === 'changed' || event === 'progress') {
      if (typeof sender === 'number' && this.subscriptions.has(sender)) {
        if (event === 'changed') this.rememberRepositories(message.view)
        this.options.notify?.(sender, event, event === 'changed' ? message.view : message.progress)
      }
      return
    }
    if (event === 'clone-progress') {
      // Never a response: an event that reached the lookup below would settle the clone with no result.
      const clone = typeof id === 'number' ? this.pending.get(id) : undefined
      const { phase, percent } = message
      if (this.profileId !== 'clone' || clone?.request.op !== 'clone' || !(WSL_CLONE_PHASES as readonly unknown[]).includes(phase)
        || (percent !== undefined && (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100))) {
        throw new Error('Invalid WSL clone progress.')
      }
      this.options.cloneProgress?.(phase as WslClonePhase, percent as number | undefined)
      return
    }
    const pending = typeof id === 'number' ? this.pending.get(id) : undefined
    if (!pending) {
      // The late answer to a read that already timed out. A second copy is not expected and closes the channel.
      if (typeof id === 'number' && this.expired.delete(id)) return
      throw new Error('Unknown WSL response.')
    }
    clearTimeout(pending.timer)
    this.publications.delete(id as number)
    this.pending.delete(id as number)
    pending.confirmation?.controller.abort()
    if ('checkoutFailure' in message && checkoutBudget(pending.request)) {
      pending.reject(validCheckoutDiagnostic(message.checkoutFailure)
        ? new CheckoutFailure(message.checkoutFailure) : new Error('Invalid WSL checkout response.'))
    } else if (typeof error === 'string') {
      pending.reject(pending.request.op === 'reviewer-close' ? new WslReviewerCleanupError(error)
        : pending.request.op === 'clone' ? new WslCloneRefusal(error) : new Error(error))
    } else {
      if (pending.request.op === 'git') this.rememberRepositories(result)
      if (pending.request.op === 'read' && result && typeof result === 'object' && 'bytes' in result && typeof result.bytes === 'string') {
        result.bytes = Buffer.from(result.bytes, 'base64')
      }
      pending.resolve(result)
    }
  }

  private cancelRelayCall(): void {
    this.relayCall?.controller.abort()
    this.relayCall = undefined
  }

  // A guest long poll belongs to this launch alone. On socket loss the mailbox must leave the post unread.
  private async answerRelay(endpoint: WslRelayEndpoint, id: number, request: unknown): Promise<void> {
    const controller = new AbortController()
    this.relayCall = { id, controller }
    let relayResult: WslRelayResponse
    try { relayResult = await endpoint.request(request, controller.signal) }
    catch { relayResult = { ok: false, message: this.profileId === 'tools'
      ? 'Request failed. Check the result before repeating any actions.' : 'The meeting request failed. Try again.' } }
    if (controller.signal.aborted || this.stopped) return
    this.relayCall = undefined
    if (this.profileId === 'tools') {
      // PNGs in a single comparison report can exceed the worker's frame budget.
      if (Buffer.byteLength(relayResult.message) > MAX_TOOL_REPLY) {
        relayResult = { ok: false, message: 'Result too large. Check the page before repeating any actions.' }
      }
      const size = 1024 * 1024
      let offset = 0
      while (relayResult.message.length - offset > size) {
        this.child?.stdin.write(encodeFrame({ id, toolChunk: relayResult.message.slice(offset, offset + size) }))
        offset += size
      }
      relayResult = { ...relayResult, message: relayResult.message.slice(offset) }
    }
    this.child?.stdin.write(encodeFrame({ id, relayResult }))
  }

  private async checkRequest({ event, id, check, prompt }: Record<string, unknown>): Promise<void> {
    if (typeof id !== 'number' || typeof check !== 'number' || !Number.isSafeInteger(check)) return
    let checkResult = false
    try {
      const pending = this.pending.get(id)
      if (event === 'history-check' || pending?.request.op === 'worktree-cleanup') {
        const expected = event === 'history-check' ? 'session-model' : 'worktree-cleanup'
        if (pending?.request.op !== expected || !pending.recheck || prompt !== undefined) return
        await this.verifyDistribution()
        pending.recheck()
        checkResult = this.pending.get(id) === pending && !this.stopped
        return
      }
      const host = this.options.gitHost
      if (!pending?.confirmation || !host || pending.request.op !== 'git') return
      const { sender, args } = pending.request
      const state = pending.confirmation
      const { signal } = state.controller
      const current = () => !signal.aborted && this.subscriptions.get(sender) === state.subscription && this.pending.get(id) === pending
      if (!current()) return
      if (prompt === undefined) {
        // Linux checks the folder against its list of session worktrees after this answer. Sessions that have left the
        // list are not among those asked about here, so the answer is yes only when Linux holds the list as it is
        // now, or has it on the way: a list that was sent leaves before this answer does.
        const list = JSON.stringify(this.sessionWorktrees())
        const told = this.tellingWorktrees ? this.tellingWorktrees.list === list : this.toldWorktrees === list
        checkResult = (!this.options.sessionWorktrees || told) && host.idle(this.profileId) === true
        return
      }
      const repo = typeof args[1] === 'string' && this.repositories.get(args[1])
      if (state.prompted || !repo) return
      const switching = pending.request.channel === 'branch'
      const count = Array.isArray(args[2]) ? args[2].length : 0
      const dialog = switching ? switchPrompt(prompt, repo, args, this.target.name) : {
        message: `Discard ${count} change${count === 1 ? '' : 's'} in ${this.target.name}?`,
        detail: discardDetail(prompt, repo, count),
      }
      if (!dialog?.detail) return
      state.prompted = true
      clearTimeout(pending.timer)
      try {
        checkResult = await host.confirm(sender, dialog.message, dialog.detail, signal, switching ? 'switch' : 'discard')
          && current() && this.repositories.get(args[1] as string) === repo
      } finally {
        if (this.pending.has(id)) pending.timer = this.requestTimer(id, pending.request)
      }
    } catch { /* A missing window or failed activity check cannot authorize a write. */ }
    finally { if (!this.stopped) this.child?.stdin.write(encodeFrame({ id: check, checkResult })) }
  }

  /** Allow only read checks for a selected worktree until the last turn has drained. */
  private readonly checkpointFolders = new Set<{ folder: string; finished: Promise<void> }>()
  retainCheckpointFolder(folder: string): () => void {
    if (!this.sessionWorktrees().includes(folder)) return () => {}
    let finish!: () => void
    const hold = { folder, finished: new Promise<void>(resolve => { finish = resolve }) }
    this.checkpointFolders.add(hold)
    return () => { this.checkpointFolders.delete(hold); finish() }
  }

  pendingCheckpoints(path: string): Promise<void>[] {
    return [...this.checkpointFolders].filter(hold => linuxFoldersOverlap(path, hold.folder)).map(hold => hold.finished)
  }

  private async approval(message: Record<string, unknown>): Promise<void> {
    const { id, folder, hash } = message
    const action = message.action as TrustAction
    const store = this.options.trust
    let approvalResult: boolean | null = null
    try {
      if (this.profileId === 'migration' && (folder !== this.target.root || !['isTrusted', 'areIncludesApproved'].includes(action))) return
      if (!store || !trustActions.includes(action) || !validLinuxRoot(folder) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)
        || (folder !== this.target.root && !folder.startsWith(this.target.root === '/' ? '/' : this.target.root + '/')
          // Outside the workspace only a worktree its sessions run in now, and exactly that folder: never one below it.
          && !this.sessionWorktrees().includes(folder)
          && !(['isTrusted', 'areIncludesApproved'].includes(action) && [...this.checkpointFolders].some(hold => hold.folder === folder)))) return
      // The worker may never grant itself an approval through a background read.
      if (['trust', 'approveIncludes', 'approveHooks'].includes(action) && ![...this.pending.values()].some(({ request }) =>
        request.op === 'git' && typeof request.args[1] === 'string' && this.repositories.get(request.args[1]) === folder
          && permitsWslApproval(request, action, hash))) return
      approvalResult = await store[action](folder, hash) ?? true
    } catch { /* Report a failed store operation to the worker. */ }
    finally { if (!this.stopped && typeof id === 'number') this.child?.stdin.write(encodeFrame({ id, approvalResult })) }
  }

  /** A late answer consumes exactly one ID. Keep any uncertain write and the shared channel intact. */
  private expireRequest(id: number, error: Error): void {
    const pending = this.pending.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(id)
    this.expired.add(id)
    pending.reject(error)
  }

  private cancelHistoryModel(id: number, reason: Error): void {
    if (!this.pending.has(id)) return
    this.expireRequest(id, reason)
    this.child?.stdin.write(encodeFrame({ id, cancelHistoryModel: true }))
  }

  private requestTimer(id: number, request: WslRequest): NodeJS.Timeout {
    const budget = checkoutBudget(request)
    const meeting = request.op === 'reviewer-turn' ? linuxMeetingBudget(request) : null
    const started = performance.now()
    const writing = request.op === 'worktree-cleanup' || request.op === 'pull-publish' || (request.op === 'git' && wslGitWrites.has(request.channel))
    const message = request.op === 'browse' ? `Timed out reading folders in ${this.target.name}. Try again.` : 'WSL did not answer in time. Try again.'
    return setTimeout(() => {
      const pending = this.pending.get(id)
      if (!pending) return
      if (budget) {
        this.expireRequest(id, checkoutFailure(budget.operation, 'timeout', budget.hostMs, performance.now() - started))
        this.child?.stdin.write(encodeFrame({ id, cancelCheckout: true }))
        return
      }
      if (request.op === 'session-model') return this.cancelHistoryModel(id, new WslReadTimeout(message))
      if (meeting) {
        // Leave the channel open for reviewer-close to stop the seat and confirm cleanup.
        this.expireRequest(id, new Error(`WSL timed out waiting ${meeting.hostMs / 60_000} minutes for the Linux reviewer. Retry the seat.`))
        return
      }
      // A read changed nothing, so it can fail alone while the rest of the channel carries on.
      if (isRead(request) && this.expired.size < MAX_EXPIRED) {
        this.pending.delete(id)
        this.expired.add(id)
        pending.reject(new WslReadTimeout(message))
        return
      }
      if (isWrite(request)) {
        this.pending.delete(id)
        pending.confirmation?.controller.abort()
        pending.reject(unknownResult(request, 'timed out'))
      }
      this.close(new Error(request.op === 'browse' ? message : 'WSL timed out. Check the Linux workspace and reopen the tab.'))
      // A checkout gets the time the person allows worktrees, and a minute more so Linux Git reports its own timeout first.
    }, meeting ? meeting.hostMs : budget ? budget.hostMs : request.op === 'checkpoints' ? 660_000 : request.op === 'cli-version' ? 25_000
      : request.op === 'prompt-status' || request.op === 'desktop-current' || request.op === 'git-question-readiness' ? 3000
      : request.op === 'worktree' ? (normalizeWorktreeTimeoutMinutes(request.timeoutMinutes) + 1) * 60_000
      : request.op === 'tier-run' || request.op === 'tier-prepare' || request.op === 'reviewer-turn' || request.op === 'reviewer-open' ? 660_000
      : request.op === 'usage' || request.op === 'session-name' || request.op === 'conversation-view' || request.op === 'pending-edit' ? 3000 : request.op === 'quota' ? 25_000
      // The close dialog gives up after the same 30 seconds.
      : request.op === 'session-summary' ? 30_000
      : request.op === 'session-model' ? request.timeoutMs + 1000
      // Linux stops the CLI itself after LIMIT_CHECK_MS, and can first need a while to find it.
      : request.op === 'limits' ? LIMIT_CHECK_MS + 20_000
      : request.op === 'change-plugin' ? 240_000
      // Git stops a download after 30 minutes or 5 without progress. The checkout and the checks around it follow.
      : request.op === 'clone' ? 60 * 60_000 : request.op === 'clone-cancel' ? 20_000
      : request.op === 'change-pack' || request.op === 'plugins' || request.op === 'switch-create' || request.op === 'side-fork' || request.op === 'antigravity-fork' ? 180_000
      : writing ? 660_000 : 90_000)
  }

  private readonly liveSessions = new Set<() => void>()

  /** A successful PTY can retain its launch worker, never start or reconnect one. */
  retainSession(disconnected: () => void): () => void {
    if (!this.started) throw this.disconnected()
    clearTimeout(this.idle)
    this.liveSessions.add(disconnected)
    return () => { if (this.liveSessions.delete(disconnected)) this.armIdle() }
  }

  private armIdle(): void {
    if (this.liveSessions.size) return
    if (!this.stopped && this.profileId !== 'reviewer' && this.profileId !== 'attachments' && !this.options.relay
      && !this.subscriptions.size && !this.discoveries.size && ![...this.pending.values()].some(pending => !passiveFileRead(pending.request))) {
      clearTimeout(this.idle)
      this.idle = setTimeout(() => this.close(), 30_000).unref()
    }
  }

  private readonly publications = new Map<number, () => Promise<boolean>>()

  async call<T extends WslRequest>(request: T, beforeSend?: () => void, authorizePublish?: () => Promise<boolean>, signal?: AbortSignal): Promise<WslResponse<T>> {
    const budget = checkoutBudget(request)
    const check = () => {
      if (request.op === 'session-model') signal?.throwIfAborted()
      if (budget && signal?.aborted) throw checkoutFailure(budget.operation, 'cancelled', budget.hostMs)
    }
    check()
    if (this.stopped) throw this.stopped
    if ((this.profileId === 'migration') !== (request.op === 'profile-check')) throw new Error('Invalid WSL profile check.')
    if ((this.profileId === 'clone') !== (request.op === 'clone' || request.op === 'clone-cancel')) throw new Error('Invalid WSL clone request.')
    const passive = passiveFileRead(request)
    if ((passive || request.op === 'usage' || request.op === 'quota' || request.op === 'session-name') && (!this.started || this.expired.size >= MAX_EXPIRED - 4)) throw this.disconnected()
    if (request.op === 'cli-version' && (!this.started || !this.liveSessions.size || this.expired.size >= MAX_EXPIRED - 4)) throw this.disconnected()
    // A live session's limits are checked on a timer. Auto asks the same and may start the connection for it, so only
    // the last expired slots are kept from it: a worker that stopped answering must not lose its channel to these checks.
    if (request.op === 'limits' && this.expired.size >= MAX_EXPIRED - 4) throw this.disconnected()
    if (request.op === 'pull-publish' && !authorizePublish) throw new Error('Missing reviewer publication authorization.')
    if (request.op === 'worktree-cleanup' && !beforeSend) throw new Error('Missing worktree reservation.')
    const subscription = request.op === 'git' && request.args[0] === this.profileId
      && (request.channel === 'discard' || (request.channel === 'branch' && request.args[2] === 'switch'))
      ? this.subscriptions.get(request.sender) : undefined
    let cancel: (() => void) | undefined
    try {
      await (this.connecting ??= this.start())
      if (request.op === 'cli-version' && !this.liveSessions.size) throw this.disconnected()
      // A concurrent open() can arm idle cleanup as shared startup resolves.
      if (!passive) clearTimeout(this.idle)
      if (this.stopped || !this.child) throw this.stopped ?? this.disconnected()
      // Reads that timed out may still be running in Linux, so they count against the limit until answered. The list of
      // session worktrees is not held back by it: it takes folders away from requests that are already waiting there.
      if (request.op !== 'session-worktrees' && this.pending.size + this.expired.size >= 128) throw new Error('WSL is busy. Try again.')
      const id = ++this.nextId
      const frame = encodeFrame({ id, request })
      beforeSend?.()
      check()
      return await new Promise<WslResponse<T>>((resolve, reject) => {
        const timer = this.requestTimer(id, request)
        const state = subscription ? { confirmation: { subscription, controller: new AbortController(), prompted: false } } : {}
        if (request.op === 'pull-publish' && authorizePublish) this.publications.set(id, authorizePublish)
        const guard = (request.op === 'worktree-cleanup' || request.op === 'session-model') && beforeSend ? { recheck: beforeSend } : {}
        this.pending.set(id, { timer, request, ...state, ...guard, resolve: result => resolve(result as WslResponse<T>), reject })
        if (signal && request.op === 'session-model') {
          cancel = () => this.cancelHistoryModel(id, new Error('Linux history model cancelled.'))
          signal.addEventListener('abort', cancel, { once: true })
        } else if (signal && budget) {
          const started = performance.now()
          cancel = () => {
            const pending = this.pending.get(id)
            if (!pending) return
            // Allow Git's six-second process cleanup grace plus time to return the command.
            // A stalled worker must not hold a cancelled launch for the full worktree allowance.
            clearTimeout(pending.timer)
            pending.timer = setTimeout(() => this.expireRequest(id,
              checkoutFailure(budget.operation, 'cancelled', budget.hostMs, performance.now() - started)),
              Math.max(0, Math.min(8_000, budget.hostMs - (performance.now() - started))))
            this.child?.stdin.write(encodeFrame({ id, cancelCheckout: true }))
          }
          signal.addEventListener('abort', cancel, { once: true })
        }
        this.child!.stdin.write(frame)
      })
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel)
      if (!passive) this.armIdle()
    }
  }

  private sessionWorktrees(): string[] {
    const listed = [...new Set(this.options.sessionWorktrees?.() ?? [])].sort().slice(0, MAX_WSL_SESSION_WORKTREES)
    return validSessionWorktrees(listed) ? listed : []
  }

  /**
   * Tells the worker which worktrees the workspace's sessions run in, when that differs from what this connection
   * holds. Called in the same turn as the Git request that follows it, so its frame is written first and the worker,
   * which takes the list before it awaits anything, already has it for that request. Requests made meanwhile share
   * the one message. What the worker holds counts as known only once the newest message is answered: one that failed
   * or timed out may or may not have been applied, and an earlier one that a refused later one was meant to replace
   * may have been. Until then every request sends the list again, also when it is back to what was last confirmed.
   */
  syncSessionWorktrees(): Promise<void> {
    if (!this.options.sessionWorktrees || this.stopped) return Promise.resolve()
    const paths = this.sessionWorktrees()
    const list = JSON.stringify(paths)
    if (this.tellingWorktrees?.list === list) return this.tellingWorktrees.sent
    if (!this.tellingWorktrees && this.toldWorktrees === list) return Promise.resolve()
    this.toldWorktrees = null
    const telling: { list: string; sent: Promise<void> } = { list, sent: this.call({ op: 'session-worktrees', paths }).then(() => {
      // A later list may already be on its way: the worker holds whichever arrived last.
      if (this.tellingWorktrees === telling) { this.toldWorktrees = list; this.tellingWorktrees = undefined }
    }, (error: unknown) => {
      if (this.tellingWorktrees === telling) this.tellingWorktrees = undefined
      throw error
    }) }
    telling.sent.catch(() => {})
    this.tellingWorktrees = telling
    return telling.sent
  }

  /** A queued read must still belong to the panel that requested it. */
  gitSubscription(sender: number): symbol {
    const token = this.subscriptions.get(sender)
    if (!token) throw new Error(GIT_SUBSCRIPTION_MISSING)
    return token
  }

  async git(sender: number, channel: string, args: unknown[]): Promise<unknown> {
    if (!wslGitCommands.has(channel)) throw new Error('This Git operation is unavailable in WSL. Use the Linux terminal.')
    // A dropped channel leaves the panel subscribed to a client that no longer exists. Report the
    // shared marker so the panel reopens and shows the current state. Nothing is sent or replayed.
    if (GIT_ENDINGS.has(channel) && !this.subscriptions.has(sender)) return
    if (channel !== 'open' && !this.subscriptions.has(sender)) throw new Error(GIT_SUBSCRIPTION_MISSING)
    if (channel === 'close' || channel === 'open' || channel === 'cancel') {
      for (const { request, confirmation } of this.pending.values()) {
        if (confirmation && request.op === 'git' && (channel === 'cancel' ? request.args[1] === args[1] : request.sender === sender)) {
          confirmation.controller.abort()
        }
      }
    }
    const token = Symbol('subscription')
    if (channel === 'open') this.subscriptions.set(sender, token)
    else if (channel === 'close') this.subscriptions.delete(sender)
    // JSON would turn an omitted optional argument (e.g. expected HEAD on initial commit) into null.
    while (args.length && args[args.length - 1] === undefined) args.pop()
    // Not awaited: the Git request must leave in this same turn, straight after the list, to keep its place among others.
    if (!GIT_ENDINGS.has(channel)) void this.syncSessionWorktrees().catch(() => {})
    try { return await this.call({ op: 'git', channel, sender, args }) }
    catch (error) {
      if (channel === 'open' && this.subscriptions.get(sender) === token) this.unsubscribe(sender)
      throw error
    }
  }

  unsubscribe(sender: number): void {
    if (this.subscriptions.has(sender)) void this.git(sender, 'close', [this.profileId]).catch(() => {})
  }

  /** Reject an answer to an old prompt after a Git panel closes, reconnects or moves to another workspace. */
  gitSelection(sender: number, repoId: string): () => boolean {
    const token = this.subscriptions.get(sender)
    const folder = this.repoFolder(repoId)
    return () => !!token && !!folder && !this.closed && this.subscriptions.get(sender) === token && this.repoFolder(repoId) === folder
  }

  repoFolder(repoId: string): string | null {
    return this.repositories.get(repoId) ?? null
  }

  /** A live scan keeps this channel from idling out. A restored scan counts too, and a check that times out keeps it. */
  async discovery<T extends Extract<WslRequest, { op: 'discovery' }>>(request: T): Promise<WslResponse<T>> {
    if (request.action === 'start' || (request.action === 'check' && request.snapshot)) this.discoveries.add(request.key)
    if (request.action === 'cancel') this.discoveries.delete(request.key)
    try { return await this.call(request) }
    catch (error) {
      if (request.action === 'start') {
        this.discoveries.delete(request.key)
        // call() checked for idleness while the key was still held. A failed start leaves nothing to keep the channel.
        this.armIdle()
      }
      throw error
    }
  }

  close(reason = this.disconnected()): void {
    if (this.stopped) return
    this.stopped = reason
    this.toolSelection.unregister(this)
    this.cancelRelayCall()
    this.options.relay?.close()
    this.cancelStart?.(reason)
    this.cancelStart = undefined
    clearTimeout(this.idle)
    // A change that was sent may have finished in Linux. Never let its error suggest it simply failed.
    for (const { timer, reject, confirmation, request } of this.pending.values()) {
      clearTimeout(timer)
      confirmation?.controller.abort()
      reject(isWrite(request) ? unknownResult(request, 'disconnected') : reason)
    }
    this.publications.clear()
    this.pending.clear()
    this.expired.clear()
    const child = this.child
    if (child && child.exitCode === null) {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 8000).unref()
      child.once('exit', () => clearTimeout(timer))
    }
    for (const sender of this.subscriptions.keys()) {
      this.options.notify?.(sender, 'disconnected', reason.message)
    }
    this.subscriptions.clear()
    this.options.disconnected?.()
    for (const disconnected of this.liveSessions) disconnected()
    this.liveSessions.clear()
  }
}
