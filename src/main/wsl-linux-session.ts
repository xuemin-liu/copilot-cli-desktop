// Runs only under Linux Node inside the chosen distribution. No Windows launch settings or environment.
import { assertAntigravityForkVersion, checkAntigravityForkStore, forkAntigravitySession } from './antigravity-fork.js'
import { randomUUID } from 'node:crypto'
import { open, realpath, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultExecFile, resolveCopilotBinary } from './resolve-copilot.js'
import { discoverCopilotCapabilities } from './copilot-command.js'
import { agentCliHelp, claudeProjectTrusted, antigravityConversationInFolder, antigravityDataRoot, AntigravitySessionDiscovery,
  buildAgentCliArgs, claudeSessionCwd, codexSessionCwd, codexSessionsRoot, CodexSessionDiscovery, resolveAgentCli,
  storedOtherCliConfig } from './agent-cli.js'
import { antigravitySingleConversationArgs, buildOtherCliLaunchArgs, conversationProcessArgs, helpListsFlag, incompatibleOtherCliFields, withoutUnusableSelection } from './agent-cli-settings.js'
import { findPosixExecutable } from './posix-executables.js'
import { buildPermissionArgs, permissionCompatibilityWarning } from './permission-presets.js'
import { checkedSessionLaunchArgs } from './session-launch.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli, type SessionCliChoice } from './session-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import type { OtherCliConfig } from './agent-cli-settings.js'
import { copilotFolder, copilotStartedIn } from './wsl-copilot-folder.js'
import { isForkSessionId } from './copilot-rpc.js'
import { isRemoteSessionId } from './session-id.js'
import { readTransfer } from './session-transfer.js'
import { formatLocalSummary, historyModelMessages, readAntigravitySummary, readCodexSummary, readModelContext, readTitleContext } from './session-summary-history.js'
import { automaticSessionTitle, localSessionTitle } from './session-title.js'
import { checkSourceOwner, linuxLaunchPid } from './switch-history.js'
import { isWorkflowCliVersion } from './workflow-capabilities.js'
import { resolveProjectWorktree } from './git-discovery.js'
import { ownsDiscoveredCloseSummary } from './session-close-summary-owner.js'
import { validSnapshot, type DiscoveryStart, type LinuxCommand, type WslRequest, type WslSession } from './wsl-protocol.js'
import { wslToolVersion } from './wsl-tools.js'
import { generateLinuxHistoryResult } from './session-close-summary.js'
import { validHistoryModel, type HistoryModelReply } from './wsl-history-model.js'
import { validLinuxRoot, wslKeyRoot } from './wsl-location.js'

async function isElf(path: string): Promise<boolean> {
  const file = await open(path)
  try { return (await file.read(Buffer.alloc(4), 0, 4, 0)).buffer.toString('latin1') === '\x7fELF' } finally { await file.close() }
}

