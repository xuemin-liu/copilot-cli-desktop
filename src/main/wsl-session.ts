import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionIdDiscovery } from './agent-cli.js'
import { spawnNodePty } from './node-pty-backend.js'
import { PtySession } from './pty-session.js'
import { sessionCliLabel } from './session-cli.js'
import type { WslClient } from './wsl-client.js'
import { isForkSessionId } from './copilot-rpc.js'
import { validLinuxRoot } from './wsl-location.js'
import { checkDistribution, wslLaunch } from './wsl-process.js'
import type { WslSession } from './wsl-protocol.js'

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

export async function prepareWslSession(client: WslClient, request: WslSession, taken: string[], dimensions?: { cols: number; rows: number }) {
  const { cli } = request
  const command = await client.call({ op: 'launch', session: request })
  // The PTY backend intercepts Desktop worktree flags on the host. A guest must never request one.
  if (!validLinuxRoot(command.program) || !Array.isArray(command.args)
    || command.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || /^--worktree(?:=|$)/.test(arg))
    || (command.sessionId !== null && !isForkSessionId(command.sessionId))
    || (request.id !== null && request.id !== command.sessionId)) throw new Error('Invalid WSL launch response.')
  const launch = wslLaunch(client.target, command.program, command.args)
  await checkDistribution(client.target)
  const session = new PtySession({
    file: launch.file, args: launch.args, cwd: launch.cwd, ...dimensions,
    sessionId: command.sessionId,
    ...(command.sessionId === null && (cli === 'codex' || cli === 'antigravity')
      ? { sessionIdDiscovery: wslSessionDiscovery(client, cli, taken) } : {}),
    screenCli: cli, processLabel: sessionCliLabel(cli) + ' in WSL', detectApprovals: cli === 'copilot',
    monitorSessionPermissions: false,
    // Replace the merged host env at the final boundary, including for restarts.
    spawnPty: (file, args, options) => spawnNodePty(file, args, { ...options, env: launch.env }),
  })
  return {
    session,
    config: {
      cliVersion: command.version, sessionPermissionPreset: cli === 'copilot' ? request.preset : null,
      sessionPermissionMode: null, permissionWarning: command.warning, canFork: false,
    },
  }
}
