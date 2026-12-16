import { readFile } from 'node:fs/promises'
import { browserInstructions } from './browser-session.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionIdDiscovery } from './agent-cli.js'
import { spawnNodePty } from './node-pty-backend.js'
import { PtySession } from './pty-session.js'
import { sessionCliLabel } from './session-cli.js'
import { WslClient, type WslRelayEndpoint } from './wsl-client.js'
import { isForkSessionId } from './copilot-rpc.js'
import { validLinuxRoot } from './wsl-location.js'
import { checkDistribution, wslLaunch } from './wsl-process.js'
import type { WslSession } from './wsl-protocol.js'
import { readWslSkillBundle } from './wsl-skills.js'
import { PR_WORKFLOW_SKILL_NAMES } from './bundled-skills.js'

/** Snapshot the guest store before the PTY starts. Keep it on the same connection for the entire scan. */
export function wslSessionDiscovery(client: WslClient, cli: 'codex' | 'antigravity', taken: string[]): SessionIdDiscovery {
  const scan = { op: 'discovery', key: randomUUID(), cli } as const
  let cancelled = false
  let found: string | null = null
  let checking: Promise<string | null> | undefined
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    // stop() calls check() synchronously after cancel() for one final chance to identify a fast conversation.
    queueMicrotask(() => {
      const release = () => { void client.discovery({ ...scan, action: 'cancel' }).catch(() => {}) }
      // The RPC handler can still be verifying the folder. Never let cancel overtake that last check.
      if (checking) void checking.then(release, release)
      else release()
    })
  }
  const check = () => {
    if (found) return Promise.resolve(found)
    return checking ??= client.discovery({ ...scan, action: 'check' }).then(id => {
      if (id !== null && !isForkSessionId(id)) throw new Error('Invalid Linux conversation ID.')
      found = id
      if (found) cancel()
      return found
    }).finally(() => { checking = undefined })
  }
  return {
    async ready() {
      try { await client.discovery({ ...scan, action: 'start', taken }) }
      catch (error) { cancel(); throw error }
    },
    async find() {
      const started = Date.now()
      try {
        while (!cancelled) {
          await delay(Date.now() - started > 120_000 ? 10_000 : 2_000, undefined, { ref: false })
          if (!cancelled) await check()
        }
        return found
      } finally { cancel() }
    },
    check, cancel,
  }
}

export async function prepareWslSession(client: WslClient, request: WslSession, taken: string[], dimensions?: { cols: number; rows: number },
  meeting?: (session: PtySession) => WslRelayEndpoint, bundle?: { tools: string; explicitOnly: boolean },
  sessionTools?: (session: PtySession) => WslRelayEndpoint | undefined) {
  const { cli } = request
  const restricted = cli === 'copilot' && request.preset === 'read-only'
  const skills = bundle && !restricted ? await readWslSkillBundle(bundle.tools, bundle.explicitOnly).catch(() => undefined) : undefined
  const command = await client.call({ op: 'launch', session: request, ...(skills ? { skills } : {}) })
  // The PTY backend intercepts Desktop worktree flags on the host. A guest must never request one.
  if (!validLinuxRoot(command.program) || !Array.isArray(command.args)
    || command.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || /^--worktree(?:=|$)/.test(arg))
    || (command.sessionId !== null && !isForkSessionId(command.sessionId))
    || (request.id !== null && request.id !== command.sessionId)) throw new Error('Invalid WSL launch response.')
  const workflows = skills && command.workflows
  const tools = workflows?.tools
  const wslSkills = tools && Array.isArray(workflows.installed)
    ? PR_WORKFLOW_SKILL_NAMES.filter(name => workflows.installed.includes(name)) : []
  const launch = wslLaunch(client.target, command.program, command.args, undefined, tools)
  await checkDistribution(client.target)
  const session: PtySession = new PtySession({
    file: launch.file, args: launch.args, cwd: launch.cwd, ...dimensions,
    sessionId: command.sessionId,
    ...(command.sessionId === null && (cli === 'codex' || cli === 'antigravity')
      ? { sessionIdDiscovery: wslSessionDiscovery(client, cli, taken) } : {}),
    screenCli: cli, processLabel: sessionCliLabel(cli) + ' in WSL', detectApprovals: cli === 'copilot',
    monitorSessionPermissions: false,
    // Replace the merged host env at the final boundary, including for restarts.
    spawnPty: async (file, args, options) => {
      const isolated = { ...options, env: launch.env }
      if (restricted || (cli === 'copilot' && !command.sessionId)) return spawnNodePty(file, args, isolated)
      // Restart prepares twice. Only here has the previous process finished flushing its session log.
      const relays: WslClient[] = []
      let stopping = false
      const stop = () => { stopping = true; for (const relay of relays) relay.close() }
      options.signal?.addEventListener('abort', stop, { once: true })
      const connect = async (kind: 'meeting' | 'tools', endpoint?: WslRelayEndpoint) => {
        if (!endpoint) return
        const label = kind === 'meeting' ? 'meetings' : 'browser and terminal helpers'
        const relay = new WslClient(kind, client.target, { relay: endpoint, disconnected: () => {
          if (!stopping) session.emit('log', '\r\nWSL ' + label + ' are unavailable. Restart this tab to reconnect.\r\n')
        } })
        relays.push(relay)
        const timeout = setTimeout(() => relay.close(), 15_000)
        try {
          options.signal?.throwIfAborted()
          return kind === 'meeting'
            ? await relay.call({ op: 'meeting', sessionId: command.sessionId, cli })
            : await relay.call({ op: 'tools', sessionId: command.sessionId!, bundle: {
              program: await readFile(new URL('./wsl-tool-helper.bundle.mjs', import.meta.url), 'utf8'),
              browserGuide: 'Use absolute paths on Linux storage. Recording sharing is unavailable in WSL.\n\n'
                + browserInstructions('linux').split('## Workflow recordings')[0],
            } })
        } catch {
          relay.close()
          options.signal?.throwIfAborted()
          await checkDistribution(client.target)
        } finally { clearTimeout(timeout) }
      }
      try {
        options.signal?.throwIfAborted()
        const dir = await connect('meeting', meeting?.(session))
        options.signal?.throwIfAborted()
        const sessionDir = cli === 'copilot' ? await connect('tools', sessionTools?.(session)) : undefined
        options.signal?.throwIfAborted()
        args = wslLaunch(client.target, command.program, command.args, dir, tools, sessionDir).args
        const pty = await spawnNodePty(file, args, isolated)
        pty.onExit(stop)
        return pty
      } catch (error) { stop(); throw error }
    },
  })
  return {
    session,
    config: {
      cliVersion: command.version, sessionPermissionPreset: cli === 'copilot' ? request.preset : null,
      sessionPermissionMode: null, permissionWarning: command.warning, canFork: false, wslSkills,
    },
  }
}
