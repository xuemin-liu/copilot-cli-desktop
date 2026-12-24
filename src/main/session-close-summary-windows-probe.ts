import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { codexOwnerIds } from './codex-rollout.js'
import { antigravityOwnerIds, missingFolder, storeIdentifier, type StoreEvidence, type StoreIdentifier, type StoreRoots } from './session-close-summary-owner.js'
import type { WindowsStoreProbe } from './session-close-summary-windows.js'
import {
  classifyWindowsProbeError,
  runWindowsStoreProbeWithRetry,
  WindowsProbeError,
  type WindowsStoreProbeOutcome,
} from './session-close-summary-windows-retry.js'
import { enrollDescendants, windowsProcessInventory } from './windows-process-watchdog.js'

const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
const kernel = koffi.load('kernel32.dll')
const ntdll = koffi.load('ntdll.dll')
const openProcess = kernel.func('void * __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)')
const currentProcess = kernel.func('void * __stdcall GetCurrentProcess()')
const closeHandle = kernel.func('int __stdcall CloseHandle(void *handle)')
const processTimes = kernel.func('int __stdcall GetProcessTimes(void *process, void *created, void *exited, void *kernel, void *user)')
const wait = kernel.func('uint32 __stdcall WaitForSingleObject(void *handle, uint32 timeout)')
const lastError = kernel.func('uint32 __stdcall GetLastError()')
const createFile = kernel.func('void * __stdcall CreateFileW(str16 path, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, void *templateFile)')
const duplicate = kernel.func('int __stdcall DuplicateHandle(void *source, uintptr value, void *target, _Out_ void **handle, uint32 access, int inherit, uint32 options)')
const fileType = kernel.func('uint32 __stdcall GetFileType(void *handle)')
const fileInfo = kernel.func('int __stdcall GetFileInformationByHandle(void *handle, void *info)')
const finalPath = kernel.func('uint32 __stdcall GetFinalPathNameByHandleW(void *handle, void *buffer, uint32 length, uint32 flags)')
const queryProcess = ntdll.func('int32 __stdcall NtQueryInformationProcess(void *process, uint32 infoClass, void *buffer, uint32 size, void *written)')
const queryObject = ntdll.func('int32 __stdcall NtQueryObject(void *handle, uint32 infoClass, void *buffer, uint32 size, void *written)')

const PROCESS_ACCESS = 0x100440 // SYNCHRONIZE | PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE
const WRITE_ACCESS = 0x6 // FILE_WRITE_DATA | FILE_APPEND_DATA
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
const MAX_FILE_CANDIDATES = 2048
const MAX_DESCENDANTS = 31
const pointerSize = koffi.sizeof('uintptr')

// PROCESS_HANDLE_SNAPSHOT_INFORMATION begins with two ULONG_PTR values, followed
// by PROCESS_HANDLE_TABLE_ENTRY_INFO records (three pointers and four ULONGs).
const headerSize = 2 * pointerSize
const entrySize = 3 * pointerSize + 16

function pointerAt(buffer: Buffer, offset: number): bigint {
  return pointerSize === 8 ? buffer.readBigUInt64LE(offset) : BigInt(buffer.readUInt32LE(offset))
}

function* handles(process: unknown): Generator<{ value: bigint; access: number; type: number }> {
  let buffer = Buffer.alloc(64 * 1024)
  const written = Buffer.alloc(4)
  for (;;) {
    const status = queryProcess(process, 51 /* ProcessHandleInformation */, buffer, buffer.length, written)
    if (status === -1073741820 /* STATUS_INFO_LENGTH_MISMATCH */ || status === -1073741789 /* STATUS_BUFFER_TOO_SMALL */) {
      const size = Math.max(buffer.length * 2, written.readUInt32LE() + 4096)
      if (size > MAX_SNAPSHOT_BYTES) throw new WindowsProbeError('too-many-handles', 'Handle snapshot exceeds size limit')
      buffer = Buffer.alloc(size)
      continue
    }
    if (status < 0) throw new WindowsProbeError('handle-query-failed', 'Could not query process handles')
    break
  }
  const size = written.readUInt32LE()
  if (size < headerSize || size > buffer.length) throw new WindowsProbeError('handle-query-failed', 'Incomplete handle snapshot')
  const count = pointerAt(buffer, 0)
  if (count > BigInt(Math.floor((size - headerSize) / entrySize))) throw new WindowsProbeError('handle-query-failed', 'Incomplete handle snapshot')
  for (let i = 0; i < Number(count); i++) {
    const offset = headerSize + i * entrySize
    yield { value: pointerAt(buffer, offset), access: buffer.readUInt32LE(offset + 3 * pointerSize),
      type: buffer.readUInt32LE(offset + 3 * pointerSize + 4) }
  }
}

