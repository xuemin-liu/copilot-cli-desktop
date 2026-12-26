import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { windowsGuiTicket, type GuiTicket } from './windows-gui-queue.js'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { DesktopControlError, DesktopEndpoint } from './desktop-endpoint.js'
import { join, win32 } from 'node:path'
import { constantTimeTokenEqual } from '../cli/runtime-core.js'
import { validateBrowserScreenshotPath } from '../cli/browser-control.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  appDisplayName, canStartPrograms, DESKTOP_BLOCK_MESSAGES, DESKTOP_FRAME_MAX_AGE_MS, desktopBlockReason, desktopFrameSize,
  DesktopRateLimiter, framePointToScreen, identityKey, intersectRect, isFrameId, isWindowId, maskInPatch, opaqueCover, parseDesktopChord, patchesMatch, patchRect, screenMaskRects, screenRectToFrame,
  rectContains, sameRect, subtractRects, validateDesktopText,
  type DesktopAppIdentity, type DesktopBlockReason, type DesktopRect,
} from './desktop-control-rules.js'
import type { DesktopInputMonitor, DesktopNativeLayer } from './desktop-native.js'
import type { DesktopNativeFocus, DesktopNativeWindow } from './desktop-native-types.js'
import { belongsToWindow, sameInstance, sameWindowStack, windowCoverage, type WindowPosition } from './desktop-window.js'
import type { WslDesktopProof } from './wsl-protocol.js'

/** What the renderer shows for one session. */
export interface DesktopControlTabView {
  queue?: GuiQueueView
  enabled: boolean
  promptsBlocked: boolean
  paused: boolean
  approvedApps: Array<{ key: string; name: string }>
  fullScreen: boolean
  log: DesktopControlLogEntry[]
}

export interface DesktopControlLogEntry {
  at: string
  command: string
  app?: string
  result: 'ok' | 'refused' | 'failed'
  message: string
}

export type DesktopApproval = 'deny' | 'once' | 'session'
type DesktopAccessScope = 'off' | 'once' | 'session'

export interface DesktopDisplay { id: number; bounds: DesktopRect; scaleFactor: number; primary: boolean }

export interface DesktopControlHost {
  /** This app's own program, whose windows are never controlled. */
  ownProgramPath: string
  /** This app's own process: a second way to know its windows, for when the path is spelled differently. */
  ownPid?: number | undefined
  /** Accelerators the app registers globally; `key` refuses them. */
  reservedAccelerators(): string[]
  stopKeyLabel: string
  /** The folder for a session's state file and screenshots. */
  sessionFolder(tabId: string): string
  /** Why a session may not use desktop control (read-only, remote, …), or null. */
  sessionRefusal(tabId: string): string | null
  sessionTitle(tabId: string): string
  approve(request: { tabId: string; command: string; scope: DesktopAccessScope; app: string; detail: string; warning: string | null; screen: boolean; window?: { id: string; title: string } }, signal: AbortSignal): Promise<DesktopApproval>
  displays(): DesktopDisplay[]
  /** The physical area as a BGRA image of `size`, with the physical rectangles in `blank` painted over. */
  capture(bounds: DesktopRect, size: { width: number; height: number }, blank: DesktopRect[]): Promise<Buffer>
  encodePng(bitmap: Buffer, size: { width: number; height: number }): Buffer
  /** Turn the on-screen banner and border on or off, and show whether control is paused. */
  overlay(state: { active: boolean; paused: boolean }): void
  /** Register or unregister the stop key. Returns false when it could not be registered. */
  stopKey(active: boolean, stop: () => void): boolean
  changed(): void
  locked(): boolean
  log(message: string): void
}

interface Frame {
  id: string
  tabId: string
  kind: 'window' | 'screen'
  windowId: string | null
  identity: string | null
  bounds: DesktopRect
  width: number
  height: number
  bitmap: Buffer
  blank: DesktopRect[]
  /** The windows that could be under a point when the frame was taken, front to back. */
  layout: WindowPosition[]
  createdAt: number
  epoch: number
}

export interface GuiQueueView { state: 'waiting' | 'active'; position: number }

interface Turn extends GuiQueueView {
  ticket: GuiTicket
  id: string
  explicit: boolean
  /** A new WSL reservation has a short lease until the caller returns its ticket. */
  confirm?: boolean
  deadline: number
}

export interface WslDesktopEndpoint {
  connect(probe: () => Promise<WslDesktopProof>): Promise<void>
  handle(command: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
  close(): Promise<void>
}

interface WslDesktopRoute {
  current(): boolean
  verify(): Promise<WslDesktopProof>
  dispose(): void
}

interface TabControl {
  turn?: Turn
  /** Native bearer token OR a private per-launch relay. A relay has no HTTP route or state file. */
  route: string | WslDesktopRoute
  scope: DesktopAccessScope
  promptsBlocked: boolean
  /** Time spent waiting for approval of the current request only. */
  approvalWaitMs: number
  grants: Map<string, string>
  fullScreen: boolean
  paused: boolean
  action: AbortSignal | null
  cancelAction?: AbortController
  frames: Frame[]
  listed: Map<string, Pick<DesktopNativeWindow, 'id' | 'pid' | 'processCreated'>>
  lifetime: AbortController
  idleTimer: NodeJS.Timeout | null
  limiter: DesktopRateLimiter
}

export { DesktopControlError } from './desktop-endpoint.js'

const IDLE_MS = 30 * 60_000
const WAIT_MS = 60 * 60_000
const POLL_EXPIRY_MS = 60_000
const RECENT_INPUT_MS = 1_500
const MAX_FRAMES = 4
const MAX_LOG = 200
const TYPE_CHUNK = 32
/** How long to wait for the app to show that it moved its focus after a Tab, and how often to look. */
const FOCUS_MOVE_MS = 1_000
const FOCUS_POLL_MS = 50
const UNKNOWN_FOCUS: DesktopNativeFocus = { pid: null, password: null, id: null }
const COMMANDS = new Set(['status', 'acquire', 'cancel', 'release', 'windows', 'screenshot', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'focus'])

interface Target { window: DesktopNativeWindow; identity: DesktopAppIdentity; key: string; name: string }

function inactiveControl(route: TabControl['route']): TabControl {
  return { route, scope: 'off', promptsBlocked: false, approvalWaitMs: 0, grants: new Map(), fullScreen: false, paused: false, action: null, frames: [], listed: new Map(),
    lifetime: new AbortController(), idleTimer: null, limiter: new DesktopRateLimiter(10) }
}

export function desktopControlStatePath(folder: string): string {
  return join(folder, 'desktop-control.json')
}

export class DesktopControl {
  private readonly tabs = new Map<string, TabControl>()
  private readonly logs = new Map<string, DesktopControlLogEntry[]>()
  private readonly endpoint = new DesktopEndpoint(this, message => this.host.log(message))
  private epoch = 0
  private monitorRunning = false
  /** Turning control on or off, one at a time, so two sessions can't both become the owner. */
  private transitions: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: DesktopControlHost, private readonly native: DesktopNativeLayer, private readonly monitor: DesktopInputMonitor,
    private readonly ticket: () => GuiTicket = windowsGuiTicket) {}

  isRegistered(tabId: string): boolean { return this.tabs.has(tabId) }

  hasWslRoute(tabId: string): boolean { return typeof this.tabs.get(tabId)?.route === 'object' }

  isEnabled(tabId: string): boolean { return (this.tabs.get(tabId)?.scope ?? 'off') !== 'off' }

  enabledTabs(): string[] { return [...this.tabs.keys()].filter(id => this.isEnabled(id)) }

  view(tabId: string): DesktopControlTabView {
    const control = this.tabs.get(tabId)
    return {
      ...(control?.turn ? { queue: { state: control.turn.state, position: control.turn.position } } : {}),
      enabled: this.isEnabled(tabId),
      promptsBlocked: control?.promptsBlocked ?? false,
      paused: control?.paused ?? false,
      approvedApps: control ? [...control.grants].map(([key, name]) => ({ key, name })) : [],
      fullScreen: control?.fullScreen ?? false,
      log: (this.logs.get(tabId) ?? []).slice(-50),
    }
  }

