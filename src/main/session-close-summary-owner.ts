import { execFile } from 'node:child_process'
import { readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { antigravityDataRoot, codexSessionsRoot } from './agent-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import { ownedProcessIds } from './process-tree.js'

type StoreCli = 'codex' | 'antigravity'
const run = promisify(execFile)

function storedId(cli: StoreCli, root: string, file: string): string | null {
  if (!isAbsolute(file)) return null
  const parts = relative(root, file).split(sep)
  const name = parts.at(-1)!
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

async function linuxOwnedStores(pids: readonly number[], identify: (path: string) => string | null, signal?: AbortSignal): Promise<Set<string>> {
  const ids = new Set<string>()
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
      if ((mode === 1 || mode === 2) && await readlink(file).catch(() => '') === target) ids.add(id)
    }
  }
  return ids
}

async function macOwnedStores(pids: readonly number[], identify: (path: string) => string | null, signal?: AbortSignal): Promise<Set<string>> {
  const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-p', pids.join(','), '-F0fan'], {
    timeout: 2_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}),
  })
  const ids = new Set<string>()
  let writable = false
  for (const field of stdout.split('\0')) {
    const value = field.replace(/^\n/, '')
    if (value.startsWith('f') || value.startsWith('p')) writable = false
    if (value === 'aw' || value === 'au') writable = true
    if (!writable || !value.startsWith('n')) continue
    const id = identify(value.slice(1))
    if (id) ids.add(id)
  }
  return ids
}

/** Fresh tab discovery only knows the workspace. Confirm the native store is open for writing by this PTY's tree. */
export async function ownsDiscoveredCloseSummary(cli: StoreCli, sessionId: string, pid: number | null, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<boolean> {
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 1 || (process.platform !== 'linux' && process.platform !== 'darwin')) return false
  try {
    signal?.throwIfAborted()
    const store = cli === 'codex' ? codexSessionsRoot(env) : join(antigravityDataRoot(env), 'conversations')
    const root = await realpath(store)
    const identify = (path: string) => storedId(cli, root, path)
    const readOwners = process.platform === 'linux' ? linuxOwnedStores : macOwnedStores
    let ids = await readOwners([pid], identify, signal)
    if (ids.size === 0) {
      // The npm launchers can spawn the CLI binary as a child. Prefer the PTY process's own store when present.
      const pids = await ownedProcessIds(pid)
      if (!pids.delete(pid) || pids.size === 0 || pids.size > 31) return false
      ids = await readOwners([...pids], identify, signal)
    }
    signal?.throwIfAborted()
    return ids.size === 1 && ids.has(sessionId.toLowerCase())
  } catch {
    return false
  }
}
