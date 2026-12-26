// Linux only. Watch the foreground conversation independently of meeting and Desktop-send support.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SessionActivityTracker } from './session-activity.js'
import { SessionBindingReader } from './session-binding.js'
import { visitSessionHistoryLines } from './session-history.js'
import { linuxLaunchPid } from './switch-history.js'
import { copilotFolder, worksInFolder } from './wsl-copilot-folder.js'
import type { WslCheckpointWatch } from './wsl-protocol.js'
import type { TurnCheckpoints, TurnTarget } from './turn-checkpoints.js'

const missed = 'The start snapshot was too late to tell which files changed'
const changed = 'The Linux conversation or its working folder changed'
interface Boundary { late: boolean }

export interface LinuxTurnTarget extends TurnTarget {
  log: WslCheckpointLog
  boundary: Boundary
}

/** An exited process can retain its PID and name until reaped. Linux may then deny access to
 * environ even to the same user. Only a confirmed exit may bypass the live ownership checks. */
export async function checkpointEnvironment(pid: number): Promise<string | null> {
  const proc = '/proc/' + pid
  const gone = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ESRCH'
  let denied: unknown
  try {
    const env = await readFile(proc + '/environ', 'utf8')
    if (env) return env
  } catch (error) {
    if (gone(error as NodeJS.ErrnoException)) return null
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    denied = error
  }
  // During exit Linux can release the environment just before it updates the process state.
  // Recheck once, but never assume a live process has exited because its environment is unreadable.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(25)
    const stat = await readFile(proc + '/stat', 'utf8').catch(error => {
      if (gone(error)) return null
      throw error
    })
    // Field 3 follows the final ')', even when the process name contains spaces or parentheses.
    if (stat === null || /^\) [ZX] /.test(stat.slice(stat.lastIndexOf(')')))) return null
  }
  if (denied) throw denied
  return ''
}

