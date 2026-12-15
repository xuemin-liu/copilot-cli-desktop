import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { heldIncludesHash, type GitTrustStore } from './git-trust.js'
import { checkDistribution, wslLaunch } from './wsl-process.js'
import { validLinuxRoot, type WslLocation } from './wsl-location.js'
import { encodeFrame, FrameReader, trustActions, wslGitCommands, wslGitWrites, type TrustAction, type WslRequest, type WslResponse } from './wsl-protocol.js'

// The only executable bytes come from the installed app. Read exactly that many bytes before handing
// the stream to the worker. The caller waits for ready before sending even the first JSON request.
const bootstrap = `
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Install Linux Node.js 24 or later in this distribution.')
  process.exit(1)
}
const length = Number(process.argv[1])
const source = Buffer.alloc(length)
let offset = 0
function load(chunk) {
  offset += chunk.copy(source, offset)
  if (offset < length) return
  process.stdin.pause()
  process.stdin.off('data', load)
  import('data:text/javascript;base64,' + source.toString('base64')).then(() => process.stdin.resume(), e => {
    console.error('Could not load the WSL workspace helper: ' + e.message.slice(0, 300))
    process.exit(1)
  })
}
process.stdin.on('data', load)
`

type GitRequest = Extract<WslRequest, { op: 'git' }>

/** An approval must belong to the repository the person reviewed, with the exact displayed hash.
 * GitService deliberately distinguishes a pending include from the same settings after following it. */
export function permitsWslApproval(request: GitRequest, action: TrustAction, hash: string): boolean {
  if (action === 'approveHooks') return (request.channel === 'commit' && request.args[4] === hash)
    || (request.channel === 'commit-selected' && request.args[5] === hash)
  if (request.channel !== 'trust') return false
  const expected = request.args[2]
  return (action === 'trust' && expected === hash)
    || ((action === 'trust' || action === 'approveIncludes') && expected === heldIncludesHash(hash))
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
  request: WslRequest
}

interface ClientOptions {
  trust?: GitTrustStore
  notify?(sender: number, event: 'changed' | 'progress', value: unknown): void
  disconnected?(): void
}

