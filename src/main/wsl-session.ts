import { readFile } from 'node:fs/promises'
import { isWorkflowCliVersion } from './workflow-capabilities.js'
import { browserInstructions } from './browser-session.js'
import { WSL_GIT_NOTES_GUIDE } from './git-notes-helper.js'
import { settingsHelperGuide } from './settings-mcp-config.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
// The global timer, so tests can drive the polling with mocked timers.
const delay = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref() })
import type { SessionIdDiscovery } from './agent-cli.js'
import { spawnNodePty } from './node-pty-backend.js'
import { PtySession } from './pty-session.js'
import { sessionCliLabel } from './session-cli.js'
import { wslGitQuestionRelays, WslPromptRelay, wslPromptRelays } from './wsl-desktop-send.js'
import { WslClient, WslReadTimeout, type WslRelayEndpoint, type WslToolsEndpoint } from './wsl-client.js'
import { wslCodexMcpArgs } from './wsl-codex-mcp.js'
import { isForkSessionId, supportsSessionFork } from './copilot-rpc.js'
import { assertAntigravityForkVersion } from './antigravity-fork.js'
import { isRemoteSessionId } from './session-id.js'
import { isSideChatOtherCli, otherCliSideChatWarning, SIDE_CHAT_PERMISSION_WARNING } from './side-chat.js'
import { assertWslSideChatCommand } from './wsl-side-chat.js'
import { validLinuxRoot } from './wsl-location.js'
import { checkDistribution, wslLaunch } from './wsl-process.js'
import { wslToolVersion } from './wsl-tools.js'
import { validSnapshot, type WslSession } from './wsl-protocol.js'
import { readWslSkillBundle } from './wsl-skills.js'
import { sessionAttachments } from './wsl-attachments.js'
import { PR_WORKFLOW_SKILL_NAMES } from './bundled-skills.js'

/** Where a discovery finds its workspace connection. Only `current` may start one. */
export interface WslDiscoverySource {
  /** The workspace's client, created if the last one closed. Throws once the workspace is gone. */
  current(): WslClient
  /** The workspace's client only if one is already open. Never creates or starts one. */
  existing(): WslClient | undefined
  /** Conversation IDs the workspace's tabs hold now. */
  taken(): string[]
  /** IDs claimed by any discovery in this workspace. Shared, and never released while the app runs. */
  claims: Set<string>
}

/** The scan's worker is gone and this discovery has no copy of its snapshot to restore it elsewhere. */
class DiscoveryLost extends Error {}
/** The connection carrying a check closed. Another client may carry the next one. */
class ConnectionLost extends Error {}

const MAX_CONNECTION_FAILURES = 10

/**
 * Snapshot the guest store before the PTY starts, and keep a copy here so the scan survives a dropped connection: a
 * replacement worker restores it from that copy and never takes a new snapshot after the launch.
 */
