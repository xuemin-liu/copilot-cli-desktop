import { execFile } from 'node:child_process'
import { readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { antigravityDataRoot, codexSessionsRoot } from './agent-cli.js'
import { codexOwnerIds } from './codex-rollout.js'
import { isForkSessionId } from './copilot-rpc.js'
import { ownedProcessIds } from './process-tree.js'
import { windowsOwnedStoreIds } from './session-close-summary-windows.js'

type StoreCli = 'codex' | 'antigravity'
/** `antigravity` is a conversation store (`<id>.db|.pb`); `antigravity-presence` is the CLI's per-session `<id>.lock`. */
export type StoreKind = StoreCli | 'antigravity-presence'
/** One writable store handle: the session it names, and whether it is the Antigravity presence lock. */
export interface StoreEvidence { id: string; presence: boolean }
export type StoreIdentifier = (path: string) => StoreEvidence | null
/** Canonical folders to match handles against. Antigravity folders are null when missing (older CLI, fresh store). */
export interface StoreRoots { store: string | null; presence: string | null }
const run = promisify(execFile)

/** GetFinalPathNameByHandle returns extended DOS and UNC paths. */
function windowsNormalPath(file: string): string {
  if (/^\\\\\?\\UNC\\/i.test(file)) return '\\\\' + file.slice(8)
  return file.startsWith('\\\\?\\') ? file.slice(4) : file
}

/** The session a handle path names directly inside `root`, or null. Paths use the rules of `platform`, not of this host. */
export function storedId(kind: StoreKind, root: string, file: string, platform = process.platform): string | null {
  const windows = platform === 'win32'
  const paths = windows ? win32 : posix
  const path = windows ? windowsNormalPath(file) : file
  if (!paths.isAbsolute(path)) return null
  const parts = paths.relative(windows ? windowsNormalPath(root) : root, path).split(paths.sep)
  const name = windows ? parts.at(-1)!.toLowerCase() : parts.at(-1)!
  let sessionId: string
  if (kind === 'codex') {
    if (parts.length !== 4 || !/^\d{4}$/.test(parts[0]!) || !parts.slice(1, 3).every(part => /^\d{2}$/.test(part))
      || !name.startsWith('rollout-') || !name.endsWith('.jsonl')) return null
    sessionId = name.slice(-42, -6)
  } else {
    const extension = kind === 'antigravity' ? /\.(?:db|pb)$/ : /\.lock$/
    if (parts.length !== 1 || !extension.test(name)) return null
    sessionId = name.slice(0, name.lastIndexOf('.'))
  }
  return isForkSessionId(sessionId) ? sessionId.toLowerCase() : null
}

/** The store folders this CLI keeps, before canonicalization. */
export function storeFolders(cli: StoreCli, env: NodeJS.ProcessEnv): { store: string; presence?: string } {
  if (cli === 'codex') return { store: codexSessionsRoot(env) }
  const root = antigravityDataRoot(env)
  return { store: join(root, 'conversations'), presence: join(root, 'presence') }
}

/** Only a folder that does not exist counts as absent. Any other failure leaves the evidence uninspectable. */
export function missingFolder(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function storeIdentifier(cli: StoreCli, roots: StoreRoots, platform = process.platform): StoreIdentifier {
  return path => {
    const id = roots.store === null ? null : storedId(cli, roots.store, path, platform)
    if (id) return { id, presence: false }
    const held = cli === 'antigravity' && roots.presence !== null ? storedId('antigravity-presence', roots.presence, path, platform) : null
    return held ? { id: held, presence: true } : null
  }
}

/**
 * The sessions that a set of processes owns, one evidence map per process. Antigravity reopens a conversation's store
 * at every turn and keeps in-process subagent stores open without their own presence lock, while the presence lock of
 * the session it is in stays open. So a process that holds a presence lock is identified by its locks alone; a process
 * without one, by its stores. The union across processes must still name one session.
 */
export function antigravityOwnerIds(processes: Iterable<ReadonlyMap<string, StoreEvidence>>): string[] {
  const ids = new Set<string>()
  for (const files of processes) {
    const evidence = [...files.values()]
    const locks = evidence.filter(entry => entry.presence)
    for (const entry of locks.length ? locks : evidence) ids.add(entry.id)
  }
  return [...ids]
}

type ProcessEvidence = Map<number, Map<string, StoreEvidence>>

async function linuxOwnedStores(pids: readonly number[], identify: StoreIdentifier, signal?: AbortSignal): Promise<ProcessEvidence> {
  const byProcess: ProcessEvidence = new Map()
  for (const pid of pids) {
    const stores = new Map<string, StoreEvidence>()
    const folder = join('/proc', String(pid))
    const descriptors = await readdir(join(folder, 'fd')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error
      return []
    })
    if (descriptors.length > 1024) throw new Error('Session owner has too many open files to verify')
    for (const descriptor of descriptors) {
      signal?.throwIfAborted()
      const file = join(folder, 'fd', descriptor)
      const target = await readlink(file).catch(() => '')
      const evidence = identify(target)
      if (!evidence) continue
      const info = await readFile(join(folder, 'fdinfo', descriptor), 'utf8').catch(() => '')
      const mode = Number.parseInt(/^flags:\s*([0-7]+)$/m.exec(info)?.[1] ?? '0', 8) & 3
      if ((mode === 1 || mode === 2) && await readlink(file).catch(() => '') === target) stores.set(target, evidence)
    }
    if (stores.size) byProcess.set(pid, stores)
  }
  return byProcess
}

async function macOwnedStores(pids: readonly number[], identify: StoreIdentifier, signal?: AbortSignal): Promise<ProcessEvidence> {
  const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-p', pids.join(','), '-F0fan'], {
    timeout: 2_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}),
  })
  const byProcess: ProcessEvidence = new Map()
  let pid = 0
  let writable = false
  for (const field of stdout.split('\0')) {
    const value = field.replace(/^\n/, '')
    // lsof starts each process's descriptors with its p<pid> record.
    if (value.startsWith('p')) pid = Number(value.slice(1))
    if (value.startsWith('f') || value.startsWith('p')) writable = false
    if (value === 'aw' || value === 'au') writable = true
    if (!writable || !value.startsWith('n')) continue
    const path = value.slice(1)
    const evidence = identify(path)
    if (!evidence) continue
    const stores = byProcess.get(pid) ?? new Map<string, StoreEvidence>()
    stores.set(path, evidence)
    byProcess.set(pid, stores)
  }
  return byProcess
}