  /** The screen locked, unlocked or changed: frames taken before can't be trusted. */
  invalidateFrames(): void { this.epoch++ }

  private serial<T>(change: () => Promise<T>): Promise<T> {
    const run = this.transitions.then(change, change)
    this.transitions = run.catch(() => {})
    return run
  }

  /** Give the helper an authenticated route to request approval, without granting desktop access. */
  register(tabId: string): Promise<void> {
    return this.serial(async () => {
      if (!this.tabs.has(tabId)) this.tabs.set(tabId, inactiveControl(await this.newToken(tabId)))
    })
  }

  /** Capture a launch, never just a reusable tab ID. The tools worker is ready before the PTY starts. */
  openWsl(tabId: string, current: () => boolean): WslDesktopEndpoint {
    let closed = false
    let timer: NodeJS.Timeout | undefined
    let probe: (() => Promise<WslDesktopProof>) | undefined
    let pending: Promise<WslDesktopProof> | undefined
    const route: WslDesktopRoute = {
      current: () => !closed && current(),
      // Serialize reads of the Linux log cursor. Never reuse a pre-approval result for a later check.
      verify: async () => {
        while (pending) await pending
        if (!route.current() || !probe) return 'changed'
        pending = probe().catch(() => 'unavailable' as const)
        try { return await pending }
        finally { pending = undefined }
      },
      dispose: () => { closed = true; clearInterval(timer) },
    }
    return {
      connect: verify => this.serial(async () => {
        if (closed || probe) throw new DesktopControlError('The WSL desktop connection ended.')
        if (this.tabs.has(tabId)) await this.disableNow(tabId, 'The session restarted.', undefined, true)
        if (closed) return
        probe = verify
        this.tabs.set(tabId, inactiveControl(route))
        timer = setInterval(() => {
          const control = this.tabs.get(tabId)
          if (control?.route === route && !pending && (control.turn || control.action || control.frames.length)) {
            void this.verifyWsl(tabId, control).catch(() => {})
          }
        }, 1000)
        timer.unref()
        this.host.changed()
      }),
      handle: async (command, body, signal) => {
        const control = this.tabs.get(tabId)
        if (control?.route !== route || !route.current()) throw new DesktopControlError('Restart the original WSL session to reconnect.')
        signal.throwIfAborted()
        const result = await this.run(tabId, command, body, signal, route).catch(error => {
          // Native failures can include implementation details or local paths. Only send controller messages.
          if (error instanceof DesktopControlError) throw error
          throw new DesktopControlError('Windows desktop request failed. Check the result before repeating any input.')
        })
        signal.throwIfAborted()
        if (!route.current() || this.tabs.get(tabId)?.route !== route) throw new DesktopControlError('The WSL desktop connection ended.')
        return result
      },
      close: () => {
        route.dispose()
        const control = this.tabs.get(tabId)
        if (control?.route === route) control.lifetime.abort()
        return this.serial(async () => {
          if (this.tabs.get(tabId)?.route === route) await this.disableNow(tabId, 'The WSL desktop connection ended.', undefined, true)
        })
      },
    }
  }

  private async verifyWsl(tabId: string, control: TabControl): Promise<void> {
    const route = control.route
    if (typeof route === 'string') return
    const proof = await route.verify()
    if (proof !== 'current' || !route.current()) {
      const close = proof !== 'unavailable' || !route.current()
      if (close) route.dispose()
      const active = this.tabs.get(tabId)
      if (active?.route === route && (active === control || close)) {
        active.lifetime.abort()
        void this.serial(async () => {
          const latest = this.tabs.get(tabId)
          if (latest === active || (close && latest?.route === route)) {
            await this.disableNow(tabId, 'WSL session ownership could not be verified.', undefined, close)
          }
        })
      }
      throw new DesktopControlError(close ? 'The WSL session changed. Restart it to reconnect.' : 'Cannot verify the live WSL session. Try again when Copilot is ready.', 403)
    }
    this.alive(tabId, control)
  }

  private async newToken(tabId: string): Promise<string> {
    const token = randomBytes(32).toString('hex')
    await this.publishToken(tabId, token)
    return token
  }

  private async publishToken(tabId: string, token: string): Promise<void> {
    const port = await this.endpoint.start()
    await writeFileAtomic(desktopControlStatePath(this.host.sessionFolder(tabId)), JSON.stringify({ pid: process.pid, port, token }))
  }

  async enable(tabId: string): Promise<void> {
    const control = this.tabs.get(tabId)
    if (!control) throw new DesktopControlError(this.host.sessionRefusal(tabId) ?? 'Restart this session to use desktop control.')
    if (control.scope === 'session') return
    // A WSL helper must receive and confirm its ticket before the toolbar can extend its short lease.
    if (control.action || control.turn?.state === 'waiting' || control.turn?.confirm) throw new DesktopControlError('A desktop request is already pending.', 409)
    control.action = control.lifetime.signal
    try {
      await this.admit(tabId, control)
      await this.serial(() => this.enableNow(tabId, control, 'session'))
    } catch (error) {
      // Canceling a toolbar wait is a normal UI outcome. Helper callers still need a failure.
      if (!control.lifetime.signal.aborted || !(error instanceof DesktopControlError && error.status === 409)) throw error
    } finally { this.finishAction(tabId, control) }
  }

  disable(tabId: string): Promise<void> {
    const turn = this.tabs.get(tabId)?.turn
    return this.serial(async () => {
      const control = this.tabs.get(tabId)
      if (!control || control.turn !== turn || (!turn && !control.action && control.scope === 'off')) return
      const waiting = turn?.state === 'waiting'
      const reservation = control.scope === 'off' && turn?.explicit
      if (!waiting && !reservation) control.promptsBlocked = true
      await this.disableNow(tabId, waiting ? 'GUI queue wait canceled.' : reservation ? 'Desktop released.' : 'Desktop control turned off.')
    })
  }

  disableAll(message: string, stopPrompts = false): Promise<void> {
    return this.serial(async () => {
      await Promise.all([...this.tabs].map(([tabId, control]) => {
        if (stopPrompts && (control.turn || control.action)) control.promptsBlocked = true
        return this.disableNow(tabId, message)
      }))
    })
  }

  private async enableNow(tabId: string, control: TabControl, scope: 'once' | 'session'): Promise<void> {
    this.alive(tabId, control)
    const refusal = this.host.sessionRefusal(tabId)
    if (refusal) throw new DesktopControlError(refusal)
    if (control.turn?.state !== 'active') throw new DesktopControlError('The desktop reservation ended.', 409)
    if (typeof control.route === 'string') control.route = await this.newToken(tabId)
    if (!this.monitorRunning) {
      // Without the monitor, the person's own input would no longer pause control: fail closed.
      await this.monitor.start(() => {
        if (this.monitorRunning) void this.disableAll('Turned off: desktop control could not keep watching your own mouse and keyboard input.')
      })
      this.monitorRunning = true
    }
    control.scope = scope
    if (control.action?.aborted || control.lifetime.signal.aborted || this.host.sessionRefusal(tabId)) {
      await this.disableNow(tabId, 'Desktop control activation was canceled.')
      throw new DesktopControlError('Desktop control activation was canceled.', 409)
    }
    control.promptsBlocked = false
    this.touch(tabId)
    this.record(tabId, { command: 'on', result: 'ok', message: 'Desktop control turned on.' })
    this.refreshOverlay()
    this.host.changed()
  }