export function wslSessionDiscovery(source: WslDiscoverySource, cli: 'codex' | 'antigravity', launchId?: string): SessionIdDiscovery {
  const base = { op: 'discovery', key: randomUUID(), cli, ...(launchId ? { launchId } : {}) } as const
  // The client whose worker holds (or may hold) the scan, and whether a reply has confirmed it does.
  let holder: WslClient | undefined
  let confirmed = false
  let snapshot: string[] | null = null
  let reject: string | undefined
  const refused = new Set<string>()
  let cancelled = false
  // The client already told to drop the scan. Its worker no longer has it.
  let released: WslClient | undefined
  let found: string | null = null
  let checking: Promise<string | null> | undefined
  let starting = false
  const taken = () => [...new Set([...source.claims, ...refused, ...source.taken().map(id => id.toLowerCase())])]

  // Once cancelled, drop the scan wherever it is held now. Called again whenever a start or check settles, because a scan
  // can reach a worker after cancel(): a start still under way, or the final check restoring it on a new connection.
  const release = () => {
    const client = holder
    // The RPC handler can still be verifying the folder. Never let cancel overtake a start or check.
    if (!cancelled || starting || checking || !client || client.closed || released === client) return
    released = client
    void client.discovery({ ...base, action: 'cancel' }).catch(() => {})
  }

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    // stop() calls check() synchronously after cancel() for one final chance to identify a fast conversation.
    queueMicrotask(release)
  }

  const checkOn = async (client: WslClient): Promise<string | null> => {
    if (client !== holder) confirmed = false
    // Keep offering the snapshot until a reply confirms the restore: the worker may run two checks out of order.
    const restore = !confirmed
    if (restore && !snapshot) throw new DiscoveryLost('Linux session discovery disconnected.')
    const sent = reject
    let id
    try {
      id = await client.discovery({ ...base, action: 'check', taken: taken(), ...(sent ? { reject: sent } : {}), ...(restore && snapshot ? { snapshot } : {}) })
    } catch (error) {
      if (client.closed && !(error instanceof WslReadTimeout)) throw new ConnectionLost(error instanceof Error ? error.message : String(error))
      // Remember the client either way: cancel must release the key the restore added there.
      holder = client
      throw error
    }
    holder = client
    confirmed = true
    // Keep a rejection until a check has delivered it: a timed-out check never reached the scan.
    if (reject === sent) reject = undefined
    if (id === null) return null
    if (typeof id !== 'string' || !isForkSessionId(id)) throw new Error('Invalid Linux conversation ID.')
    const claimed = id.toLowerCase()
    // Claim before cancelling. An ID another tab holds goes back to the scan, which forgets it and keeps looking.
    if (source.claims.has(claimed) || source.taken().some(other => other.toLowerCase() === claimed)) {
      refused.add(claimed)
      reject = id
      return null
    }
    source.claims.add(claimed)
    found = id
    cancel()
    return found
  }

  const run = (client: () => WslClient | undefined) => {
    if (found) return Promise.resolve(found)
    // Not started yet, or the start failed: the PTY has not spawned, so there is nothing to find.
    if (!holder) return Promise.resolve(null)
    return checking ??= (async () => {
      const target = holder && !holder.closed ? holder : client()
      // That worker already dropped the scan. Only another connection can still restore it.
      return target && target !== released ? checkOn(target) : null
    })().finally(() => {
      checking = undefined
      release()
    })
  }
  // PtySession's last check before stopping. It may use a connection the workspace already has open (a restart opens
  // one before it stops the old process), but never starts one, so a PTY exit after `wsl --shutdown` boots nothing.
  const check = () => run(() => source.existing())
  // A live PTY does not guarantee the distro is still running. Only an independent launch can replace a lost worker.
  const poll = () => run(() => {
    const client = source.existing()
    if (!client) throw new DiscoveryLost('Linux session discovery disconnected.')
    return client
  })

  return {
    async ready() {
      starting = true
      try {
        const client = source.current()
        const result = await client.discovery({ ...base, action: 'start', taken: taken() })
        holder = client
        confirmed = true
        const copy = result && typeof result === 'object' && 'snapshot' in result ? result.snapshot : null
        snapshot = validSnapshot(copy) ? copy : null
      } catch (error) { cancel(); throw error }
      finally {
        starting = false
        // A tab stopped while the start was under way: its scan has now reached the worker.
        release()
      }
    },
    async find() {
      const started = Date.now()
      let failures = 0
      try {
        while (!cancelled) {
          const wait = failures ? Math.min(60_000, 2_000 * 2 ** (failures - 1)) : Date.now() - started > 120_000 ? 10_000 : 2_000
          await delay(wait)
          if (cancelled) break
          try {
            await poll()
            failures = 0
          } catch (error) {
            // A read that timed out alone leaves the scan and the connection in place: ask again there.
            if (error instanceof WslReadTimeout) { failures = 0; continue }
            // A dropped or failed connection: the next poll may reuse an independently opened one. Anything else ends the search, as before.
            if (!(error instanceof ConnectionLost) || ++failures >= MAX_CONNECTION_FAILURES) throw error
          }
        }
        return found
      } finally { cancel() }
    },
    check, cancel,
  }
}

