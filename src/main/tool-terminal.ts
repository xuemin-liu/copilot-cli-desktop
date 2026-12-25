import type { WslLocation } from './wsl-location.js'
import { wslEnvironment, wslLaunch } from './wsl-process.js'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { BashPrompt, shellIdentity, terminalUpdateBlocked, verifyShells, type ShellIdentity } from './terminal-update.js'
import { spawnNodePty } from './node-pty-backend.js'
import { spawnMyTerminal } from './myterminal-backend.js'
import type { PtyLike, SpawnPtyFn } from './pty-backend.js'
import type { TerminalConfig, TerminalKind } from './tool-tabs.js'

export interface TerminalSnapshot {
  id: string; generation: string; status: 'starting' | 'running' | 'exited' | 'error'; output: string; cursor: number; start: number
  pid?: number; exitCode?: number; error?: string; splitId?: string
}
export interface TerminalViewHandoff { id: string; generation: string; cursor: number; content: string }
interface Runtime {
  profileId: string; state: TerminalSnapshot; pty?: PtyLike; closed: boolean; abort: AbortController
  kind: TerminalKind; inputRevision: number; hostFolder: string | null
  prompt?: BashPrompt; identity?: ShellIdentity; exited?: Promise<void>
  pendingSize?: [number, number]
}
const MAX_OUTPUT = 512 * 1024

