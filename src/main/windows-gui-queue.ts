import { createRequire } from 'node:module'

export interface GuiTicket {
  /** One-based, including the current owner. Only the first ticket may use the desktop. */
  position(): number
  close(): void
}

const SLOTS = 256
const BYTES = SLOTS * 4

function windowsApi() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
  const kernel = koffi.load('kernel32.dll')
  return {
    mutex: kernel.func('void * __stdcall CreateMutexW(void *, int, const char16_t *)'),
    release: kernel.func('int __stdcall ReleaseMutex(void *)'),
    mapping: kernel.func('void * __stdcall CreateFileMappingW(intptr_t, void *, uint32, uint32, uint32, const char16_t *)'),
    map: kernel.func('void * __stdcall MapViewOfFile(void *, uint32, uint32, uint32, size_t)'),
    unmap: kernel.func('int __stdcall UnmapViewOfFile(void *)'),
    event: kernel.func('void * __stdcall CreateEventW(void *, int, int, const char16_t *)'),
    signal: kernel.func('int __stdcall SetEvent(void *)'),
    wait: kernel.func('uint32 __stdcall WaitForSingleObject(void *, uint32)'),
    close: kernel.func('int __stdcall CloseHandle(void *)'),
    read: (view: unknown, slot: number) => koffi.decode(view, slot * 4, 'uint32') as number,
    write: (view: unknown, slot: number, value: number) => koffi.encode(view, slot * 4, 'uint32', value),
  }
}

let api: ReturnType<typeof windowsApi> | undefined

/** Local\ is scoped to the interactive Windows session, independent of profile, workspace and app install.
 * The mutex protects only synchronous registry operations. Wait order comes from sequence numbers,
 * never Windows mutex scheduling. A live ticket holds a signaled manual-reset event. If its process
 * dies the event disappears, so no PID checks, clock comparisons or stale lock files are needed. */
export function windowsGuiTicket(namespace = 'CopilotCliDesktop.GuiQueue.v1'): GuiTicket {
  const win = api ??= windowsApi()
  const name = 'Local\\' + namespace
  const mutex = win.mutex(null, 0, name + '.lock')
  if (!mutex) throw new Error('Cannot open the Windows GUI queue lock.')
  let mapping: unknown, view: unknown, event: unknown
  let slot = -1
  let closed = false

  function close(): void {
    if (closed) return
    closed = true
    if (event) win.close(event)
    if (view) win.unmap(view)
    if (mapping) win.close(mapping)
    win.close(mutex)
  }

  function scan(): number {
    if (closed) throw new Error('Windows GUI ticket is closed.')
    const result = win.wait(mutex, 100)
    // WAIT_ABANDONED also grants ownership. Each slot is published with a single aligned write.
    if (result !== 0 && result !== 0x80) throw new Error('Cannot lock the Windows GUI queue.')
    try {
      const own = slot < 0 ? Infinity : win.read(view, slot)
      let free = -1, last = 0, position = 1
      for (let i = 0; i < SLOTS; i++) {
        const order = win.read(view, i)
        if (order && order < own) {
          // An existing event keeps its state. A missing event opens unsignaled.
          const probe = win.event(null, 1, 0, name + '.' + i)
          if (!probe) throw new Error('Cannot check a Windows GUI ticket.')
          const state = win.wait(probe, 0)
          win.close(probe)
          if (state === 0) {
            last = Math.max(last, order)
            position++
            continue
          }
          if (state !== 0x102) throw new Error('Cannot verify a Windows GUI ticket.')
          win.write(view, i, 0)
        } else if (order) continue
        if (free < 0) free = i
      }
      if (slot < 0) {
        if (free < 0 || last === 0xffffffff) throw new Error('Windows GUI queue is full.')
        slot = free
        event = win.event(null, 1, 0, name + '.' + slot)
        if (!event || !win.signal(event)) throw new Error('Cannot reserve a Windows GUI ticket.')
        win.write(view, slot, last + 1)
      }
      return position
    } finally { win.release(mutex) }
  }

  try {
    mapping = win.mapping(-1, null, 4 /* PAGE_READWRITE */, 0, BYTES, name + '.slots')
    if (!mapping || !(view = win.map(mapping, 2 /* FILE_MAP_WRITE */, 0, 0, BYTES))) {
      throw new Error('Cannot open the Windows GUI queue.')
    }
    scan()
    return { position: scan, close }
  } catch (error) { close(); throw error }
}