/** Canonical store folders. Codex needs its folder; Antigravity needs at least one. A folder that exists but cannot be resolved fails. */
async function canonicalRoots(cli: StoreCli, env: NodeJS.ProcessEnv): Promise<StoreRoots | null> {
  const folders = storeFolders(cli, env)
  const resolve = async (folder: string | undefined): Promise<string | null | undefined> => {
    if (folder === undefined) return null
    try { return await realpath(folder) } catch (error) { return missingFolder(error) ? null : undefined }
  }
  const [store, presence] = await Promise.all([resolve(folders.store), resolve(folders.presence)])
  if (store === undefined || presence === undefined) return null
  if (store === null && (cli === 'codex' || presence === null)) return null
  return { store, presence }
}

/** Fresh tab discovery only knows the workspace. Confirm the native store is open for writing by this PTY's tree. */
export async function ownsDiscoveredCloseSummary(
  cli: StoreCli,
  sessionId: string,
  pid: number | null,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onDiagnostic?: (reason: string) => void,
): Promise<boolean> {
  let reported = false
  const report = (reason: string) => {
    if (reported || signal?.aborted) return
    reported = true
    onDiagnostic?.(reason)
  }
  if (!['linux', 'darwin', 'win32'].includes(process.platform)) {
    report('unsupported-platform')
    return false
  }
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 1) {
    report('invalid-pid')
    return false
  }
  try {
    signal?.throwIfAborted()
    if (process.platform === 'win32') {
      const folders = storeFolders(cli, env)
      const ids = await windowsOwnedStoreIds(cli, folders.store, pid, signal, report, folders.presence)
      if (signal?.aborted) return false
      if (ids === null) { report('probe-error'); return false }
      if (ids.length === 0) { report('no-store-handle'); return false }
      if (ids.length > 1) { report('multiple-store-handles'); return false }
      if (ids[0] !== sessionId.toLowerCase()) { report('store-id-mismatch'); return false }
      return true
    }
    const roots = await canonicalRoots(cli, env)
    if (!roots) {
      report('root-resolve-failed')
      return false
    }
    const identify = storeIdentifier(cli, roots)
    const readOwners = process.platform === 'linux' ? linuxOwnedStores : macOwnedStores
    let byProcess = await readOwners([pid], identify, signal)
    if (byProcess.size === 0) {
      // The npm launchers can spawn the CLI binary as a child. Prefer the PTY process's own store when present.
      const pids = await ownedProcessIds(pid)
      if (!pids.delete(pid) || pids.size === 0) { report('no-store-handle'); return false }
      if (pids.size > 31) { report('too-many-descendants'); return false }
      byProcess = await readOwners([...pids], identify, signal)
    }
    const ids = cli === 'codex'
      ? await codexOwnerIds(new Map([...byProcess.values()].flatMap(files => [...files].map(([path, entry]) => [path, entry.id] as const))), signal)
      : antigravityOwnerIds(byProcess.values())
    signal?.throwIfAborted()
    if (ids.length === 0) { report('no-store-handle'); return false }
    if (ids.length > 1) { report('multiple-store-handles'); return false }
    if (ids[0] !== sessionId.toLowerCase()) { report('store-id-mismatch'); return false }
    return true
  } catch {
    report('probe-error')
    return false
  }
}
