import { createRequire } from 'node:module'

export interface ProcessWatchdogLease {
  release(): void
  /** Terminate the job even if its original child has already exited. */
  terminate?(): boolean
  /** Present on an armed Windows job. Includes the helper and its console host. */
  members?(): number[]
}

let failureReported = false
let failureReporter: (message: string) => void = message => console.error(message)

export function configureWindowsProcessWatchdogReporter(reporter: (message: string) => void): void {
  failureReporter = reporter
}

function reportFailure(error: unknown): void {
  if (failureReported) return
  failureReported = true
  failureReporter(`Windows child-process watchdog is unavailable: ${error instanceof Error ? error.message : String(error)}`)
}

/** Pass on what a helper process, whose own watchdog failed, already worded. */
export function reportWindowsProcessWatchdogFailure(message: string): void {
  failureReporter(message)
}

function loadJobApi() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
  const kernel = koffi.load('kernel32.dll')
  const basic = koffi.struct({
    PerProcessUserTimeLimit: 'int64', PerJobUserTimeLimit: 'int64', LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t', MaximumWorkingSetSize: 'size_t', ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr', PriorityClass: 'uint32', SchedulingClass: 'uint32',
  })
  const extended = koffi.struct({
    BasicLimitInformation: basic, IoInfo: koffi.array('uint64', 6),
    ProcessMemoryLimit: 'size_t', JobMemoryLimit: 'size_t', PeakProcessMemoryUsed: 'size_t', PeakJobMemoryUsed: 'size_t',
  })
  const setInfo = kernel.func('int __stdcall SetInformationJobObject(void *job, int infoClass, void *info, uint32_t size)')
  const emptyLimits = Buffer.alloc(koffi.sizeof(extended))
  const killOnClose = Buffer.from(emptyLimits)
  killOnClose.writeUInt32LE(0x2000, koffi.offsetof(basic, 'LimitFlags')) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  // The fixed prefix of SYSTEM_PROCESS_INFORMATION (winternl.h). The variable
  // thread array and image name are skipped using NextEntryOffset.
  const processPrefix = koffi.struct({
    next: 'uint32', threads: 'uint32', workingSetPrivate: 'int64', hardFaults: 'uint32',
    highWatermark: 'uint32', cycles: 'uint64', created: 'int64', user: 'int64', kernel: 'int64',
    nameLength: 'uint16', nameCapacity: 'uint16', nameBuffer: 'uintptr', priority: 'int32',
    pid: 'uintptr', parent: 'uintptr',
  })
  const pidOffset = koffi.offsetof(processPrefix, 'pid'), parentOffset = koffi.offsetof(processPrefix, 'parent')
  const createdOffset = koffi.offsetof(processPrefix, 'created')
  const prefixSize = koffi.sizeof(processPrefix)
  const query = koffi.load('ntdll.dll').func('int32 __stdcall NtQuerySystemInformation(uint32 infoClass, void *info, uint32 size, void *written)')
  let processBuffer = Buffer.alloc(1024 * 1024)
  const written = Buffer.alloc(4)
  let supportsBasicInventory = true
  function inventory(infoClass: number): number {
    for (;;) {
      const status = query(infoClass, processBuffer, processBuffer.length, written)
      const size = written.readUInt32LE()
      if (status === -1073741821 /* STATUS_INVALID_INFO_CLASS */ && infoClass === 252) return 0
      if (status === -1073741820 /* STATUS_INFO_LENGTH_MISMATCH */) {
        const capacity = Math.max(size + 65536, processBuffer.length * 2)
        if (capacity > 64 * 1024 * 1024) throw new Error('Process inventory exceeds size limit')
        processBuffer = Buffer.alloc(capacity)
        continue
      }
      if (status < 0 || !size || size > processBuffer.length) throw new Error(`Process inventory failed (NTSTATUS ${status})`)
      return size
    }
  }
  function* records(size: number, minimum: number): Generator<number> {
    for (let offset = 0; offset + minimum <= size;) {
      yield offset
      const step = processBuffer.readUInt32LE(offset)
      if (step === 0) return
      if (step < minimum) break
      offset += step
    }
    throw new Error('Incomplete process inventory')
  }
  const times = kernel.func('int __stdcall GetProcessTimes(void *process, void *created, void *exited, void *kernel, void *user)')
  const inJob = kernel.func('int __stdcall IsProcessInJob(void *process, void *job, void *result)')
  const lastError = kernel.func('uint32_t __stdcall GetLastError()')
  const wait = kernel.func('uint32_t __stdcall WaitForSingleObject(void *handle, uint32_t timeout)')
  const exitCode = kernel.func('int __stdcall GetExitCodeProcess(void *process, void *code)')
  const jobInfo = kernel.func('int __stdcall QueryInformationJobObject(void *job, int infoClass, void *info, uint32_t size, void *written)')
  const processInfo = koffi.load('ntdll.dll').func('int32 __stdcall NtQueryInformationProcess(void *process, uint32 infoClass, void *info, uint32 size, void *written)')
  const stride = koffi.sizeof('uintptr')
  return {
    members(job: unknown): number[] {
      for (let count = 32; count <= 65536; count *= 2) {
        const data = Buffer.alloc(8 + stride * count)
        if (jobInfo(job, 3 /* JobObjectBasicProcessIdList */, data, data.length, null)) {
          return Array.from({ length: data.readUInt32LE(4) }, (_, i) => data.readUInt32LE(8 + i * stride))
        }
        if (lastError() !== 234 /* ERROR_MORE_DATA */) break
      }
      throw new Error('Cannot list the terminal job')
    },
    consoleHost(handle: unknown): number {
      // ProcessConsoleHostProcess stores flags in the two low bits of the PID.
      const data = Buffer.alloc(stride)
      if (processInfo(handle, 49, data, stride, null) < 0) throw new Error('Cannot query the terminal console')
      return data.readUInt32LE() & ~3
    },
    create: kernel.func('void * __stdcall CreateJobObjectW(void *attributes, void *name)'),
    open: kernel.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    assign: kernel.func('int __stdcall AssignProcessToJobObject(void *job, void *process)'),
    terminate: kernel.func('int __stdcall TerminateJobObject(void *job, uint32_t exitCode)'),
    terminateProcess: kernel.func('int __stdcall TerminateProcess(void *process, uint32_t exitCode)'),
    close: kernel.func('int __stdcall CloseHandle(void *handle)'),
    lastError,
    mayHaveChildren(pid: number): boolean {
      // SystemBasicProcessInformation avoids collecting per-thread timing data.
      // Older Windows versions fall back to the full inventory.
      if (!supportsBasicInventory) return true
      const size = inventory(252)
      if (!size) { supportsBasicInventory = false; return true }
      const pointerSize = koffi.sizeof('uintptr')
      const parentOffset = 2 * pointerSize // NextEntryOffset, UniqueProcessId, InheritedFromUniqueProcessId
      for (const offset of records(size, parentOffset + pointerSize)) {
        if (processBuffer.readUInt32LE(offset + parentOffset) === pid) return true
      }
      return false
    },
    processes(): Map<number, ProcessIdentity[]> {
      const size = inventory(5 /* SystemProcessInformation */)
      const children = new Map<number, ProcessIdentity[]>()
      for (const offset of records(size, prefixSize)) {
        // Windows process IDs fit in a DWORD even in a pointer-sized field.
        const pid = processBuffer.readUInt32LE(offset + pidOffset)
        const parent = processBuffer.readUInt32LE(offset + parentOffset)
        const entry = { pid, created: processBuffer.readBigUInt64LE(offset + createdOffset) }
        const siblings = children.get(parent)
        if (siblings) siblings.push(entry)
        else children.set(parent, [entry])
      }
      return children
    },
    created(process: unknown): bigint {
      const created = Buffer.alloc(8), exited = Buffer.alloc(8), kernelTime = Buffer.alloc(8), user = Buffer.alloc(8)
      if (!times(process, created, exited, kernelTime, user)) throw new Error(`GetProcessTimes failed (${lastError()})`)
      return created.readBigUInt64LE()
    },
    /** Exited, or terminated and still being torn down: its handle is not signalled yet, but jobs already refuse it. */
    ending(process: unknown): boolean {
      if (wait(process, 0) === 0) return true
      const code = Buffer.alloc(4)
      return exitCode(process, code) !== 0 && code.readUInt32LE() !== 259 /* STILL_ACTIVE */
    },
    ended: (process: unknown): boolean => wait(process, 0) === 0,
    contains(job: unknown, process: unknown): boolean {
      const result = Buffer.alloc(4)
      if (!inJob(process, job, result)) throw new Error(`IsProcessInJob failed (${lastError()})`)
      return result.readUInt32LE() !== 0
    },
    setKillOnClose(job: unknown, enabled: boolean) {
      return setInfo(job, 9 /* JobObjectExtendedLimitInformation */, enabled ? killOnClose : emptyLimits, emptyLimits.length)
    },
  }
}

