import type { Terminal } from '@xterm/xterm'
import { SerializeAddon } from '@xterm/addon-serialize'
import type { TerminalSnapshot, TerminalViewHandoff } from '../main/tool-terminal.js'
import { isMac, isWindows } from './platform.js'
import { projectTerminal } from '../../vendor/myterminal/project-store.mjs'
import { DETACHED_TAB_MESSAGE, TERMINAL_HANDOFF_LIMIT } from '../main/tool-tabs.js'
import { installScrollAnchor } from './terminal-scroll-anchor.js'

export type Snapshot = Omit<TerminalSnapshot, 'status'> & { status: TerminalSnapshot['status'] | 'disconnected'; reconnectCountdown?: number | null; reconnectExhausted?: boolean }
type Listener = (id: string, value: string) => void

/** Translate the project-scoped bridge to MyTerminal's transport contract.
 * Terminal input, paste, focus, filtering and reconnect remain in MyTerminal. */
/**
 * How long to wait between reads of a tool terminal. Its output is pushed as it arrives; the read is the recovery path
 * and the status check, so a terminal nobody is looking at (another project's, or a hidden or minimized window) is read
 * less often, never not at all.
 */
export function toolTerminalPollDelay(active: boolean, pageHidden: boolean, settling = false): number {
  // A pane still waiting for its first history is read quickly wherever it is: that read is what fills it.
  return settling || (active && !pageHidden) ? 200 : 1000
}