/** One private channel per workspace. A picker channel cannot execute any project operation. */
export class WslClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private connecting: Promise<void> | undefined
  private stopped = false
  private idle: NodeJS.Timeout | undefined
  private readonly repositories = new Map<string, string>()
  private readonly subscriptions = new Map<number, symbol>()
  private readonly discoveries = new Set<string>()

  constructor(readonly profileId: string, readonly target: WslLocation, private readonly options: ClientOptions = {}) {}

  get busy(): boolean {
    return [...this.pending.values()].some(({ request }) => request.op === 'git' && wslGitWrites.has(request.channel))
  }

  private async start(): Promise<void> {
    const [, bundle] = await Promise.all([checkDistribution(this.target), readFile(new URL('./wsl-worker.bundle.mjs', import.meta.url))])
    if (this.stopped) throw new Error('WSL connection closed.')
    if (bundle.length > 4 * 1024 * 1024) throw new Error('WSL workspace helper exceeds its size limit.')
    const launch = wslLaunch({ ...this.target, root: '/' }, 'node', ['--input-type=module', '-e', bootstrap, String(bundle.length), this.profileId, this.target.root])
    const child = this.child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, shell: false })
    await new Promise<void>((resolve, reject) => {
      let diagnostic = '', ready = false
      const fail = (error: Error) => {
        clearTimeout(timer)
        reject(error)
        this.close(error)
      }
      const timer = setTimeout(() => fail(new Error('WSL did not start. Check Linux Node.js 24 or later in ' + this.target.name + '.')), 25_000)
      const reader = new FrameReader(message => {
        if (ready) return this.receive(message)
        if (message.event !== 'ready') throw new Error('Invalid WSL startup response.')
        clearTimeout(timer)
        ready = true
        resolve()
      })
      child.stderr.on('data', data => { if (!ready) diagnostic = (diagnostic + String(data)).slice(-1024) })
      child.stdout.on('data', (data: Buffer) => {
        try { reader.push(data) } catch { fail(new Error('Invalid response from WSL. Reopen the workspace.')) }
      })
      child.on('error', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      child.once('close', () => fail(new Error(diagnostic.trim() || 'WSL disconnected. Reopen the tab to reconnect.')))
      child.stdin.write(bundle)
    })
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
    if (event === 'approval') { void this.approval(message); return }
    if (event === 'changed' || event === 'progress') {
      if (typeof sender === 'number' && this.subscriptions.has(sender)) {
        if (event === 'changed') this.rememberRepositories(message.view)
        this.options.notify?.(sender, event, event === 'changed' ? message.view : message.progress)
      }
      return
    }
    const pending = typeof id === 'number' ? this.pending.get(id) : undefined
    if (!pending) throw new Error('Unknown WSL response.')
    clearTimeout(pending.timer)
    this.pending.delete(id as number)
    if (typeof error === 'string') pending.reject(new Error(error))
    else {
      if (pending.request.op === 'git') this.rememberRepositories(result)
      if (pending.request.op === 'read' && result && typeof result === 'object' && 'bytes' in result && typeof result.bytes === 'string') {
        result.bytes = Buffer.from(result.bytes, 'base64')
      }
      pending.resolve(result)
    }
  }

  private async approval(message: Record<string, unknown>): Promise<void> {
    const { id, folder, hash } = message
    const action = message.action as TrustAction
    const store = this.options.trust
    let approvalResult: boolean | null = null
    try {
      if (!store || !trustActions.includes(action) || !validLinuxRoot(folder) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)
        || (folder !== this.target.root && !folder.startsWith(this.target.root === '/' ? '/' : this.target.root + '/'))) return
      // The worker may never grant itself an approval through a background read.
      if (['trust', 'approveIncludes', 'approveHooks'].includes(action) && ![...this.pending.values()].some(({ request }) =>
        request.op === 'git' && typeof request.args[1] === 'string' && this.repositories.get(request.args[1]) === folder
          && permitsWslApproval(request, action, hash))) return
      approvalResult = await store[action](folder, hash) ?? true
    } catch { /* Report a failed store operation to the worker. */ }
    finally { if (!this.stopped && typeof id === 'number') this.child?.stdin.write(encodeFrame({ id, approvalResult })) }
  }

  async call<T extends WslRequest>(request: T): Promise<WslResponse<T>> {
    if (this.stopped) throw new Error('WSL disconnected. Reopen the tab to reconnect.')
    clearTimeout(this.idle)
    try {
      await (this.connecting ??= this.start().catch(error => { this.close(); throw error }))
      if (this.stopped || !this.child) throw new Error('WSL disconnected.')
      if (this.pending.size >= 128) throw new Error('WSL is busy. Try again.')
      const id = ++this.nextId
      const frame = encodeFrame({ id, request })
      const writing = request.op === 'git' && wslGitWrites.has(request.channel)
      return await new Promise<WslResponse<T>>((resolve, reject) => {
        const timer = setTimeout(() => this.close(new Error('WSL timed out. Check the Linux workspace and reopen the tab.')), writing ? 660_000 : 90_000)
        this.pending.set(id, { timer, request, resolve: result => resolve(result as WslResponse<T>), reject })
        this.child!.stdin.write(frame)
      })
    } finally {
      if (!this.stopped && !this.pending.size && !this.subscriptions.size && !this.discoveries.size) {
        clearTimeout(this.idle)
        this.idle = setTimeout(() => this.close(), 30_000).unref()
      }
    }
  }

  async git(sender: number, channel: string, args: unknown[]): Promise<unknown> {
    if (channel === 'turns') return { available: false, turns: [] }
    if (!wslGitCommands.has(channel)) throw new Error('This Git operation is unavailable in WSL. Use the Linux terminal.')
    const token = Symbol('subscription')
    if (channel === 'open') this.subscriptions.set(sender, token)
    else if (channel === 'close') this.subscriptions.delete(sender)
    else if (!this.subscriptions.has(sender)) throw new Error('Reopen the WSL Git tab to reconnect.')
    // JSON would turn an omitted optional argument (e.g. expected HEAD on initial commit) into null.
    while (args.length && args[args.length - 1] === undefined) args.pop()
    try { return await this.call({ op: 'git', channel, sender, args }) }
    catch (error) {
      if (channel === 'open' && this.subscriptions.get(sender) === token) this.unsubscribe(sender)
      throw error
    }
  }

  unsubscribe(sender: number): void {
    if (this.subscriptions.has(sender)) void this.git(sender, 'close', [this.profileId]).catch(() => {})
  }

  async discovery(request: Extract<WslRequest, { op: 'discovery' }>): Promise<string | null> {
    if (request.action === 'start') this.discoveries.add(request.key)
    if (request.action === 'cancel') this.discoveries.delete(request.key)
    try { return await this.call(request) }
    catch (error) { this.discoveries.delete(request.key); throw error }
  }

  close(reason = new Error('WSL connection closed.')): void {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.idle)
    for (const { timer, reject } of this.pending.values()) { clearTimeout(timer); reject(reason) }
    this.pending.clear()
    const child = this.child
    if (child && child.exitCode === null) {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 8000).unref()
      child.once('exit', () => clearTimeout(timer))
    }
    this.options.disconnected?.()
  }
}
