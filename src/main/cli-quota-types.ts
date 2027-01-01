// No Node imports: the renderer bundles this file for Sidebar and UsageSettings.

import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import type { DesktopSessionTab } from './types.js'

/** Host usage probes and status-line hooks only describe sessions using the host CLI installation. */
export function usesHostCliQuota(tab: Pick<DesktopSessionTab, 'remote' | 'reviewer' | 'tempReviewer' | 'wslDistro'>): boolean {
  return !tab.wslDistro && !tab.remote && !tab.tempReviewer && !tab.reviewer
}

export const CLI_QUOTA_WARN_PERCENT = 80
export const CLI_QUOTA_CRITICAL_PERCENT = 95

export type CliQuotaSeverity = 'normal' | 'warning' | 'critical'

/** `check`: the CLI's own usage command, run without a session. */
export type CliQuotaSource = 'rpc' | 'rollout' | 'statusline' | 'check' | 'cached' | 'none'

export type CliQuotaStaleReason =
  | 'not-installed'
  | 'awaiting-session'
  | 'no-telemetry'
  | 'window-reset'
  | 'restart-required'
  | 'unsupported'
  | 'signed-out'
  | 'error'

export interface CliQuotaWindow {
  id: string
  label: string
  /** Percentage used in [0, 100], or null if no percentage/denominator is reported. */
  usedPercent: number | null
  /** Percentage remaining in [0, 100], or null if no percentage/denominator is reported. */
  remainingPercent: number | null
  /** Optional raw used request count (e.g. Copilot chat/premium). */
  usedCount?: number | null
  /** Optional raw request entitlement limit. */
  limitCount?: number | null
  unlimited?: boolean
  disabled?: boolean
  windowMinutes?: number | null
  /** ISO 8601 UTC timestamp when this quota window resets, if reported. */
  resetsAt: string | null
}

export interface CliQuotaSnapshot {
  cli: SessionCli
  /** Null until installation has been checked in this process. */
  installed: boolean | null
  planLabel: string | null
  source: CliQuotaSource
  /**
   * True for persisted caches or passive disk rollouts whose same-directory account continuity
   * has not yet been confirmed in this run. Provisional snapshots display in details with a cue
   * but do not drive sidebar warning/critical title colors.
   */
  provisional: boolean
  updatedAt: string | null
  staleReason: CliQuotaStaleReason | null
  error: string | null
  /** Optional quota window ID currently governing the active model (e.g. Antigravity `model.quota_bucket`). */
  activeBucketId?: string | null
  windows: CliQuotaWindow[]
}

export interface CliQuotaTabDiagnostic {
  staleReason: 'restart-required' | 'unsupported' | 'no-telemetry'
  message: string | null
}

export interface WslQuotaEntry {
  guid: string
  name: string
  tabIds: string[]
  snapshot: CliQuotaSnapshot
  refreshing: boolean
}

export interface CliQuotasState {
  wsl?: WslQuotaEntry[]
  enabled: boolean
  refreshing: Partial<Record<SessionCli, boolean>>
  snapshots: Record<SessionCli, CliQuotaSnapshot>
  /** Per-tab status-line bridge diagnostics (setup skip reason, retired token restart prompt, or no-telemetry). */
  tabDiagnostics?: Record<string, CliQuotaTabDiagnostic>
  /** A model selection belongs to one live session, even when its quota amounts are shared. */
  activeBucketByTab?: Record<string, string>
}

export function applyTabQuotaDiagnostic(
  snapshot: CliQuotaSnapshot,
  diagnostic: CliQuotaTabDiagnostic | undefined,
): CliQuotaSnapshot {
  if (diagnostic) {
    return {
      ...snapshot,
      staleReason: diagnostic.staleReason,
      error: diagnostic.message ?? snapshot.error,
    }
  }
  // Tab-scoped status-line diagnostics come solely from `tabDiagnostics[tab.id]`.
  // Never leak another live tab's restart/policy/no-telemetry guidance onto an inactive or healthy sibling tab.
  if (
    (snapshot.cli === 'claude' || snapshot.cli === 'antigravity')
    && (snapshot.staleReason === 'restart-required' || snapshot.staleReason === 'unsupported' || snapshot.staleReason === 'no-telemetry')
  ) {
    return {
      ...snapshot,
      staleReason: snapshot.windows.length > 0 ? null : quotaInstallReason(snapshot.installed),
      error: null,
    }
  }
  return snapshot
}

export function quotaInstallReason(installed: CliQuotaSnapshot['installed']): 'awaiting-session' | 'not-installed' | null {
  if (installed === null) return null
  return installed ? 'awaiting-session' : 'not-installed'
}

export function emptyCliQuotaSnapshot(cli: SessionCli, installed: CliQuotaSnapshot['installed'] = false): CliQuotaSnapshot {
  return {
    cli,
    installed,
    planLabel: null,
    source: 'none',
    provisional: false,
    updatedAt: null,
    staleReason: quotaInstallReason(installed),
    error: null,
    windows: [],
  }
}