/** Object type indices vary by boot. Determine File from our own known disk handle. */
function fileObjectType(): number {
  const file = createFile(process.execPath, 0x80 /* FILE_READ_ATTRIBUTES */, 7, null, 3 /* OPEN_EXISTING */, 0, null)
  if (!file || BigInt.asIntN(pointerSize * 8, koffi.address(file)) === -1n) {
    throw new WindowsProbeError('probe-error', 'Could not identify file handle type')
  }
  try {
    const value = koffi.address(file)
    for (const entry of handles(currentProcess())) if (entry.value === value) return entry.type
    throw new WindowsProbeError('probe-error', 'Could not identify file handle type')
  } finally { closeHandle(file) }
}

function alive(process: unknown): boolean {
  const status = wait(process, 0)
  if (status === 258 /* WAIT_TIMEOUT */) return true
  if (status === 0 /* WAIT_OBJECT_0 */) return false
  throw new WindowsProbeError('probe-error', 'Could not check process state')
}

function created(process: unknown): bigint {
  const time = Buffer.alloc(8)
  if (!processTimes(process, time, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) {
    throw new WindowsProbeError('handle-query-failed', 'Could not identify process')
  }
  return time.readBigUInt64LE()
}

function writableDiskPath(handle: unknown): string | null {
  // The snapshot is only a filter: the original handle slot could have been
  // reused. Verify actual access on the same duplicate whose path we inspect.
  const basic = Buffer.alloc(56) // PUBLIC_OBJECT_BASIC_INFORMATION
  if (queryObject(handle, 0 /* ObjectBasicInformation */, basic, basic.length, Buffer.alloc(4)) < 0) {
    throw new WindowsProbeError('handle-query-failed', 'Could not verify file access')
  }
  if (!(basic.readUInt32LE(4) & WRITE_ACCESS) || fileType(handle) !== 1 /* FILE_TYPE_DISK */) return null
  const info = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION
  if (!fileInfo(handle, info)) throw new WindowsProbeError('handle-query-failed', 'Could not verify file attributes')
  if (info.readUInt32LE(0) & 0x10 /* FILE_ATTRIBUTE_DIRECTORY */) return null
  const path = Buffer.alloc(32768 * 2)
  const length = finalPath(handle, path, path.length / 2, 0 /* FILE_NAME_NORMALIZED | VOLUME_NAME_DOS */)
  if (!length || length >= path.length / 2) throw new WindowsProbeError('handle-query-failed', 'Could not resolve file path')
  return path.toString('utf16le', 0, length * 2)
}

function readStores(process: unknown, type: number, identify: StoreIdentifier): Map<string, StoreEvidence> {
  const stores = new Map<string, StoreEvidence>()
  let count = 0
  try {
    for (const entry of handles(process)) {
      if (entry.type !== type || !(entry.access & WRITE_ACCESS)) continue
      if (++count > MAX_FILE_CANDIDATES) throw new WindowsProbeError('too-many-handles', 'Session owner has too many file handles to verify')
      const out: unknown[] = [null]
      if (!duplicate(process, entry.value, currentProcess(), out, 0, 0, 2 /* DUPLICATE_SAME_ACCESS */)) {
        if (lastError() === 6 /* ERROR_INVALID_HANDLE */) continue // Closed since the snapshot.
        throw new WindowsProbeError('handle-query-failed', 'Could not inspect file handle')
      }
      try {
        const path = writableDiskPath(out[0])
        const evidence = path && identify(path)
        if (evidence && path) stores.set(path, evidence)
      } finally { closeHandle(out[0]) }
    }
  } catch (error) {
    // A process that exited during the probe can no longer hold a store.
    if (alive(process)) throw error
    return new Map()
  }
  return alive(process) ? stores : new Map()
}

async function ownsStores(cli: 'codex' | 'antigravity', roots: StoreRoots, pid: number): Promise<WindowsStoreProbeOutcome> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0xffffffff) return { ids: [], reason: 'invalid-pid' }
  const identify = storeIdentifier(cli, roots, 'win32')
  const open = (id: number, bag: unknown[]) => {
    const process = openProcess(PROCESS_ACCESS, 0, id)
    if (!process) {
      if (lastError() === 87 /* ERROR_INVALID_PARAMETER */) return null
      throw new WindowsProbeError('process-open-failed', 'Could not open process')
    }
    // Retain every opened process, even if it exits, to prevent PID reuse
    // during the ancestry walk.
    bag.push(process)
    return alive(process) ? process : null
  }
  const ownerHandles: unknown[] = []
  try {
    const owner = open(pid, ownerHandles)
    if (!owner) return { ids: [], reason: 'owner-exited' }
    const identity = { pid, created: created(owner) }
    const type = fileObjectType()
    // One evidence map per process. Attempt-local, so a failed attempt leaves nothing behind.
    let processes: Map<string, StoreEvidence>[] = []
    const ownerIds = (): string[] => cli === 'codex'
      ? [...new Set(processes.flatMap(files => [...files.values()].map(entry => entry.id)))]
      : antigravityOwnerIds(processes)
    const result = runWindowsStoreProbeWithRetry({
      isOwnerAlive: () => alive(owner),
      runAttempt: () => {
        const descendantHandles: unknown[] = []
        processes = []
        try {
          const own = readStores(owner, type, identify)
          if (own.size) {
            processes = [own]
            return ownerIds()
          }

          const inventory = windowsProcessInventory()
          const seen = new Set([pid])
          // enrollDescendants rejects children older than their apparent parent.
          // Use one snapshot and verify each opened handle still has that identity.
          enrollDescendants(identity, () => true, () => inventory, child => {
            if (seen.has(child.pid)) return false
            seen.add(child.pid)
            if (seen.size > MAX_DESCENDANTS + 1) {
              throw new WindowsProbeError('too-many-descendants', 'Session owner has too many descendants')
            }
            const process = open(child.pid, descendantHandles)
            if (!process || created(process) !== child.created) return false
            const files = readStores(process, type, identify)
            if (files.size) processes.push(files)
            return true
          })
          return ownerIds()
        } finally {
          for (const process of descendantHandles) closeHandle(process)
        }
      },
    })
    // Keep paths and potentially blocking metadata reads inside this killable helper.
    const stores = new Map(processes.flatMap(files => [...files].map(([path, entry]) => [path, entry.id] as const)))
    if (cli !== 'codex' || !result.ids?.length || stores.size < 2) return result
    const ids = await codexOwnerIds(stores)
    return alive(owner) ? { ids } : { ids: [], reason: 'owner-exited' }
  } finally {
    for (const process of ownerHandles) closeHandle(process)
  }
}