let jobApi: ReturnType<typeof loadJobApi> | undefined

/** Keep Windows from reusing a PID while an asynchronous tree stop is pending. */
export function pinWindowsProcess(pid: number): (() => void) | undefined {
  const api = jobApi ??= loadJobApi()
  const handle = api.open(0x1000, 0, pid)
  if (handle) return () => { api.close(handle) }
  return undefined
}

/** ConPTY itself stays in the job until its owner exits. Only an attached client needs that owner to stay alive. */
export function hasConsoleClient(members: readonly number[], helper: number): boolean {
  const api = jobApi ??= loadJobApi()
  for (const pid of members) {
    if (pid === helper) continue
    const handle = api.open(0x1000, 0, pid)
    if (!handle) continue
    try {
      const consolePid = api.consoleHost(handle)
      // The console host itself can report its creator (the helper).
      if (consolePid && consolePid !== helper && consolePid !== pid && members.includes(consolePid)) return true
    } finally { api.close(handle) }
  }
  return false
}

export interface ProcessIdentity { pid: number; created: bigint }

/** Snapshot with creation times so a recycled parent PID cannot adopt an older process. */
export function windowsProcessInventory(): Map<number, ProcessIdentity[]> {
  return (jobApi ??= loadJobApi()).processes()
}

/** Each inventory covers every descendant visible at that instant. Only newly
 * assigned parents need another pass for processes born before their assignment. */