/** Start just past the saved history. A relaunch must never turn old prompts into new snapshots. */
export async function checkpointOffset(store: string, id: string): Promise<number> {
  try {
    const info = await lstat(join(store, id, 'events.jsonl'))
    if (info.isFile()) return info.size
    throw new Error(changed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

export class WslCheckpointLog {
  private readonly activity = new SessionActivityTracker()
  private readonly path: string
  private cursor: number
  private file?: string
  private owner?: SessionBindingReader
  private pid: number | undefined
  private unboundSize?: number
  private retryAt = 0
  private current: Boundary | null = null
  private latest: Boundary | null = null
  private started: boolean
  private ended = false
  private exited = false
  private invalid = false
  private timer?: NodeJS.Timeout
  private reading: Promise<void> = Promise.resolve()
  private finishing = false

  constructor(private readonly store: string, readonly watch: WslCheckpointWatch, offset: number,
    private readonly turns: TurnCheckpoints, private readonly report: () => void) {
    this.path = join(store, watch.sessionId, 'events.jsonl')
    this.cursor = offset
    this.started = watch.boundary === null && offset > 0
  }

  target(): LinuxTurnTarget | null {
    const { sessionId, folder } = this.watch
    return this.current && { sessionId, worktreeRoot: folder, projectPath: folder, log: this, boundary: this.current }
  }

  /** A disappearing process is normal at exit. A reused PID must never authorize the final read. */
  private async running(pid: number): Promise<boolean> {
    const env = await checkpointEnvironment(pid)
    if (env === null) { this.exited = true; return false }
    if (!env.split('\0').includes('COPILOT_DESKTOP_LAUNCH=' + this.watch.launch + ':' + pid)) throw new Error(changed)
    return true
  }

  private async owned(): Promise<boolean> {
    const { launch, sessionId } = this.watch
    const pid = this.pid ??= await linuxLaunchPid(launch).catch(() => undefined)
    if (!pid) return false
    if (!await this.running(pid)) return !!this.owner
    const owner = this.owner ?? new SessionBindingReader(this.store, pid)
    const binding = await owner.read(sessionId, sessionId)
    if (binding.kind === 'bound' && binding.sessionId === sessionId && binding.deliveryReady && !binding.retained) {
      this.owner = owner
      return true
    }
    if (!this.owner) return false
    // The CLI can drop its lock just before exit. Wait briefly for the PTY or process to confirm
    // that exit. Only an already bound, unchanged log gets a final drain without a live lock.
    if (['requested-session-not-owned', 'cli-owner-not-running', 'tab-process-not-running'].includes(owner.diagnostic.failure ?? '')) {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (this.finishing || !await this.running(pid)) return true
        await delay(100)
      }
    }
    throw new Error(changed)
  }

  /** Called both before Git and after it has read the files. A single poll may contain several complete turns. */
  async validate(boundary: Boundary, phase: 'before' | 'after'): Promise<string | null> {
    await this.refresh()
    if (this.invalid) return changed
    if (phase === 'before' && boundary.late) return missed
    if (this.latest !== boundary) return 'Another prompt started before the snapshot was captured'
    const { folder, sessionId } = this.watch
    const cwd = await copilotFolder(this.store, sessionId)
    if (!cwd || !await worksInFolder(folder, cwd) || await realpath(folder) !== folder) return changed
    return null
  }

  private consume = (line: string): void => {
    const event = JSON.parse(line)
    if (typeof event?.type !== 'string') throw new Error(changed)
    if (event.agentId || event.data?.parentToolCallId || this.ended) return
    const { launch, sessionId } = this.watch
    if (event.type === 'session.start' || event.type === 'session.resume') {
      if (this.started || (event.data?.sessionId && event.data.sessionId !== sessionId)) throw new Error(changed)
      this.started = true
    }
    if (!this.started) return
    if (event.type === 'user.message') {
      if (typeof event.data?.content !== 'string') throw new Error(changed)
      if (!this.current) {
        this.activity.reset()
        this.current = this.latest = { late: false }
        this.turns.promptStarted(launch, event.data.content)
      }
      return
    }
    if (event.type === 'session.shutdown') this.ended = true
    if (!this.current) return
    if (event.type === 'tool.execution_start' || event.type === 'tool.execution_complete') this.current.late = true
    if (this.ended || event.type === 'abort' || event.type === 'session.error') {
      this.turns.tabClosed(launch, 'The Linux turn was interrupted')
      this.current = null
    } else if (this.activity.consume(line) === 'idle') {
      this.current.late = true
      this.turns.idle(launch)
      this.current = null
    }
  }

  private async read(): Promise<void> {
    if (this.invalid || this.ended || (this.finishing && !this.owner)) return
    const info = await lstat(this.path).catch(error => {
      if (error.code === 'ENOENT' && !this.file && !this.cursor) return null
      throw error
    })
    if (!info) return
    const file = info.dev + ':' + info.ino
    if (!info.isFile() || (this.file && this.file !== file) || info.size < this.cursor) throw new Error(changed)
    this.file = file
    if (info.size === this.cursor) return
    // There may only be a session.start record for a long time. Do not scan /proc on every idle tick.
    if (!this.owner && this.unboundSize === info.size && !this.finishing && Date.now() < this.retryAt) return
    // A fresh CLI may not own a lock until its first prompt. Retry without advancing the cursor.
    if (!this.finishing && !await this.owned()) {
      this.unboundSize = info.size
      this.retryAt = Date.now() + 1000
      return
    }
    const snapshot = await visitSessionHistoryLines(this.path, this.consume,
      { offset: this.cursor, allowPartial: true, allowEmpty: true, livePage: true })
    this.cursor = snapshot.completeBytes
    if (snapshot.more && this.current) this.current.late = true
    if (this.exited) this.ended = true
  }

  private refresh(): Promise<void> {
    this.reading = this.reading.then(() => this.read()).catch(() => {
      this.invalid = true
      this.turns.tabClosed(this.watch.launch, changed)
      this.report()
    })
    return this.reading
  }

  start(): void {
    const poll = async () => {
      await this.refresh()
      if (!this.finishing && !this.invalid && !this.ended && !this.exited) this.timer = setTimeout(poll, 120).unref()
    }
    void poll()
  }

  async finish(drain: boolean): Promise<void> {
    this.finishing = true
    clearTimeout(this.timer)
    if (drain) await this.refresh()
    else { this.invalid = true; await this.reading }
    this.ended = true
    this.turns.tabClosed(this.watch.launch)
  }
}
