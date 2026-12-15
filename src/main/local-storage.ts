import { constants, type BigIntStats, type Dir } from 'node:fs'
import { lstat, open, opendir, type FileHandle } from 'node:fs/promises'
import { isLocalFilesystemPath } from './external-targets.js'
import { hostPath, samePath } from './host-path.js'
import { realPathNative } from './real-path.js'

const stores = [
  { category: 'checkpoints', name: 'checkpoints', directory: true },
  { category: 'sessionMetadata', name: 'desktop.json', directory: false },
  { category: 'logs', name: 'logs', directory: true },
] as const

export type LocalStorageCategory = typeof stores[number]['category']
export interface LocalStorageSize {
  status: 'complete' | 'partial' | 'unavailable' | 'timed-out'
  bytes: number | null
}
export type LocalStorageResult = { status: 'busy' | 'checkpoint-update' } | {
  status: 'measured'
  measuredAt: number
  categories: Record<LocalStorageCategory, LocalStorageSize>
  totalBytes: number | null
}

const filesystem = {
  info: (path: string) => lstat(path, { bigint: true }),
  open,
  opendir: (path: string) => opendir(path),
  realpath: realPathNative,
}

interface Options {
  files?: typeof filesystem
  timeoutMs?: number
  maxEntries?: number
  maxDepth?: number
}

const unavailable: LocalStorageSize = { status: 'unavailable', bytes: null }
const missing: LocalStorageSize = { status: 'complete', bytes: 0 }
type MeasuredSizes = Partial<Record<LocalStorageCategory, LocalStorageSize>>
interface ObservedEntry { ino: bigint; fileBytes: bigint | null }

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function sameDirectory(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.isDirectory() && actual.dev === expected.dev && actual.ino !== 0n && actual.ino === expected.ino
}

class DirectoryChanged extends Error {}
class DirectoryMissing extends DirectoryChanged {}

function measuredResult(sizes: MeasuredSizes, timedOut: boolean): LocalStorageResult {
  const fallback: LocalStorageSize = timedOut ? { status: 'timed-out', bytes: null } : unavailable
  const categories = {
    checkpoints: sizes.checkpoints ?? fallback,
    sessionMetadata: sizes.sessionMetadata ?? fallback,
    logs: sizes.logs ?? fallback,
  }
  const known = Object.values(categories).flatMap(size => size.bytes === null ? [] : [size.bytes])
  return {
    status: 'measured',
    measuredAt: Date.now(),
    categories,
    totalBytes: known.length ? known.reduce((sum, bytes) => sum + bytes, 0) : null,
  }
}

