// Linux-only checks for the interactive tab. Never expose a session-store path, terminal contents or raw events.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isForkSessionId } from './copilot-rpc.js'
import { ConversationReader } from './conversation-reader.js'
import type { ConversationView } from './conversation-view.js'
import { resolveProjectWorktree } from './git-discovery.js'
import { readPendingEdit } from './pending-edit-reader.js'
import { SessionBindingReader } from './session-binding.js'
import { SESSION_CLIS } from './session-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import { parseWorkspaceName } from './session-name-sync.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import { checkSourceOwner, linuxLaunchPid } from './switch-history.js'
import { copilotFolder, copilotStartedIn } from './wsl-copilot-folder.js'
import { observeConversation } from './wsl-workflow-observer.js'
import type { WslRequest, WslNameRead } from './wsl-protocol.js'

// Keep incremental cursors only for recently visible sessions in this worker.
const readers = new Map<string, { reader: ConversationReader; expires: NodeJS.Timeout }>()

/** Only the marked Linux launch (or its direct native child for npm) can own
 * the lock. No host paths, process-list commands or new worker launches. */
export async function linuxPendingEdit(root: string, { id, launchId, project, maxAgeMs }: Extract<WslRequest, { op: 'pending-edit' }>) {
  if (!isForkSessionId(id) || !isForkSessionId(launchId) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) return null
  // Apply the host's elapsed interval to Linux time. Transit can only make
  // this cutoff more conservative, even if the clocks are far apart.
  const since = Date.now() - maxAgeMs
  const pid = await linuxLaunchPid(launchId)
  const store = copilotSessionRoot(process.env)
  const processes = async () => {
    const children = await readFile('/proc/' + pid + '/task/' + pid + '/children', 'utf8')
    return new Set([pid, ...children.split(/\s+/).map(Number).filter(n => n > 1)])
  }
  const binding = new SessionBindingReader(store, pid, processes)
  return readPendingEdit({ store, id, project, root, since, owns: async owner => {
    if (await linuxLaunchPid(launchId) !== pid || await realpath('/proc/' + pid + '/cwd') !== root) return false
    const proof = await binding.read(id, undefined, true)
    return proof.kind === 'bound' && proof.sessionId === id && proof.deliveryReady && !proof.retained
      && proof.ownerPid === owner && (await processes()).has(owner)
  } })
}

export async function linuxConversationView(cwd: string, request: Extract<WslRequest, { op: 'conversation-view' }>): Promise<ConversationView> {
  const { cli, id, launchId } = request.source
  if (!SESSION_CLIS.includes(cli) || !isForkSessionId(id) || !isForkSessionId(launchId)) return { kind: 'unverified' }
  const linked = async () => request.project === cwd || (await resolveProjectWorktree(request.project, cwd))?.root === cwd
  const pid = await linuxLaunchPid(launchId)
  if (!await linked()) return { kind: 'unverified' }
  const previous = readers.get(launchId)
  if (previous) clearTimeout(previous.expires)
  const source = previous?.reader.source
  const reader = previous && source?.pid === pid && source.cli === cli && source.id === id && source.cwd === cwd
    ? previous.reader : new ConversationReader({ cli, id, pid, cwd, env: process.env })
  readers.set(launchId, { reader, expires: setTimeout(() => readers.delete(launchId), 30_000).unref() })
  const view = await reader.read()
  if (await linuxLaunchPid(launchId) !== pid || !await linked()) return { kind: 'unverified' }
  return view
}

/** Only the explicit paste into a new, never-submitted tab can precede a CLI's first saved record. */
export async function linuxTransferReady(cwd: string, { cli, id, launchId, linked }: Extract<WslRequest, { op: 'transfer-ready' }>): Promise<boolean> {
  if (!SESSION_CLIS.includes(cli) || (id !== null && !isForkSessionId(id))) return false
  const pid = await linuxLaunchPid(launchId)
  if (await realpath('/proc/' + pid + '/cwd') !== cwd) return false
  if (cli === 'copilot') {
    if (!id) return false
    const store = copilotSessionRoot(process.env)
    const reader = new SessionBindingReader(store, pid)
    const binding = await reader.read(id, undefined, true)
    if (binding.kind === 'bound') {
      if (binding.sessionId !== id || !binding.deliveryReady) return false
    } else if (!await reader.noOwnedLocks()) return false
    // When a log does exist it must be this fresh conversation, in this project.
    const log = await lstat(join(store, id, 'events.jsonl')).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (log) {
      if (!log.isFile() || log.size > 1024 * 1024 || !await copilotStartedIn(store, id, cwd) || await copilotFolder(store, id) !== cwd) return false
      let submitted = false
      const snapshot = await visitSessionHistoryLines(join(store, id, 'events.jsonl'), line => {
        const event = JSON.parse(line)
        if (['user.message', 'assistant.turn_start', 'session.resume'].includes(event.type)) submitted = true
      })
      if (submitted || snapshot.completeBytes !== log.size) return false
    }
  } else if (id) {
    await checkSourceOwner({ cli, id, pid }, { cwd, env: process.env })
  } else if (cli !== 'codex' && cli !== 'antigravity') return false
  if (linked) {
    const tree = await resolveProjectWorktree(linked.project, cwd)
    if (tree?.root !== cwd || tree.branch !== linked.branch) return false
  }
  return await linuxLaunchPid(launchId) === pid
}

/** Read a bounded, regular metadata file and prove the active conversation. Only a pending rename needs idle evidence. */
export async function linuxSessionName(cwd: string, request: Extract<WslRequest, { op: 'session-name' }>): Promise<WslNameRead | null> {
  const { id, launchId, project, checkIdle } = request
  if (!isForkSessionId(id) || !isForkSessionId(launchId)) return null
  const store = copilotSessionRoot(process.env)
  const dir = join(store, id)
  const file = join(dir, 'workspace.yaml')
  if (!(await lstat(dir)).isDirectory()) return null
  const info = await lstat(file)
  if (!info.isFile() || info.size > 64 * 1024 || (!checkIdle && request.known === info.mtimeMs)) return null
  if (project !== cwd && (await resolveProjectWorktree(project, cwd))?.root !== cwd) return null
  if (!await copilotStartedIn(store, id, cwd) || await copilotFolder(store, id) !== cwd) return null
  const value = await readRegularFile(file, async (handle, size) => {
    if (size > 64 * 1024) throw new Error('Invalid session metadata.')
    return parseWorkspaceName((await readSlice(handle, 0, size)).toString('utf8'))
  })
  let idle: string | null = null
  if (checkIdle) {
    const proof = await observeConversation(cwd, id, launchId)
    if (!proof) return null
    if (proof.activity === 'idle') idle = JSON.stringify([proof.owner, proof.offset, proof.digest])
  } else {
    const pid = await linuxLaunchPid(launchId)
    await checkSourceOwner({ cli: 'copilot', id, pid }, { cwd, env: process.env })
  }
  const after = await lstat(file)
  if (after.mtimeMs !== info.mtimeMs || after.ino !== info.ino || after.dev !== info.dev || after.size !== info.size) return null
  return { value, stamp: info.mtimeMs, ageMs: Math.max(0, Date.now() - info.mtimeMs), idle }
}
