import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { CliSignedOutError, defaultFetchCopilotQuota, defaultFetchCodexRateLimits } from './cli-quota-rpc.js'
export { defaultFetchCopilotQuota, defaultFetchCodexRateLimits } from './cli-quota-rpc.js'
import { writeFileAtomic } from './atomic-file.js'
import type { Asked } from './auto-cli.js'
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
  emptyCliQuotasState,
  isQuotaWindowExpired,
  quotaInstallReason,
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
import { CopilotRpcError } from './copilot-rpc.js'
import { SESSION_CLIS, type OtherCli, type SessionCli } from './session-cli.js'
import type { CopilotResolution } from './types.js'

const POLL_INTERVAL_MS = 5 * 60_000
const AUTO_COOLDOWN_MS = 60_000
const MANUAL_COOLDOWN_MS = 5_000
const ROLLOUT_CHUNK_BYTES = 64 * 1024
const ROLLOUT_MAX_TAIL_BYTES = 512 * 1024
const ROLLOUT_PATTERN = /^rollout-.*\.jsonl$/i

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
  skipStartupDeferredRefresh?: boolean
  fetchCopilotQuota?: (resolution: CopilotResolution, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<unknown>
  fetchCodexRateLimits?: (resolution: AgentCliResolution, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<unknown>
  /** Asks the CLI itself. Without it, only the status lines of sessions report the limits of these two. */
  checkLimits?: (cli: StatusLineCli, resolution: AgentCliResolution, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<CliQuotaSnapshot>
  readCodexRolloutSeed?: (sessionsRoot: string) => Promise<CliQuotaSnapshot | null>
  createBridge?: (onTelemetry: (event: StatusLineTelemetryEvent) => void) => CliStatuslineBridge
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
  private readonly statusLineInstallVersions: Record<StatusLineCli, number> = { claude: 0, antigravity: 0 }
  private readonly contextHashes: Partial<Record<SessionCli, string>> = {}
  private readonly contextGenerations: Record<SessionCli, number> = { copilot: 0, claude: 0, codex: 0, antigravity: 0 }
  private readonly refreshing: Partial<Record<SessionCli, boolean>> = {}
  private readonly inFlight = new Map<SessionCli, Promise<void>>()
  /** The refreshes in flight that ask the CLI for its limits. The others only look whether it is installed. */
  private readonly asking = new Set<Promise<void>>()
  private readonly askedAt = new Map<SessionCli, Asked>()
  private readonly activeAbortByCli = new Map<SessionCli, AbortController>()
  private readonly abortControllers = new Set<AbortController>()
  private readonly lastAutoRefreshAt = new Map<SessionCli, number>()
  private readonly lastManualRefreshAt = new Map<SessionCli, number>()
  private readonly seenTelemetryTabs = new Set<string>()
  private readonly tabBuckets = new Map<string, { id: string | null; at: number; context: string }>()
  private readonly noTelemetryTabs = new Map<string, StatusLineCli>()
  private readonly tabSkipDiagnostics = new Map<string, { cli: StatusLineCli; message: string }>()
  private pollTimer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private expiryTimer: NodeJS.Timeout | null = null
  private cacheLoaded = false
  private codexRolloutLoaded = false
  private pendingPersistAfterLoad = false
  private persistQueue = Promise.resolve()

  constructor(private readonly deps: CliQuotaServiceDeps) {
    this.cachePath = join(deps.userDataDir, 'cli-quotas.json')
    this.baseEnv = deps.getBaseEnv ?? (() => process.env)
    this.now = deps.now ?? Date.now
    this.diagnostic = deps.diagnostic ?? (() => {})
    this.enabled = deps.initialEnabled
    this.snapshots = emptyCliQuotasState().snapshots
    this.bridge = deps.createBridge
      ? deps.createBridge((event) => this.handleBridgeTelemetry(event))
      : new CliStatuslineBridge(deps.userDataDir, (event) => this.handleBridgeTelemetry(event), { diagnostic: this.diagnostic })
    this.bridge.setEnabled(this.enabled)
  }

  async start(): Promise<void> {
    if (this.closed) return
    if (this.enabled) {
      const startGen = this.generation
      await this.bridge.start()
      if (this.closed || !this.enabled || this.generation !== startGen) return
      await this.loadPersistedCache(startGen)
      if (this.closed || !this.enabled || this.generation !== startGen) return
      await this.seedCodexFromRollout(startGen)
      if (this.closed || !this.enabled || this.generation !== startGen) return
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
    const activeBucketByTab: Record<string, string> = {}
    for (const [tabId, bucket] of this.tabBuckets) {
      if (bucket.id && bucket.context === this.contextHashes.antigravity && !tabDiagnostics[tabId]) {
        activeBucketByTab[tabId] = bucket.id
      }
    }
    return {
      enabled: this.enabled,
      refreshing: { ...this.refreshing },
      snapshots,
      tabDiagnostics,
      activeBucketByTab,
    }
  }

  /** For Auto: the reading itself, without what `snapshot` adds about the sessions that run now. */
  reading(cli: SessionCli): CliQuotaSnapshot { return this.snapshots[cli] }
  asked(cli: SessionCli): Asked | undefined { return this.askedAt.get(cli) }

  /** For Auto, which decides itself when a reading is too old. */
  async readLimits(cli: SessionCli): Promise<void> {
    if (this.enabled && !this.closed) await this.refreshOne(cli, false, true, true).catch(() => {})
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
            copy.staleReason = copy.windows.length > 0 ? null : quotaInstallReason(copy.installed)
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
            copy.staleReason = copy.windows.length > 0 ? null : quotaInstallReason(copy.installed)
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
      this.askedAt.clear()
      this.noTelemetryTabs.clear()
      this.tabBuckets.clear()
      for (const cli of SESSION_CLIS) this.refreshing[cli] = false
      this.emitState()
      return
    }
    const enableGen = this.generation
    await this.bridge.start()
    if (this.closed || !this.enabled || this.generation !== enableGen) return
    if (!this.cacheLoaded) {
      await this.loadPersistedCache(enableGen)
      if (this.closed || !this.enabled || this.generation !== enableGen) return
    }
    if (!this.codexRolloutLoaded) {
      await this.seedCodexFromRollout(enableGen)
      if (this.closed || !this.enabled || this.generation !== enableGen) return
    }
    this.startPollingTimer()
    this.scheduleExpiryTimer()
    this.emitState()
    void this.refreshInstalledIfRelevant({ includeRpc: this.windowVisible })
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
      void this.refreshInstalledIfRelevant({ settingsJustOpened: true })
    }
  }

  noteStatusLineTabRestored(cli: StatusLineCli): void {
    void this.refresh(cli, { manual: false })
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
        this.noteStatusLineInstalled(cli)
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
      this.tabBuckets.delete(tabId)
      this.noTelemetryTabs.delete(tabId)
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

  noteTabActivityCompleted(tabId: string, cli: StatusLineCli): void {
    if (!this.enabled || this.closed) return
    if (this.seenTelemetryTabs.has(tabId)) return
    if (!this.bridge.hasActiveUnretiredSpawnForTab(tabId)) return
    this.noTelemetryTabs.set(tabId, cli)
    this.noteStatusLineInstalled(cli)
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
    this.askedAt.delete('copilot')
    this.lastManualRefreshAt.delete('copilot')
    this.emitState()
    if (this.cacheLoaded) this.queuePersist()
    else this.queueDeleteCachedCli('copilot')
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
    this.noteStatusLineInstalled(cli)
    if (bridged || !skipReason || skipReason === 'disabled') return

    const message = this.describeSkipReason(cli, skipReason)
    this.tabSkipDiagnostics.set(tabId, { cli, message })
    const current = this.snapshots[cli]
    if (!this.deps.getRunningStatusLineTabs && current.windows.length === 0) {
      this.snapshots[cli] = {
        ...current,
        staleReason: 'unsupported',
        error: message,
      }
    }
  }

  private noteStatusLineInstalled(cli: StatusLineCli): void {
    // A launch can confirm the same installation again while an older lookup is still pending.
    this.statusLineInstallVersions[cli]++
    this.setStatusLineInstallation(cli, true)
  }

  private setStatusLineInstallation(cli: StatusLineCli, installed: boolean): void {
    const current = this.snapshots[cli]
    if (current.installed === installed) return
    let staleReason = current.staleReason
    if (!installed || staleReason === null || staleReason === 'not-installed') {
      staleReason = installed && current.windows.length > 0 ? null : quotaInstallReason(installed)
    }
    this.snapshots[cli] = { ...current, installed, staleReason }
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
    // A delayed reading can still be the newest model selection for its own tab.
    let bucketChanged = false
    if (event.cli === 'antigravity') {
      const previous = this.tabBuckets.get(event.tabId)
      const at = Date.parse(event.observedAt)
      if (previous && previous.context === event.contextKey && at < previous.at) return
      const id = parsed?.activeBucketId ?? null
      this.tabBuckets.set(event.tabId, { id, at, context: event.contextKey })
      bucketChanged = id !== (previous?.id ?? null)
      // Never persist one session's model selection in the account-wide snapshot.
      if (parsed) delete parsed.activeBucketId
    }
    if (!parsed) {
      if (bucketChanged) this.emitState()
      // Only treat an empty status-line payload as missing telemetry when the CLI reported explicit API response
      // evidence (`apiResponded: true`). Startup/resume/permission-mode callbacks omit response metadata and stay
      // in `awaiting-session` without prematurely reporting `no-telemetry`.
      if (event.payload.apiResponded === true && !this.seenTelemetryTabs.has(event.tabId)) {
        this.noteTabActivityCompleted(event.tabId, event.cli)
      }
      return
    }
    this.seenTelemetryTabs.add(event.tabId)
    this.noTelemetryTabs.delete(event.tabId)
    const current = this.snapshots[event.cli]
    const sameContext = !this.contextHashes[event.cli] || this.contextHashes[event.cli] === event.contextKey
    if (sameContext && current.updatedAt && !current.provisional && Date.parse(event.observedAt) < Date.parse(current.updatedAt)) {
      if (bucketChanged) this.emitState()
      return
    }
    this.contextHashes[event.cli] = event.contextKey
    this.snapshotVersions[event.cli]++
    this.statusLineInstallVersions[event.cli]++
    // Claude's status line omits the plan returned by its usage check. Antigravity reports its own plan tier.
    this.snapshots[event.cli] = event.cli === 'claude' && parsed.planLabel === null && sameContext
      ? { ...parsed, planLabel: current.planLabel } : parsed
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

  private async loadPersistedCache(expectedGen: number): Promise<void> {
    try {
      await this.persistQueue
      if (this.closed || !this.enabled || this.generation !== expectedGen) return
      const raw = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>
      if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return
      const env = this.baseEnv()
      const copEnv = await this.deps.getCopilotEnv().catch(() => null)
      if (this.closed || !this.enabled || this.generation !== expectedGen) return
      for (const cli of SESSION_CLIS) {
        const entry = parsed.entries[cli]
        if (!entry || typeof entry.contextHash !== 'string' || !entry.snapshot || entry.snapshot.cli !== cli) continue
        const existing = this.snapshots[cli]
        // Never restore cached data for any CLI that already had an authoritative write (refresh, telemetry,
        // unsupported/error result, or explicit invalidation) in this process.
        if (this.snapshotVersions[cli] > 0 || existing.source !== 'none' || existing.updatedAt !== null || existing.windows.length > 0) continue
        const expectedHash = cli === 'copilot'
          ? (copEnv ? this.computeCopilotContextHash(copEnv.env, copEnv.providerType, copEnv.offline) : null)
          : this.computeContextHashForOtherCli(cli, env)
        if (!expectedHash || entry.contextHash !== expectedHash) continue
        this.contextHashes[cli] = expectedHash
        this.snapshots[cli] = {
          ...entry.snapshot,
          source: entry.snapshot.source === 'none' ? 'none' : 'cached',
          provisional: true,
          ...(cli === 'claude' || cli === 'antigravity' ? {
            installed: existing.installed,
            staleReason: existing.staleReason === 'awaiting-session' ? null : existing.staleReason,
            error: existing.error,
          } : {}),
        }
      }
    } catch {
      // Missing or malformed cache is ignored cleanly; live fetches rebuild it.
    } finally {
      if (!this.closed && this.enabled && this.generation === expectedGen) {
        this.cacheLoaded = true
        if (this.pendingPersistAfterLoad) {
          this.pendingPersistAfterLoad = false
          this.queuePersist()
        }
      }
    }
  }

  private queueDeleteCachedCli(cli: SessionCli): void {
    this.persistQueue = this.persistQueue
      .then(async () => {
        const raw = await readFile(this.cachePath, 'utf8').catch(() => null)
        if (!raw) return
        const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>
        if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return
        if (!(cli in parsed.entries)) return
        delete parsed.entries[cli]
        await writeFileAtomic(this.cachePath, JSON.stringify({ version: 1, entries: parsed.entries }))
      })
      .catch((error) => { this.diagnostic(`Could not update persisted CLI quotas: ${String(error)}`) })
  }

  private queuePersist(): void {
    if (!this.cacheLoaded) {
      this.pendingPersistAfterLoad = true
      return
    }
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

  private async seedCodexFromRollout(expectedGen: number): Promise<void> {
    const env = this.baseEnv()
    const root = codexSessionsRoot(env)
    const contextHash = this.computeContextHashForOtherCli('codex', env)
    const seed = await (this.deps.readCodexRolloutSeed
      ? this.deps.readCodexRolloutSeed(root)
      : readLatestCodexRolloutSeed(root)).catch(() => null)
    if (this.closed || !this.enabled || this.generation !== expectedGen) return
    this.codexRolloutLoaded = true
    if (!seed) return
    if (this.snapshotVersions.codex > 0) return
    const existing = this.snapshots.codex
    if (existing.source === 'rpc' && !existing.provisional) return
    if (existing.updatedAt && seed.updatedAt && Date.parse(seed.updatedAt) <= Date.parse(existing.updatedAt)) return
    this.contextHashes.codex = contextHash
    this.snapshots.codex = { ...seed, provisional: true }
  }

  private async refreshInstalledIfRelevant({ includeRpc = true, settingsJustOpened = false } = {}): Promise<void> {
    if (this.closed || !this.enabled) return
    const tasks: Array<Promise<unknown>> = []
    if (includeRpc && (this.deps.hasOpenRegularTab('copilot') || this.settingsVisible)) {
      tasks.push(this.refresh('copilot', { manual: false }))
    }
    if (includeRpc && (this.deps.hasOpenRegularTab('codex') || this.settingsVisible)) {
      tasks.push(this.refresh('codex', { manual: false }))
    }
    for (const cli of ['claude', 'antigravity'] as const) {
      if (this.deps.hasOpenRegularTab(cli) || this.settingsVisible) {
        tasks.push(this.refreshOne(cli, false, settingsJustOpened))
      }
    }
    await Promise.allSettled(tasks)
  }

  private async syncInstallState(cli: StatusLineCli): Promise<void> {
    const gen = this.generation
    const installVersion = this.statusLineInstallVersions[cli]
    const resolution = await this.deps.getOtherCliResolution(cli, false).catch(() => undefined)
    if (resolution === undefined || this.closed || !this.enabled || gen !== this.generation) return
    if (resolution?.probeFailed || installVersion !== this.statusLineInstallVersions[cli]) return
    const installed = resolution?.version != null
    const running = this.deps.getRunningStatusLineTabs?.().some((tab) => tab.cli === cli)
      ?? this.deps.hasUnbridgedRunningTab?.(cli)
    if (!installed && running) return
    this.setStatusLineInstallation(cli, installed)
  }

  async refresh(cli?: SessionCli, options: { manual?: boolean } = {}): Promise<CliQuotasState> {
    if (!this.enabled || this.closed) return this.snapshot()
    const targets: readonly SessionCli[] = cli ? [cli] : SESSION_CLIS
    await Promise.allSettled(targets.map((target) => this.refreshOne(target, options.manual === true)))
    return this.snapshot()
  }

  /** `ask`: run the CLI's own usage command too, which takes it several seconds. The timed refreshes never do. */
  private refreshOne(cli: SessionCli, manual: boolean, skipAutoCooldown = false, ask = manual): Promise<void> {
    const existing = this.inFlight.get(cli)
    if (existing) return ask && !this.asking.has(existing) ? existing.then(() => this.refreshOne(cli, manual, skipAutoCooldown, ask)) : existing

    const nowMs = this.now()
    if (manual) {
      const last = this.lastManualRefreshAt.get(cli) ?? 0
      if (nowMs - last < MANUAL_COOLDOWN_MS) return Promise.resolve()
      this.lastManualRefreshAt.set(cli, nowMs)
    } else {
      const last = this.lastAutoRefreshAt.get(cli) ?? 0
      if (!skipAutoCooldown && nowMs - last < AUTO_COOLDOWN_MS) return Promise.resolve()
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
        else if (ask && this.deps.checkLimits) await this.refreshChecked(cli, this.deps.checkLimits, gen, ctxGen)
        else await this.syncInstallState(cli)
      } finally {
        if (work) this.asking.delete(work)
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
    if (ask || cli === 'copilot' || cli === 'codex') this.asking.add(work)
    return work
  }

  private noteAsked(cli: SessionCli, answered: boolean): void {
    this.askedAt.set(cli, { at: this.now(), answered })
  }

  private noteSignedOut(cli: 'copilot' | 'codex'): void {
    this.noteAsked(cli, true)
    this.snapshotVersions[cli]++
    this.snapshots[cli] = { ...emptyCliQuotaSnapshot(cli, true), source: 'rpc', updatedAt: new Date(this.now()).toISOString(), staleReason: 'signed-out' }
    this.queuePersist()
  }

  private async refreshChecked(cli: StatusLineCli, check: NonNullable<CliQuotaServiceDeps['checkLimits']>, gen: number, ctxGen: number): Promise<void> {
    const isStale = (): boolean => this.closed || !this.enabled || gen !== this.generation || ctxGen !== this.contextGenerations[cli]
    await this.syncInstallState(cli)
    const resolution = await this.deps.getOtherCliResolution(cli, false).catch(() => null)
    if (isStale()) return
    if (!resolution?.version) return this.noteAsked(cli, false)
    const env = this.baseEnv()
    const version = this.snapshotVersions[cli]
    const controller = new AbortController()
    this.abortControllers.add(controller)
    try {
      const snapshot = await check(cli, resolution, env, controller.signal)
      if (isStale()) return
      this.noteAsked(cli, true)
      // A session reported in the meantime, which is as new.
      if (version !== this.snapshotVersions[cli]) return
      // Without limits to report, what a session's status line said before still stands, but not that it was signed out.
      if (!snapshot.windows.length && snapshot.staleReason !== 'signed-out' && this.snapshots[cli].staleReason !== 'signed-out') return
      if (cli === 'antigravity' && snapshot.staleReason === 'signed-out') this.tabBuckets.clear()
      this.contextHashes[cli] = this.computeContextHashForOtherCli(cli, env)
      this.snapshotVersions[cli]++
      this.snapshots[cli] = snapshot
      this.queuePersist()
    } catch (error) {
      if (isStale()) return
      this.noteAsked(cli, false)
      this.diagnostic(`Could not read the limits of ${cli}: ${String(error)}`)
    } finally {
      this.abortControllers.delete(controller)
    }
  }

  private async refreshCopilot(gen: number, ctxGen: number): Promise<void> {
    const isStale = (): boolean => this.closed || !this.enabled || gen !== this.generation || ctxGen !== this.contextGenerations.copilot
    const resolution = this.deps.getCopilotResolution()
    if (!resolution || resolution.version === null) {
      if (!isStale()) {
        this.snapshotVersions.copilot++
        this.snapshots.copilot = emptyCliQuotaSnapshot('copilot', false)
        this.noteAsked('copilot', false)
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
      this.noteAsked('copilot', true)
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
      this.noteAsked('copilot', true)
      this.queuePersist()
    } catch (error) {
      if (isStale()) return
      if (error instanceof CliSignedOutError) return this.noteSignedOut('copilot')
      const unsupported = error instanceof CopilotRpcError && error.code === -32601
      const staleReason: CliQuotaStaleReason = unsupported ? 'unsupported' : 'error'
      this.noteAsked('copilot', unsupported)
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
    const resolution = await this.deps.getOtherCliResolution('codex', false).catch(() => undefined)
    if (isStale()) return
    // A lookup that could not complete says nothing about whether Codex is installed: keep what is shown.
    if (resolution === undefined || resolution?.probeFailed) return this.noteAsked('codex', false)
    if (!resolution || resolution.version === null) {
      this.noteAsked('codex', false)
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
      this.noteAsked('codex', true)
      this.queuePersist()
    } catch (error) {
      if (isStale()) return
      if (error instanceof CliSignedOutError) return this.noteSignedOut('codex')
      const unsupported = error instanceof CopilotRpcError && error.code === -32601
      this.noteAsked('codex', unsupported)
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
    this.abortInFlight()
    await Promise.allSettled([this.bridge.stop(), this.persistQueue])
  }
}