export function enrollDescendants(root: ProcessIdentity, mayHaveChildren: (pid: number) => boolean,
  inventory: () => Map<number, ProcessIdentity[]>, enroll: (child: ProcessIdentity) => boolean): void {
  if (!mayHaveChildren(root.pid)) return
  let parents = [root]
  while (parents.length) {
    const children = inventory()
    const newlyAssigned: ProcessIdentity[] = []
    for (const parent of parents) {
      for (const entry of children.get(parent.pid) ?? []) {
        if (entry.pid === parent.pid || entry.created < parent.created || !enroll(entry)) continue
        parents.push(entry)
        newlyAssigned.push(entry)
      }
    }
    parents = newlyAssigned
  }
}

function assignExistingDescendants(api: ReturnType<typeof loadJobApi>, job: unknown, pid: number, root: unknown): void {
  // Keep the handles until the walk finishes so known parent IDs cannot be reused.
  const handles: unknown[] = []
  try {
    enrollDescendants({ pid, created: api.created(root) }, api.mayHaveChildren, api.processes, entry => {
      const child = api.open(0x101101 /* query limited + synchronize + set quota + terminate */, 0, entry.pid)
      if (!child) {
        const error = api.lastError()
        if (error !== 87) reportFailure(`Could not open descendant ${entry.pid} (${error})`)
        return false
      }
      handles.push(child)
      try {
        // Check the sampled identity on the opened handle in case the PID was recycled.
        if (api.created(child) !== entry.created || api.contains(job, child)) return false
        if (!api.assign(job, child)) {
          const error = api.lastError()
          if (!api.ending(child)) throw new Error(`Could not assign descendant ${entry.pid} (${error})`)
        }
        return true
      } catch (error) { reportFailure(error); return false }
    })
  } finally { for (const handle of handles) api.close(handle) }
}

/** What ending a process tree needs from Windows. Tests stand in for it. */
export interface ProcessTreeSystem {
  /** A handle, or null when the process does not exist or may not be ended. */
  open(pid: number): unknown
  created(process: unknown): bigint
  /** Exited, or on its way out. */
  ending(process: unknown): boolean
  ended(process: unknown): boolean
  terminate(process: unknown): boolean
  close(process: unknown): void
  processes(): Map<number, ProcessIdentity[]>
}

/** Rounds of looking for processes that were born while the tree was being ended. */
const MAX_KILL_ROUNDS = 10
const KILL_WAIT_MS = 5_000

/**
 * End a process and its descendants, as `taskkill /T /F` does, without having to start a program. Like `taskkill`, it does
 * nothing for a root that has already exited, even if children of it are still running.
 *
 * True only when the root is gone because of this. It throws only while nothing has been ended yet: after that, looking the
 * tree up again by number could reach an unrelated process that was given the same ID.
 */