export function createMyTerminalHost(profileId: string, id: string, changed: (state: Snapshot) => void, failed: (message: string) => void) {
  let active = false, stopped = false, cursor = 0, generation = '', status = '', connecting = false
  let epoch = 0, topologyRevision = 0, initialized = false
  const reconnectAttempts = { current: 0 }
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribeOutput: (() => void) | undefined
  const revisions = new Map<string, number>()
  const latestOutput = new Map<string, Snapshot>()
  const pendingOutput = new Map<string, Snapshot[]>()
  const grids = new Map<string, { cols: number; rows: number }>()
  let terminal: Terminal | null = null
  const views = new Map<string, { terminal: Terminal; seedLines?: (lines: string[]) => void }>()
  const scrollAnchors = new Map<string, { terminal: Terminal; dispose: () => void }>()
  const keepScroll = (term: Terminal | null, channel: string): void => {
    const installed = scrollAnchors.get(channel)
    if (installed?.terminal === term) return
    installed?.dispose()
    scrollAnchors.delete(channel)
    if (term?.element) scrollAnchors.set(channel, { terminal: term, dispose: installScrollAnchor(term).dispose })
  }
  const handoffs = new Map<string, TerminalViewHandoff>()
  const restoring = new Set<string>()
  let captureWork: Promise<TerminalViewHandoff[]> | null = null
  let capturePending: Map<string, Snapshot[]> | null = null
  const project = typeof window.copilotDesktop.myTerminal === 'function' ? projectTerminal(profileId) : null
  const children = new Map<string, { cursor: number; generation: string; status: string; initialized: boolean }>()
  const listeners = { data: new Set<Listener>(), close: new Set<Listener>(), error: new Set<Listener>(), ready: new Set<Listener>() }
  const call = (request: Record<string, unknown>, channel = id): Promise<unknown> => window.copilotDesktop.toolTerminal(profileId, { ...request, id: channel })
  const report = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    // The tab just moved to its own window (or back): this view is about to go, so its refused reads are not errors.
    if (!stopped && !message.includes(DETACHED_TAB_MESSAGE)) failed(message)
  }
  const subscribe = (event: keyof typeof listeners) => (listener: Listener) => { listeners[event].add(listener); return () => listeners[event].delete(listener) }
  const emit = (event: keyof typeof listeners, value = '', channel = id): void => { for (const listener of listeners[event]) listener(channel, value) }
  const connect = async (): Promise<{ error?: string }> => {
    if (connecting || stopped || !active) return {}
    const requestEpoch = epoch
    connecting = true
    try {
      const state = await call({ action: 'read' }) as Snapshot
      if (stopped || !active || requestEpoch !== epoch) return {}
      if (state.status !== 'running' && state.status !== 'starting') {
        const started = await call({ action: state.status === 'disconnected' ? 'start' : 'restart' }) as Snapshot
        if (stopped || !active || requestEpoch !== epoch) return {}
        if (started.status === 'error') return { error: started.error ?? 'Terminal failed' }
      }
      return {}
    } catch (error) {
      if (stopped || !active || requestEpoch !== epoch) return {}
      report(error); return { error: error instanceof Error ? error.message : String(error) }
    }
    finally { connecting = false }
  }
  // Reuse MyTerminal's onData path for every live pane, including hidden projects.
  // Cursors deduplicate the initial replay and any poll racing a pushed chunk.
  const consume = (next: Snapshot, channel = id): void => {
    const prior = channel === id ? { cursor, generation, status } : children.get(channel)
    if (!prior || (channel === id && !terminal)) return
    const becameReady = next.status === 'running' && (next.generation !== prior.generation || prior.status !== 'running')
    if (next.generation !== prior.generation) {
      if (prior.generation) emit('data', '\r\n[Reconnected]\r\n', channel)
      prior.generation = next.generation; prior.cursor = 0
    }
    if (next.cursor > prior.cursor) {
      if (next.start > prior.cursor) emit('data', '\r\n[Older terminal output was discarded]\r\n', channel)
      emit('data', next.output.slice(Math.max(0, prior.cursor - next.start)), channel)
      prior.cursor = next.cursor
    }
    if (next.status !== prior.status && next.status === 'exited') emit('close', '', channel)
    if (next.status !== prior.status && next.status === 'error') emit('error', next.error ?? 'Terminal failed', channel)
    prior.status = next.status
    if (channel === id) { cursor = prior.cursor; generation = prior.generation; status = prior.status }
    if (becameReady) {
      const grid = grids.get(channel)
      if (grid) send({ action: 'resize', ...grid }, channel)
      emit('ready', '', channel)
    }
  }
  const queue = (pending: Map<string, Snapshot[]>, channel: string, next: Snapshot): void => {
    const frames = pending.get(channel) ?? []
    frames.push(next)
    pending.set(channel, frames)
  }
  const replay = (next: Snapshot, channel = id): void => {
    if (capturePending) { queue(capturePending, channel, next); return }
    if (restoring.has(channel)) { queue(pendingOutput, channel, next); return }
    if (channel === id && !terminal) return
    const child = children.get(channel)
    if (channel === id ? initialized : child?.initialized) { consume(next, channel); return }
    const handoff = handoffs.get(channel), view = views.get(channel)
    if (handoff && !view) return
    if (handoff && view) {
      handoffs.delete(channel)
      if (handoff.generation === next.generation && handoff.cursor >= next.start && handoff.cursor <= next.cursor) {
        restoring.add(channel)
        view.terminal.reset()
        view.terminal.write(handoff.content, () => {
          restoring.delete(channel)
          if (stopped || views.get(channel) !== view) return
          if (view.seedLines) {
            const buffer = view.terminal.buffer.normal
            const lines: string[] = []
            for (let row = Math.max(0, buffer.length - 5_000); row < buffer.length; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? '')
            view.seedLines(lines)
          }
          if (channel === id) { cursor = handoff.cursor; generation = handoff.generation }
          else if (child) { child.cursor = handoff.cursor; child.generation = handoff.generation }
          // The read which triggered restoration may already have been superseded while xterm was writing.
          const latest = latestOutput.get(channel)
          if (latest && latest.generation !== next.generation) { wake(); return }
          replay(next, channel)
        })
        return
      }
    }
    // Establish a current snapshot before advancing the cursor with live output.
    // Merge overlap by absolute cursor; queued chunks can extend beyond the bounded replay.
    const queued = pendingOutput.get(channel) ?? []
    pendingOutput.delete(channel)
    for (const frame of [...queued.filter(frame => frame.generation === next.generation), next].sort((a, b) => a.start - b.start)) consume({ ...frame, status: next.status, ...(next.error ? { error: next.error } : {}) }, channel)
    if (channel === id) initialized = true
    else if (child) child.initialized = true
  }

  const capture = (): Promise<TerminalViewHandoff[]> => {
    if (captureWork) return captureWork
    capturePending = new Map()
    captureWork = Promise.all([...views].map(([channel, view]) => {
      const prior = channel === id ? { generation, cursor, initialized } : children.get(channel)
      if (!prior?.generation || !prior.initialized || restoring.has(channel)) return null
      const stamp = { id: channel, generation: prior.generation, cursor: prior.cursor }
      return new Promise<TerminalViewHandoff | null>(resolve => {
        const timeout = setTimeout(() => resolve(null), 1_200)
        view.terminal.write('', () => {
          clearTimeout(timeout)
          if (stopped || views.get(channel) !== view || capturePending === null) { resolve(null); return }
          try {
            const addon = new SerializeAddon()
            addon.activate(view.terminal)
            let lines = view.terminal.buffer.normal.length
            let content = addon.serialize({ scrollback: lines })
            while (new TextEncoder().encode(content).length > TERMINAL_HANDOFF_LIMIT && lines > 0) {
              lines = Math.floor(lines / 2)
              content = addon.serialize({ scrollback: lines })
            }
            addon.dispose()
            resolve(new TextEncoder().encode(content).length <= TERMINAL_HANDOFF_LIMIT ? { ...stamp, content } : null)
          } catch { resolve(null) }
        })
      })
    })).then(frames => frames.filter(frame => frame !== null)).finally(() => {
      const pending = capturePending
      capturePending = null
      captureWork = null
      if (!stopped && pending) for (const [channel, frames] of pending) for (const frame of frames) replay(frame, channel)
    })
    return captureWork
  }
  const currentRead = (next: Snapshot, revision: number | undefined, channel: string): Snapshot | null => {
    const latest = latestOutput.get(channel)
    // Output arriving during this read can supersede its transport, not just its cursor.
    if (revision !== revisions.get(channel) && latest && latest.generation !== next.generation) return null
    if (latest && latest.generation === next.generation && latest.cursor > next.cursor) return { ...next, status: latest.status }
    return next
  }
  const poll = async (): Promise<void> => {
    try {
      if (connecting || stopped) return
      const revision = revisions.get(id), topology = topologyRevision
      const response = await call({ action: 'read', cursor, generation }) as Snapshot
      if (stopped) return
      const next = currentRead(response, revision, id)
      if (next) {
        if (topology === topologyRevision) changed(next)
        replay(next)
      }
      for (const [channel, prior] of children) {
        const childRevision = revisions.get(channel)
        let response: Snapshot
        try { response = await call({ action: 'read', cursor: prior.cursor, generation: prior.generation }, channel) as Snapshot }
        catch (error) {
          const latest = await call({ action: 'read' }) as Snapshot
          if (latest.splitId !== channel) { disconnect(channel); continue }
          throw error
        }
        if (stopped || children.get(channel) !== prior) continue
        const child = currentRead(response, childRevision, channel)
        if (child) replay(child, channel)
      }
    } catch (error) { if (!stopped && active) report(error) }
    finally { if (!stopped) timer = setTimeout(() => { timer = undefined; void poll() }, toolTerminalPollDelay(active, pageHidden(), settling())) }
  }
  const pageHidden = (): boolean => typeof document !== 'undefined' && document.hidden
  const settling = (): boolean => (terminal !== null && !initialized) || [...children.values()].some(child => !child.initialized)
  // Shown again: read now, not at the end of a slow wait. A read already in flight schedules the next one itself.
  const wake = (): void => { if (timer && !stopped) { clearTimeout(timer); timer = undefined; void poll() } }
  const visibilityChanged = (): void => { if (!pageHidden()) wake() }
  const send = (request: Record<string, unknown>, channel = id): void => {
    if (!active && request.action !== 'resize') return
    const requestEpoch = epoch
    void call(request, channel).catch(error => {
      if (!active || requestEpoch !== epoch || stopped || String(error).includes(DETACHED_TAB_MESSAGE)) return
      if (channel === id) report(error)
      else if (children.has(channel)) emit('error', String(error), channel)
    })
  }
  const write = (channel: string, text: string): void => send({ action: 'write', text }, channel)
  const resize = (channel: string, cols: number, rows: number): void => {
    // xterm can fit before the first running snapshot. Keep that grid for the
    // native PTY and resend it to a replacement process even if xterm did not resize.
    const grid = { cols, rows }
    grids.set(channel, grid)
    const channelStatus = channel === id ? status : children.get(channel)?.status
    if (channelStatus === 'running') send({ action: 'resize', ...grid }, channel)
  }
  // Detaching a view does not close a project-owned process. Closing its tab does.
  const disconnect = (channel?: string): void => {
    if (channel && channel !== id) {
      children.delete(channel); pendingOutput.delete(channel); grids.delete(channel)
      topologyRevision++
    }
  }
  const attach = async (channel = id): Promise<{ error?: string }> => {
    const requestEpoch = epoch
    // View attachment survives hide/show. Authority for each poll is still checked independently.
    const child = channel === id ? undefined : { cursor: 0, generation: '', status: '', initialized: false }
    if (child) {
      children.set(channel, child)
      // A parent read captured before this attachment cannot remove the new pane from React.
      topologyRevision++
    }
    try {
      const state = await call({ action: 'read' }, channel) as Snapshot
      if (stopped) return {}
      if (child && children.get(channel) === child) child.status = state.status
      return !['running', 'starting'].includes(state.status) ? { error: state.error ?? `Terminal ${state.status}` } : {}
    } catch (error) { if (requestEpoch !== epoch || !active) return {}; report(error); return { error: String(error) } }
  }
  const presetKey = 'myterminal.filter-presets'
  const presets = (): Record<string, unknown>[] => {
    try { const value: unknown = JSON.parse(localStorage.getItem(presetKey) ?? '[]'); return Array.isArray(value) ? value.slice(0, 10) : [] } catch { return [] }
  }
  const savePresets = (value: Record<string, unknown>[]): Record<string, unknown>[] => { localStorage.setItem(presetKey, JSON.stringify(value)); return value }
  const storeState = { settings: { defaultFontSize: 14, defaultScrollback: 10000, colorizeByDefault: true, osc52ClipboardEnabled: false, loggingEnabled: false }, broadcastMode: false, tabs: [] }
  const store = project?.store ?? Object.assign(() => storeState, { getState: () => storeState })
  const api = {
    platform: isWindows ? 'win32' : isMac ? 'darwin' : 'linux',
    local: { spawn: attach, write, resize, disconnect },
    ssh: { connect: attach, write, resize, disconnect, onData: subscribe('data'), onClose: subscribe('close'), onError: subscribe('error'), onReady: subscribe('ready'), ping: (channel: string) => window.copilotDesktop.myTerminal(profileId, 'ssh:ping', [channel]) },
    clipboard: { writeText: (text: string) => window.copilotDesktop.copyText(text), readText: () => window.copilotDesktop.readClipboardText() },
    filterPresets: { getAll: async () => presets(), save: async (preset: Record<string, unknown>) => savePresets([...presets().filter(p => p.id !== preset.id), preset].slice(-10)), delete: async (key: string) => savePresets(presets().filter(p => p.id !== key)) },
    tunnel: { stopByChannel: disconnect },
    notify: { send: (title: string, body: string) => { if (Notification.permission === 'granted') new Notification(title, { body }) } },
    ...project?.api,
  }
  if (project) api.tunnel = { ...project.api.tunnel,
    start: (channel: string, key: string, config: object) => project.api.tunnel.start(channel, `${channel}-${key}`, config),
    stop: (key: string) => project.api.tunnel.stop(`${id}-${key}`),
    list: async () => (await project.api.tunnel.list()).filter((item: { channelId: string }) => item.channelId === id).map((item: { id: string }) => ({ ...item, id: item.id.slice(id.length + 1) })),
    stopByChannel: disconnect,
    onChanged: (listener: () => void) => window.copilotDesktop.onToolTunnelsChanged?.((profile, channel) => {
      if (profile === profileId && channel === id) listener()
    }),
  }
  return { api, store, openExternal: (url: string) => { void window.copilotDesktop.openExternalUrl(url).catch(report) }, backgroundLifecycle: true, cancelReconnect: () => send({ action: 'cancel-reconnect' }), broadcast: (text: string) => send({ action: 'broadcast', text }), reconnectAttempts, features: Boolean(project), backgroundLogging: Boolean(project), isActive: () => active, getTerminal: (channel = id) => views.get(channel)?.terminal ?? null, capture,
    onTerminal(term: Terminal | null, channel = id, seedLines?: (lines: string[]) => void) {
      if (channel === id) terminal = term
      keepScroll(term, channel)
      if (term) { views.set(channel, { terminal: term, ...(seedLines ? { seedLines } : {}) }); wake() }
      else views.delete(channel)
    },
    setActive(value: boolean) { if (active !== value) { epoch++; if (value) void project?.load().catch(report) }; const shown = value && !active; active = value; if (shown) wake() }, connect,
    start() {
      stopped = false
      unsubscribeOutput = window.copilotDesktop.onToolTerminalOutput?.((profile, next) => {
        if (stopped || profile !== profileId || (next.id !== id && !children.has(next.id))) return
        revisions.set(next.id, (revisions.get(next.id) ?? 0) + 1)
        latestOutput.set(next.id, next)
        if (capturePending) queue(capturePending, next.id, next)
        else if (next.id === id ? !initialized : !children.get(next.id)?.initialized) {
          if (next.id === id && !terminal) changed(next)
          queue(pendingOutput, next.id, next)
        } else consume(next, next.id)
      })
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibilityChanged)
      const received = window.copilotDesktop.toolTerminalHandoffRead?.(profileId, id)
      // The receiving xterms must mount with saved scrollback size and clipboard settings before replay.
      const settings = project?.load().catch(report)
      const history = received?.then(frames => {
        if (!stopped) for (const frame of frames) handoffs.set(frame.id, frame)
      }).catch(report)
      if (settings || history) void Promise.all([settings, history]).then(() => { if (!stopped) void poll() })
      else void poll()
    },
    stop() { stopped = true; for (const channel of [...scrollAnchors.keys()]) keepScroll(null, channel); unsubscribeOutput?.(); pendingOutput.clear(); if (timer) clearTimeout(timer); timer = undefined; if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibilityChanged) },
  }
}