/** The bootstrap supplies only Linux bin directories. Also refuse symlinks back to Windows interop shims. */
export async function nativeProgram(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const candidate = await findPosixExecutable(name, env)
  if (!candidate) return null
  const path = await realpath(candidate)
  if (/^\/mnt\/[a-z]\//i.test(path) || /\.(bat|cmd)$/i.test(path) || (await statfs(path)).type === 0x01021997) return null
  // The npm package of Claude Code calls its Linux program claude.exe too.
  if (/\.exe$/i.test(path) && !await isElf(path)) return null
  return candidate
}

export function resolveCli(cli: SessionCli, env = process.env, execFile = defaultExecFile) {
  return cli === 'copilot' ? resolveCopilotBinary(env, execFile, 'linux', undefined, undefined, nativeProgram)
    : resolveAgentCli(cli, { env, execFile, findExecutable: nativeProgram })
}

interface Unattended { cwd: string; config: OtherCliConfig }

/** What would keep this CLI from starting by itself with a prompt here. `linuxSession` checks it again at the launch. */
async function unattendedProblem(cli: SessionCli, resolution: Awaited<ReturnType<typeof resolveCli>>, { cwd, config }: Unattended): Promise<string | null> {
  const label = sessionCliLabel(cli)
  if (cli === 'copilot') {
    const caps = 'cli' in resolution ? null : await discoverCopilotCapabilities(resolution)
    return caps && !caps.probeFailed && caps.supportedOptions.includes('--interactive') ? null : 'Update Linux Copilot CLI to support interactive prompts.'
  }
  if (!('cli' in resolution)) return 'Check Linux ' + label + '.'
  if (cli === 'claude' && !await claudeProjectTrusted([cwd])) return 'Open Claude Code and review Linux folder trust first.'
  const wanted = config[cli] ?? {}
  if (cli === 'claude' && !Object.keys(wanted).length) return null
  const help = await agentCliHelp(resolution)
  if (cli === 'antigravity' && !helpListsFlag(help ?? '', '--prompt-interactive')) return 'Update Antigravity in Linux to support interactive prompts.'
  return incompatibleOtherCliFields(cli, wanted, help).length ? 'Check the Linux ' + label + ' settings.' : null
}

export function linuxClis(unattended?: Unattended): Promise<SessionCliChoice[]> {
  return Promise.all(SESSION_CLIS.map(async cli => {
    const label = sessionCliLabel(cli)
    const found = await resolveCli(cli).catch(() => null)
    // A usable CLI can print a nonstandard banner. Keep it selectable without forwarding the banner.
    const version = found?.version ? wslToolVersion(found.version) ?? 'unknown' : null
    if (!found || !version) return { cli, label, version, error: 'Check Linux ' + label + ' in Add workspace → WSL → Linux tools for this distribution.' }
    const error = unattended ? await unattendedProblem(cli, found, unattended).catch(() => 'Check Linux ' + label + '.') : null
    return { cli, label, version, error }
  }))
}

/**
 * Null: Copilot stored nothing under this ID. `moved`: the conversation began in this folder and /cwd took it elsewhere, or
 * where it is now cannot be read, so the resume has to bring it back.
 */
async function storedCopilot(id: string, cwd: string): Promise<'here' | 'moved' | null> {
  const root = copilotSessionRoot(process.env)
  try { await stat(join(root, id, 'events.jsonl')) } catch (error) {
    // An unnamed tab may have been closed before its first prompt. Preserve its original ID.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (await copilotFolder(root, id) === cwd) return 'here'
  if (await copilotStartedIn(root, id, cwd)) return 'moved'
  throw new Error('The saved Linux Copilot session no longer belongs to this workspace.')
}

/** A title may be requested only for this live launch. No Linux conversation text leaves the worker. */
export async function linuxSessionTitle(cwd: string, { cli, id, launchId }: import('./wsl-protocol.js').LinuxSwitchSource,
  automaticProject?: string): Promise<string | null> {
  if (!SESSION_CLIS.includes(cli) || !isForkSessionId(id) || !launchId) throw new Error('Invalid Linux title request.')
  const pid = await linuxLaunchPid(launchId)
  const source = { cli, id, pid }
  const program = { cwd, env: process.env }
  const verify = async () => {
    if (automaticProject !== undefined && automaticProject !== cwd && (await resolveProjectWorktree(automaticProject, cwd))?.root !== cwd) {
      throw new Error('The Linux worktree changed.')
    }
    await checkSourceOwner(source, program)
  }
  await verify()
  const context = await readTitleContext(cli, id, process.env, AbortSignal.timeout(25_000), true)
  const title = automaticProject !== undefined ? automaticSessionTitle(context?.local ?? {}) : localSessionTitle(context?.local.request ?? '')
  if (await linuxLaunchPid(launchId) !== pid) throw new Error('Linux session changed.')
  await verify()
  return title
}

/**
 * The offline close summary of this live launch: its first request and latest reply, read from the Linux store.
 * No CLI is started and no model is asked. Only the short text leaves the worker.
 */
export async function linuxSessionSummary(cwd: string, { cli, id, launchId }: import('./wsl-protocol.js').LinuxSwitchSource,
  project: string): Promise<string | null> {
  if (!SESSION_CLIS.includes(cli) || !isForkSessionId(id) || !launchId || typeof project !== 'string') throw new Error('Invalid Linux summary request.')
  const pid = await linuxLaunchPid(launchId)
  const source = { cli, id, pid }
  const verify = async () => {
    if (project !== cwd && (await resolveProjectWorktree(project, cwd))?.root !== cwd) throw new Error('The Linux worktree changed.')
    await checkSourceOwner(source, { cwd, env: process.env })
  }
  await verify()
  const signal = AbortSignal.timeout(25_000)
  const local = cli === 'codex' ? await readCodexSummary(id, process.env, signal)
    : cli === 'antigravity' ? await readAntigravitySummary(id, process.env, signal, false, true)
      : (await readModelContext(cli, id, process.env))?.local
  if (await linuxLaunchPid(launchId) !== pid) throw new Error('Linux session changed.')
  await verify()
  return (local && formatLocalSummary(local)?.text) ?? null
}

/** Separate from both offline reads. Neither a failed provider nor its cancellation can discard the local result. */
export async function linuxSessionModel(cwd: string, guid: string, request: Extract<WslRequest, { op: 'session-model' }>,
  cancelled: AbortSignal, verifyWorker: () => Promise<void>, authorize: (signal: AbortSignal) => Promise<boolean>): Promise<HistoryModelReply> {
  const { selection, action, project, timeoutMs, source: { cli, id, launchId } } = request
  if (!validHistoryModel(selection) || (action !== 'title' && action !== 'summary') || !selection[action]
    || !validLinuxRoot(project) || wslKeyRoot({ guid }, selection.location) !== project
    || !SESSION_CLIS.includes(cli) || !isForkSessionId(id) || !launchId
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000) return { reason: 'unavailable' }
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([cancelled, deadline])
  try {
    signal.throwIfAborted()
    const pid = await linuxLaunchPid(launchId)
    const verify = async () => {
      signal.throwIfAborted()
      await verifyWorker()
      if (project !== cwd && (await resolveProjectWorktree(project, cwd))?.root !== cwd) throw new Error('Worktree changed.')
      const folder = cli === 'copilot' ? await copilotFolder(copilotSessionRoot(process.env), id)
        : cli === 'claude' ? await claudeSessionCwd(id, process.env, true)
          : cli === 'codex' ? await codexSessionCwd(id, process.env, true)
            : await antigravityConversationInFolder(id, cwd, process.env, true) ? cwd : null
      if (folder !== cwd || await linuxLaunchPid(launchId) !== pid) throw new Error('Session changed.')
      await checkSourceOwner({ cli, id, pid }, { cwd, env: process.env })
      signal.throwIfAborted()
    }
    await verify()
    const messages = await historyModelMessages(cli, id, process.env, action, signal)
    if (!messages.length) return { reason: 'unavailable' }
    // Only a direct Linux binary. The normal resolver can fall back to a gh wrapper.
    const command = await nativeProgram('copilot', process.env)
    if (!command || (selection.auth === 'gh-cli' && !await nativeProgram('gh', process.env))) return { reason: 'unavailable' }
    const reply = await generateLinuxHistoryResult(command, selection, action, messages, signal, async () => {
      // Consent can change during sign-in. Ask the host again just before sending, then recheck the native owner.
      if (!await authorize(signal)) throw new Error('History settings changed.')
      await verify()
    })
    await verify()
    return reply
  } catch {
    return { reason: deadline.aborted ? 'timeout' : 'changed' }
  }
}

/** A remote connection has no local session, permissions, worktree or helper provisioning. */
export async function linuxRemoteSession(id: string): Promise<LinuxCommand> {
  if (!isRemoteSessionId(id)) throw new Error('Enter a valid remote session or task ID.')
  const resolution = await resolveCli('copilot')
  if ('cli' in resolution || !resolution.version) throw new Error('Install Linux Copilot CLI in this distribution.')
  if (!(await discoverCopilotCapabilities(resolution)).remoteSessions) {
    throw new Error('Update Linux Copilot CLI to a version supporting --connect and --remote.')
  }
  return { program: resolution.command, args: [...resolution.prefixArgs, '--mouse=on', '--connect=' + id],
    version: resolution.version, sessionId: null, warning: null }
}

/** Export can read a saved conversation even if its CLI is no longer installed. */
export async function linuxSessionExport(cwd: string, { cli, id, launchId }: import('./wsl-protocol.js').LinuxSwitchSource) {
  if (!SESSION_CLIS.includes(cli) || !isForkSessionId(id)) throw new Error('Invalid Linux conversation.')
  const pid = launchId === null ? null : await linuxLaunchPid(launchId)
  const verify = async () => {
    if (launchId !== null && await linuxLaunchPid(launchId) !== pid) throw new Error('Linux session changed.')
    await checkSourceOwner({ cli, id, pid }, { cwd, env: process.env })
    if (cli === 'copilot' && !await copilotStartedIn(copilotSessionRoot(process.env), id, cwd)) return false
    return true
  }
  if (!await verify()) return null
  const data = await readTransfer(cli, id, cwd, process.env).catch(() => null)
  return data && await verify() ? data : null
}

export async function linuxSession(cwd: string, session: WslSession): Promise<LinuxCommand> {
  const { cli, id, config } = session
  if (session.side) throw new Error('A side chat needs its own restricted launch.')
  if (!SESSION_CLIS.includes(cli) || (id !== null && !isForkSessionId(id))) throw new Error('Invalid Linux session.')
  const strict = session.requireStored === true
  if (strict && !id) throw new Error('No saved Linux conversation ID.')
  const resolution = await resolveCli(cli)
  const { command: program, prefixArgs, version } = resolution
  if (!version) throw new Error('Install Linux ' + sessionCliLabel(cli) + ' in this distribution and try again.')
  if (cli === 'copilot') {
    if ('cli' in resolution) throw new Error('Invalid Copilot resolution.')
    if (session.launch.worktree) throw new Error('Worktrees are unavailable for WSL sessions.')
    if (session.resumeMode === 'continue' || session.resumeMode === 'picker') {
      throw new Error('Open a saved WSL tab or start a new session. The Copilot picker can change workspaces.')
    }
    const caps = await discoverCopilotCapabilities(resolution)
    if (!caps.sessionIdentity) throw new Error('Update Linux Copilot CLI to a version supporting --session-id and --name.')
    if (session.automatic && (caps.probeFailed || !caps.supportedOptions.includes('--interactive')))
      throw new Error('Linux Copilot must support an interactive starting prompt.')
    if (session.automatic === 'investigation' && (session.preset !== 'read-only' || !isWorkflowCliVersion(version) || !caps.toolAllowlist))
      throw new Error('Install the verified Linux Copilot CLI with an explicit tool allowlist.')
    const sessionId = id ?? randomUUID()
    const stored = id === null ? null : await storedCopilot(id, cwd)
    if (strict && (!stored || !await copilotStartedIn(copilotSessionRoot(process.env), sessionId, cwd))) {
      throw new Error('Could not verify the saved Linux Copilot conversation in this folder.')
    }
    if (stored === 'moved' && !caps.changeDirectory) {
      throw new Error('This conversation left the workspace folder with /cwd. Update Linux Copilot CLI to a version supporting -C, then restart the tab to bring it back.')
    }
    const resume = stored !== null
    const args = [...prefixArgs, '--mouse=on', resume ? '--resume=' + sessionId : '--session-id=' + sessionId]
    if (resume && caps.changeDirectory) args.push('-C', cwd)
    // Linux folder names can contain double quotes. Copilot refuses those in --name, even on
    // a restart that uses the folder as its tab title. The Desktop label can keep the original.
    if (!resume && session.title && !/["\x00-\x1f\x7f]/.test(session.title)) args.push('--name=' + session.title)
    args.push(...checkedSessionLaunchArgs(session.launch, null, !resume || !!session.imported, caps), ...buildPermissionArgs(session.preset, cwd, caps))
    return {
      program,
      args,
      version,
      sessionId,
      warning: permissionCompatibilityWarning(session.preset, caps),
      additionalMcpConfig: caps.additionalMcpConfig === true,
      probeFailed: caps.probeFailed === true,
    }
  }

  const sessionId = id ?? (cli === 'claude' ? randomUUID() : null)
  let stored = false
  if (id !== null) {
    const recorded = cli === 'claude' ? await claudeSessionCwd(id, process.env, strict)
      : cli === 'codex' ? await codexSessionCwd(id, process.env, strict)
      : await antigravityConversationInFolder(id, cwd, process.env, strict) ? cwd : null
    stored = recorded === cwd
    if (!stored && !(!strict && cli === 'claude' && recorded === undefined)) throw new Error('Could not verify the saved Linux conversation in this folder.')
  }
  // The saved model and effort are only for a new conversation: a stored one keeps what it last used.
  if (session.automatic && cli === 'claude') {
    let project = cwd
    if (session.automatic === 'review') {
      const root = session.reviewRoot
      const linked = root && await resolveProjectWorktree(root, cwd)
      if (!root || !linked || linked.root !== cwd)
        throw new Error('The Claude review worktree no longer belongs to the original Linux project.')
      // The workspace itself can be a linked worktree. Check the exact folder approved at preflight.
      project = root
    }
    if (!await claudeProjectTrusted([project])) throw new Error('Open Claude Code and review Linux folder trust first.')
  }
  const resumed = stored && id !== null ? await storedOtherCliConfig(cli, config, id, process.env, version) : null
  const wanted = resumed ?? config ?? {}
  const help = cli !== 'claude' || Object.keys(wanted).length > 0 ? await agentCliHelp(resolution) : null
  if (session.automatic && cli === 'antigravity' && !helpListsFlag(help ?? '', '--prompt-interactive'))
    throw new Error('Update Antigravity in Linux to support interactive prompts.')
  const launchConfig = resumed ? withoutUnusableSelection(cli, resumed, help) : wanted
  const unsupported = incompatibleOtherCliFields(cli, launchConfig, help)
  if (unsupported.length) throw new Error('Check the Linux ' + sessionCliLabel(cli) + ' settings for ' + unsupported.map(f => f.label).join(', ') + '.')
  if (session.antigravityFork) {
    if (cli !== 'antigravity' || !id || !strict || !help || !helpListsFlag(help, '--no-server')) {
      throw new Error('Cannot resume this Antigravity fork in Linux.')
    }
    assertAntigravityForkVersion(version)
    await checkAntigravityForkStore(id, cwd, process.env)
  }
  const singleViewArgs = cli === 'antigravity'
    ? antigravitySingleConversationArgs(help, [], (stored && sessionId !== null) || !!session.automatic)
    : []
  const args = [...prefixArgs, ...conversationProcessArgs(cli, help), ...singleViewArgs,
    ...buildOtherCliLaunchArgs(cli, launchConfig), ...buildAgentCliArgs(cli, {
    id: sessionId, stored, inlineCodex: !!help && helpListsFlag(help, '--no-alt-screen'),
  })]
  return { program, args, version, sessionId, warning: null }
}

/**
 * Scans for the IDs of new Codex and Antigravity conversations. The host keeps a copy of each pre-launch snapshot, so a
 * replacement worker can continue a scan after the channel drops. It never takes a new snapshot after the launch, which
 * could already contain the conversation it is looking for.
 */
export class LinuxDiscoveries {
  private readonly pending = new Map<string, CodexSessionDiscovery | AntigravitySessionDiscovery>()
  private readonly taken = new Set<string>()
  private pendingForks = 0
  private uncertainFork = false

  /** The worker owns one root. A fork is indexed before the host receives its ID. */
  async forkAntigravity(cwd: string, source: string, launchId: string, signal: AbortSignal): Promise<string> {
    if (!isForkSessionId(source) || !isForkSessionId(launchId)) throw new Error('Invalid Linux Antigravity fork.')
    const resolution = await resolveCli('antigravity')
    if (!('cli' in resolution)) throw new Error('Install Antigravity CLI in this distribution.')
    const pid = await linuxLaunchPid(launchId)
    const check = async () => {
      if (await linuxLaunchPid(launchId) !== pid) throw new Error('The Linux session changed.')
      await checkSourceOwner({ cli: 'antigravity', id: source, pid }, { cwd, env: process.env })
    }
    await check()
    let sent = false
    this.pendingForks++
    try {
      const id = await forkAntigravitySession(resolution, cwd, process.env, source, async () => {
        await check()
        sent = true
      }, signal)
      if (this.taken.has(id)) throw new Error('This Antigravity fork is already open.')
      this.taken.add(id)
      return id
    } catch (error) {
      if (sent) this.uncertainFork = true
      throw error
    } finally { this.pendingForks-- }
  }

  private create(cwd: string, cli: 'codex' | 'antigravity', launchId?: string, before?: string[]) {
    const claim = (id: string) => {
      if (this.taken.has(id)) return false
      this.taken.add(id)
      return true
    }
    // A concurrent switch can publish a native session even when its worker never returns an ID.
    // Verify ownership before reserving any candidate, including during a final check or restored scan.
    const restored = { ...(before ? { before } : {}), ...(launchId || cli === 'antigravity' ? { mayClaim: async (id: string) => {
      if (!launchId) return !this.pendingForks && !this.uncertainFork
      const pid = await linuxLaunchPid(launchId).catch(() => null)
      return ownsDiscoveredCloseSummary(cli, id, pid, process.env)
    } } : {}) }
    return cli === 'codex' ? new CodexSessionDiscovery({ root: codexSessionsRoot(), cwd, claim, ...restored })
      : new AntigravitySessionDiscovery({ root: antigravityDataRoot(), cwd, claim, ...restored })
  }

  async run(cwd: string, request: Extract<WslRequest, { op: 'discovery' }>): Promise<string | null | DiscoveryStart> {
    const { key, cli, action } = request
    // IDs other tabs hold now, including ones claimed on a worker that has since gone away.
    for (const id of request.taken ?? []) if (typeof id === 'string') this.taken.add(id.toLowerCase())
    if (action === 'start') {
      const scan = this.create(cwd, cli, request.launchId)
      this.pending.set(key, scan)
      await scan.ready()
      const snapshot = scan.snapshotEntries()
      return { snapshot: validSnapshot(snapshot) ? snapshot : null }
    }
    let scan = this.pending.get(key)
    if (action === 'cancel') { scan?.cancel(); this.pending.delete(key); return null }
    if (!scan) {
      if (request.snapshot === undefined) throw new Error('Linux session discovery disconnected.')
      if (!validSnapshot(request.snapshot)) throw new Error('Invalid Linux session discovery snapshot.')
      const restored = this.create(cwd, cli, request.launchId, request.snapshot)
      this.pending.set(key, restored)
      await restored.ready()
      scan = restored
    }
    if (typeof request.reject === 'string') scan.reject(request.reject)
    return scan.check()
  }
}