export function emptyCliQuotasState(enabled = true): CliQuotasState {
  const snapshots = {} as Record<SessionCli, CliQuotaSnapshot>
  for (const cli of SESSION_CLIS) {
    snapshots[cli] = emptyCliQuotaSnapshot(cli, cli === 'claude' || cli === 'antigravity' ? null : false)
  }
  return { enabled, refreshing: {}, snapshots, tabDiagnostics: {} }
}

/** Whether a quota window's reset timestamp has already passed at `nowMs`. */
export function isQuotaWindowExpired(window: Pick<CliQuotaWindow, 'resetsAt'>, nowMs = Date.now()): boolean {
  if (!window.resetsAt) return false
  const resetMs = Date.parse(window.resetsAt)
  return Number.isFinite(resetMs) && resetMs <= nowMs
}

/** Whether a window participates in percentage-based threshold alerts. */
export function isQuotaWindowAlertable(window: CliQuotaWindow, nowMs = Date.now()): boolean {
  if (window.disabled || window.unlimited) return false
  if (window.usedPercent === null || !Number.isFinite(window.usedPercent)) return false
  if (isQuotaWindowExpired(window, nowMs)) return false
  return true
}

export function quotaPercentSeverity(usedPercent: number | null): CliQuotaSeverity {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return 'normal'
  if (usedPercent >= CLI_QUOTA_CRITICAL_PERCENT) return 'critical'
  if (usedPercent >= CLI_QUOTA_WARN_PERCENT) return 'warning'
  return 'normal'
}

/**
 * Picks the tightest active, alertable window (highest usedPercent; ties favor shorter windows).
 */
export function tightestQuotaWindow(snapshot: CliQuotaSnapshot | undefined, nowMs = Date.now()): CliQuotaWindow | null {
  if (!snapshot) return null
  let best: CliQuotaWindow | null = null
  for (const window of snapshot.windows) {
    if (!isQuotaWindowAlertable(window, nowMs)) continue
    if (!best) {
      best = window
      continue
    }
    const diff = (window.usedPercent ?? -1) - (best.usedPercent ?? -1)
    if (diff > 0) {
      best = window
    } else if (diff === 0) {
      const candidateMins = window.windowMinutes ?? Number.POSITIVE_INFINITY
      const bestMins = best.windowMinutes ?? Number.POSITIVE_INFINITY
      if (candidateMins < bestMins) best = window
    }
  }
  return best
}

/**
 * Evaluates sidebar alert severity for a snapshot. Provisional (unverified) snapshots never
 * trigger warning/critical title colors.
 */
export function evaluateCliQuotaSeverity(
  snapshot: CliQuotaSnapshot | undefined,
  nowMs = Date.now(),
): { severity: CliQuotaSeverity; window: CliQuotaWindow | null } {
  if (!snapshot || snapshot.provisional) return { severity: 'normal', window: null }
  const tightest = tightestQuotaWindow(snapshot, nowMs)
  if (!tightest) return { severity: 'normal', window: null }
  return { severity: quotaPercentSeverity(tightest.usedPercent), window: tightest }
}

/** Earliest upcoming `resetsAt` epoch ms across all snapshots (for idle decay timer). */
export function earliestUpcomingQuotaResetMs(snapshots: Partial<Record<SessionCli, CliQuotaSnapshot>>, nowMs = Date.now()): number | null {
  let earliest: number | null = null
  for (const snapshot of Object.values(snapshots)) {
    if (!snapshot) continue
    for (const window of snapshot.windows) {
      if (!window.resetsAt) continue
      const ms = Date.parse(window.resetsAt)
      if (!Number.isFinite(ms) || ms <= nowMs) continue
      if (earliest === null || ms < earliest) earliest = ms
    }
  }
  return earliest
}

export function formatQuotaReset(resetsAt: string | null, nowMs = Date.now()): string | null {
  if (!resetsAt) return null
  const ms = Date.parse(resetsAt)
  if (!Number.isFinite(ms)) return null
  const deltaMs = ms - nowMs
  if (deltaMs <= 0) return 'reset'
  const totalMinutes = Math.ceil(deltaMs / 60_000)
  if (totalMinutes < 60) return `in ${totalMinutes}m`
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 48) return remMinutes > 0 ? `in ${totalHours}h ${remMinutes}m` : `in ${totalHours}h`
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`
}

export function formatQuotaAge(updatedAt: string | null, nowMs = Date.now()): string | null {
  if (!updatedAt) return null
  const ms = Date.parse(updatedAt)
  if (!Number.isFinite(ms)) return null
  const deltaSec = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (deltaSec < 60) return 'just now'
  const minutes = Math.floor(deltaSec / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}