  private async disableNow(tabId: string, message: string, keepFrame?: Frame, closing = false, onceEnded = false): Promise<void> {
    const control = this.tabs.get(tabId)
    if (!control) return
    const rotate = !!control.turn || control.scope !== 'off' || control.action !== null
    const next = inactiveControl(rotate && typeof control.route === 'string' ? randomBytes(32).toString('hex') : control.route)
    next.promptsBlocked = control.promptsBlocked
    if (onceEnded) {
      next.listed = control.listed
      if (control.turn?.explicit) next.turn = control.turn
    }
    if (keepFrame) {
      next.frames.push(keepFrame)
      if (!next.turn) {
        next.idleTimer = setTimeout(() => { next.frames.length = 0 }, DESKTOP_FRAME_MAX_AGE_MS)
        next.idleTimer.unref()
      }
    }
    if (closing) this.tabs.delete(tabId)
    else this.tabs.set(tabId, next)
    if (control.idleTimer) clearTimeout(control.idleTimer)
    control.lifetime.abort()
    control.frames.length = 0
    if (next.turn) this.touch(tabId)
    if (closing) {
      if (typeof control.route === 'string') await removeStateFile(desktopControlStatePath(this.host.sessionFolder(tabId)), control.route)
      else control.route.dispose()
    }
    if (!rotate) {
      if (closing) this.host.changed()
      return
    }
    this.record(tabId, { command: 'off', result: 'ok', message })
    if (control.scope !== 'off' && this.monitorRunning) {
      this.monitorRunning = false
      await this.monitor.stop().catch(() => {})
    }
    if (!next.turn) this.dropTurn(control)
    this.refreshOverlay()
    this.host.changed()
    if (!closing && typeof next.route === 'string') await this.publishToken(tabId, next.route)
  }

  resume(tabId: string): void {
    const control = this.tabs.get(tabId)
    if (!control?.paused) return
    control.paused = false
    this.record(tabId, { command: 'resume', result: 'ok', message: 'Resumed by the user.' })
    this.refreshOverlay()
    this.host.changed()
  }

  revoke(tabId: string, key: string): void {
    const control = this.tabs.get(tabId)
    if (!control?.grants.delete(key)) return
    if (typeof control.route !== 'string') {
      control.frames = control.frames.filter(frame => frame.identity !== key)
      // An in-flight request may already have passed the grant check, including between typing chunks.
      control.cancelAction?.abort()
    }
    this.host.changed()
  }

  setFullScreen(tabId: string, allowed: boolean): void {
    const control = this.tabs.get(tabId)
    if (control && typeof control.route !== 'string') throw new DesktopControlError('WSL can capture application windows only.')
    if (!control || control.scope === 'off' || control.fullScreen === allowed) return
    control.fullScreen = allowed
    this.host.changed()
  }

  /** Revoke the helper credential when its session is restarted or closed. */
  unregister(tabId: string, message: string): Promise<void> {
    return this.serial(() => this.disableNow(tabId, message, undefined, true))
  }

