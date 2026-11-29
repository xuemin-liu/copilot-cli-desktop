import { spawn } from 'node:child_process'
import { mkdtemp, open, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { writeFileAtomic } from './atomic-file.js'
import { antigravityDataRoot, claudeConfigRoot, codexSessionsRoot, type AgentCliResolution } from './agent-cli.js'
import {
  parseAntigravityStatusLineQuota,
  parseClaudeStatusLineQuota,
  parseCodexRateLimitsResult,
  parseCodexRolloutLine,
  parseCopilotQuotaResult,
  quotaContextHash,
} from './cli-quota-parse.js'
import {
  earliestUpcomingQuotaResetMs,
  emptyCliQuotaSnapshot,
  isQuotaWindowExpired,
  type CliQuotaSnapshot,
  type CliQuotaTabDiagnostic,
  type CliQuotasState,
  type CliQuotaStaleReason,
} from './cli-quota-types.js'
import {
  CliStatuslineBridge,
  type PrepareStatusLineResult,
  type StatusLineBridgeSkipReason,
  type StatusLineCli,
  type StatusLineTelemetryEvent,
} from './cli-statusline-bridge.js'
import { CopilotRpc, CopilotRpcError } from './copilot-rpc.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import { SESSION_CLIS, type OtherCli, type SessionCli } from './session-cli.js'
import type { CopilotResolution } from './types.js'

const RPC_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 5 * 60_000
const AUTO_COOLDOWN_MS = 60_000
const MANUAL_COOLDOWN_MS = 5_000
const ROLLOUT_CHUNK_BYTES = 64 * 1024
const ROLLOUT_MAX_TAIL_BYTES = 512 * 1024
const DEFAULT_TURN_QUIET_MS = 2_500
const ROLLOUT_PATTERN = /^rollout-.*\.jsonl$/i
const NON_TEXT_TERMINAL_INPUT = /\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\??\d+;\d+R|\x1b\[[?>]?[\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[\??\d+n/g
const CSI_SEQ_PREFIX = /^\x1b\[[0-9;?]*[ -/]*[@-~]/
const SS3_SEQ_PREFIX = /^\x1bO[@-~]/
const MAX_RPC_STDOUT_BYTES = 4 * 1024 * 1024

interface PersistedQuotaEntry {
  contextHash: string
  snapshot: CliQuotaSnapshot
}

interface PersistedQuotaFile {
  version: 1
  entries: Partial<Record<SessionCli, PersistedQuotaEntry>>
}

export interface CliQuotaServiceDeps {
  userDataDir: string
  initialEnabled: boolean
  getCopilotResolution: () => CopilotResolution | null
  getCopilotEnv: () => Promise<{ env: NodeJS.ProcessEnv; providerType: string; offline: boolean }>
  getOtherCliResolution: (cli: OtherCli, fresh?: boolean) => Promise<AgentCliResolution | null>
  getBaseEnv?: () => NodeJS.ProcessEnv
  hasOpenRegularTab: (cli: SessionCli) => boolean
  hasUnbridgedRunningTab?: (cli: StatusLineCli) => boolean
  getRunningStatusLineTabs?: () => Array<{ tabId: string; cli: StatusLineCli }>
  onChange: (state: CliQuotasState) => void
  diagnostic?: (message: string) => void
  now?: () => number
  turnQuietMs?: number
  skipStartupDeferredRefresh?: boolean
  fetchCopilotQuota?: (resolution: CopilotResolution, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<unknown>
  fetchCodexRateLimits?: (resolution: AgentCliResolution, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<unknown>
  readCodexRolloutSeed?: (sessionsRoot: string) => Promise<CliQuotaSnapshot | null>
  createBridge?: (onTelemetry: (event: StatusLineTelemetryEvent) => void) => CliStatuslineBridge
}

async function inQuotaTempDir<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'copilot-desktop-quota-'))
  try {
    return await run(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

export async function defaultFetchCopilotQuota(
  resolution: CopilotResolution,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<unknown> {
  return inQuotaTempDir(async (cwd) => {
    const rpc = new CopilotRpc(resolution, cwd, env)
    const onAbort = (): void => { void rpc.stop().catch(() => {}) }
    if (signal.aborted) {
      await rpc.stop()
      throw new Error('Quota request aborted')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await rpc.request('account.getQuota', {}, RPC_TIMEOUT_MS)
    } finally {
      signal.removeEventListener('abort', onAbort)
      await rpc.stop()
    }
  })
}

export async function defaultFetchCodexRateLimits(
  resolution: AgentCliResolution,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<unknown> {
  return inQuotaTempDir(async (cwd) => {
    if (signal.aborted) throw new Error('Quota request aborted')
    const child = spawn(resolution.command, [...resolution.prefixArgs, 'app-server'], {
      cwd,
      env: withCopilotPathAdditions(env, resolution.pathAdditions),
      windowsHide: true,
      detached: detachedGroup(),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const iterator = lines[Symbol.asyncIterator]()
    const timer = setTimeout(() => lines.close(), RPC_TIMEOUT_MS)
    const onAbort = (): void => { lines.close() }
    signal.addEventListener('abort', onAbort, { once: true })
    let bytes = 0
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_RPC_STDOUT_BYTES) lines.close()
    })
    child.on('error', () => lines.close())
    child.stdin.on('error', () => lines.close())
    child.once('exit', () => watchdog?.release())
    try {
      let id = 0
      const send = (msg: object): void => { child.stdin.write(JSON.stringify(msg) + '\n') }
      const receive = async (): Promise<Record<string, unknown>> => {
        const next = await iterator.next()
        if (next.done || bytes > MAX_RPC_STDOUT_BYTES) throw new Error('Codex app-server response ended')
        const parsed: unknown = JSON.parse(next.value)
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
      }
      const request = async (method: string, params: object): Promise<Record<string, unknown>> => {
        const reqId = ++id
        send({ id: reqId, method, params })
        for (;;) {
          const message = await receive()
          if (message.id !== reqId) continue
          if (message.error) {
            const err = message.error as { code?: unknown; message?: unknown }
            const code = typeof err.code === 'number' ? err.code : undefined
            throw new CopilotRpcError(
              typeof err.message === 'string' && err.message.trim() ? err.message.trim() : `Codex ${method} failed`,
              code,
              method,
            )
          }
          return message.result && typeof message.result === 'object' ? message.result as Record<string, unknown> : {}
        }
      }
      await request('initialize', { clientInfo: { name: 'copilot_cli_desktop', title: 'Copilot CLI Desktop', version: '1.0.0' } })
      send({ method: 'initialized' })
      return await request('account/rateLimits/read', {})
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      lines.close()
      child.stdin.destroy()
      if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid)
      watchdog?.release()
    }
  })
}

async function listSubdirsDesc(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => b.localeCompare(a))
}

/**
 * Walks `<codexSessionsRoot>/YYYY/MM/DD` in reverse order, picks the newest `rollout-*.jsonl`
 * by file mtime, and reads backwards in 64 KiB chunks up to 512 KiB (dropping any partial
 * leading line when offset > 0) to extract the latest `token_count.rate_limits` seed.
 */
export async function readLatestCodexRolloutSeed(sessionsRoot: string): Promise<CliQuotaSnapshot | null> {
  const candidates: Array<{ path: string; mtimeMs: number }> = []
  const years = await listSubdirsDesc(sessionsRoot)
  for (const year of years) {
    if (!/^\d{4}$/.test(year)) continue
    const months = await listSubdirsDesc(join(sessionsRoot, year))
    for (const month of months) {
      if (!/^\d{2}$/.test(month)) continue
      const days = await listSubdirsDesc(join(sessionsRoot, year, month))
      for (const day of days) {
        if (!/^\d{2}$/.test(day)) continue
        const dayDir = join(sessionsRoot, year, month, day)
        const files = await readdir(dayDir).catch(() => [])
        for (const name of files) {
          if (!ROLLOUT_PATTERN.test(name)) continue
          const full = join(dayDir, name)
          const info = await stat(full).catch(() => null)
          if (info?.isFile()) candidates.push({ path: full, mtimeMs: info.mtimeMs })
        }
        // Check up to the 2 most recent populated day folders to handle midnight/timezone boundaries.
        if (candidates.length >= 6) break
      }
      if (candidates.length >= 6) break
    }
    if (candidates.length >= 6) break
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

  for (const candidate of candidates.slice(0, 3)) {
    const parsed = await readCodexRolloutTail(candidate.path, new Date(candidate.mtimeMs).toISOString())
    if (parsed) return parsed
  }
  return null
}

export async function readCodexRolloutTail(filePath: string, fallbackUpdatedAt: string): Promise<CliQuotaSnapshot | null> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) return null
    const maxRead = Math.min(info.size, ROLLOUT_MAX_TAIL_BYTES)
    let readSoFar = 0
    let remainder = ''
    while (readSoFar < maxRead) {
      const chunkLen = Math.min(ROLLOUT_CHUNK_BYTES, maxRead - readSoFar)
      const offset = info.size - readSoFar - chunkLen
      const buf = Buffer.alloc(chunkLen)
      const { bytesRead } = await handle.read(buf, 0, chunkLen, offset)
      if (bytesRead <= 0) break
      readSoFar += bytesRead
      const text = buf.subarray(0, bytesRead).toString('utf8') + remainder
      const lines = text.split(/\r?\n/)
      // When not at start of file, lines[0] is almost certainly a partial line; carry it to the next chunk.
      if (offset > 0) {
        remainder = lines.shift() ?? ''
      } else {
        remainder = ''
      }
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim()
        if (!line || !line.includes('"token_count"')) continue
        const parsed = parseCodexRolloutLine(line, fallbackUpdatedAt)
        if (parsed) return parsed
      }
    }
    return null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

export class CliQuotaService {
  private readonly cachePath: string
  private readonly baseEnv: () => NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly diagnostic: (message: string) => void
  readonly bridge: CliStatuslineBridge

  private enabled: boolean
  private generation = 1
  private closed = false
  private windowVisible = true
  private settingsVisible = false
  private readonly snapshots: Record<SessionCli, CliQuotaSnapshot>
  private readonly snapshotVersions: Record<SessionCli, number> = { copilot: 0, claude: 0, codex: 0, antigravity: 0 }
  private readonly contextHashes: Partial<Record<SessionCli, string>> = {}
  private readonly contextGenerations: Record<SessionCli, number> = { copilot: 0, claude: 0, codex: 0, antigravity: 0 }
  private readonly refreshing: Partial<Record<SessionCli, boolean>> = {}
  private readonly inFlight = new Map<SessionCli, Promise<void>>()
  private readonly activeAbortByCli = new Map<SessionCli, AbortController>()
  private readonly abortControllers = new Set<AbortController>()
  private readonly lastAutoRefreshAt = new Map<SessionCli, number>()
  private readonly lastManualRefreshAt = new Map<SessionCli, number>()
  private readonly seenTelemetryTabs = new Set<string>()
  private readonly noTelemetryTabs = new Map<string, StatusLineCli>()
  private readonly pendingTurnTabs = new Map<string, { cli: StatusLineCli; sawOutput: boolean; timer: NodeJS.Timeout | null }>()
  private readonly tabInputState = new Map<string, { inBracketedPaste: boolean; draft: string; recalled: boolean; afterSlashCommand: boolean }>()
  private readonly tabSkipDiagnostics = new Map<string, { cli: StatusLineCli; message: string }>()
  private pollTimer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private expiryTimer: NodeJS.Timeout | null = null
  private persistQueue = Promise.resolve()

  constructor(private readonly deps: CliQuotaServiceDeps) {
    this.cachePath = join(deps.userDataDir, 'cli-quotas.json')
    this.baseEnv = deps.getBaseEnv ?? (() => process.env)
    this.now = deps.now ?? Date.now
    this.diagnostic = deps.diagnostic ?? (() => {})
    this.enabled = deps.initialEnabled
    this.snapshots = {} as Record<SessionCli, CliQuotaSnapshot>
    for (const cli of SESSION_CLIS) this.snapshots[cli] = emptyCliQuotaSnapshot(cli, false)
    this.bridge = deps.createBridge
      ? deps.createBridge((event) => this.handleBridgeTelemetry(event))
      : new CliStatuslineBridge(deps.userDataDir, (event) => this.handleBridgeTelemetry(event), { diagnostic: this.diagnostic })
    this.bridge.setEnabled(this.enabled)
  }

  async start(): Promise<void> {
    if (this.closed) return
    if (this.enabled) {
      await this.bridge.start()
      await this.loadPersistedCache()
      await this.seedCodexFromRollout()
      this.scheduleExpiryTimer()
      this.emitState()
      if (!this.deps.skipStartupDeferredRefresh) {
        this.startupTimer = setTimeout(() => {
          this.startupTimer = null
          if (this.closed || !this.enabled) return
          void this.refreshInstalledIfRelevant()
        }, 3_000)
        this.startupTimer.unref()
      }
      this.startPollingTimer()
    }
  }

  snapshot(): CliQuotasState {
    const nowMs = this.now()
    const runningTabs = this.deps.getRunningStatusLineTabs?.() ?? null
    const tabDiagnostics: Record<string, CliQuotaTabDiagnostic> = {}
    if (this.enabled) {
      if (runningTabs) {
        for (const tab of runningTabs) {
          const skip = this.tabSkipDiagnostics.get(tab.tabId)
          if (skip) {
            tabDiagnostics[tab.tabId] = { staleReason: 'unsupported', message: skip.message }
          } else if (!this.bridge.hasActiveUnretiredSpawnForTab(tab.tabId)) {
            tabDiagnostics[tab.tabId] = { staleReason: 'restart-required', message: null }
          } else if (this.noTelemetryTabs.has(tab.tabId) && !this.seenTelemetryTabs.has(tab.tabId)) {
            tabDiagnostics[tab.tabId] = { staleReason: 'no-telemetry', message: null }
          }
        }
      } else {
        for (const [tabId, skip] of this.tabSkipDiagnostics) {
          tabDiagnostics[tabId] = { staleReason: 'unsupported', message: skip.message }
        }
      }
    }
    const snapshots = {} as Record<SessionCli, CliQuotaSnapshot>
    for (const cli of SESSION_CLIS) {
      const cliTabs = runningTabs && (cli === 'claude' || cli === 'antigravity')
        ? runningTabs.filter((tab) => tab.cli === cli)
        : null
      snapshots[cli] = this.decorateSnapshotForRead(this.snapshots[cli], nowMs, cliTabs)
    }
    return {
      enabled: this.enabled,
      refreshing: { ...this.refreshing },
      snapshots,
      tabDiagnostics,
    }
  }

  private decorateSnapshotForRead(
    source: CliQuotaSnapshot,
    nowMs: number,
    runningTabs: Array<{ tabId: string; cli: StatusLineCli }> | null = null,
  ): CliQuotaSnapshot {
    const copy: CliQuotaSnapshot = {
      ...source,
      windows: source.windows.map((w) => ({ ...w })),
    }
    if (copy.windows.length > 0 && copy.windows.every((w) => w.disabled || w.unlimited || isQuotaWindowExpired(w, nowMs))) {
      const hasTimedWindow = copy.windows.some((w) => Boolean(w.resetsAt))
      if (hasTimedWindow && !copy.staleReason) copy.staleReason = 'window-reset'
    }
    if (this.enabled && (copy.cli === 'claude' || copy.cli === 'antigravity')) {
      if (runningTabs !== null) {
        if (runningTabs.length === 0) {
          if (copy.staleReason === 'unsupported' || copy.staleReason === 'no-telemetry' || copy.staleReason === 'restart-required') {
            copy.staleReason = copy.windows.length > 0 ? null : (copy.installed ? 'awaiting-session' : 'not-installed')
            copy.error = null
          }
        } else {
          const allNeedRestart = runningTabs.every((tab) => !this.tabSkipDiagnostics.has(tab.tabId) && !this.bridge.hasActiveUnretiredSpawnForTab(tab.tabId))
          const allSkipped = runningTabs.every((tab) => this.tabSkipDiagnostics.has(tab.tabId))
          const allNoTelemetry = runningTabs.every((tab) => this.bridge.hasActiveUnretiredSpawnForTab(tab.tabId) && this.noTelemetryTabs.has(tab.tabId) && !this.seenTelemetryTabs.has(tab.tabId))
          if (allNeedRestart) {
            copy.staleReason = 'restart-required'
            copy.error = null
          } else if (allSkipped && copy.windows.length === 0) {
            const firstSkip = this.tabSkipDiagnostics.get(runningTabs[0]!.tabId)
            copy.staleReason = 'unsupported'
            copy.error = firstSkip?.message ?? copy.error
          } else if (allNoTelemetry && copy.windows.length === 0) {
            copy.staleReason = 'no-telemetry'
            copy.error = null
          } else if (copy.staleReason === 'unsupported' || copy.staleReason === 'no-telemetry' || copy.staleReason === 'restart-required') {
            copy.staleReason = copy.windows.length > 0 ? null : 'awaiting-session'
            copy.error = null
          }
        }
      } else {
        const hasNoTelemetryForCli = [...this.noTelemetryTabs.values()].includes(copy.cli)
        if (copy.staleReason !== 'unsupported' && this.deps.hasUnbridgedRunningTab?.(copy.cli)) {
          copy.staleReason = 'restart-required'
          copy.error = null
        } else if (copy.windows.length === 0 && (copy.staleReason === null || copy.staleReason === 'awaiting-session') && hasNoTelemetryForCli) {
          copy.staleReason = 'no-telemetry'
          copy.error = null
        }
      }
    }
    return copy
  }

  private emitState(): void {
    if (this.closed) return
    this.deps.onChange(this.snapshot())
  }

  private startPollingTimer(): void {
    if (this.pollTimer || this.closed || !this.enabled) return
    this.pollTimer = setInterval(() => {
      if (this.closed || !this.enabled || !this.windowVisible) return
      void this.refreshInstalledIfRelevant()
    }, POLL_INTERVAL_MS)
    this.pollTimer.unref()
  }

  private stopPollingTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  private scheduleExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
    if (this.closed || !this.enabled) return
    const nowMs = this.now()
    const nextResetMs = earliestUpcomingQuotaResetMs(this.snapshots, nowMs)
    if (nextResetMs === null) return
    // Cap timeout at 24h to avoid Node 32-bit signed int overflow; reschedules cleanly.
    const delayMs = Math.min(24 * 60 * 60_000, Math.max(500, nextResetMs - nowMs + 250))
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null
      if (this.closed || !this.enabled) return
      this.emitState()
      this.scheduleExpiryTimer()
      // Trigger a fresh RPC for copilot/codex when their reset window expires while visible.
      if (this.windowVisible) {
        const currentMs = this.now()
        for (const cli of ['copilot', 'codex'] as const) {
          if (this.snapshots[cli].windows.some((w) => isQuotaWindowExpired(w, currentMs))
            && (this.deps.hasOpenRegularTab(cli) || this.settingsVisible)) {
            void this.refresh(cli, { manual: false })
          }
        }
      }
    }, delayMs)
    this.expiryTimer.unref()
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.generation = this.bridge.setEnabled(enabled)
    if (!enabled) {
      this.stopPollingTimer()
      if (this.expiryTimer) {
        clearTimeout(this.expiryTimer)
        this.expiryTimer = null
      }
      this.abortInFlight()
      this.inFlight.clear()
      this.lastAutoRefreshAt.clear()
      this.lastManualRefreshAt.clear()
      this.noTelemetryTabs.clear()
      this.clearAllPendingTurns()
      this.tabInputState.clear()
      for (const cli of SESSION_CLIS) this.refreshing[cli] = false
      this.emitState()
      return
    }
    await this.bridge.start()
    this.startPollingTimer()
    this.scheduleExpiryTimer()
    this.emitState()
    if (this.windowVisible) void this.refreshInstalledIfRelevant()
  }

  noteWindowVisibility(visible: boolean): void {
    const wasHidden = !this.windowVisible
    this.windowVisible = visible
    if (visible && wasHidden && this.enabled && !this.closed) {
      // Re-evaluate expired windows after sleep/resume or long hide.
      this.emitState()
      this.scheduleExpiryTimer()
    }
  }

  noteSettingsOpen(open: boolean): void {
    this.settingsVisible = open
    if (open && this.enabled && !this.closed) {
      void this.refreshInstalledIfRelevant()
    }
  }

  noteRegularTabOpened(
    cli: SessionCli,
    statusLineLaunch?: { tabId: string; bridged: boolean; skipReason: StatusLineBridgeSkipReason | null },
  ): void {
    if (this.closed) return
    if (cli === 'claude' || cli === 'antigravity') {
      if (statusLineLaunch) {
        this.recordStatusLineSetup(cli, statusLineLaunch.tabId, statusLineLaunch.bridged, statusLineLaunch.skipReason)
      } else {
        const current = this.snapshots[cli]
        if (!current.installed || current.staleReason === 'not-installed') {
          this.snapshots[cli] = {
            ...current,
            installed: true,
            staleReason: current.staleReason === 'not-installed' ? 'awaiting-session' : current.staleReason,
          }
        }
      }
      if (this.enabled) this.emitState()
      return
    }
    if (!this.enabled) return
    if (cli === 'copilot' || cli === 'codex') {
      const snap = this.snapshots[cli]
      const stale = snap.source !== 'rpc' || snap.provisional || !snap.updatedAt
        || (this.now() - Date.parse(snap.updatedAt)) >= AUTO_COOLDOWN_MS
      if (stale) void this.refresh(cli, { manual: false })
    }
  }

  noteRegularTabExited(cli: SessionCli, tabId?: string): void {
    if (tabId) {
      this.bridge.retireTabTokens(tabId)
      this.seenTelemetryTabs.delete(tabId)
      this.noTelemetryTabs.delete(tabId)
      this.clearPendingTurn(tabId)
      this.tabInputState.delete(tabId)
      this.tabSkipDiagnostics.delete(tabId)
    }
    if (cli === 'claude' || cli === 'antigravity') {
      const current = this.snapshots[cli]
      const stillBlocked = [...this.tabSkipDiagnostics.values()].some((entry) => entry.cli === cli)
      if (!stillBlocked && current.staleReason === 'unsupported') {
        this.snapshots[cli] = {
          ...current,
          staleReason: current.windows.length > 0 ? null : 'awaiting-session',
          error: null,
        }
      }
      if (this.enabled && !this.closed) this.emitState()
      return
    }
    if (!this.enabled || this.closed) return
    if (cli === 'copilot' || cli === 'codex') {
      void this.refresh(cli, { manual: false })
    }
  }

  /**
   * Parses raw terminal input written to a Claude Code or Antigravity tab and arms turn-completion
   * tracking only on an actual submitted non-slash prompt (ignoring bracketed pastes, Alt/Shift+Enter,
   * draft line breaks, non-text terminal reports, empty Enters, slash/shell commands, and open menus).
   */
  noteTabInput(tabId: string, cli: StatusLineCli, data: string, dialogShown = false): void {
    if (!this.enabled || this.closed) return
    if (this.seenTelemetryTabs.has(tabId) || this.noTelemetryTabs.has(tabId)) return
    if (!this.bridge.hasActiveUnretiredSpawnForTab(tabId)) return
    const text = data.replace(NON_TEXT_TERMINAL_INPUT, '')
    if (!text) return
    let state = this.tabInputState.get(tabId)
    if (!state) {
      state = { inBracketedPaste: false, draft: '', recalled: false, afterSlashCommand: false }
      this.tabInputState.set(tabId, state)
    }
    const menuOpen = state.afterSlashCommand && dialogShown
    const appendDraft = (ch: string): void => {
      state.recalled = false
      state.afterSlashCommand = false
      if (state.draft.length < 256) state.draft += ch
    }
    const submitDraft = (): void => {
      const trimmed = state.draft.trimStart()
      const wasRecalled = state.recalled && !(state.afterSlashCommand && dialogShown)
      state.draft = ''
      state.recalled = false
      if (trimmed.length > 0) {
        state.afterSlashCommand = trimmed.startsWith('/')
        // Ignore slash commands (`/help`) and Claude local shell commands (`! echo hi`).
        if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) {
          this.noteTabPromptSubmitted(tabId, cli)
        }
      } else {
        state.afterSlashCommand = false
        if (wasRecalled) this.noteTabPromptSubmitted(tabId, cli)
      }
    }
    for (let i = 0; i < text.length;) {
      if (text.startsWith('\x1b[200~', i)) {
        state.inBracketedPaste = true
        i += 6
        continue
      }
      if (text.startsWith('\x1b[201~', i)) {
        state.inBracketedPaste = false
        i += 6
        continue
      }
      if (state.inBracketedPaste) {
        const ch = text[i]!
        if (ch === '\r' || ch === '\n') appendDraft('\n')
        else if (ch.charCodeAt(0) >= 0x20) appendDraft(ch)
        i++
        continue
      }
      const ch = text[i]!
      if (ch === '\x1b') {
        const next = text[i + 1]
        if (next === '\r' || next === '\n') {
          // Alt+Enter inserts a newline in the draft without submitting.
          appendDraft('\n')
          i += 2
          continue
        }
        const rest = text.slice(i)
        const csi = CSI_SEQ_PREFIX.exec(rest)
        if (csi) {
          const seq = csi[0]
          // Plain Kitty Enter (`\x1b[13u` / `\x1b[13;1u`) submits; modified Enter (Shift/Alt/Ctrl) does not.
          if (seq === '\x1b[13u' || seq === '\x1b[13;1u') {
            submitDraft()
          } else if ((seq === '\x1b[A' || seq === '\x1b[B') && state.draft.length === 0 && !menuOpen) {
            // Up/Down on an empty prompt recalls a prompt from command history (only suppressed while a menu is open).
            state.afterSlashCommand = false
            state.recalled = true
          }
          i += seq.length
          continue
        }
        const ss3 = SS3_SEQ_PREFIX.exec(rest)
        if (ss3) {
          const seq = ss3[0]
          if ((seq === '\x1bOA' || seq === '\x1bOB') && state.draft.length === 0 && !menuOpen) {
            state.afterSlashCommand = false
            state.recalled = true
          }
          i += seq.length
          continue
        }
        // Standalone Esc dismisses an open slash-command dialog.
        state.afterSlashCommand = false
        i++
        continue
      }
      if (ch === '\r') {
        submitDraft()
        i++
        continue
      }
      if (ch === '\n') {
        // Bare LF (Ctrl+J) inserts a draft line break rather than submitting.
        appendDraft('\n')
        i++
        continue
      }
      if (ch === '\x03' || ch === '\x04') {
        state.draft = ''
        state.recalled = false
        state.afterSlashCommand = false
        this.clearPendingTurn(tabId)
        i++
        continue
      }
      if (ch === '\x15') {
        const lastNl = state.draft.lastIndexOf('\n')
        state.draft = lastNl >= 0 ? state.draft.slice(0, lastNl + 1) : ''
        state.recalled = false
        i++
        continue
      }
      if (ch === '\x7f' || ch === '\b') {
        state.draft = state.draft.slice(0, -1)
        state.recalled = false
        i++
        continue
      }
      if (ch.charCodeAt(0) >= 0x20) appendDraft(ch)
      i++
    }
  }

  noteTabPromptSubmitted(tabId: string, cli: StatusLineCli): void {
    if (!this.enabled || this.closed) return
    if (this.seenTelemetryTabs.has(tabId) || this.noTelemetryTabs.has(tabId)) return
    if (!this.bridge.hasActiveUnretiredSpawnForTab(tabId)) return
    const existing = this.pendingTurnTabs.get(tabId)
    if (existing?.timer) clearTimeout(existing.timer)
    this.pendingTurnTabs.set(tabId, { cli, sawOutput: false, timer: null })
  }

  noteTabOutput(tabId: string, cli: StatusLineCli): void {
    if (!this.enabled || this.closed) return
    const pending = this.pendingTurnTabs.get(tabId)
    if (!pending || pending.cli !== cli) return
    if (this.seenTelemetryTabs.has(tabId) || this.noTelemetryTabs.has(tabId) || !this.bridge.hasActiveUnretiredSpawnForTab(tabId)) {
      this.clearPendingTurn(tabId)
      return
    }
    pending.sawOutput = true
    if (pending.timer) clearTimeout(pending.timer)
    const quietMs = Math.max(10, this.deps.turnQuietMs ?? DEFAULT_TURN_QUIET_MS)
    pending.timer = setTimeout(() => {
      this.pendingTurnTabs.delete(tabId)
      this.noteTabActivityCompleted(tabId, cli)
    }, quietMs)
    pending.timer.unref()
  }

  private clearPendingTurn(tabId: string): void {
    const pending = this.pendingTurnTabs.get(tabId)
    if (pending?.timer) clearTimeout(pending.timer)
    this.pendingTurnTabs.delete(tabId)
  }

  private clearAllPendingTurns(): void {
    for (const pending of this.pendingTurnTabs.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.pendingTurnTabs.clear()
  }

  noteTabActivityCompleted(tabId: string, cli: StatusLineCli): void {
    if (!this.enabled || this.closed) return
    this.clearPendingTurn(tabId)
    if (this.seenTelemetryTabs.has(tabId)) return
    if (!this.bridge.hasActiveUnretiredSpawnForTab(tabId)) return
    this.noTelemetryTabs.set(tabId, cli)
    const current = this.snapshots[cli]
    if (!current.installed) {
      this.snapshots[cli] = {
        ...current,
        installed: true,
        staleReason: current.staleReason === 'not-installed' ? 'awaiting-session' : current.staleReason,
      }
    }
    this.emitState()
  }

  async invalidateCopilotContext(): Promise<void> {
    if (this.closed) return
    this.contextGenerations.copilot++
    const active = this.activeAbortByCli.get('copilot')
    if (active) {
      active.abort()
      this.activeAbortByCli.delete('copilot')
    }
    this.inFlight.delete('copilot')
    this.refreshing.copilot = false
    delete this.contextHashes.copilot
    this.snapshotVersions.copilot++
    this.snapshots.copilot = emptyCliQuotaSnapshot('copilot', this.deps.getCopilotResolution()?.version !== null)
    this.lastAutoRefreshAt.delete('copilot')
    this.lastManualRefreshAt.delete('copilot')
    this.emitState()
    this.queuePersist()
    if (this.enabled && (this.deps.hasOpenRegularTab('copilot') || this.settingsVisible)) {
      void this.refresh('copilot', { manual: false })
    }
  }

  async prepareStatusLineSpawn(options: {
    tabId: string
    cli: StatusLineCli
    cwd: string
    trustFolders?: readonly string[]
    env?: NodeJS.ProcessEnv
    helpText: string | null
    existingArgs: readonly string[]
    /** When true, caller commits setup diagnostics via noteRegularTabOpened only once the tab is admitted. */
    deferDiagnostic?: boolean
  }): Promise<PrepareStatusLineResult> {
    const env = options.env ?? this.baseEnv()
    const contextKey = this.computeContextHashForOtherCli(options.cli, env)
    this.contextHashes[options.cli] = contextKey
    const result = await this.bridge.prepareSpawn({
      tabId: options.tabId,
      cli: options.cli,
      cwd: options.cwd,
      ...(options.trustFolders ? { trustFolders: options.trustFolders } : {}),
      contextKey,
      env,
      helpText: options.helpText,
      existingArgs: options.existingArgs,
    })
    if (!options.deferDiagnostic) {
      this.recordStatusLineSetup(options.cli, options.tabId, result.prepared !== null, result.skipReason)
      this.emitState()
    }
    return result
  }

  private recordStatusLineSetup(
    cli: StatusLineCli,
    tabId: string,
    bridged: boolean,
    skipReason: StatusLineBridgeSkipReason | null,
  ): void {
    this.tabSkipDiagnostics.delete(tabId)
    const current = this.snapshots[cli]
    if (bridged) {
      if (!current.installed || current.staleReason === 'not-installed') {
        this.snapshots[cli] = {
          ...current,
          installed: true,
          staleReason: current.staleReason === 'not-installed' ? 'awaiting-session' : current.staleReason,
        }
      }
      return
    }
    if (skipReason && skipReason !== 'disabled') {
      const message = this.describeSkipReason(cli, skipReason)
      this.tabSkipDiagnostics.set(tabId, { cli, message })
      if (!this.deps.getRunningStatusLineTabs) {
        if (current.windows.length === 0) {
          this.snapshots[cli] = {
            ...current,
            installed: true,
            staleReason: 'unsupported',
            error: message,
          }
          return
        }
      }
    }
    if (!current.installed || current.staleReason === 'not-installed') {
      this.snapshots[cli] = {
        ...current,
        installed: true,
        staleReason: current.staleReason === 'not-installed' ? 'awaiting-session' : current.staleReason,
      }
    }
  }

  private describeSkipReason(cli: StatusLineCli, reason: string): string {
    const name = cli === 'claude' ? 'Claude Code' : 'Antigravity CLI'
    switch (reason) {
      case 'no-runtime': return `Install Node.js on PATH to enable live ${name} quota telemetry.`
      case 'policy-blocked': return `${name} settings or hooks policy blocks automatic quota telemetry.`
      case 'untrusted-workspace': return `Trust this workspace in ${name} to enable live quota telemetry.`
      case 'unsupported-flag': return `Update ${name} to a version supporting --settings for live quota telemetry.`
      case 'existing-settings': return `This session already passes custom --settings; automatic quota telemetry was skipped.`
      case 'unrecognized-statusline': return `Existing ${name} statusLine configuration uses an unsupported type.`
      default: return `Live ${name} quota telemetry is unavailable for this session.`
    }
  }

  private handleBridgeTelemetry(event: StatusLineTelemetryEvent): void {
    if (this.closed || !this.enabled || event.generation !== this.generation) return
    const parsed = event.cli === 'claude'
      ? parseClaudeStatusLineQuota(event.payload, event.observedAt)
      : parseAntigravityStatusLineQuota(event.payload, event.observedAt)
    if (!parsed) {
      // Only treat an empty status-line payload as missing telemetry when the CLI reported explicit API response
      // evidence (`apiResponded: true`). Startup/resume/permission-mode callbacks omit response metadata and must
      // leave any pending turn open for the completion path.
      if (event.payload.apiResponded === true && !this.seenTelemetryTabs.has(event.tabId)) {
        this.noteTabActivityCompleted(event.tabId, event.cli)
      }
      return
    }
    this.clearPendingTurn(event.tabId)
    this.tabInputState.delete(event.tabId)
    this.seenTelemetryTabs.add(event.tabId)
    this.noTelemetryTabs.delete(event.tabId)
    const current = this.snapshots[event.cli]
    const sameContext = !this.contextHashes[event.cli] || this.contextHashes[event.cli] === event.contextKey
    if (sameContext && current.updatedAt && !current.provisional && Date.parse(event.observedAt) < Date.parse(current.updatedAt)) {
      return
    }
    this.contextHashes[event.cli] = event.contextKey
    this.snapshotVersions[event.cli]++
    this.snapshots[event.cli] = parsed
    this.scheduleExpiryTimer()
    this.emitState()
    this.queuePersist()
  }

  private computeContextHashForOtherCli(cli: OtherCli, env: NodeJS.ProcessEnv): string {
    if (cli === 'codex') return quotaContextHash('codex', { codexHome: codexSessionsRoot(env) })
    if (cli === 'claude') return quotaContextHash('claude', { claudeConfigDir: claudeConfigRoot(env) })
    return quotaContextHash('antigravity', { antigravityRoot: antigravityDataRoot(env) })
  }

  private computeCopilotContextHash(env: NodeJS.ProcessEnv, providerType: string, offline: boolean): string {
    return quotaContextHash('copilot', {
      copilotHome: env.COPILOT_HOME || '',
      providerType,
      offline: offline ? '1' : '0',
    })
  }

  private async loadPersistedCache(): Promise<void> {
    const startVersions = { ...this.snapshotVersions }
    try {
      const raw = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>
      if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return
      const env = this.baseEnv()
      const copEnv = await this.deps.getCopilotEnv().catch(() => null)
      if (this.closed || !this.enabled) return
      for (const cli of SESSION_CLIS) {
        const entry = parsed.entries[cli]
        if (!entry || typeof entry.contextHash !== 'string' || !entry.snapshot || entry.snapshot.cli !== cli) continue
        const existing = this.snapshots[cli]
        // Never overwrite a newer refresh/telemetry/unsupported/error result that completed while startup loaded cache.
        if (this.snapshotVersions[cli] !== startVersions[cli] || existing.source !== 'none' || existing.updatedAt !== null || existing.windows.length > 0) continue
        const expectedHash = cli === 'copilot'
          ? (copEnv ? this.computeCopilotContextHash(copEnv.env, copEnv.providerType, copEnv.offline) : null)
          : this.computeContextHashForOtherCli(cli, env)
        if (!expectedHash || entry.contextHash !== expectedHash) continue
        this.contextHashes[cli] = expectedHash
        this.snapshots[cli] = {
          ...entry.snapshot,
          source: entry.snapshot.source === 'none' ? 'none' : 'cached',
          provisional: true,
        }
      }
    } catch {
      // Missing or malformed cache is ignored cleanly; live fetches rebuild it.
    }
  }

  private queuePersist(): void {
    const entries: Partial<Record<SessionCli, PersistedQuotaEntry>> = {}
    for (const cli of SESSION_CLIS) {
      const hash = this.contextHashes[cli]
      const snap = this.snapshots[cli]
      if (hash && snap.windows.length > 0) {
        entries[cli] = { contextHash: hash, snapshot: snap }
      }
    }
    const payload: PersistedQuotaFile = { version: 1, entries }
    this.persistQueue = this.persistQueue
      .then(() => writeFileAtomic(this.cachePath, JSON.stringify(payload)))
      .catch((error) => { this.diagnostic(`Could not persist CLI quotas: ${String(error)}`) })
  }

  private async seedCodexFromRollout(): Promise<void> {
    const startCodexVersion = this.snapshotVersions.codex
    const env = this.baseEnv()
    const root = codexSessionsRoot(env)
    const contextHash = this.computeContextHashForOtherCli('codex', env)
    const seed = await (this.deps.readCodexRolloutSeed
      ? this.deps.readCodexRolloutSeed(root)
      : readLatestCodexRolloutSeed(root)).catch(() => null)
    if (!seed || this.closed || !this.enabled) return
    if (this.snapshotVersions.codex !== startCodexVersion) return
    const existing = this.snapshots.codex
    if (existing.source === 'rpc' && !existing.provisional) return
    if (existing.updatedAt && seed.updatedAt && Date.parse(seed.updatedAt) <= Date.parse(existing.updatedAt)) return
    this.contextHashes.codex = contextHash
    this.snapshots.codex = { ...seed, provisional: true }
  }

  private async refreshInstalledIfRelevant(): Promise<void> {
    if (this.closed || !this.enabled) return
    const tasks: Array<Promise<unknown>> = []
    if (this.deps.hasOpenRegularTab('copilot') || this.settingsVisible) {
      tasks.push(this.refresh('copilot', { manual: false }))
    }
    if (this.deps.hasOpenRegularTab('codex') || this.settingsVisible) {
      tasks.push(this.refresh('codex', { manual: false }))
    }
    if (this.settingsVisible) {
      tasks.push(this.syncInstallState('claude'))
      tasks.push(this.syncInstallState('antigravity'))
    }
    await Promise.allSettled(tasks)
  }

  private async syncInstallState(cli: StatusLineCli): Promise<void> {
    const gen = this.generation
    const resolution = await this.deps.getOtherCliResolution(cli, false).catch(() => null)
    if (this.closed || !this.enabled || gen !== this.generation) return
    const installed = resolution?.version !== null && resolution !== null
    const current = this.snapshots[cli]
    if (current.installed !== installed) {
      this.snapshots[cli] = {
        ...current,
        installed,
        staleReason: !installed ? 'not-installed' : (current.windows.length > 0 ? current.staleReason : 'awaiting-session'),
      }
      this.emitState()
    }
  }

  async refresh(cli?: SessionCli, options: { manual?: boolean } = {}): Promise<CliQuotasState> {
    if (!this.enabled || this.closed) return this.snapshot()
    const targets: readonly SessionCli[] = cli ? [cli] : SESSION_CLIS
    await Promise.allSettled(targets.map((target) => this.refreshOne(target, options.manual === true)))
    return this.snapshot()
  }

  private refreshOne(cli: SessionCli, manual: boolean): Promise<void> {
    const existing = this.inFlight.get(cli)
    if (existing) return existing

    const nowMs = this.now()
    if (manual) {
      const last = this.lastManualRefreshAt.get(cli) ?? 0
      if (nowMs - last < MANUAL_COOLDOWN_MS) return Promise.resolve()
      this.lastManualRefreshAt.set(cli, nowMs)
    } else {
      const last = this.lastAutoRefreshAt.get(cli) ?? 0
      if (nowMs - last < AUTO_COOLDOWN_MS) return Promise.resolve()
      this.lastAutoRefreshAt.set(cli, nowMs)
    }

    let work: Promise<void> | undefined
    work = (async () => {
      const gen = this.generation
      const ctxGen = this.contextGenerations[cli]
      this.refreshing[cli] = true
      this.emitState()
      try {
        if (cli === 'copilot') await this.refreshCopilot(gen, ctxGen)
        else if (cli === 'codex') await this.refreshCodex(gen, ctxGen)
        else await this.syncInstallState(cli)
      } finally {
        if (this.inFlight.get(cli) === work) {
          this.refreshing[cli] = false
          this.inFlight.delete(cli)
        }
        if (!this.closed) {
          this.scheduleExpiryTimer()
          this.emitState()
        }
      }
    })()
    this.inFlight.set(cli, work)
    return work
  }

  private async refreshCopilot(gen: number, ctxGen: number): Promise<void> {
    const isStale = (): boolean => this.closed || !this.enabled || gen !== this.generation || ctxGen !== this.contextGenerations.copilot
    const resolution = this.deps.getCopilotResolution()
    if (!resolution || resolution.version === null) {
      if (!isStale()) {
        this.snapshotVersions.copilot++
        this.snapshots.copilot = emptyCliQuotaSnapshot('copilot', false)
      }
      return
    }
    const { env, providerType, offline } = await this.deps.getCopilotEnv()
    if (isStale()) return
    const contextHash = this.computeCopilotContextHash(env, providerType, offline)
    if (this.contextHashes.copilot && this.contextHashes.copilot !== contextHash) {
      this.snapshotVersions.copilot++
      this.snapshots.copilot = emptyCliQuotaSnapshot('copilot', true)
    }
    this.contextHashes.copilot = contextHash
    if (offline || (providerType && providerType !== 'github')) {
      this.snapshotVersions.copilot++
      this.snapshots.copilot = {
        ...emptyCliQuotaSnapshot('copilot', true),
        staleReason: 'unsupported',
        error: offline ? 'Copilot offline mode is enabled.' : 'Live quota is only available for GitHub Copilot accounts.',
      }
      return
    }
    const controller = new AbortController()
    this.abortControllers.add(controller)
    this.activeAbortByCli.set('copilot', controller)
    try {
      const raw = await (this.deps.fetchCopilotQuota
        ? this.deps.fetchCopilotQuota(resolution, env, controller.signal)
        : defaultFetchCopilotQuota(resolution, env, controller.signal))
      if (isStale()) return
      this.snapshotVersions.copilot++
      this.snapshots.copilot = parseCopilotQuotaResult(raw, new Date(this.now()).toISOString())
      this.queuePersist()
    } catch (error) {
      if (isStale()) return
      const unsupported = error instanceof CopilotRpcError && error.code === -32601
      const staleReason: CliQuotaStaleReason = unsupported ? 'unsupported' : 'error'
      this.snapshotVersions.copilot++
      this.snapshots.copilot = {
        ...emptyCliQuotaSnapshot('copilot', true),
        staleReason,
        error: unsupported
          ? 'Update Copilot CLI from Settings to view live quota.'
          : (error instanceof Error ? error.message : String(error)),
      }
      this.queuePersist()
    } finally {
      this.abortControllers.delete(controller)
      if (this.activeAbortByCli.get('copilot') === controller) this.activeAbortByCli.delete('copilot')
    }
  }

  private async refreshCodex(gen: number, ctxGen: number): Promise<void> {
    const isStale = (): boolean => this.closed || !this.enabled || gen !== this.generation || ctxGen !== this.contextGenerations.codex
    const resolution = await this.deps.getOtherCliResolution('codex', false).catch(() => null)
    if (isStale()) return
    if (!resolution || resolution.version === null) {
      this.snapshotVersions.codex++
      this.snapshots.codex = emptyCliQuotaSnapshot('codex', false)
      return
    }
    const env = this.baseEnv()
    const contextHash = this.computeContextHashForOtherCli('codex', env)
    if (this.contextHashes.codex && this.contextHashes.codex !== contextHash) {
      this.snapshotVersions.codex++
      this.snapshots.codex = emptyCliQuotaSnapshot('codex', true)
    }
    this.contextHashes.codex = contextHash
    const controller = new AbortController()
    this.abortControllers.add(controller)
    this.activeAbortByCli.set('codex', controller)
    try {
      const raw = await (this.deps.fetchCodexRateLimits
        ? this.deps.fetchCodexRateLimits(resolution, env, controller.signal)
        : defaultFetchCodexRateLimits(resolution, env, controller.signal))
      if (isStale()) return
      this.snapshotVersions.codex++
      this.snapshots.codex = parseCodexRateLimitsResult(raw, new Date(this.now()).toISOString())
      this.queuePersist()
    } catch (error) {
      if (isStale()) return
      const unsupported = error instanceof CopilotRpcError && error.code === -32601
      this.snapshotVersions.codex++
      this.snapshots.codex = {
        ...emptyCliQuotaSnapshot('codex', true),
        staleReason: unsupported ? 'unsupported' : 'error',
        error: unsupported
          ? 'Update Codex CLI to view live rate limits.'
          : (error instanceof Error ? error.message : String(error)),
      }
      this.queuePersist()
    } finally {
      this.abortControllers.delete(controller)
      if (this.activeAbortByCli.get('codex') === controller) this.activeAbortByCli.delete('codex')
    }
  }

  private abortInFlight(): void {
    for (const controller of this.abortControllers) controller.abort()
    this.abortControllers.clear()
  }

  async stop(): Promise<void> {
    this.closed = true
    this.stopPollingTimer()
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
    this.clearAllPendingTurns()
    this.tabInputState.clear()
    this.abortInFlight()
    await Promise.allSettled([this.bridge.stop(), this.persistQueue])
  }
}
