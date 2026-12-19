import type { DaemonState, DaemonStatus } from './runtime-state.js'

// Only publishRunning can transition to running. Readers use that status as
// permission to read the child PID straight from the state file.
export type DaemonUpdate = Partial<DaemonState> & { status?: Exclude<DaemonStatus, 'running'> }

export class DaemonStateStore {
  private writes = Promise.resolve()

  constructor(
    private state: DaemonState,
    private readonly save: (snapshot: DaemonState) => Promise<void>,
  ) {}

  get current(): DaemonState { return this.state }

  private persist(snapshot: DaemonState): Promise<void> {
    const write = this.writes.then(() => this.save(snapshot))
    this.writes = write.catch(() => undefined)
    return write
  }

  update(patch: DaemonUpdate): Promise<void> {
    this.state = { ...this.state, ...patch }
    return this.persist(this.state)
  }

  async publishRunning(processId: number, isActive: () => boolean): Promise<boolean> {
    const starting = this.state
    const running: DaemonState = { ...starting, status: 'running', processId, error: null }
    await this.persist(running)
    // An exit can replace the state immediately. A stop can cancel the
    // session before its own state update makes it through the mutation queue.
    if (this.state !== starting || !isActive()) return false
    this.state = running
    return true
  }
}
