// One owner per workspace, including its linked sessions. No store access from a session or meeting worker.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, statfs, unlink } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CheckpointStore, type CheckpointPhase } from './checkpoint-store.js'
import { isForkSessionId } from './copilot-rpc.js'
import { resolveProjectWorktree } from './git-discovery.js'
import type { GitExecutable, GitRunner } from './git-runner.js'
import { isSameOrInside } from './host-path.js'
import { copilotSessionRoot } from './session-fork.js'
import { checkpointGate, resolveCheckpointTarget, type CheckpointTrust } from './turn-checkpoint-target.js'
import { TurnCheckpoints, type TurnTarget } from './turn-checkpoints.js'
import { checkpointOffset, WslCheckpointLog, type LinuxTurnTarget } from './wsl-checkpoint-log.js'
import { validLinuxRoot } from './wsl-location.js'
import type { WslCheckpointRequest, WslCheckpointWatch } from './wsl-protocol.js'

const unsafe = 'Turn checkpoints need a private Linux home and a storage folder outside the workspace and its worktrees.'
const changed = 'The Linux workspace or selected worktree changed'
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const overlaps = (a: string, b: string) => isSameOrInside(a, b) || isSameOrInside(b, a)
type Runtime = { executable: GitExecutable; runner: GitRunner }
type Options = {
  root: string
  guid: string
  profile: string
  trust: CheckpointTrust
  worktrees(): readonly string[]
  runtime(signal: AbortSignal): Promise<Runtime | null>
}

async function privateFolder(path: string, home = false): Promise<void> {
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & (home ? 0o022 : 0o077))
    || await realpath(path) !== path || (await statfs(path)).type === 0x01021997) throw new Error(unsafe)
}

// Linux releases an abstract socket even on SIGKILL. A replacement must wait for a draining worker.
async function exclusive(key: string): Promise<Server> {
  const server = createServer(socket => socket.destroy())
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen('\0copilot-turns-' + key, () => { server.off('error', reject); resolve() })
      })
      return server
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 45) throw new Error('Linux turn storage is busy. Retry shortly.')
      await delay(200)
    }
  }
}

/** A hard-killed worker may leave a Git child or a stale shadow index lock. Never touch a project lock. */
async function recover(directory: string): Promise<void> {
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const proc = '/proc/' + pid
    if ((await lstat(proc).catch(() => null))?.uid !== process.getuid?.()) continue
    if (!(await readFile(proc + '/comm', 'utf8').catch(() => '')).startsWith('git')) continue
    const env = await readFile(proc + '/environ', 'utf8').catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return ''
      throw error
    })
    if (env.split('\0').some(entry => entry.startsWith('GIT_DIR=' + directory + '/'))) throw new Error('Linux Git is still saving a checkpoint. Retry shortly.')
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!/^[a-f0-9]{24}$/.test(entry.name)) continue
    const git = join(directory, entry.name, 'git')
    if (!entry.isDirectory()) throw new Error(unsafe)
    if (await realpath(git).catch(error => { if (error.code !== 'ENOENT') throw error; return git }) !== git) throw new Error(unsafe)
    await unlink(join(git, 'index.lock')).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

class Owner {
  private readonly controller: AbortController
  private readonly logs = new Map<string, WslCheckpointLog>()
  private readonly sessions = copilotSessionRoot(process.env)
  private readonly turns: TurnCheckpoints
  readonly store: CheckpointStore
  private readonly failed = new Set<string>()

  problem(folder: string | null): boolean {
    return [...this.failed].some(launch => this.logs.get(launch)?.watch.folder === folder)
  }

  constructor(private readonly options: Options, readonly scope: string, readonly directory: string,
    private readonly lock: Server, runtime: Runtime, controller: AbortController) {
    this.controller = controller
    this.store = new CheckpointStore({ root: directory, runner: runtime.runner })
    this.turns = new TurnCheckpoints({
      store: this.store,
      enabled: () => !this.controller.signal.aborted,
      resolve: async launch => this.logs.get(launch)?.target() ?? null,
      gate: async (target, phase) => {
        const reason = await this.check(target, phase)
        if (reason) return reason
        return checkpointGate(target, { ...runtime, trust: options.trust })
      },
      validate: (target, phase) => this.check(target, phase),
      onError: (_error, launch) => { if (this.logs.has(launch)) this.failed.add(launch) },
    })
  }

  private async check(target: TurnTarget, phase: CheckpointPhase): Promise<string | null> {
    const { log, boundary } = target as LinuxTurnTarget
    try {
      if (!await this.accepts(target.worktreeRoot)) return changed
      return await log.validate(boundary, phase)
    } catch { return changed }
  }

  private async accepts(folder: string): Promise<boolean> {
    const { root } = this.options
    if (overlaps(folder, this.directory) || await realpath(root) !== root || await realpath(folder) !== folder) return false
    // For a linked workspace the main checkout may itself be outside the workspace.
    if (folder !== root) {
      const linked = await resolveProjectWorktree(root, folder)
      if (!linked || linked.issue || linked.root !== folder) return false
    }
    return true
  }