/**
 * A new session that a rule starts. Unlike `checkSwitch`, which belongs to a conversation moved here from another CLI, it
 * resumes nothing. It is not kept with the session, so a restarted tab never gets the prompt again.
 */
export interface WslRuleLaunch {
  action?: NonNullable<WslSession['automatic']>
  /** The last look at the Linux folder, after everything else the start waits for. */
  guard(root: string): Promise<void>
  /** Called once, in the same turn as the spawn. It throws when the start is no longer allowed. */
  initialArgs(program: string): string[]
}

export const wslLaunchIds = new WeakMap<PtySession, string>()

/**
 * Keeps the launch connection open while its session starts. That can take longer than an idle connection lasts, and usage
 * and limits are read only through it. Afterwards it has its full idle time again, so the observer can take it over.
 */
async function duringStart(client: WslClient, start: () => ReturnType<typeof spawnNodePty>) {
  const releaseTools = client.toolSelection.hold()
  const release = client.started ? client.retainSession(() => {}) : undefined
  try {
    const pty = await start()
    pty.onExit(releaseTools)
    return pty
  } catch (error) {
    releaseTools()
    throw error
  } finally { release?.() }
}

/** Connect is deliberately separate from launching a local CLI. No launch ID, helpers or store observers. */
export async function prepareWslRemote(client: WslClient, id: string, check: () => void) {
  if (!isRemoteSessionId(id)) throw new Error('Enter a valid remote session or task ID.')
  await checkDistribution(client.target)
  check()
  const command = await client.call({ op: 'connect', id })
  const expected = ['--mouse=on', '--connect=' + id]
  const args = JSON.stringify(command.args)
  if (!validLinuxRoot(command.program) || !command.version || command.sessionId !== null || command.workflows
    || (args !== JSON.stringify(expected) && args !== JSON.stringify(['copilot', '--', ...expected]))) {
    throw new Error('Linux Copilot did not return the requested remote connection.')
  }
  check()
  const launch = wslLaunch(client.target, command.program, command.args, { directories: client.toolSelection.directories })
  const session = new PtySession({
    file: launch.file, args: launch.args, cwd: launch.cwd, sessionId: null,
    screenCli: 'copilot', processLabel: 'Remote Copilot in WSL', monitorSessionPermissions: false,
    discoverSessionIdFromOutput: false,
    spawnPty: (file, argv, options) => duringStart(client, async () => {
      await checkDistribution(client.target, options.signal)
      if (await client.call({ op: 'session-folder' }) !== client.target.root) throw new Error('The Linux workspace folder changed.')
      check()
      options.signal?.throwIfAborted()
      return spawnNodePty(file, argv, { ...options, env: launch.env })
    }),
  })
  return { session, freshSession: false, config: { cliVersion: wslToolVersion(command.version), sessionPermissionPreset: null, sessionPermissionMode: null,
    permissionWarning: null, canFork: false, wslSkills: [] } }
}

function freshConversation(request: WslSession, command: import('./wsl-protocol.js').LinuxCommand): boolean {
  if (request.id !== null || request.requireStored || request.resumeMode !== 'new' || request.imported || request.automatic) return false
  const selectors = command.args.filter(arg => /^(?:resume|--(?:session-id|resume|continue|conversation|last|connect|fork-session)|-c|-r)(?:=|$)/.test(arg))
  const id = command.sessionId
  if (request.cli === 'copilot') return !!id && selectors.length === 1 && selectors[0] === '--session-id=' + id
  if (request.cli === 'claude') return !!id && selectors.length === 1 && selectors[0] === '--session-id'
    && command.args[command.args.indexOf('--session-id') + 1] === id
  return id === null && !selectors.length
}