  async forget(tabId: string): Promise<void> {
    await this.unregister(tabId, 'Desktop control stopped for this session.')
    this.logs.delete(tabId)
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.tabs.keys()].map(id => this.forget(id)))
    await this.endpoint.dispose()
    await this.native.dispose().catch(() => {})
  }

  private refreshOverlay(): void {
    const controls = [...this.tabs.values()].filter(control => control.scope !== 'off')
    this.host.overlay({ active: controls.length > 0, paused: controls.some(control => control.paused) })
  }

  private touch(tabId: string, timeout = IDLE_MS): void {
    const control = this.tabs.get(tabId)
    if (!control) return
    if (control.idleTimer) clearTimeout(control.idleTimer)
    const timer = setTimeout(() => {
      void this.serial(async () => {
        if (control.idleTimer === timer && this.tabs.get(tabId) === control) {
          await this.disableNow(tabId, control.turn?.state === 'waiting' || control.turn?.confirm ? 'GUI queue wait expired.' : 'Turned off after 30 minutes without an action.')
        }
      })
    }, timeout)
    control.idleTimer = timer
    timer.unref()
  }

  private dropTurn(control: TabControl): void {
    const turn = control.turn
    if (!turn) return
    delete control.turn
    if (turn.state === 'active') this.host.stopKey(false, () => {})
    turn.ticket.close()
  }

  private finishAction(tabId: string, control: TabControl): void {
    control.action = null
    delete control.cancelAction
    if (this.tabs.get(tabId) === control && control.turn && !control.turn.explicit && control.scope === 'off') {
      this.dropTurn(control)
      this.host.changed()
    }
  }

  /** The helper polls explicit reservations with short requests. A toolbar or first-use action
   * waits here, outside serial(), so the owner can always finish and waiters can be canceled. */
  private async admit(tabId: string, control: TabControl, poll = false): Promise<Turn> {
    const signal = AbortSignal.any([control.lifetime.signal, control.action!])
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    for (;;) {
      this.alive(tabId, control)
      const refusal = this.host.sessionRefusal(tabId)
      if (refusal || this.host.locked()) throw new DesktopControlError(refusal ?? 'The desktop is locked.', 403)
      const turn = control.turn ??= {
        ticket: this.ticket(), id: randomBytes(12).toString('hex'), explicit: false,
        state: 'waiting', position: 0, deadline: Date.now() + WAIT_MS,
      }
      if (turn.state === 'active') return turn
      if (Date.now() >= turn.deadline) throw new DesktopControlError('GUI queue wait timed out.', 408)
      const position = turn.ticket.position()
      if (position === 1) {
        if (!poll && typeof control.route !== 'string') await this.verifyWsl(tabId, control)
        if (!await this.native.desktopAvailable()) throw new DesktopControlError('The desktop is unavailable.', 409)
        this.alive(tabId, control)
        if (this.host.sessionRefusal(tabId) || this.host.locked()) throw new DesktopControlError('Desktop request canceled.', 409)
        if (!this.host.stopKey(true, () => { void this.disableAll('Stopped with the stop key.', true) })) {
          throw new DesktopControlError(`The stop key (${this.host.stopKeyLabel}) is in use by another app, so desktop control stays off.`)
        }
        turn.state = 'active'
        turn.position = 1
        this.host.changed()
        return turn
      }
      if (turn.position !== position) {
        turn.position = position
        this.host.changed()
      }
      if (poll) return turn
      await delay(250, undefined, { signal }).catch(() => this.alive(tabId, control))
    }
  }

  private record(tabId: string, entry: Omit<DesktopControlLogEntry, 'at'>): void {
    const log = this.logs.get(tabId) ?? []
    log.push({ at: new Date().toISOString(), ...entry })
    if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
    this.logs.set(tabId, log)
  }

  private pause(tabId: string, message: string): void {
    const control = this.tabs.get(tabId)
    if (!control || control.paused) return
    control.paused = true
    this.record(tabId, { command: 'pause', result: 'ok', message })
    this.refreshOverlay()
    this.host.changed()
  }

  // Requests

  /** Handle one helper request for a session; every refusal is logged and thrown as a DesktopControlError. */
  async handle(tabId: string, command: string, body: Record<string, unknown>, signal = new AbortController().signal): Promise<Record<string, unknown>> {
    return this.run(tabId, command, body, signal)
  }

  private async run(tabId: string, command: string, body: Record<string, unknown>, signal: AbortSignal, relay?: WslDesktopRoute): Promise<Record<string, unknown>> {
    const control = this.tabs.get(tabId)
    if (!control || (relay ? control.route !== relay : typeof control.route !== 'string')) throw new DesktopControlError('Desktop control is unavailable for this session. Check Settings and restart an eligible session.', 409)
    if (!COMMANDS.has(command)) throw new DesktopControlError(`Unknown desktop command: ${command}`, 404)
    if (relay && ('outputPath' in body || (command === 'screenshot' && body.target !== undefined && !isWindowId(body.target)))) {
      throw new DesktopControlError('WSL can capture application windows only. Save the PNG on Linux.', 403)
    }
    // Cleanup after expiry, lock or stop must not fail the test or revoke a newer reservation.
    if (command === 'release' && body.ticket !== undefined && body.ticket !== control.turn?.id) {
      return { queue: this.view(tabId).queue ?? null, released: false }
    }
    // acquire validates eligibility inside admit so a refused poll can drop its waiting ticket.
    const refusal = command === 'acquire' ? null : this.host.sessionRefusal(tabId)
    if (refusal) throw new DesktopControlError(refusal, 403)
    if (command === 'status') {
      if (relay) await this.verifyWsl(tabId, control)
      const status = control.scope === 'off' ? { enabled: false, canRequest: !control.promptsBlocked, session: this.host.sessionTitle(tabId) } : this.status(tabId, control)
      return { ...status, queue: this.view(tabId).queue ?? null }
    }
    if (command === 'release' || command === 'cancel') {
      const turn = control.turn
      if (turn) await this.serial(async () => {
        if (this.tabs.get(tabId)?.turn !== turn) return
        if (command === 'cancel' && turn.state !== 'waiting') throw new DesktopControlError('Already active. Close the test windows and release.', 409)
        await this.disableNow(tabId, command === 'cancel' ? 'GUI queue wait canceled.' : 'Desktop released.')
      })
      return { queue: null }
    }
    if (control.scope === 'off') {
      if (control.promptsBlocked) throw this.refuse(tabId, command, undefined, 'Desktop requests are stopped. Ask the user to turn on desktop control in the session panel or restart the session.', 403)
    }
    if (control.paused) throw this.refuse(tabId, command, undefined, 'Desktop control is paused because the user used the mouse or keyboard. Ask the user to click Resume in the session’s Desktop control panel.', 409)
    if (control.action) throw this.refuse(tabId, command, undefined, 'Another desktop action is still running; wait for it to finish.', 409)
    if (command !== 'acquire' && control.turn?.state === 'waiting') throw new DesktopControlError('Wait for acquire before using the desktop.', 409)
    if (command !== 'acquire' && control.turn?.confirm) throw new DesktopControlError('Confirm the GUI reservation with acquire and its ticket first.', 409)
    if (command === 'acquire' && body.ticket !== undefined && body.ticket !== control.turn?.id) throw new DesktopControlError('GUI queue wait ended.', 409)
    if (relay) {
      control.cancelAction = new AbortController()
      control.action = AbortSignal.any([signal, control.cancelAction.signal])
    } else control.action = signal
    control.approvalWaitMs = 0
    let keepFrame: Frame | undefined
    const alreadyActive = control.turn?.state === 'active'
    try {
      // The WSL socket is shared with other tools. A busy desktop must never hold it through a queue wait.
      const turn = await this.admit(tabId, control, command === 'acquire' || !!relay)
      this.alive(tabId, control)
      if (command === 'acquire') {
        turn.explicit = true
        const acquiring = !alreadyActive || turn.confirm
        if (relay && turn.state === 'active') {
          if (!alreadyActive) turn.confirm = true
          else if (body.ticket === turn.id) delete turn.confirm
        }
        this.touch(tabId, turn.state === 'waiting' ? Math.min(POLL_EXPIRY_MS, turn.deadline - Date.now()) : turn.confirm ? POLL_EXPIRY_MS : IDLE_MS)
        if (relay && acquiring) {
          // A newer poll, action or renewal has its own lease. A late abort must not revoke that lease.
          const lease = control.idleTimer
          signal.addEventListener('abort', () => {
            if (control.idleTimer === lease && this.tabs.get(tabId) === control) void this.disable(tabId)
          }, { once: true })
        }
        return { state: turn.state, position: turn.position, ticket: turn.id, ...(turn.confirm ? { confirm: true } : {}) }
      }
      if (turn.state !== 'active') throw new DesktopControlError('The Windows desktop is busy. Run acquire and wait for active first.', 409)
      if (turn.explicit || control.scope !== 'off') this.touch(tabId)
      if (alreadyActive && (this.host.locked() || !await this.native.desktopAvailable())) throw new DesktopControlError('The desktop isn’t available (it is locked, or a sign-in or administrator prompt is showing).', 409)
      this.alive(tabId, control)
      switch (command) {
        case 'windows': {
          if (control.scope === 'off') {
            const answer = await this.ask(tabId, control, command, { app: 'open windows', detail: 'List visible apps and their window titles.', warning: null, screen: false })
            if (answer === 'deny') throw this.refuse(tabId, command, undefined, 'The user did not allow listing open windows.', 403)
          }
          const result = await this.windows(tabId)
          if (relay) await this.verifyWsl(tabId, control)
          this.alive(tabId, control)
          return result
        }
        case 'screenshot': {
          const result = await this.screenshot(tabId, control, body)
          keepFrame = control.frames.at(-1)
          return result
        }
        case 'focus': return await this.focus(tabId, control, body)
        default: return await this.input(tabId, control, command, body)
      }
    } catch (error) {
      // A failed poll ends the helper. The inactivity timeout is only for callers that disappear.
      if (command === 'acquire' && !alreadyActive && this.tabs.get(tabId) === control && control.turn) {
        if (control.idleTimer) clearTimeout(control.idleTimer)
        control.idleTimer = null
        this.dropTurn(control)
      }
      if (error instanceof DesktopControlError && !(error as { logged?: boolean }).logged) this.record(tabId, { command, result: 'refused', message: error.message })
      else if (!(error instanceof DesktopControlError)) this.record(tabId, { command, result: 'failed', message: error instanceof Error ? error.message : String(error) })
      this.host.changed()
      throw error
    } finally {
      if (control.scope === 'once') {
        await this.serial(async () => {
          if (this.tabs.get(tabId) === control) await this.disableNow(tabId, 'One-time desktop access ended.', keepFrame, false, true)
        })
      }
      this.finishAction(tabId, control)
    }
  }

  /** Checked right before anything is sent to the desktop: control may have been turned off (or off and on) meanwhile. */
  private alive(tabId: string, control: TabControl): void {
    if (this.tabs.get(tabId) !== control || control.lifetime.signal.aborted) throw new DesktopControlError('Desktop control was turned off.', 409)
    if (typeof control.route !== 'string' && (!control.route.current() || this.host.sessionRefusal(tabId))) {
      throw new DesktopControlError('The WSL desktop connection ended.', 409)
    }
    if (control.action?.aborted) throw new DesktopControlError('The desktop request was canceled.', 409)
  }

  private refuse(tabId: string, command: string, app: string | undefined, message: string, status = 400): DesktopControlError {
    this.record(tabId, { command, ...(app ? { app } : {}), result: 'refused', message })
    this.host.changed()
    const error = new DesktopControlError(message, status) as DesktopControlError & { logged?: boolean }
    error.logged = true
    return error
  }

  private status(tabId: string, control: TabControl): Record<string, unknown> {
    return {
      enabled: true,
      paused: control.paused,
      stopKey: this.host.stopKeyLabel,
      approvedApps: [...control.grants.values()],
      fullScreenAllowed: control.fullScreen,
      displays: this.host.displays().map((display, index) => ({ index, primary: display.primary, width: display.bounds.width, height: display.bounds.height, scale: display.scaleFactor })),
      session: this.host.sessionTitle(tabId),
    }
  }

  private identityOf(window: DesktopNativeWindow): DesktopAppIdentity | null {
    if (window.aumid) return { kind: 'package', aumid: window.aumid }
    // Paths from the Windows layer; Windows semantics also on the macOS and Linux test runs.
    if (window.programPath && win32.isAbsolute(window.programPath)) return { kind: 'program', path: window.programPath }
    return null
  }

  private blockReason(window: DesktopNativeWindow, control?: TabControl): DesktopBlockReason | null {
    // WSLg/RDP proxies can host many unrelated Linux apps, including terminals, under one program identity.
    if (control && typeof control.route !== 'string' && /^(msrdc|mstsc)\.exe$/i.test(win32.basename(window.programPath ?? ''))) return 'unidentified'
    return desktopBlockReason({ identity: this.identityOf(window), className: window.className, elevated: window.elevated, pid: window.pid }, this.host.ownProgramPath, this.host.ownPid)
      ?? (window.processCreated ? null : 'unidentified')
  }

  private target(window: DesktopNativeWindow, control?: TabControl): Target | { blocked: DesktopBlockReason; window: DesktopNativeWindow } {
    const blocked = this.blockReason(window, control)
    const identity = this.identityOf(window)
    if (blocked || !identity) return { blocked: blocked ?? 'unidentified', window }
    return { window, identity, key: identityKey(identity), name: appDisplayName(identity) }
  }

  /**
   * Ask the person, then put back the window that was in front: the prompt raises this app's window, which would
   * otherwise cover the app Copilot is about to capture or click.
   */
  private async ask(tabId: string, control: TabControl, command: string, request: Omit<Parameters<DesktopControlHost['approve']>[0], 'tabId' | 'command' | 'scope'>): Promise<DesktopApproval> {
    const front = await this.native.foreground().catch(() => null)
    this.alive(tabId, control)
    const scope = control.scope
    const signal = AbortSignal.any([control.action!, control.lifetime.signal])
    const opened = Date.now()
    const answer = await this.host.approve({ tabId, command, scope, ...request }, signal)
    control.approvalWaitMs += Math.max(0, Date.now() - opened)
    this.alive(tabId, control)
    if (answer === 'deny') {
      if (scope === 'off') control.promptsBlocked = true
      return answer
    }
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    if (this.host.locked() || !await this.native.desktopAvailable()) throw new DesktopControlError('The desktop is no longer available.', 409)
    if (scope === 'off') await this.serial(() => this.enableNow(tabId, control, answer))
    this.alive(tabId, control)
    if (front) {
      await this.native.focus(front).catch(() => false)
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    this.alive(tabId, control)
    return answer
  }

  /** Ask the user to approve an app for this session, unless it already is. */
  private async approveApp(tabId: string, control: TabControl, command: string, target: Target): Promise<'once' | 'session'> {
    if (control.grants.has(target.key)) return 'session'
    const warning = canStartPrograms(target.identity)
      ? `${target.name} can open files and start programs. Approving it lets Copilot start programs from it, outside Copilot CLI’s shell approvals.`
      : null
    const detail = target.identity.kind === 'program' ? target.identity.path : target.identity.aumid
    const answer = await this.ask(tabId, control, command, {
      app: target.name, detail, warning, screen: false, window: { id: target.window.id, title: target.window.title },
    })
    if (answer === 'deny') throw this.refuse(tabId, command, target.name, `The user did not allow Copilot to control ${target.name}.`, 403)
    if (answer === 'session') { control.grants.set(target.key, target.name); this.host.changed() }
    return answer
  }

  private async windows(tabId: string): Promise<Record<string, unknown>> {
    const control = this.tabs.get(tabId)
    const windows = await this.native.windows()
    if (control) control.listed = new Map(windows.map(({ id, pid, processCreated }) => [id, { id, pid, processCreated }]))
    const eligible = new Set(windows.filter(window => !this.blockReason(window, control) && !window.clickThrough).map(window => window.id))
    return {
      windows: windows.filter(window => !window.clickThrough && (window.title || !window.toolWindow)).map(window => {
        const target = this.target(window, control)
        const blocked = 'blocked' in target
        return {
          id: window.id,
          app: blocked ? (window.programPath ? appDisplayName({ kind: 'program', path: window.programPath }) : window.className) : target.name,
          // A blocked window's title may name an account or a password entry; it is not shown.
          title: blocked ? '' : window.title.slice(0, 160),
          status: blocked ? `blocked: ${DESKTOP_BLOCK_MESSAGES[target.blocked]}` : control?.grants.has(target.key) ? 'approved' : 'needs approval',
          minimized: window.minimized,
          ...(!blocked ? { pid: window.pid, processCreated: window.processCreated, bounds: window.bounds,
            owner: window.owner && eligible.has(window.owner) ? window.owner : null } : {}),
        }
      }),
    }
  }

  private checkListed(control: TabControl, window: DesktopNativeWindow): void {
    const listed = control.listed.get(window.id)
    if (listed && !sameInstance(listed, window)) throw new DesktopControlError('That window changed or closed; run windows again.', 409)
  }

  private inTarget(window: DesktopNativeWindow, target: DesktopNativeWindow, windows: DesktopNativeWindow[], key: string | null): boolean {
    return belongsToWindow(window, target, windows, entry => {
      const resolved = this.target(entry)
      return !('blocked' in resolved) && resolved.key === key
    })
  }

  private blankFor(frameKind: 'window' | 'screen', windows: DesktopNativeWindow[], targetWindow: DesktopNativeWindow | null, targetKey: string | null): DesktopRect[] {
    if (frameKind === 'window' && targetWindow) {
      return windows.slice(0, windows.indexOf(targetWindow))
        // A transparent input region can still paint over the app. Only our own
        // capture-excluded, click-through control banner is safe to disregard.
        .filter(window => !window.minimized && !(window.clickThrough && window.pid === this.host.ownPid)
          && !this.inTarget(window, targetWindow, windows, targetKey))
        .map(window => window.bounds)
    }
    return screenMaskRects(windows, window => this.blockReason(window) !== null)
  }

  private async screenshot(tabId: string, control: TabControl, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requested = body.target
    let frame: Omit<Frame, 'bitmap' | 'id' | 'createdAt' | 'epoch'>
    let app: string | undefined
    if (typeof requested === 'string' && /^screen(:\d)?$/.test(requested)) {
      const displayAt = (): { index: number; display: DesktopDisplay } => {
        const displays = this.host.displays()
        const index = requested === 'screen' ? Math.max(0, displays.findIndex(display => display.primary)) : Number(requested.slice(7))
        const display = displays[index]
        if (!display) throw new DesktopControlError(`There is no display ${index}; run status to list them.`)
        return { index, display }
      }
      const asked = displayAt()
      if (!control.fullScreen) {
        const answer = await this.ask(tabId, control, 'screenshot', { app: 'your whole screen', detail: `Display ${asked.index} (${asked.display.bounds.width}×${asked.display.bounds.height})`, warning: 'A full-screen capture shows every app on that display except blocked ones, which are painted over.', screen: true })
        if (answer === 'deny') throw this.refuse(tabId, 'screenshot', 'screen', 'The user did not allow a full-screen capture.', 403)
        if (answer === 'session') { control.fullScreen = true; this.host.changed() }
      }
      // Windows may have opened or moved while the person answered: paint over what is on the screen now.
      const { display } = displayAt()
      if (display.id !== asked.display.id) throw new DesktopControlError('The display changed; request a new screenshot.', 409)
      const current = await this.native.windows()
      const size = desktopFrameSize(display.bounds)
      frame = { tabId, kind: 'screen', windowId: null, identity: null, bounds: display.bounds, ...size, blank: this.blankFor('screen', current, null, null), layout: this.layout(current) }
      app = 'screen'
    } else {
      const windows = await this.native.windows()
      const id = requested === undefined || requested === null || requested === '' ? await this.native.foreground() : requested
      if (!isWindowId(id)) throw new DesktopControlError('Give a window id from the windows command, or screen for a full-screen capture.')
      const window = windows.find(entry => entry.id === id)
      if (!window) throw new DesktopControlError('That window is not open or not visible; run windows again.')
      const target = this.target(window, control)
      if ('blocked' in target) throw this.refuse(tabId, 'screenshot', undefined, DESKTOP_BLOCK_MESSAGES[target.blocked], 403)
      this.checkListed(control, window)
      if (window.minimized) throw new DesktopControlError(`${target.name} is minimized; focus it first.`)
      await this.approveApp(tabId, control, 'screenshot', target)
      if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
      // An approval prompt changes which windows are in front: read them again.
      const current = await this.native.windows()
      const shown = current.find(entry => entry.id === window.id)
      const currentTarget = shown && this.target(shown, control)
      if (!shown || shown.minimized || shown.clickThrough || !currentTarget || 'blocked' in currentTarget || currentTarget.key !== target.key || !sameInstance(shown, window)) throw new DesktopControlError('That window changed or closed; run windows again.')
      const size = desktopFrameSize(shown.bounds)
      frame = { tabId, kind: 'window', windowId: shown.id, identity: target.key, bounds: shown.bounds, ...size, blank: this.blankFor('window', current, shown, target.key), layout: this.layout(current) }
      app = target.name
    }
    this.alive(tabId, control)
    const epoch = this.epoch
    const bitmap = await this.host.capture(frame.bounds, { width: frame.width, height: frame.height }, frame.blank)
    if (frame.windowId && !this.stableCrop(frame, await this.native.windows())) throw new DesktopControlError('The window changed during capture; take a new screenshot.', 409)
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    this.alive(tabId, control)
    if (epoch !== this.epoch || this.host.locked()) throw new DesktopControlError('The screen changed; take a new screenshot.', 409)
    const stored: Frame = { ...frame, bitmap, id: `f${randomBytes(6).toString('hex')}`, createdAt: Date.now(), epoch }
    control.frames.push(stored)
    if (control.frames.length > MAX_FRAMES) control.frames.splice(0, control.frames.length - MAX_FRAMES)
    const png = this.host.encodePng(bitmap, { width: frame.width, height: frame.height })
    let file: { path: string } | { imageBase64: string }
    if (typeof control.route !== 'string') {
      file = { imageBase64: png.toString('base64') }
    } else {
      const chosen = typeof body.outputPath === 'string' && body.outputPath ? body.outputPath : null
      if (chosen) validateBrowserScreenshotPath(chosen)
      const output = chosen ?? join(this.host.sessionFolder(tabId), 'desktop-screenshots', `${stored.id}.png`)
      await mkdir(join(output, '..'), { recursive: true })
      await writeFile(output, png, { flag: 'wx' })
      file = { path: output }
    }
    this.record(tabId, { command: 'screenshot', app, result: 'ok', message: `${frame.width}×${frame.height} frame ${stored.id}` })
    this.host.changed()
    return { frameId: stored.id, width: frame.width, height: frame.height, ...file, kind: frame.kind,
      ...(frame.windowId ? { windowId: frame.windowId, ...windowCoverage(frame, frame.blank) } : {}) }
  }

  private async focus(tabId: string, control: TabControl, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!isWindowId(body.windowId)) throw new DesktopControlError('Give a window id from the windows command.')
    const window = (await this.native.windows()).find(entry => entry.id === body.windowId)
    if (!window) throw new DesktopControlError('That window is not open or not visible; run windows again.')
    const target = this.target(window, control)
    if ('blocked' in target) throw this.refuse(tabId, 'focus', undefined, DESKTOP_BLOCK_MESSAGES[target.blocked], 403)
    this.checkListed(control, window)
    if (!control.limiter.take()) throw new DesktopControlError('Too many desktop actions; at most 10 a second.', 429)
    await this.approveApp(tabId, control, 'focus', target)
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    const current = (await this.native.windows()).find(entry => entry.id === window.id)
    const checkedTarget = current && this.target(current, control)
    if (!checkedTarget || 'blocked' in checkedTarget || checkedTarget.key !== target.key || !sameInstance(current, window)) throw new DesktopControlError('That window changed or closed; run windows again.', 409)
    this.alive(tabId, control)
    const front = await this.native.focus(window.id)
    const focused = (await this.native.windows()).find(entry => entry.id === window.id)
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    this.alive(tabId, control)
    if (!focused || !sameInstance(focused, window) || this.blockReason(focused, control)) throw new DesktopControlError('That window changed or closed; run windows again.', 409)
    this.record(tabId, { command: 'focus', app: target.name, result: front ? 'ok' : 'failed', message: front ? 'Brought to the front.' : 'Windows did not bring it to the front.' })
    this.host.changed()
    return { focused: front, ...(front ? {} : { hint: 'Windows kept another window in front. Check the window list before retrying.' }) }
  }

  private frameFor(tabId: string, control: TabControl, command: string, frameId: unknown): Frame {
    if (!isFrameId(frameId)) throw new DesktopControlError('Give the frameId of the screenshot the action was planned from.')
    const frame = control.frames.find(entry => entry.id === frameId)
    if (!frame) throw this.refuse(tabId, command, undefined, 'That screenshot is no longer kept (only the last few are); take a new screenshot.', 409)
    this.checkFrameAge(tabId, command, frame, 0)
    return frame
  }

  private checkFrameAge(tabId: string, command: string, frame: Frame, approvalWaitMs: number): void {
    if (Date.now() - frame.createdAt - approvalWaitMs > DESKTOP_FRAME_MAX_AGE_MS || frame.epoch !== this.epoch) {
      throw this.refuse(tabId, command, undefined, 'The screen changed; take a new screenshot. (Screenshots older than 30 seconds are not used.)', 409)
    }
  }

  private hitTest(windows: DesktopNativeWindow[], point: { x: number; y: number }): DesktopNativeWindow | null {
    return windows.find(window => !window.clickThrough && !window.minimized && rectContains(window.bounds, point)) ?? null
  }

  private layout(windows: DesktopNativeWindow[]): Frame['layout'] {
    return windows.filter(window => !window.clickThrough && !window.minimized)
      .map(({ id, pid, processCreated, owner, bounds, opaque }) => ({ id, pid, processCreated, owner, bounds, opaque: opaque === true }))
  }

  private stableCrop(frame: Pick<Frame, 'windowId' | 'identity' | 'bounds' | 'layout' | 'blank'>, windows: DesktopNativeWindow[]): boolean {
    const target = windows.find(window => window.id === frame.windowId)
    if (!target || !this.inTarget(target, target, windows, frame.identity) ||
        !sameWindowStack(frame.layout, this.layout(windows), target.id, frame.bounds)) return false
    const masks = this.blankFor('window', windows, target, frame.identity).filter(rect => intersectRect(rect, frame.bounds))
    const before = frame.blank.filter(rect => intersectRect(rect, frame.bounds))
    return before.length === masks.length && before.every((rect, i) => sameRect(rect, masks[i]!))
  }

  /**
   * The window under the point must be the one the frame showed there, unmoved: pixels alone can't tell two windows of
   * the same app apart (two documents' identical title bars), so a window that now covers the point needs a new screenshot.
   */
  private sameWindowAt(frame: Frame, windows: DesktopNativeWindow[], hit: DesktopNativeWindow, point: { x: number; y: number }): boolean {
    const shown = frame.layout.find(window => rectContains(window.bounds, point))
    if (!shown || !sameInstance(shown, hit) || !sameRect(shown.bounds, hit.bounds)) return false
    if (frame.kind === 'screen') return true
    const target = windows.find(window => window.id === frame.windowId)
    return !!target && sameInstance(frame.layout.find(entry => entry.id === target.id), target) &&
      sameRect(target.bounds, frame.bounds) && shown.owner === hit.owner && this.inTarget(hit, target, windows, frame.identity)
  }

  /** The window under a point must be an approved app that the frame showed; returns it, approving it if needed. */
  private async pointTarget(tabId: string, control: TabControl, command: string, frame: Frame, windows: DesktopNativeWindow[], point: { x: number; y: number }, framePoint: { x: number; y: number }): Promise<Target> {
    if (frame.kind === 'window') {
      const framed = windows.find(window => window.id === frame.windowId)
      if (!framed || !sameRect(framed.bounds, frame.bounds)) throw this.refuse(tabId, command, undefined, 'The window moved, resized or closed; take a new screenshot.', 409)
    }
    const hit = this.hitTest(windows, point)
    if (!hit) throw this.refuse(tabId, command, undefined, 'There is no window at that point.', 409)
    const target = this.target(hit, control)
    if ('blocked' in target) throw this.refuse(tabId, command, undefined, `The point is on a blocked window. ${DESKTOP_BLOCK_MESSAGES[target.blocked]}`, 403)
    if (frame.kind === 'window' && target.key !== frame.identity) {
      throw this.refuse(tabId, command, target.name, `The point is on another app’s window (${target.name}); take a screenshot of that window first.`, 409)
    }
    if (!this.sameWindowAt(frame, windows, hit, point)) throw this.refuse(tabId, command, target.name, 'A different window is at that point. Focus the target and take a new screenshot.', 409)
    // Before the person is asked about the app: a point that will be refused anyway must not cost them a prompt, or
    // leave a grant behind.
    this.refuseHidden(tabId, command, frame, point, framePoint, target.name)
    await this.approveApp(tabId, control, command, target)
    return target
  }

  /** Re-capture the frame's area and compare the pixels around the point, so a dialog drawn since the screenshot is caught. */
  private async patchUnchanged(frame: Frame, windows: DesktopNativeWindow[], x: number, y: number): Promise<boolean> {
    const framed = frame.kind === 'window' ? windows.find(window => window.id === frame.windowId) ?? null : null
    const blank = this.blankFor(frame.kind, windows, framed, frame.identity)
    const patch = patchRect(frame, x, y)
    // Painted-over pixels are the same grey in both captures whatever is under them. So the paint itself has to be in
    // the same place: if it is not, a blocked window moved, opened or was uncovered near the point.
    if (maskInPatch(frame, frame.blank, patch) !== maskInPatch(frame, blank, patch)) return false
    const now = await this.host.capture(frame.bounds, { width: frame.width, height: frame.height }, blank)
    if (framed && !this.stableCrop({ ...frame, layout: this.layout(windows), blank }, await this.native.windows())) {
      throw new DesktopControlError('The screen changed; take a new screenshot.', 409)
    }
    return patchesMatch(frame.bitmap, now, frame, patch)
  }

  /** A point the screenshot showed as paint: the session could not see what is there, so it may not act on it. */
  private refuseHidden(tabId: string, command: string, frame: Frame, point: { x: number; y: number }, framePoint: { x: number; y: number }, app: string | undefined, what = 'That point'): void {
    // The paint is drawn in the screenshot's own pixels, rounded outwards, so on a scaled-down screenshot a painted
    // pixel at the edge can stand for a screen point just outside the rectangle. Both are checked.
    const pixel = { x: Math.floor(framePoint.x), y: Math.floor(framePoint.y) }
    if (frame.blank.some(rect => rectContains(rect, point) || rectContains(screenRectToFrame(frame, rect), pixel))) {
      throw this.refuse(tabId, command, app, `${what} is painted over in the screenshot, so what is there was not shown. Take a screenshot of the window itself.`, 403)
    }
  }

  /**
   * The window with the keyboard focus, which must be the frame's window (unmoved) for a window frame, so a new
   * dialog of the same app doesn't take keys planned on another window; and `windowId` once the action has started.
   */
  private keyboardTarget(tabId: string, command: string, frame: Frame, windows: DesktopNativeWindow[], foregroundId: string | null, windowId: string | null): Target {
    const foreground = windows.find(window => window.id === foregroundId)
    if (!foreground) throw this.refuse(tabId, command, undefined, 'No window has the keyboard focus.', 409)
    const resolved = this.target(foreground, this.tabs.get(tabId))
    if ('blocked' in resolved) throw this.refuse(tabId, command, undefined, `The window with the keyboard focus is blocked. ${DESKTOP_BLOCK_MESSAGES[resolved.blocked]}`, 403)
    if (frame.kind === 'window' && resolved.key !== frame.identity) {
      throw this.refuse(tabId, command, resolved.name, `The keyboard focus is in another app (${resolved.name}); focus the window from the screenshot first.`, 409)
    }
    if ((frame.kind === 'window' && (foreground.id !== frame.windowId || !sameRect(foreground.bounds, frame.bounds) ||
        !sameInstance(frame.layout.find(window => window.id === frame.windowId), foreground))) || (windowId !== null && foreground.id !== windowId)) {
      throw this.refuse(tabId, command, resolved.name, 'The keyboard focus moved to another window, or the window moved; take a new screenshot.', 409)
    }
    if (frame.kind === 'window' && frame.blank.length && windowCoverage(frame, frame.blank).coverage === 'full') {
      throw this.refuse(tabId, command, resolved.name, 'The focused window was completely covered in the screenshot; take a new screenshot.', 409)
    }
    if (frame.kind === 'screen') {
      const seenIndex = frame.layout.findIndex(window => window.id === foreground.id)
      const seen = seenIndex >= 0 ? frame.layout[seenIndex] : undefined
      if (!seen || !sameInstance(seen, foreground) || !sameRect(foreground.bounds, seen.bounds)) {
        throw this.refuse(tabId, command, resolved.name, 'The focused window opened, moved or resized since the screenshot; take a new screenshot.', 409)
      }
      const insideDisplay = foreground.bounds.x >= frame.bounds.x
        && foreground.bounds.y >= frame.bounds.y
        && foreground.bounds.x + foreground.bounds.width <= frame.bounds.x + frame.bounds.width
        && foreground.bounds.y + foreground.bounds.height <= frame.bounds.y + frame.bounds.height
      if (!insideDisplay) {
        throw this.refuse(tabId, command, resolved.name, 'The focused window is not fully inside the captured display; take a screenshot of that window itself.', 409)
      }
      const coverCandidates = opaqueCover(foreground.bounds)
      const cover = coverCandidates.length > 0 ? coverCandidates : [foreground.bounds]
      if (cover.some(rect => frame.blank.some(blank => intersectRect(rect, blank) !== null))) {
        throw this.refuse(tabId, command, resolved.name, 'The focused window was painted over in the screenshot, so what is there was not shown. Take a screenshot of the window itself.', 403)
      }
      const earlierOpaqueCovers = frame.layout.slice(0, seenIndex).filter(window => window.opaque).flatMap(window => opaqueCover(window.bounds))
      if (!cover.some(rect => subtractRects(rect, earlierOpaqueCovers).length > 0)) {
        throw this.refuse(tabId, command, resolved.name, 'The focused window was completely covered in the screenshot; take a new screenshot.', 409)
      }
    }
    return resolved
  }

  /**
   * Whether the focus left the control `from` and then stayed on its new control: the app has processed the Tab.
   * A stop or turn-off while it waits ends the request at the next look.
   */
  private async focusMoved(tabId: string, control: TabControl, from: string | null): Promise<boolean> {
    if (from === null) return false
    let seen: string | null = null
    for (const end = Date.now() + FOCUS_MOVE_MS; Date.now() < end;) {
      await new Promise(resolve => setTimeout(resolve, FOCUS_POLL_MS))
      this.alive(tabId, control)
      const now = (await this.native.focused().catch(() => UNKNOWN_FOCUS)).id
      if (now !== null && now !== from && now === seen) return true
      seen = now
    }
    return false
  }

  private userInputSince(count: number): boolean {
    return this.monitor.read().count !== count
  }

  private async input(tabId: string, control: TabControl, command: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!control.limiter.take()) throw new DesktopControlError('Too many desktop actions; at most 10 a second.', 429)
    if (Date.now() - this.monitor.read().lastAt < RECENT_INPUT_MS) {
      throw this.refuse(tabId, command, undefined, 'The user is using the mouse or keyboard; try again in a moment.', 409)
    }
    const frame = this.frameFor(tabId, control, command, body.frameId)
    let windows = await this.native.windows()
    let target: Target
    let perform: () => Promise<void>
    let summary: string
    /** How much of a type request was sent when it stopped after a Tab or Enter. */
    let stopped: { typed: number; total: number } | null = null

    if (command === 'type' || command === 'key') {
      const chord = command === 'key' ? checked(() => parseDesktopChord(String(body.chord ?? ''), this.host.reservedAccelerators())) : null
      const text = command === 'type' ? checked(() => validateDesktopText(body.text)) : ''
      const resolved = this.keyboardTarget(tabId, command, frame, windows, await this.native.foreground(), null)
      await this.approveApp(tabId, control, command, resolved)
      target = resolved
      // Before every keystroke batch: still the same window, and not a password field. A Tab or Enter can move the
      // focus, and any key (a letter, or Ctrl+V of a clipboard Copilot set) can enter text, so `key` is checked too.
      const verifyKeyboardWindow = async (): Promise<Target> => {
        const now = this.keyboardTarget(tabId, command, frame, await this.native.windows(), await this.native.foreground(), resolved.window.id)
        if (now.key !== resolved.key || !sameInstance(now.window, resolved.window)) throw this.refuse(tabId, command, now.name, 'The focused app changed; take a new screenshot.', 409)
        return now
      }
      const ready = async (): Promise<DesktopNativeFocus> => {
        if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
        const now = await verifyKeyboardWindow()
        const focused = await this.native.focused().catch(() => UNKNOWN_FOCUS)
        if (focused.pid !== now.window.pid) throw this.refuse(tabId, command, now.name, 'Desktop control could not tell which control has the keyboard focus, so it did not type.', 409)
        if (focused.password !== false) throw this.refuse(tabId, command, now.name, 'The focused control is a password field (or could not be checked), so desktop control did not type. Ask the user to enter it.', 403)
        // UI Automation can take long enough for another document in this PID to take focus.
        await verifyKeyboardWindow()
        this.alive(tabId, control)
        this.checkFrameAge(tabId, command, frame, control.approvalWaitMs)
        return focused
      }
      summary = command === 'type' ? `Typed ${text.length} characters.` : `Pressed ${[...chord!.modifiers, chord!.key].join('+')}.`
      perform = command === 'type'
        ? async () => {
          const before = this.monitor.read().count
          const segments = typeSegments(text)
          let sent = 0
          for (const [index, segment] of segments.entries()) {
            const focus = await ready()
            if (this.userInputSince(before)) throw new DesktopControlError('USER_INPUT')
            await this.native.type(segment)
            sent += segment.length
            if (index === segments.length - 1 || (segment !== '\t' && segment !== '\n')) continue
            // SendInput only queues the key, so a check after a fixed wait may run before the app moves its focus.
            // Go on after a Tab only once the app shows it moved the focus. Enter can submit, or run a page's own
            // handler, whatever the control is, so always stop after it; the rest is checked again in a new request.
            if (segment === '\t' && await this.focusMoved(tabId, control, focus.id)) continue
            stopped = { typed: sent, total: text.length }
            return
          }
        }
        : async () => { await ready(); await this.native.key(chord!.vks) }
    } else {
      const point = checked(() => framePointToScreen(frame, body.x, body.y))
      target = await this.pointTarget(tabId, control, command, frame, windows, point, { x: body.x as number, y: body.y as number })
      if (command === 'click' || command === 'scroll' || command === 'drag' || command === 'move') {
        windows = await this.native.windows()
        this.alive(tabId, control)
        const hit = this.hitTest(windows, point)
        const current = hit && this.target(hit, control)
        if (!current || 'blocked' in current || current.key !== target.key || !this.sameWindowAt(frame, windows, current.window, point)) {
          throw this.refuse(tabId, command, target.name, 'The screen changed; take a new screenshot.', 409)
        }
        if (!await this.patchUnchanged(frame, windows, body.x as number, body.y as number)) {
          throw this.refuse(tabId, command, target.name, 'The screen changed around that point; take a new screenshot.', 409)
        }
      }
      // The last check, with the windows as they are right before dispatch (a window may have opened during the
      // capture or an approval): each point is still on the window the frame showed there.
      const settled = async (points: Array<{ at: { x: number; y: number }; windowId: string }>): Promise<void> => {
        if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
        const now = await this.native.windows()
        if (frame.kind === 'window' && !this.stableCrop(frame, now)) {
          throw this.refuse(tabId, command, target.name, 'The screen changed; take a new screenshot.', 409)
        }
        for (const { at, windowId } of points) {
          const hit = this.hitTest(now, at)
          const current = hit ? this.target(hit, control) : null
          if (!current || 'blocked' in current || current.window.id !== windowId || !this.sameWindowAt(frame, now, current.window, at)) {
            throw this.refuse(tabId, command, target.name, 'The screen changed; take a new screenshot.', 409)
          }
        }
        this.alive(tabId, control)
        this.checkFrameAge(tabId, command, frame, control.approvalWaitMs)
      }
      const start = [{ at: point, windowId: target.window.id }]
      if (command === 'click') {
        const button = body.button === undefined ? 'left' : body.button
        if (button !== 'left' && button !== 'right' && button !== 'middle') throw new DesktopControlError('The button is left, right or middle.')
        const count = body.double === true ? 2 : 1
        summary = `${count === 2 ? 'Double-clicked' : 'Clicked'} ${button} at ${body.x},${body.y}.`
        perform = async () => { await settled(start); await this.native.click(point.x, point.y, button, count) }
      } else if (command === 'move') {
        summary = `Moved the pointer to ${body.x},${body.y}.`
        perform = async () => { await settled(start); await this.native.move(point.x, point.y) }
      } else if (command === 'scroll') {
        const dx = Number(body.dx ?? 0)
        const dy = Number(body.dy ?? 0)
        if (![dx, dy].every(value => Number.isInteger(value) && Math.abs(value) <= 20) || (dx === 0 && dy === 0)) throw new DesktopControlError('Scroll by whole steps between -20 and 20 (dy down is positive).')
        summary = `Scrolled ${dx},${dy} at ${body.x},${body.y}.`
        perform = async () => { await settled(start); await this.native.scroll(point.x, point.y, dx, dy) }
      } else {
        const to = checked(() => framePointToScreen(frame, body.toX, body.toY))
        const end = this.hitTest(windows, to)
        const endTarget = end ? this.target(end, control) : null
        if (!endTarget || 'blocked' in endTarget) throw this.refuse(tabId, command, target.name, 'The drag would end on a blocked window or on no window.', 403)
        // The end is checked like the start: the same app for a window screenshot, a point that was shown, unchanged pixels.
        if (frame.kind === 'window' && endTarget.key !== frame.identity) {
          throw this.refuse(tabId, command, endTarget.name, `The drag would end on another app’s window (${endTarget.name}); take a screenshot of that window first.`, 409)
        }
        if (!this.sameWindowAt(frame, windows, endTarget.window, to)) throw this.refuse(tabId, command, endTarget.name, 'A different window is where the drag ends now; take a new screenshot.', 409)
        this.refuseHidden(tabId, command, frame, to, { x: body.toX as number, y: body.toY as number }, endTarget.name, 'The point where the drag ends')
        await this.approveApp(tabId, control, command, endTarget)
        // After the approval, which may have waited for the person: a dialog can have opened inside either window in
        // the meantime without moving it, so the pixels at both ends are compared now.
        windows = await this.native.windows()
        this.alive(tabId, control)
        if (!await this.patchUnchanged(frame, windows, body.x as number, body.y as number)) {
          throw this.refuse(tabId, command, target.name, 'The screen changed around that point; take a new screenshot.', 409)
        }
        if (!await this.patchUnchanged(frame, windows, body.toX as number, body.toY as number)) {
          throw this.refuse(tabId, command, endTarget.name, 'The screen changed where the drag ends; take a new screenshot.', 409)
        }
        summary = `Dragged from ${body.x},${body.y} to ${body.toX},${body.toY}.`
        perform = async () => { await settled([...start, { at: to, windowId: endTarget.window.id }]); await this.native.drag(point, to) }
      }
    }

    // The user may have clicked an approval prompt: their input from before the action does not count.
    const before = this.monitor.read().count
    try {
      this.alive(tabId, control)
      await perform()
    } catch (error) {
      if (error instanceof DesktopControlError && error.message === 'USER_INPUT') {
        this.pause(tabId, 'Paused: the user typed or used the mouse while Copilot was typing.')
        throw this.refuse(tabId, command, target.name, 'The user used the mouse or keyboard during the action, so it stopped and desktop control paused.', 409)
      }
      throw error
    }
    if (this.userInputSince(before)) this.pause(tabId, 'Paused: the user used the mouse or keyboard during an action.')
    if (typeof control.route !== 'string') await this.verifyWsl(tabId, control)
    const partial = stopped as { typed: number; total: number } | null
    if (partial) summary = `Typed ${partial.typed} of ${partial.total} characters; stopped after a Tab or Enter.`
    this.record(tabId, { command, app: target.name, result: 'ok', message: summary })
    this.host.changed()
    const paused = this.tabs.get(tabId)?.paused ? { paused: true } : {}
    if (partial) {
      return {
        done: false, app: target.name, typed: partial.typed, remaining: partial.total - partial.typed, ...paused,
        hint: 'Typing stopped after a Tab or Enter, which can move the keyboard focus. Take a new screenshot, check where the focus is, then type the rest.',
      }
    }
    return { done: true, app: target.name, ...paused }
  }

  // Loopback endpoint

  tokenTab(authorization: string): string | null {
    for (const [tabId, control] of this.tabs) if (typeof control.route === 'string' && constantTimeTokenEqual(authorization, `Bearer ${control.route}`)) return tabId
    return null
  }
}

/** Remove a session's state file only while it still holds this token, so a newer one is never removed. */
async function removeStateFile(path: string, token: string): Promise<void> {
  try {
    const saved = JSON.parse(await readFile(path, 'utf8')) as { token?: string }
    if (saved.token === token) await rm(path, { force: true })
  } catch { /* Already removed. */ }
}

/** Text in chunks, with each Tab and newline on its own so the focus is checked again after it. */
function typeSegments(text: string): string[] {
  const segments: string[] = []
  for (const part of text.split(/([\t\n])/)) {
    for (let index = 0; index < part.length; index += TYPE_CHUNK) segments.push(part.slice(index, index + TYPE_CHUNK))
  }
  return segments
}

/** A request that fails the rules' validation is a refusal (400), not a failure. */
function checked<T>(validate: () => T): T {
  try { return validate() } catch (error) {
    if (error instanceof DesktopControlError) throw error
    throw new DesktopControlError(error instanceof Error ? error.message : String(error))
  }
}