export async function endProcessTree(pid: number, system: ProcessTreeSystem): Promise<boolean> {
  // Every handle stays open until the end. Windows does not reuse the ID of a process while someone holds a handle to it.
  const tree: (ProcessIdentity & { handle: unknown })[] = []
  const stillThere = (handle: unknown, created: bigint): boolean => {
    try { return system.created(handle) === created && !system.ending(handle) } catch { return false }
  }
  const findNew = (): typeof tree => {
    const children = system.processes()
    const known = tree.length
    // The loop also visits what it adds.
    for (const parent of tree) {
      for (const child of children.get(parent.pid) ?? []) {
        if (child.created < parent.created || tree.some(({ pid }) => pid === child.pid)) continue
        const handle = system.open(child.pid)
        if (!handle) continue
        // The ID may belong to another process by now.
        if (stillThere(handle, child.created)) tree.push({ ...child, handle })
        else system.close(handle)
      }
    }
    return tree.slice(known)
  }
  const root = system.open(pid)
  if (!root) return false
  try {
    // A process that exited can still be opened while anyone, such as the Node object that started it, holds a handle.
    if (system.ending(root)) return false
    tree.push({ pid, created: system.created(root), handle: root })
    let found = findNew()
    if (!system.terminate(root)) return false
    try {
      for (let round = 0; round === 0 || found.length; round++) {
        for (const { handle } of found) system.terminate(handle)
        if (round === MAX_KILL_ROUNDS) break
        await new Promise(resolve => setImmediate(resolve))
        found = findNew()
      }
    } catch { /* The inventory failed. Finish with the processes already found. */ }
    const deadline = performance.now() + KILL_WAIT_MS
    while (tree.some(({ handle }) => !system.ended(handle)) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    return system.ended(root)
  } finally {
    for (const { handle } of tree) system.close(handle)
    if (!tree.length) system.close(root)
  }
}

/** See `endProcessTree`. Throws, with nothing ended, when the Windows functions are unavailable. */
export async function endWindowsProcessTree(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0xffffffff) return false
  const { open, created, ending, ended, terminateProcess, close, processes } = jobApi ??= loadJobApi()
  return endProcessTree(pid, {
    open: id => open(0x101001 /* query limited + synchronize + terminate */, 0, id),
    created, ending, ended, close, processes,
    terminate: process => terminateProcess(process, 1) !== 0,
  })
}

/** The owner keeps the sole job handle. Windows closes it even on abrupt owner death. */
export function startWindowsProcessWatchdog(pid: number): ProcessWatchdogLease {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0xffffffff) throw new Error('Invalid watchdog process ID')
  try {
    const api = jobApi ??= loadJobApi()
    const processHandle = api.open(0x101101 /* query limited + synchronize + set quota + terminate */, 0, pid)
    if (!processHandle) {
      const error = api.lastError()
      if (error === 87) return { release() {} } // The child exited before OpenProcess.
      throw new Error(`OpenProcess failed (${error})`)
    }
    try {
      const job = api.create(null, null)
      if (!job) throw new Error(`CreateJobObject failed (${api.lastError()})`)
      if (!api.setKillOnClose(job, true)) {
        const error = api.lastError()
        api.close(job)
        throw new Error(`SetInformationJobObject failed (${error})`)
      }
      if (!api.assign(job, processHandle)) {
        const error = api.lastError()
        api.close(job)
        if (api.ending(processHandle)) return { release() {} } // Already exited or exiting.
        throw new Error(`Could not assign the process to a kill-on-close job (${error})`)
      }
      // Preserve the root's lease even if an inaccessible descendant prevents
      // complete enrollment; closing this armed job here would kill the session.
      try { assignExistingDescendants(api, job, pid, processHandle) } catch (error) { reportFailure(error) }
      let released = false
      return { members: () => released ? [] : api.members(job), terminate: () => !released && api.terminate(job, 1) !== 0, release() {
        if (released) return
        // Disarm before closing so that a normal release preserves surviving descendants.
        if (!api.setKillOnClose(job, false)) { reportFailure(`Could not disarm the job (${api.lastError()})`); return }
        api.close(job)
        released = true
      } }
    } finally { api.close(processHandle) }
  } catch (error) {
    reportFailure(error)
    return { release() {} }
  }
}