/** A folder that does not exist is absent (null). Any other failure cannot show what the folder holds. */
function canonical(folder: string | undefined): string | null {
  if (folder === undefined) return null
  try { return realpathSync.native(folder) } catch (error) {
    if (missingFolder(error)) return null
    throw error
  }
}

async function inspect({ cli, root, presenceRoot, pid }: WindowsStoreProbe): Promise<WindowsStoreProbeOutcome> {
  let roots: StoreRoots
  try {
    // Root resolution can also block on a network share, so it belongs inside
    // the same bounded process as the handle queries.
    roots = { store: canonical(root), presence: cli === 'antigravity' ? canonical(presenceRoot) : null }
  } catch {
    return { ids: null, reason: 'root-resolve-failed' }
  }
  if (roots.store === null && roots.presence === null) return { ids: null, reason: 'root-resolve-failed' }
  try {
    return await ownsStores(cli, roots, pid)
  } catch (error) {
    // A partial or inaccessible handle inventory cannot prove ownership.
    return { ids: null, reason: classifyWindowsProbeError(error) }
  }
}

if (process.parentPort) {
  const port = process.parentPort
  port.on('message', async event => port.postMessage(await inspect(event.data)))
} else {
  process.on('message', async request => process.send?.(await inspect(request as WindowsStoreProbe)))
  process.once('disconnect', () => process.exit())
}
