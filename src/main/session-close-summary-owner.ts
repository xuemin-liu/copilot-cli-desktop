import { execFile } from 'node:child_process'
import { readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep, win32 } from 'node:path'
import { promisify } from 'node:util'
import { antigravityDataRoot, codexSessionsRoot } from './agent-cli.js'
import { codexOwnerIds } from './codex-rollout.js'
import { isForkSessionId } from './copilot-rpc.js'
import { ownedProcessIds } from './process-tree.js'
import { windowsOwnedStoreIds } from './session-close-summary-windows.js'

type StoreCli = 'codex' | 'antigravity'
const run = promisify(execFile)

/** GetFinalPathNameByHandle returns extended DOS and UNC paths. */
function windowsNormalPath(file: string): string {
  if (/^\\\\\?\\UNC\\/i.test(file)) return '\\\\' + file.slice(8)
  return file.startsWith('\\\\?\\') ? file.slice(4) : file
}

export function storedId(cli: StoreCli, root: string, file: string, platform = process.platform): string | null {
  const windows = platform === 'win32'
  const path = windows ? windowsNormalPath(file) : file
  if (!(windows ? win32.isAbsolute(path) : isAbsolute(path))) return null
  const parts = (windows ? win32.relative(windowsNormalPath(root), path) : relative(root, path)).split(windows ? win32.sep : sep)
  const name = windows ? parts.at(-1)!.toLowerCase() : parts.at(-1)!
  let sessionId: string
  if (cli === 'codex') {
    if (parts.length !== 4 || !/^\d{4}$/.test(parts[0]!) || !parts.slice(1, 3).every(part => /^\d{2}$/.test(part))
      || !name.startsWith('rollout-') || !name.endsWith('.jsonl')) return null
    sessionId = name.slice(-42, -6)
  } else {
    if (parts.length !== 1 || !/\.(?:db|pb)$/.test(name)) return null
    sessionId = name.slice(0, -3)
  }
  return isForkSessionId(sessionId) ? sessionId.toLowerCase() : null
}

async function linuxOwnedStores(pids: readonly number[], identify: (path: string) => string | null, signal?: AbortSignal): Promise<Map<string, string>> {
  const stores = new Map<string, string>()
  for (const pid of pids) {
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
      const id = identify(target)
      if (!id) continue
      const info = await readFile(join(folder, 'fdinfo', descriptor), 'utf8').catch(() => '')
      const mode = Number.parseInt(/^flags:\s*([0-7]+)$/m.exec(info)?.[1] ?? '0', 8) & 3
      if ((mode === 1 || mode === 2) && await readlink(file).catch(() => '') === target) stores.set(target, id)
    }
  }
  return stores
}

async function macOwnedStores(pids: readonly number[], identify: (path: string) => string | null, signal?: AbortSignal): Promise<Map<string, string>> {
  const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-p', pids.join(','), '-F0fan'], {
    timeout: 2_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}),
  })
  const stores = new Map<string, string>()
  let writable = false
  for (const field of stdout.split('\0')) {
    const value = field.replace(/^\n/, '')
    if (value.startsWith('f') || value.startsWith('p')) writable = false
    if (value === 'aw' || value === 'au') writable = true
    if (!writable || !value.startsWith('n')) continue
    const path = value.slice(1)
    const id = identify(path)
    if (id) stores.set(path, id)
  }
  return stores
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
    const store = cli === 'codex' ? codexSessionsRoot(env) : join(antigravityDataRoot(env), 'conversations')
    if (process.platform === 'win32') {
      const ids = await windowsOwnedStoreIds(cli, store, pid, signal, report)
      if (signal?.aborted) return false
      if (ids === null) { report('probe-error'); return false }
      if (ids.length === 0) { report('no-store-handle'); return false }
      if (ids.length > 1) { report('multiple-store-handles'); return false }
      if (ids[0] !== sessionId.toLowerCase()) { report('store-id-mismatch'); return false }
      return true
    }
    let root: string
    try {
      root = await realpath(store)
    } catch {
      report('root-resolve-failed')
      return false
    }
    const identify = (path: string) => storedId(cli, root, path)
    const readOwners = process.platform === 'linux' ? linuxOwnedStores : macOwnedStores
    let stores = await readOwners([pid], identify, signal)
    if (stores.size === 0) {
      // The npm launchers can spawn the CLI binary as a child. Prefer the PTY process's own store when present.
      const pids = await ownedProcessIds(pid)
      if (!pids.delete(pid) || pids.size === 0) { report('no-store-handle'); return false }
      if (pids.size > 31) { report('too-many-descendants'); return false }
      stores = await readOwners([...pids], identify, signal)
    }
    const ids = cli === 'codex' ? await codexOwnerIds(stores, signal) : [...new Set(stores.values())]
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