async function scanStorage(userData: string, sizes: MeasuredSizes, signal: AbortSignal, options: Options): Promise<void> {
  const { files = filesystem, maxDepth = 32, maxEntries = 500_000 } = options
  if (!hostPath.isAbsolute(userData) || !isLocalFilesystemPath(userData)) return
  const profileInfo = await files.info(userData)
  signal.throwIfAborted()
  if (!profileInfo.isDirectory()) return
  // The OS may give userData a platform alias such as /var on macOS. Only paths beneath this
  // canonical profile are inspected. A mounted profile can look local to the filesystem API.
  const root = await files.realpath(userData)
  signal.throwIfAborted()
  if (!isLocalFilesystemPath(root)) return

  let remaining = maxEntries
  // Every accepted entry is on the profile's device, so its inode identifies the file.
  const countedFiles = new Map<bigint, { linked: boolean; size: bigint; owner: LocalStorageCategory }>()

  async function verifyDirectory(path: string, canonical: string, expected: BigIntStats): Promise<BigIntStats> {
    signal.throwIfAborted()
    try {
      const info = await files.info(path)
      signal.throwIfAborted()
      if (sameDirectory(info, expected) && samePath(await files.realpath(path), canonical)) {
        signal.throwIfAborted()
        return info
      }
    } catch (error) {
      if (signal.aborted) throw error
      if (isMissing(error)) throw new DirectoryMissing()
    }
    throw new DirectoryChanged()
  }

  // A later store can see a change either when counting an alias or when verifying it.
  // Keep the original estimate, but flag the row that owns those bytes as well.
  function consistentFile(entry: BigIntStats, duplicate: boolean): boolean {
    const prior = countedFiles.get(entry.ino)
    if (!prior) return true
    const linked = entry.nlink > 1n
    if (prior.size === entry.size && prior.linked === linked && (!duplicate || linked)) return true
    const owner = sizes[prior.owner]
    if (owner) sizes[prior.owner] = { ...owner, status: 'partial' }
    return false
  }

  async function unchangedStoreEntry(path: string, expected: BigIntStats | null): Promise<boolean> {
    try {
      const current = await files.info(path)
      signal.throwIfAborted()
      return expected !== null && current.isFile() && current.dev === expected.dev
        && current.ino === expected.ino && consistentFile(current, false) && current.size === expected.size
    } catch (error) {
      if (signal.aborted) throw error
      return expected === null && isMissing(error)
    }
  }

  async function scanStore(store: typeof stores[number]): Promise<LocalStorageSize> {
    await verifyDirectory(root, root, profileInfo)
    const path = hostPath.join(root, store.name)
    const info = await files.info(path).catch((error: unknown) => {
      if (isMissing(error)) return null
      throw error
    })
    signal.throwIfAborted()
    if (!info) {
      const stillMissing = await unchangedStoreEntry(path, null)
      await verifyDirectory(root, root, profileInfo)
      return stillMissing ? missing : { status: 'partial', bytes: 0 }
    }
    if (info.dev !== profileInfo.dev || (store.directory ? !info.isDirectory() : !info.isFile())) return unavailable

    let bytes = 0n
    let partial = false
    const addedFiles: bigint[] = []
    const directories: { path: string; info: BigIntStats; entries: Map<string, ObservedEntry> }[] = []

    function forgetFiles(offset: number): void {
      while (addedFiles.length > offset) countedFiles.delete(addedFiles.pop()!)
    }

    function countFile(entry: BigIntStats): void {
      if (entry.ino === 0n) {
        partial = true
        return
      }
      const linked = entry.nlink > 1n
      if (countedFiles.has(entry.ino)) {
        // A singly linked inode observed a second time may have moved during log rotation.
        if (!consistentFile(entry, true)) partial = true
        return
      }
      countedFiles.set(entry.ino, { linked, size: entry.size, owner: store.category })
      addedFiles.push(entry.ino)
      bytes += entry.size
    }

    async function scanDirectory(path: string, canonical: string, expected: BigIntStats, depth: number): Promise<void> {
      if (depth > maxDepth) {
        partial = true
        return
      }
      const startingBytes = bytes
      const startingFiles = addedFiles.length
      try {
        await walkDirectory(path, canonical, expected, depth)
      } catch (error) {
        if (depth === 0 || !(error instanceof DirectoryMissing)) throw error
        // Pruning can remove a directory that was already being walked. Keep the verified siblings.
        forgetFiles(startingFiles)
        bytes = startingBytes
        partial = true
      }
    }

    async function sameEntries(directory: Dir, path: string, observed: Map<string, ObservedEntry>): Promise<boolean> {
      while (observed.size) {
        signal.throwIfAborted()
        const entry = await directory.read()
        signal.throwIfAborted()
        if (!entry) return false
        const before = observed.get(entry.name)
        if (!before) return false
        const current = await files.info(hostPath.join(path, entry.name))
        signal.throwIfAborted()
        if (current.dev !== profileInfo.dev || current.ino !== before.ino
          || (current.isFile() && !consistentFile(current, false))
          || (current.isFile() ? current.size : null) !== before.fileBytes) return false
        observed.delete(entry.name)
      }
      signal.throwIfAborted()
      return await directory.read() === null
    }

    async function inDirectory<T>(
      path: string, canonical: string, expected: BigIntStats, inspect: (dir: Dir, childRoot: string) => Promise<T>,
    ): Promise<T> {
      await verifyDirectory(path, canonical, expected)
      let handle: FileHandle | undefined
      let dir: Dir | undefined
      let childRoot = path
      try {
        if (process.platform === 'linux') {
          handle = await files.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          signal.throwIfAborted()
          if (!sameDirectory(await handle.stat({ bigint: true }), expected)) throw new DirectoryChanged()
          signal.throwIfAborted()
          // Keep enumeration and descendant lookups on the verified open directory when procfs is available.
          const anchored = `/proc/self/fd/${handle.fd}`
          dir = await files.opendir(anchored).catch(() => undefined)
          if (dir) childRoot = anchored
        }
        signal.throwIfAborted()
        dir ??= await files.opendir(path)
        await verifyDirectory(path, canonical, expected)
        return await inspect(dir, childRoot)
      } finally {
        try {
          await dir?.close()
        } finally {
          await handle?.close()
        }
      }
    }

    async function verifyDirectoryTimestamps(path: string, canonical: string, expected: BigIntStats): Promise<void> {
      const after = await verifyDirectory(path, canonical, expected)
      if (after.mtimeNs !== expected.mtimeNs || after.ctimeNs !== expected.ctimeNs) partial = true
    }

    async function walkDirectory(path: string, canonical: string, expected: BigIntStats, depth: number): Promise<void> {
      const observed = new Map<string, ObservedEntry>()
      let opened = false
      try {
        await inDirectory(path, canonical, expected, async (dir, childRoot) => {
          opened = true
          while (true) {
            signal.throwIfAborted()
            const entry = await dir.read()
            signal.throwIfAborted()
            if (!entry) break
            if (remaining === 0) {
              partial = true
              break
            }
            remaining--
            const child = hostPath.join(childRoot, entry.name)
            const childInfo = await files.info(child).catch(() => {
              partial = true
              return null
            })
            signal.throwIfAborted()
            // Log rotation and checkpoint pruning may remove entries after enumeration.
            if (!childInfo) continue
            if (childInfo.dev !== profileInfo.dev) partial = true
            else if (childInfo.isFile()) countFile(childInfo)
            else if (childInfo.isDirectory()) await scanDirectory(child, hostPath.join(canonical, entry.name), childInfo, depth + 1)
            else partial = true
            if (!partial) observed.set(entry.name, {
              ino: childInfo.ino,
              fileBytes: childInfo.isFile() ? childInfo.size : null,
            })
          }
        })
      } catch (error) {
        if (signal.aborted || error instanceof DirectoryChanged || (depth === 0 && !opened)) throw error
        partial = true
      }
      await verifyDirectoryTimestamps(path, canonical, expected)
      if (!partial) directories.push({ path: canonical, info: expected, entries: observed })
    }

    // Recheck every directory only after collecting the category. A prune can change an early
    // child while a later sibling is scanned, and timestamps alone can miss changes.
    async function verifyStore(): Promise<void> {
      for (const directory of directories) {
        if (partial) return
        const { path, info, entries } = directory
        try {
          const unchanged = await inDirectory(path, path, info, (dir, childRoot) => sameEntries(dir, childRoot, entries))
          if (!unchanged) partial = true
          await verifyDirectoryTimestamps(path, path, info)
        } catch (error) {
          // This pass only verifies earlier observations. A replaced directory cannot add bytes.
          if (signal.aborted) throw error
          partial = true
        }
      }
    }

    try {
      if (store.directory) {
        await scanDirectory(path, path, info, 0)
        await verifyStore()
      } else {
        countFile(info)
        if (!partial && !await unchangedStoreEntry(path, info)) partial = true
      }
      await verifyDirectory(root, root, profileInfo)
    } catch (error) {
      forgetFiles(0)
      throw error
    }
    return { status: partial ? 'partial' : 'complete', bytes: Number(bytes) }
  }

  for (const store of stores) {
    signal.throwIfAborted()
    sizes[store.category] = await scanStore(store).catch((error: unknown) => {
      if (signal.aborted) throw error
      return unavailable
    })
  }
}

/** A deadline answers the caller without starting another walk while any outstanding filesystem call drains. */
export function createLocalStorageMeasure(userData: () => string, options: Options = {}): (revision?: number) => Promise<LocalStorageResult> {
  let active: { result: Promise<LocalStorageResult>; signal: AbortSignal; revision: number } | undefined
  return (revision = 0) => {
    // A request after a data change cannot reuse the walk that began before it.
    if (active) return active.signal.aborted || active.revision !== revision ? Promise.resolve({ status: 'busy' }) : active.result
    const controller = new AbortController()
    const sizes: MeasuredSizes = {}
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<LocalStorageResult>(resolve => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(measuredResult(sizes, true))
      }, options.timeoutMs ?? 20_000)
    })
    const walk = Promise.resolve()
      .then(() => scanStorage(userData(), sizes, controller.signal, options))
      .catch(() => { /* Unmeasured categories are unavailable unless the deadline elapsed. */ })
      .then(() => measuredResult(sizes, controller.signal.aborted))
      .finally(() => {
        clearTimeout(timer)
        active = undefined
      })
    const result = Promise.race([walk, timeout])
    active = { result, signal: controller.signal, revision }
    return result
  }
}
