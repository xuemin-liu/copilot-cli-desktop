import type { WslLocation } from './wsl-location.js'
import { terminalDistribution, wslEnvironment, wslLaunch } from './wsl-process.js'
import { WslBashPrompt, verifyWslShells, wslPromptEnvironment } from './wsl-terminal-update.js'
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
  pid?: number; exitCode?: number; error?: string; splitId?: string; distro?: string; splitDistro?: string
}
export interface TerminalViewHandoff { id: string; generation: string; cursor: number; content: string }
interface Runtime {
  releaseTools?: () => void
  profileId: string; state: TerminalSnapshot; pty?: PtyLike; closed: boolean; abort: AbortController
  kind: TerminalKind; inputRevision: number; hostFolder: string | null
  prompt?: BashPrompt | WslBashPrompt; identity?: ShellIdentity; exited?: Promise<void>
  pendingSize?: [number, number]
}
const MAX_OUTPUT = 512 * 1024

/** A Windows shell in a Linux workspace gets host tools, but no Desktop helper or instruction directory. */
export function windowsShellEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:COPILOT_DESKTOP_|COPILOT_CUSTOM_INSTRUCTIONS_DIRS$|WSLENV$)/i.test(key)))
}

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
    wslToolSelection?(target: WslLocation): import('./wsl-tool-settings.js').WslToolSelection | undefined
    managed(profileId: string, id: string, config: TerminalConfig, signal: AbortSignal): Promise<PtyLike>
    started(profileId: string, id: string): void
    output(profileId: string, id: string, data: string): void
    streamed?(profileId: string, state: TerminalSnapshot): void
    closed(profileId: string, id: string, unexpected: boolean): void
  }, private readonly wsl = { resolve: terminalDistribution, verify: verifyWslShells }) {}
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
  distro(profileId: string, id: string): string | undefined {
    const runtime = this.runtimes.get(id)
    return runtime?.profileId === profileId ? runtime.state.distro : undefined
  }

  /** Consent covers these exact PTYs, including detached and split terminals. */
  updateTargets(describe?: (profileId: string, id: string) => string, pending: readonly string[] = []) {
    const identities: ShellIdentity[] = []
    const wsl = new Map<WslBashPrompt, string>()
    const blockers = [...pending]
    const blocked = (reasons: string[]) => new Error([terminalUpdateBlocked, ...reasons].join('\n'))
    const targets = this.active().map(({ profileId, state, kind, inputRevision, prompt, identity, exited }) => {
      const label = describe?.(profileId, state.id) ?? state.id
      const block = (reason: string) => { blockers.push(`${label} — ${reason}`) }
      if (state.status !== 'running' || !exited || !state.pid) return block('Connection or process could not be verified')
      const target = { profileId, id: state.id, generation: state.generation, pid: state.pid, exited, label }
      if (kind === 'ssh') return block('Close the SSH connection manually')
      if (kind === 'wsl') {
        if (!(prompt instanceof WslBashPrompt) || !prompt.idle) return block('Could not verify an empty WSL Bash prompt')
        wsl.set(prompt, label)
        return { ...target, mode: 'wsl' as const, revision: prompt.revision }
      }
      // Windows local tabs always launch PowerShell. Consent is to stop the
      // shell, even during output, but never after new input from any source.
      if (process.platform === 'win32') return { ...target, mode: 'powershell' as const, revision: inputRevision }
      if (!prompt?.idle || !identity || identity.pid !== state.pid) return block('Could not verify an empty Bash prompt')
      identities.push(identity)
      return { ...target, mode: 'bash' as const, revision: prompt.revision, identity }
    }).filter(target => target !== undefined)
    if (blockers.length) throw blocked(blockers)
    const mode = wsl.size ? (wsl.size === targets.length ? 'wsl' : 'mixed')
      : process.platform === 'win32' ? 'powershell' : 'bash'
    const check = (): void => {
      const live = this.active()
      if (live.length !== targets.length || live.some(({ state, inputRevision, prompt, identity }, index) => {
        const target = targets[index]!
        if (state.status !== 'running' || state.id !== target.id || state.generation !== target.generation || state.pid !== target.pid) return true
        if (target.mode === 'powershell') return inputRevision !== target.revision
        return (target.mode === 'bash' && identity !== target.identity) || !prompt?.idle || prompt.revision !== target.revision
      })) throw new Error('Terminal activity changed. Review your terminals and try the update again.')
    }
    const verify = async (): Promise<void> => {
      if (identities.length) await verifyShells(identities)
      if (!wsl.size) return
      const failed = await this.wsl.verify([...wsl.keys()])
      if (failed.size) throw blocked([...failed].map(([prompt, reason]) => `${wsl.get(prompt)} — ${reason}`))
    }
    return { mode, targets, check, verify } as const
  }

  async start(profileId: string, id: string, kind: TerminalKind, config: TerminalConfig, cwd: string | null, env: NodeJS.ProcessEnv, target?: WslLocation, windowsShell = false): Promise<TerminalSnapshot> {
    if (this.runtimes.has(id)) return this.read(profileId, id)
    if (this.runtimes.size >= 32) throw new Error('Close a terminal tab before opening more (32 maximum)')
    if (target && kind === 'local') {
      if (!windowsShell || process.platform !== 'win32') throw new Error('Open a Linux shell in this WSL workspace.')
      cwd = homedir()
      env = windowsShellEnvironment()
    }
    const selection = target && kind === 'wsl' ? this.hooks?.wslToolSelection?.(target) : undefined
    const launch = target && kind === 'wsl'
      ? wslLaunch(target, 'shell', [], { directories: selection?.directories })
      : terminalLaunch(kind, config, cwd ?? homedir())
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
      if (selection) runtime.releaseTools = selection.hold()
      const closing = this.closing.get(id)
      if (closing) {
        await closing
        if (runtime.closed) throw new Error('Terminal closed during startup')
      }
      if (kind === 'wsl') {
        // An unresolvable registration doesn't prevent an ordinary standalone
        // launch. It does prevent us from probing or closing it for an update.
        const distro = target ?? await this.wsl.resolve(config.distro).catch(() => undefined)
        if (runtime.closed) throw new Error('Terminal closed during startup')
        if (distro) {
          runtime.state.distro = distro.name
          if (!target && !config.distro) launch.args.unshift('--distribution', distro.name)
          const prompt = new WslBashPrompt(distro)
          const environment = wslPromptEnvironment(env, prompt)
          if (environment) { runtime.prompt = prompt; env = environment }
        }
      } else if (kind === 'local') {
        const prompt = BashPrompt.forLaunch(launch.file, env)
        if (prompt) { runtime.prompt = prompt; env = { ...env, PROMPT_COMMAND: prompt.command } }
      }
      const prompt = runtime.prompt
      const pty = kind === 'ssh' && config.transport === 'managed'
        ? await this.hooks!.managed(profileId, id, config, runtime.abort.signal)
        : await spawnMyTerminal(this.spawn, launch.file, launch.args, { cwd: launch.cwd, env, cols: 80, rows: 24, signal: runtime.abort.signal })
      if (runtime.closed) { pty.kill('SIGKILL'); pty.dispose?.(); throw new Error('Terminal closed during startup') }
      runtime.pty = pty; runtime.state.status = 'running'
      if (runtime.pendingSize) pty.resize(...runtime.pendingSize)
      if (pty.pid !== undefined) runtime.state.pid = pty.pid
      if (prompt instanceof BashPrompt) void shellIdentity(pty.pid).then(identity => { if (identity) runtime.identity = identity })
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
        runtime.releaseTools?.()
        confirmExit()
        if (runtime.closed) return
        runtime.state.status = 'exited'
        runtime.state.exitCode = event.exitCode
        this.hooks?.closed(profileId, id, true)
        pty.dispose?.()
      })
    } catch (error) {
      runtime.releaseTools?.()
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
    // ConPTY requests xterm focus reports. Opening Settings sends a blur,
    // not an edit. Any other data, even a report plus one byte, vetoes consent.
    if (process.platform !== 'win32' || (text !== '\x1b[I' && text !== '\x1b[O')) {
      runtime.inputRevision++
      runtime.prompt?.input(text)
    }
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
    runtime.releaseTools?.()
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