export async function prepareWslSession(client: WslClient, request: WslSession, discovery: WslDiscoverySource, dimensions?: { cols: number; rows: number },
  meeting?: (session: PtySession) => WslRelayEndpoint, bundle?: { tools: string; explicitOnly: boolean },
  sessionTools?: (session: PtySession, launch?: { probeFailed?: boolean }) => WslToolsEndpoint | undefined, checkSwitch?: ((cwd: string) => Promise<void>) | undefined, rule?: WslRuleLaunch,
  observe?: (session: PtySession, client: WslClient, cli: WslSession['cli'], version: string, boundary?: number) => () => void,
  checkTransfer?: (cwd: string) => Promise<void>) {
  const { cli } = request
  if (rule && (checkSwitch || request.id !== null)) throw new Error('A rule starts a new Linux session.')
  if (request.side && (rule || checkSwitch || checkTransfer)) throw new Error('A side chat only opens its own conversation.')
  // No skills, workflow tools, meeting helper or session tools. For a side chat of any CLI, nothing is added to the checked command.
  const restricted = !!request.side || (cli === 'copilot' && request.preset === 'read-only')
  const skills = bundle && !restricted ? await readWslSkillBundle(bundle.tools, bundle.explicitOnly).catch(() => undefined) : undefined
  if (checkTransfer) await checkTransfer(client.target.root)
  const command = await client.call({ op: 'launch', session: rule ? { ...request, automatic: rule.action ?? 'review' } : request, ...(skills ? { skills } : {}) })
  // The PTY backend intercepts Desktop worktree flags on the host. A guest must never request one.
  if (!validLinuxRoot(command.program) || !Array.isArray(command.args)
    || command.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || /^--worktree(?:=|$)/.test(arg))
    || (command.sessionId !== null && !isForkSessionId(command.sessionId))
    || (request.id !== null && request.id !== command.sessionId)) throw new Error('Invalid WSL launch response.')
  if (request.antigravityFork) {
    assertAntigravityForkVersion(command.version)
    if (cli !== 'antigravity' || !request.requireStored || !request.id || !command.args.includes('--no-server')
      || command.args.at(-2) !== '--conversation' || command.args.at(-1) !== request.id) {
      throw new Error('Linux could not open this Antigravity fork.')
    }
  }
  const freshSession = !rule && !checkSwitch && !request.side && freshConversation(request, command)
  if (checkTransfer && !freshSession) {
    throw new Error('The Linux CLI did not start a fresh conversation for the transfer.')
  }
  if (request.side) assertWslSideChatCommand(request, command, client.target.root)
  else if (request.requireStored || checkSwitch) {
    const flag = cli === 'codex' ? 'resume' : cli === 'claude' ? '--resume' : '--conversation'
    const selectors = command.args.filter(arg => /^(?:resume|--(?:session-id|resume|continue|conversation|last)|-c|-r)(?:=|$)/.test(arg))
    const exact = cli === 'copilot' ? selectors[0] === '--resume=' + request.id
      : selectors[0] === flag && command.args[command.args.indexOf(flag) + 1] === request.id
    if (!request.id || selectors.length !== 1 || !exact) {
      throw new Error(checkSwitch ? 'The Linux CLI could not resume the transferred conversation.' : 'The Linux CLI could not resume this saved conversation.')
    }
  }
  const workflows = skills && command.workflows
  const tools = workflows?.tools
  const wslSkills = tools && Array.isArray(workflows.installed)
    ? PR_WORKFLOW_SKILL_NAMES.filter(name => workflows.installed.includes(name)) : []
  // Checked before the worktree was made. Without the skill, the prompt would be an ordinary message.
  const skill = rule?.action === 'delivery' ? 'deliver-pr' : rule?.action === 'schedule' || rule?.action === 'investigation' ? null : 'review-pr'
  if (rule && skill && !wslSkills.includes(skill)) throw new Error('The ' + skill + ' skill is unavailable in this WSL distribution.')
  if (rule?.action === 'investigation' && (!isWorkflowCliVersion(command.version) || !restricted || !command.sessionId || !command.args.includes('--available-tools=view,glob,grep,ask_user')))
    throw new Error('Linux Copilot could not verify restricted tools.')
  const spawnArgs = rule && (() => rule.initialArgs(command.program))
  const launchId = randomUUID()
  const { toolSelection } = client
  const launchOptions = { tools, launchId, directories: toolSelection.directories, antigravityOsc: cli === 'antigravity' }
  const launch = wslLaunch(client.target, command.program, command.args, launchOptions)
  await checkDistribution(client.target)
  const session: PtySession = new PtySession({
    file: launch.file, args: launch.args, cwd: launch.cwd, ...dimensions,
    sessionId: command.sessionId,
    ...(observe ? { onProcessStarted: () => observe(session, client, cli, command.version, command.checkpointBoundary) } : {}),
    ...(command.sessionId === null && (cli === 'codex' || cli === 'antigravity')
      ? { sessionIdDiscovery: wslSessionDiscovery(discovery, cli, launchId) } : {}),
    screenCli: cli, processLabel: sessionCliLabel(cli) + ' in WSL', detectApprovals: cli === 'copilot',
    monitorSessionPermissions: false,
    // Replace the merged host env at the final boundary, including for restarts.
    spawnPty: (file, args, options) => duringStart(client, async () => {
      const isolated = { ...options, env: launch.env }
      const spawn = async () => {
        // Both the restricted and helper-enabled paths pass here after their last asynchronous setup.
        if (checkTransfer) {
          if (await client.call({ op: 'session-folder' }) !== client.target.root) throw new Error('The Linux session folder changed.')
          await checkTransfer(client.target.root)
        }
        options.signal?.throwIfAborted()
        const pty = await spawnNodePty(file, args, isolated, spawnArgs)
        // A tab can drop its event listeners before the underlying PTY exits.
        pty.onExit(() => sessionAttachments.get(session)?.close())
        return pty
      }
      if (restricted || (cli === 'copilot' && !command.sessionId)) {
        if (request.requireStored) await checkDistribution(client.target)
        await checkSwitch?.(client.target.root)
        await rule?.guard(client.target.root)
        return spawn()
      }
      // Restart prepares twice. Only here has the previous process finished flushing its session log.
      const relays: WslClient[] = []
      let stopping = false
      const stop = () => { stopping = true; for (const relay of relays) relay.close() }
      options.signal?.addEventListener('abort', stop, { once: true })
      const connect = async <T>(kind: 'meeting' | 'tools', endpoint: WslRelayEndpoint, open: (relay: WslClient) => Promise<T>): Promise<T | undefined> => {
        const label = kind === 'meeting' ? 'meetings' : 'session tools'
        const relay = new WslClient(kind, client.target, { toolSelection, relay: endpoint, disconnected: () => {
          if (!stopping) session.emit('log', '\r\nWSL ' + label + ' are unavailable. Restart this tab to reconnect.\r\n')
        } })
        relays.push(relay)
        // Codex is also asked, for up to 8 seconds, whether it takes the session tools.
        const timeout = setTimeout(() => relay.close(), kind === 'tools' && cli === 'codex' ? 25_000 : 15_000)
        try {
          options.signal?.throwIfAborted()
          return await open(relay)
        } catch {
          relay.close()
          options.signal?.throwIfAborted()
          await checkDistribution(client.target)
        } finally { clearTimeout(timeout) }
      }
      const openTools = (endpoint: WslToolsEndpoint) => connect('tools', endpoint, async relay => {
        const program = await readFile(new URL('./wsl-tool-helper.bundle.mjs', import.meta.url), 'utf8')
        // A new name each time cannot replace a server in the person's own Codex settings.
        const server = 'desktop-session-' + randomBytes(10).toString('hex')
        // Fail closed for WSL Copilot settings if the capability probe failed.
        const settingsEnabled = endpoint.settings === true && !(cli === 'copilot' && command.probeFailed === true)
        const settingsMcp = settingsEnabled && (cli === 'claude' || (cli === 'copilot' && command.additionalMcpConfig === true))
        const folder = await relay.call({ op: 'tools', cli, sessionId: command.sessionId, launchId, bundle: {
          program, terminal: endpoint.terminal,
          ...(endpoint.desktop ? { desktop: true } : {}),
          ...(settingsEnabled ? { settings: true, settingsGuide: settingsHelperGuide('linux') } : {}),
          ...(settingsMcp ? { settingsMcp: true } : {}),
          browserGuide: 'Use absolute paths on Linux storage.\n\n' + browserInstructions('linux'),
          gitNotesGuide: WSL_GIT_NOTES_GUIDE,
          ...(cli === 'codex' ? { codex: { program: command.program, server } } : {}),
        } })
        await endpoint.desktop?.connect(() => relay.call({ op: 'desktop-current' }))
        if (cli === 'copilot' && command.sessionId) {
          wslGitQuestionRelays.set(session, new WslPromptRelay(relay, endpoint, command.sessionId))
        }
        const prefixArgs = cli === 'codex' && folder.node
          ? wslCodexMcpArgs(folder.dir, folder.node, server, createHash('sha256').update(program).digest('hex')) : []
        const suffixArgs = folder.settingsMcpConfig
          ? cli === 'copilot'
            ? [`--additional-mcp-config=@${folder.settingsMcpConfig}`]
            : cli === 'claude'
              ? ['--mcp-config', folder.settingsMcpConfig]
              : []
          : []
        if (cli === 'codex') endpoint.codexTools(prefixArgs.length > 0)
        return { dir: folder.dir, prefixArgs, suffixArgs }
      })
      try {
        options.signal?.throwIfAborted()
        const meetings = meeting?.(session)
        const dir = meetings && await connect('meeting', meetings, async relay => {
          const folder = await relay.call({ op: 'meeting', sessionId: command.sessionId, cli, launchId })
          if (cli === 'copilot' && command.sessionId) {
            wslPromptRelays.set(session, new WslPromptRelay(relay, meetings, command.sessionId))
          }
          return folder
        })
        if (rule?.action === 'delivery' && !dir) throw new Error('The Linux meeting helper is required for delivery.')
        options.signal?.throwIfAborted()
        const endpoint = sessionTools?.(session, { probeFailed: command.probeFailed === true })
        const opened = endpoint && await openTools(endpoint)
        options.signal?.throwIfAborted()
        // Codex takes its -c overrides before subcommands such as resume; append Copilot/Claude MCP flags after command.args
        // so gh-wrapped Copilot prefix args stay intact and variadic --mcp-config never swallows positional arguments.
        args = wslLaunch(client.target, command.program, [...opened?.prefixArgs ?? [], ...command.args, ...opened?.suffixArgs ?? []],
          { ...launchOptions, meetingDir: dir, sessionDir: opened?.dir }).args
        if (request.requireStored) await checkDistribution(client.target)
        await checkSwitch?.(client.target.root)
        await rule?.guard(client.target.root)
        options.signal?.throwIfAborted()
        const pty = await spawn()
        pty.onExit(stop)
        return pty
      } catch (error) { stop(); throw error }
    }),
  })
  wslLaunchIds.set(session, launchId)
  return {
    session,
    freshSession,
    config: {
      cliVersion: wslToolVersion(command.version), sessionPermissionPreset: cli !== 'copilot' ? null : request.side ? 'read-only' as const : request.preset,
      sessionPermissionMode: null,
      permissionWarning: !request.side ? command.warning : isSideChatOtherCli(cli) ? otherCliSideChatWarning(cli) : SIDE_CHAT_PERMISSION_WARNING,
      canFork: !request.side && (cli === 'copilot' ? supportsSessionFork(command.version) : isSideChatOtherCli(cli)), wslSkills,
    },
  }
}