  async watch(watch: WslCheckpointWatch): Promise<void> {
    const { launch, sessionId, folder, boundary } = watch
    if (!isForkSessionId(launch) || !isForkSessionId(sessionId) || !validLinuxRoot(folder)
      || (boundary !== null && (!Number.isSafeInteger(boundary) || boundary < 0))
      || (folder !== this.options.root && !this.options.worktrees().includes(folder))
      || !await this.accepts(folder)) throw new Error(changed)
    const target = await resolveCheckpointTarget({ sessionId, projectPath: folder, cwd: folder })
    if (!target || target.worktreeRoot !== folder) return
    const offset = boundary ?? await checkpointOffset(this.sessions, sessionId)
    this.controller.signal.throwIfAborted()
    if (this.logs.has(launch)) throw new Error('Duplicate Linux launch.')
    const log = new WslCheckpointLog(this.sessions, watch, offset, this.turns, () => this.failed.add(launch))
    this.logs.set(launch, log)
    log.start()
  }

  async end(launch: string): Promise<void> {
    const log = this.logs.get(launch)
    if (log) {
      await log.finish(true)
      this.logs.delete(launch)
      this.failed.delete(launch)
      await this.turns.settled()
    }
  }

  async prune(): Promise<void> {
    const readable = await lstat(this.sessions).then(info => info.isDirectory(), () => false)
    await this.store.prune({ sessionExists: async id => !readable || !isForkSessionId(id)
      || await lstat(join(this.sessions, id)).then(() => true, error => error.code !== 'ENOENT') })
  }

  cancel(): void {
    this.controller.abort()
    this.turns.turnedOff()
  }

  async close(remove: boolean): Promise<void> {
    this.cancel()
    try {
      await Promise.all([...this.logs.values()].map(log => log.finish(false)))
      await this.turns.settled()
      await this.store.settled()
      if (remove) {
        await privateFolder(this.directory)
        await rm(this.directory, { recursive: true, force: true })
      }
    } finally { this.lock.close() }
  }
}

export class LinuxCheckpoints {
  private readonly home = homedir()
  private readonly identity = hash([process.getuid?.(), this.home])
  private active: Owner | undefined
  private queue = Promise.resolve()
  private stopped = false

  constructor(private readonly options: Options) {}

  problem(folder: string | null): boolean { return this.active?.problem(folder) ?? false }

  store(): CheckpointStore | null { return this.active?.store ?? null }

  request(request: WslCheckpointRequest): Promise<string> {
    if (request.action === 'identity') return Promise.resolve(this.identity)
    const work = this.queue.then(async () => {
      if (this.stopped) throw new Error(changed)
      if (request.action === 'end') return { drain: this.active?.end(request.launch) }
      if (request.action === 'watch') {
        if (this.active?.scope !== request.scope) throw new Error(changed)
        await this.active.watch(request.watch)
      } else {
        if (request.owner !== this.identity || !/^[0-9a-f]{64}$/.test(request.scope)) throw new Error('The Linux checkpoint account changed.')
        await this.connect(request.scope, request.action === 'clear')
        if (request.action === 'prune') await this.active?.prune()
      }
      return { drain: undefined }
    })
    this.queue = work.then(() => {}, () => {})
    return work.then(async result => { await result.drain; return 'ok' })
  }

  private async connect(scope: string, clear: boolean): Promise<void> {
    if (this.active) {
      if (this.active.scope !== scope) throw new Error(changed)
      if (clear) {
        const owner = this.active
        this.active = undefined
        await owner.close(true)
      }
      return
    }
    const { root, guid, profile } = this.options
    const key = hash([this.identity, guid, profile, root, scope])
    const base = join(this.home, '.copilot-desktop-checkpoints')
    const directory = join(base, key)
    if (!validLinuxRoot(this.home) || /^\/mnt\/[a-z](\/|$)/i.test(this.home)
      || [root, ...this.options.worktrees()].some(folder => overlaps(folder, base))) throw new Error(unsafe)
    await privateFolder(this.home, true)
    const lock = await exclusive(key)
    try {
      for (const path of [base, directory]) {
        if (!clear) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
        try { await privateFolder(path) } catch (error) {
          if (clear && (error as NodeJS.ErrnoException).code === 'ENOENT') return
          throw error
        }
      }
      await recover(directory)
      if (clear) { await rm(directory, { recursive: true, force: true }); return }
      const controller = new AbortController()
      const runtime = await this.options.runtime(controller.signal)
      if (!runtime) throw new Error('Install Git in this WSL distribution to use turn checkpoints.')
      const owner = new Owner(this.options, scope, directory, lock, runtime, controller)
      await owner.store.closeOpenTurns('The Linux session disconnected before the turn finished')
      this.active = owner
    } finally { if (!this.active) lock.close() }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.active?.cancel()
    await this.queue
    await this.active?.close(false)
  }
}