export function terminalLaunch(kind: TerminalKind, config: TerminalConfig = {}, cwd = homedir(), platform = process.platform): { file: string; args: string[]; cwd: string; config: TerminalConfig } {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid terminal settings')
  const field = (value: unknown, name: string, pattern: RegExp): string | undefined => {
    if (value === undefined || value === '') return undefined
    if (typeof value !== 'string' || value.length > 4096 || !pattern.test(value)) throw new Error(`Invalid ${name}`)
    return value
  }
  if (kind === 'local') return { file: platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : process.env.SHELL || '/bin/bash', args: platform === 'win32' ? ['-NoLogo'] : [], cwd, config: {} }
  if (kind === 'wsl') {
    if (platform !== 'win32') throw new Error('WSL terminals are available on Windows')
    const distro = field(config.distro, 'WSL distribution', /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
    return { file: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'), args: [...(distro ? ['--distribution', distro] : []), '--cd', cwd], cwd, config: distro ? { distro } : {} }
  }
  if (kind !== 'ssh') throw new Error('Unknown terminal type')
  if (config.transport === 'managed') {
    const connectionId = field(config.connectionId, 'SSH connection ID', /^[a-zA-Z0-9_-]+$/)
    if (!connectionId) throw new Error('Choose a saved SSH connection')
    const host = field(config.host, 'SSH host', /^[^\x00-\x1f\x7f]+$/)
    const username = field(config.username, 'SSH user', /^[^\x00-\x1f\x7f]+$/)
    const name = field(config.name, 'connection name', /^[^\x00-\x1f\x7f]+$/)
    const port = config.port
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid SSH port')
    return { file: '', args: [], cwd, config: { transport: 'managed', connectionId, ...(config.temporary === true ? { temporary: true } : {}),
      ...(host ? { host } : {}), ...(username ? { username } : {}), ...(name ? { name } : {}), ...(port ? { port } : {}) } }
  }
  const host = field(config.host, 'SSH host', /^[a-zA-Z0-9][a-zA-Z0-9._:\[\]-]*$/)
  if (!host) throw new Error('Enter an SSH host or SSH config alias')
  const username = field(config.username, 'SSH user', /^[a-zA-Z0-9_][a-zA-Z0-9_.@\\-]*$/)
  const identityFile = field(config.identityFile, 'identity file', /^[^\x00-\x1f\x7f]+$/)
  const port = config.port
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid SSH port')
  return { file: platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh',
    args: [...(username ? ['-l', username] : []), ...(port ? ['-p', String(port)] : []), ...(identityFile ? ['-i', identityFile] : []), '--', host], cwd,
    config: { host, ...(username ? { username } : {}), ...(port ? { port } : {}), ...(identityFile ? { identityFile } : {}) } }
}

/** PTYs belong to tool IDs, never to the selected tab. Output is bounded and addressed by an absolute cursor. */
export class ToolTerminals {
  private readonly runtimes = new Map<string, Runtime>()
  private readonly closing = new Map<string, Promise<void>>()
  constructor(private readonly spawn: SpawnPtyFn = spawnNodePty, private readonly hooks?: {
    managed(profileId: string, id: string, config: TerminalConfig, signal: AbortSignal): Promise<PtyLike>
    started(profileId: string, id: string): void
    output(profileId: string, id: string, data: string): void
    streamed?(profileId: string, state: TerminalSnapshot): void
    closed(profileId: string, id: string, unexpected: boolean): void
  }) {}
  private active() {
    return [...this.runtimes.values()].filter(({ state, pty }) => state.status === 'starting' || state.status === 'running' || (state.status === 'error' && pty))
  }
  /** Includes default workspace launches and split panes, even when the tab has no explicit cwd. */
  activeHostFolders(): string[] {
    return this.active().flatMap(runtime => runtime.hostFolder ? [runtime.hostFolder] : [])
  }
  hasActive(): boolean {
    return this.active().length > 0
  }

  /** Consent covers these exact PTYs, including detached and split terminals. */
  updateTargets() {
    const mode = process.platform === 'win32' ? 'powershell' : 'bash'
    const identities: ShellIdentity[] = []
    const targets = this.active().map(({ profileId, state, kind, inputRevision, prompt, identity, exited }) => {
      if (kind !== 'local' || state.status !== 'running' || !exited || !state.pid) throw new Error(terminalUpdateBlocked)
      const target = { profileId, id: state.id, generation: state.generation, pid: state.pid, exited }
      // Windows local tabs always launch PowerShell. Consent is to stop the
      // shell, even during output, but never after new input from any source.
      if (mode === 'powershell') return { ...target, revision: inputRevision }
      if (!prompt?.idle || !identity || identity.pid !== state.pid) throw new Error(terminalUpdateBlocked)
      identities.push(identity)
      return { ...target, revision: prompt.revision, identity }
    })
    const check = (): void => {
      const live = this.active()
      if (live.length !== targets.length || live.some(({ state, inputRevision, prompt, identity }, index) => {
        const target = targets[index]!
        if (state.status !== 'running' || state.id !== target.id || state.generation !== target.generation || state.pid !== target.pid) return true
        if (!('identity' in target)) return inputRevision !== target.revision
        return identity !== target.identity || !prompt?.idle || prompt.revision !== target.revision
      })) throw new Error('Terminal activity changed. Review your terminals and try the update again.')
    }
    return { mode, targets, check, verify: () => verifyShells(identities) } as const
  }

  async start(profileId: string, id: string, kind: TerminalKind, config: TerminalConfig, cwd: string | null, env: NodeJS.ProcessEnv, target?: WslLocation): Promise<TerminalSnapshot> {
    if (this.runtimes.has(id)) return this.read(profileId, id)
    if (this.runtimes.size >= 32) throw new Error('Close a terminal tab before opening more (32 maximum)')
    if (target && kind === 'local') throw new Error('Open a Linux shell in this WSL workspace.')
    const launch = target && kind === 'wsl' ? wslLaunch(target, 'shell') : terminalLaunch(kind, config, cwd ?? homedir())
    if ('env' in launch) env = launch.env
    // Native OpenSSH still runs on Windows in a WSL project. Supply system and profile paths
    // without inheriting credentials or Desktop's terminal helper from the host.
    else if (target && kind === 'ssh') env = wslEnvironment()
    // A standalone wsl.exe or OpenSSH PTY starts in the host workspace too. Guest workspaces
    // use system launch paths and managed SSH connections have no local PTY.
    const hostFolder = target || (kind === 'ssh' && config.transport === 'managed') ? null : launch.cwd
    const runtime: Runtime = { profileId, kind, hostFolder, inputRevision: 0, state: { id, generation: randomUUID(), status: 'starting', output: '', cursor: 0, start: 0 }, closed: false, abort: new AbortController() }
    this.runtimes.set(id, runtime)
    try {
      const closing = this.closing.get(id)
      if (closing) {
        await closing
        if (runtime.closed) throw new Error('Terminal closed during startup')
      }
      const prompt = kind === 'local' && BashPrompt.forLaunch(launch.file, env)
      if (prompt) {
        runtime.prompt = prompt
        env = { ...env, PROMPT_COMMAND: prompt.command }
      }
      const pty = kind === 'ssh' && config.transport === 'managed'
        ? await this.hooks!.managed(profileId, id, config, runtime.abort.signal)
        : await spawnMyTerminal(this.spawn, launch.file, launch.args, { cwd: launch.cwd, env, cols: 80, rows: 24, signal: runtime.abort.signal })
      if (runtime.closed) { pty.kill('SIGKILL'); pty.dispose?.(); throw new Error('Terminal closed during startup') }
      runtime.pty = pty; runtime.state.status = 'running'
      if (runtime.pendingSize) pty.resize(...runtime.pendingSize)
      if (pty.pid !== undefined) runtime.state.pid = pty.pid
      if (prompt) void shellIdentity(pty.pid).then(identity => { if (identity) runtime.identity = identity })
      let confirmExit!: () => void
      runtime.exited = new Promise<void>(resolve => { confirmExit = resolve })
      this.hooks?.started(profileId, id)
      pty.onData(data => {
        if (runtime.closed) return
        if (prompt) data = prompt.output(data)
        if (!data) return
        this.hooks?.output(profileId, id, data)
        runtime.state.output = (runtime.state.output + data).slice(-MAX_OUTPUT)
        runtime.state.cursor += data.length
        runtime.state.start = runtime.state.cursor - runtime.state.output.length
        this.hooks?.streamed?.(profileId, { ...runtime.state, output: data, start: runtime.state.cursor - data.length })
      })
      pty.onExit(event => {
        confirmExit()
        if (runtime.closed) return
        runtime.state.status = 'exited'
        runtime.state.exitCode = event.exitCode
        this.hooks?.closed(profileId, id, true)
        pty.dispose?.()
      })
    } catch (error) {
      if (runtime.closed) throw error
      runtime.state.status = 'error'; runtime.state.error = error instanceof Error ? error.message : String(error)
      this.hooks?.closed(profileId, id, true)
    }
    return this.read(profileId, id)
  }
  private get(profileId: string, id: string): Runtime {
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.profileId !== profileId || runtime.closed) throw new Error('Terminal is not connected in this project')
    return runtime
  }
  read(profileId: string, id: string, cursor = 0): TerminalSnapshot {
    const { state } = this.get(profileId, id)
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > state.cursor) throw new Error('Invalid output cursor')
    const start = Math.max(cursor, state.start)
    return { ...state, start, output: state.output.slice(start - state.start) }
  }
  write(profileId: string, id: string, text: string): void {
    const runtime = this.get(profileId, id)
    if (typeof text !== 'string' || text.length > 65536) throw new Error('Input must be at most 64 KiB')
    if (runtime.state.status !== 'running' || !runtime.pty) throw new Error('Terminal is not running')
    runtime.inputRevision++
    runtime.prompt?.input(text)
    runtime.pty.write(text)
  }
  resize(profileId: string, id: string, cols: number, rows: number, layoutResize = false): void {
    if (![cols, rows].every(n => Number.isInteger(n) && n >= 2 && n <= 500)) throw new Error('Invalid terminal dimensions')
    // A saved tab can outlive its PTY while reconnecting.
    if (layoutResize && !this.runtimes.has(id)) return
    // A shell can change its own console grid between two identical refits.
    const runtime = this.get(profileId, id)
    runtime.prompt?.resize()
    if (runtime.pty) runtime.pty.resize(cols, rows)
    else runtime.pendingSize = [cols, rows]
  }
  close(profileId: string, id: string): void {
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.profileId !== profileId) return
    runtime.closed = true; runtime.abort.abort(); this.runtimes.delete(id)
    const closed = runtime.pty?.closed
    if (closed) {
      this.closing.set(id, closed)
      void closed.then(() => { if (this.closing.get(id) === closed) this.closing.delete(id) })
    }
    this.hooks?.closed(profileId, id, false)
    // Close means terminate; Ctrl+C is the separate interrupt action. A shell trapping HUP/TERM must not survive its tab.
    try { runtime.pty?.kill('SIGKILL') } finally { runtime.pty?.dispose?.() }
  }
  closeProject(profileId: string): void { for (const [id, runtime] of this.runtimes) if (runtime.profileId === profileId) this.close(profileId, id) }
  dispose(): void { for (const [id, runtime] of this.runtimes) this.close(runtime.profileId, id) }
}
