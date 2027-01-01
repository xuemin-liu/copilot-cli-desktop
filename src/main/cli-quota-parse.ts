import { createHash } from 'node:crypto'
import type { CliQuotaSnapshot, CliQuotaWindow } from './cli-quota-types.js'
import type { SessionCli } from './session-cli.js'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10
}

function cleanLabel(value: unknown, maxLen = 64): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, '').trim()
  return trimmed ? trimmed.slice(0, maxLen) : null
}

/**
 * Normalizes ISO-8601 strings, Unix epoch seconds (< 1e12), or Unix epoch milliseconds (>= 1e12)
 * into a canonical ISO-8601 UTC timestamp string. Treats epoch 0 (e.g. Go's zero time
 * "1970-01-01T00:00:00Z") as null (no active reset timer).
 */
export function normalizeQuotaTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : null
  }
  return null
}

export function formatWindowDurationLabel(minutes: number | null | undefined, fallback: string): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return fallback
  if (minutes >= 10070 && minutes <= 10090) return 'Weekly'
  if (minutes >= 43000 && minutes <= 45000) return 'Monthly'
  if (minutes % 1440 === 0) {
    const days = Math.round(minutes / 1440)
    return days === 7 ? 'Weekly' : `${days}d`
  }
  if (minutes % 60 === 0) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes)}m`
}

export function quotaContextHash(cli: SessionCli, fields: Record<string, string | null | undefined>): string {
  const ordered = Object.keys(fields).sort().map((key) => [key, fields[key] ?? ''])
  return createHash('sha256').update(JSON.stringify([cli, ordered])).digest('hex').slice(0, 24)
}

const COPILOT_BUCKET_ORDER = ['premium_interactions', 'chat', 'completions'] as const
const COPILOT_BUCKET_LABELS: Record<string, string> = {
  premium_interactions: 'Premium',
  chat: 'Chat',
  completions: 'Completions',
}

export function parseCopilotQuotaResult(result: unknown, nowIso: string): CliQuotaSnapshot {
  const snapshots = record(record(result).quotaSnapshots)
  const keys = [
    ...COPILOT_BUCKET_ORDER.filter((key) => key in snapshots),
    ...Object.keys(snapshots).filter((key) => !COPILOT_BUCKET_ORDER.includes(key as (typeof COPILOT_BUCKET_ORDER)[number])).sort(),
  ]
  const windows: CliQuotaWindow[] = []
  for (const key of keys) {
    const entry = record(snapshots[key])
    const unlimited = entry.isUnlimitedEntitlement === true
    const hasQuota = entry.hasQuota
    const entitlement = finiteNumber(entry.entitlementRequests)
    const used = finiteNumber(entry.usedRequests)
    const rawRemaining = finiteNumber(entry.remainingPercentage)
    // No quota left and no quota included look the same here. Only a plan that includes some can have used it up.
    const exhausted = hasQuota === false && !unlimited
    if (exhausted && !(entitlement !== null && entitlement > 0)) continue
    let remainingPercent: number | null = null
    let usedPercent: number | null = null
    if (!unlimited) {
      if (rawRemaining !== null) {
        remainingPercent = clampPercent(rawRemaining)
        usedPercent = clampPercent(100 - remainingPercent)
      } else if (used !== null && entitlement !== null && entitlement > 0) {
        usedPercent = clampPercent((used / entitlement) * 100)
        remainingPercent = clampPercent(100 - usedPercent)
      } else if (exhausted) {
        usedPercent = 100
        remainingPercent = 0
      }
    }
    const label = COPILOT_BUCKET_LABELS[key] ?? cleanLabel(key.replace(/_/g, ' ')) ?? key
    windows.push({
      id: key,
      label,
      usedPercent,
      remainingPercent,
      usedCount: used,
      limitCount: entitlement,
      unlimited,
      resetsAt: normalizeQuotaTimestamp(entry.resetDate),
    })
  }
  return {
    cli: 'copilot',
    installed: true,
    planLabel: 'GitHub Copilot',
    source: 'rpc',
    provisional: false,
    updatedAt: nowIso,
    staleReason: windows.length === 0 ? 'unsupported' : null,
    error: null,
    windows,
  }
}

function parseCodexWindow(
  id: string,
  raw: unknown,
  prefix: string | null,
  fallbackLabel: string,
): CliQuotaWindow | null {
  const obj = record(raw)
  const rawUsed = finiteNumber(obj.usedPercent ?? obj.used_percent)
  if (rawUsed === null) return null
  const usedPercent = clampPercent(rawUsed)
  const windowMinutes = finiteNumber(obj.windowDurationMins ?? obj.window_minutes)
  const baseLabel = formatWindowDurationLabel(windowMinutes, fallbackLabel)
  const label = prefix ? `${prefix} ${baseLabel}` : baseLabel
  return {
    id,
    label,
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    windowMinutes,
    resetsAt: normalizeQuotaTimestamp(obj.resetsAt ?? obj.resets_at),
  }
}

function formatCodexPlanLabel(planType: unknown): string | null {
  const raw = cleanLabel(planType, 48)
  if (!raw) return null
  const map: Record<string, string> = {
    prolite: 'Pro Lite',
    pro: 'Pro',
    plus: 'Plus',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free',
    edu: 'Edu',
  }
  return map[raw.toLowerCase()] ?? raw
}

function extractCodexWindowsFromEntry(
  entry: Record<string, unknown>,
  limitKey: string,
  includePrefix: boolean,
): { windows: CliQuotaWindow[]; planLabel: string | null } {
  const prefix = includePrefix
    ? (cleanLabel(entry.limitName ?? entry.limit_name, 32) ?? (limitKey === 'codex' ? null : cleanLabel(limitKey, 32)))
    : null
  const windows: CliQuotaWindow[] = []
  const primary = parseCodexWindow(`${limitKey}:primary`, entry.primary, prefix, 'Primary')
  if (primary) windows.push(primary)
  const secondary = parseCodexWindow(`${limitKey}:secondary`, entry.secondary, prefix, 'Secondary')
  if (secondary) windows.push(secondary)
  return { windows, planLabel: formatCodexPlanLabel(entry.planType ?? entry.plan_type) }
}

/**
 * Parses Codex `app-server` `account/rateLimits/read` results, deduplicating `rateLimits`
 * against `rateLimitsByLimitId`.
 */
export function parseCodexRateLimitsResult(result: unknown, nowIso: string): CliQuotaSnapshot {
  const root = record(result)
  const byId = record(root.rateLimitsByLimitId)
  const primary = record(root.rateLimits)
  const entries: Array<[string, Record<string, unknown>]> = []
  const seenKeys = new Set<string>()
  const primaryId = cleanLabel(primary.limitId ?? primary.limit_id, 64) ?? 'codex'
  if (Object.keys(byId).length > 0) {
    const orderedKeys = [
      ...(primaryId in byId ? [primaryId] : []),
      ...Object.keys(byId).filter((k) => k !== primaryId).sort(),
    ]
    for (const key of orderedKeys) {
      const value = record(byId[key])
      if (Object.keys(value).length === 0) continue
      const normalizedId = cleanLabel(value.limitId ?? value.limit_id, 64) ?? key
      if (seenKeys.has(normalizedId)) continue
      seenKeys.add(normalizedId)
      entries.push([normalizedId, value])
    }
  }
  if (Object.keys(primary).length > 0 && !seenKeys.has(primaryId)) {
    seenKeys.add(primaryId)
    entries.unshift([primaryId, primary])
  }
  const multiple = entries.length > 1
  const windows: CliQuotaWindow[] = []
  let planLabel: string | null = null
  for (const [key, entry] of entries) {
    const extracted = extractCodexWindowsFromEntry(entry, key, multiple)
    if (!planLabel && extracted.planLabel) planLabel = extracted.planLabel
    windows.push(...extracted.windows)
  }
  return {
    cli: 'codex',
    installed: true,
    planLabel,
    source: 'rpc',
    provisional: false,
    updatedAt: nowIso,
    staleReason: windows.length === 0 ? 'unsupported' : null,
    error: null,
    windows,
  }
}

/**
 * Parses a single Codex rollout JSONL line (`event_msg` with `payload.type === 'token_count'`).
 * Returns null if the line has no `rate_limits` block.
 */
export function parseCodexRolloutLine(line: string, fallbackUpdatedAt: string): CliQuotaSnapshot | null {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return null }
  const outer = record(parsed)
  if (outer.type !== 'event_msg') return null
  const payload = record(outer.payload)
  if (payload.type !== 'token_count') return null
  const rateLimits = record(payload.rate_limits)
  if (Object.keys(rateLimits).length === 0) return null
  const limitId = cleanLabel(rateLimits.limit_id ?? rateLimits.limitId, 64) ?? 'codex'
  const { windows, planLabel } = extractCodexWindowsFromEntry(rateLimits, limitId, false)
  if (windows.length === 0) return null
  const updatedAt = normalizeQuotaTimestamp(outer.timestamp) ?? fallbackUpdatedAt
  return {
    cli: 'codex',
    installed: true,
    planLabel,
    source: 'rollout',
    provisional: true,
    updatedAt,
    staleReason: null,
    error: null,
    windows,
  }
}

export function parseClaudeStatusLineQuota(payload: unknown, nowIso: string): CliQuotaSnapshot | null {
  const root = record(payload)
  const limits = record(root.rate_limits)
  if (Object.keys(limits).length === 0) return null
  const windows: CliQuotaWindow[] = []
  const specs: Array<{ key: string; label: string; windowMinutes: number }> = [
    { key: 'five_hour', label: '5h', windowMinutes: 300 },
    { key: 'seven_day', label: 'Weekly', windowMinutes: 10080 },
  ]
  for (const spec of specs) {
    const entry = record(limits[spec.key])
    const rawUsed = finiteNumber(entry.used_percentage ?? entry.usedPercent)
    if (rawUsed === null) continue
    const usedPercent = clampPercent(rawUsed)
    windows.push({
      id: spec.key,
      label: spec.label,
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
      windowMinutes: spec.windowMinutes,
      resetsAt: normalizeQuotaTimestamp(entry.resets_at ?? entry.resetsAt),
    })
  }
  // Include any additional documented future window keys if they carry used_percentage.
  for (const key of Object.keys(limits).sort()) {
    if (key === 'five_hour' || key === 'seven_day') continue
    const entry = record(limits[key])
    const rawUsed = finiteNumber(entry.used_percentage ?? entry.usedPercent)
    if (rawUsed === null) continue
    const usedPercent = clampPercent(rawUsed)
    windows.push({
      id: key,
      label: cleanLabel(key.replace(/_/g, ' ')) ?? key,
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
      resetsAt: normalizeQuotaTimestamp(entry.resets_at ?? entry.resetsAt),
    })
  }
  if (windows.length === 0) return null
  const planLabel = cleanLabel(record(root.account).subscriptionType ?? root.planLabel, 48)
  return {
    cli: 'claude',
    installed: true,
    planLabel,
    source: 'statusline',
    provisional: false,
    updatedAt: nowIso,
    staleReason: null,
    error: null,
    windows,
  }
}

/** The UTC time of a clock time in a named zone, or null when the zone is unknown. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number | null {
  const wanted = Date.UTC(year, month, day, hour, minute)
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric' })
  } catch { return null }
  const shown = (at: number): number => {
    const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
    return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!)
  }
  // The second pass settles a guess that landed on the other side of a clock change.
  let at = wanted
  for (let i = 0; i < 2; i++) at += wanted - shown(at)
  return at
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const CLAUDE_RESET = /\bresets ([A-Z][a-z]{2})[a-z]* (\d{1,2})(?:, (\d{4}))?(?:,| at) (\d{1,2})(?::(\d{2}))? ?([ap]m) \(([\w+\-/]+)\)/

/** `Dec 29, 4:10pm (America/Chicago)` and `Jan 5, 2027, 10am (America/Chicago)`: Claude leaves out the current year and full hours. */
function claudeResetTime(text: string, nowMs: number): string | null {
  const found = CLAUDE_RESET.exec(text)
  if (!found) return null
  const [, name, day, year, hour, minute, half, zone] = found
  const month = MONTHS.indexOf(name!.toLowerCase())
  if (month < 0 || Number(hour) < 1 || Number(hour) > 12) return null
  const clock = Number(hour) % 12 + (half === 'pm' ? 12 : 0)
  const at = (y: number): number | null => zonedTime(y, month, Number(day), clock, Number(minute ?? 0), zone!)
  if (year) return normalizeQuotaTimestamp(at(Number(year)))
  // These windows last a week at most. Around New Year the date can belong to the coming year, or still to the old one
  // where the zone is behind UTC.
  const thisYear = new Date(nowMs).getUTCFullYear()
  const guess = at(thisYear)
  const off = guess === null ? 0 : guess - nowMs
  return normalizeQuotaTimestamp(Math.abs(off) > 180 * 86_400_000 ? at(thisYear - Math.sign(off)) : guess)
}

/**
 * The limits in the text of Claude Code's own `/usage`. Only its `Current session` and `Current week` lines are read: the text
 * goes on with other percentages. Null when none of them is there, as without a subscription.
 */
export function parseClaudeUsageText(text: string, nowIso: string): CliQuotaSnapshot | null {
  const windows: CliQuotaWindow[] = []
  for (const line of text.split(/\r?\n/)) {
    const found = /^\s*Current (session|week)(?: \(([^)]{1,48})\))?: (\d{1,3}(?:\.\d+)?)% used\b/.exec(line)
    if (!found) continue
    const [, kind, scope, used] = found
    // `Sonnet only` is the limit that the status line calls `seven_day_sonnet`.
    const model = kind === 'week' && scope && scope.toLowerCase() !== 'all models' ? cleanLabel(scope.replace(/ only$/i, ''), 48) : null
    const id = kind === 'session' ? 'five_hour'
      : model ? 'seven_day_' + model.toLowerCase().replace(/[^a-z0-9]+/g, '_') : 'seven_day'
    if (windows.some((window) => window.id === id)) continue
    const usedPercent = clampPercent(Number(used))
    windows.push({
      id,
      label: kind === 'session' ? '5h' : model ? `${model} weekly` : 'Weekly',
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
      windowMinutes: kind === 'session' ? 300 : 10080,
      resetsAt: claudeResetTime(line, Date.parse(nowIso)),
    })
  }
  return windows.length === 0 ? null : {
    cli: 'claude', installed: true, planLabel: null, source: 'check', provisional: false, updatedAt: nowIso, staleReason: null, error: null, windows,
  }
}

const CLAUDE_PLANS: Record<string, string> = { free: 'Free', pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise' }

/**
 * The limits in Claude Code's answer to `get_usage`, with the IDs and labels that its `/usage` text gives. Null when none of
 * them is there, so the caller can ask the other way.
 */
export function parseClaudeUsage(result: unknown, nowIso: string): CliQuotaSnapshot | null {
  const root = record(result)
  const { limits } = record(root.rate_limits)
  if (!Array.isArray(limits)) return null
  const windows: CliQuotaWindow[] = []
  for (const value of limits) {
    const limit = record(value)
    const percent = finiteNumber(limit.percent)
    const model = limit.kind === 'weekly_scoped' ? cleanLabel(record(record(limit.scope).model).display_name, 48) : null
    const id = limit.kind === 'session' ? 'five_hour' : limit.kind === 'weekly_all' ? 'seven_day'
      : model ? 'seven_day_' + model.toLowerCase().replace(/[^a-z0-9]+/g, '_') : null
    if (percent === null || !id || windows.some((window) => window.id === id)) continue
    const usedPercent = clampPercent(percent)
    windows.push({
      id,
      label: limit.kind === 'session' ? '5h' : model ? `${model} weekly` : 'Weekly',
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
      windowMinutes: limit.kind === 'session' ? 300 : 10080,
      resetsAt: normalizeQuotaTimestamp(limit.resets_at),
    })
  }
  const plan = cleanLabel(root.subscription_type, 48)
  return windows.length === 0 ? null : {
    cli: 'claude', installed: true, planLabel: plan && (CLAUDE_PLANS[plan.toLowerCase()] ?? plan), source: 'check', provisional: false,
    updatedAt: nowIso, staleReason: null, error: null, windows,
  }
}

/** The limits in `agy usage --json`. Its buckets have the names and fields the status line uses, one level deeper. */
export function parseAntigravityUsage(result: unknown, nowIso: string): CliQuotaSnapshot | null {
  const command = record(record(result).command)
  const { groups } = record(command.data)
  if (command.name !== 'usage' || !Array.isArray(groups)) return null
  const quota: Record<string, unknown> = {}
  for (const group of groups) {
    const { buckets } = record(group)
    if (!Array.isArray(buckets)) continue
    for (const bucket of buckets) {
      const id = cleanLabel(record(bucket).id, 64)
      if (id && !Object.hasOwn(quota, id)) quota[id] = bucket
    }
  }
  const snapshot = parseAntigravityStatusLineQuota({ quota }, nowIso)
  return snapshot && { ...snapshot, source: 'check' }
}

const AGY_BUCKET_META: Record<string, { label: string; windowMinutes: number | null }> = {
  'gemini-5h': { label: 'Gemini 5h', windowMinutes: 300 },
  'gemini-weekly': { label: 'Gemini weekly', windowMinutes: 10080 },
  '3p-5h': { label: '3P 5h', windowMinutes: 300 },
  '3p-weekly': { label: '3P weekly', windowMinutes: 10080 },
}

export function parseAntigravityStatusLineQuota(payload: unknown, nowIso: string): CliQuotaSnapshot | null {
  const root = record(payload)
  const quota = record(root.quota)
  if (Object.keys(quota).length === 0) return null
  const knownOrder = Object.keys(AGY_BUCKET_META)
  const keys = [
    ...knownOrder.filter((key) => key in quota),
    ...Object.keys(quota).filter((key) => !knownOrder.includes(key)).sort(),
  ]
  const windows: CliQuotaWindow[] = []
  const nowMs = Date.parse(nowIso)
  for (const key of keys) {
    const entry = record(quota[key])
    if (Object.keys(entry).length === 0) continue
    const disabled = entry.disabled === true
    const rawFraction = finiteNumber(entry.remaining_fraction)
    let remainingPercent: number | null = null
    let usedPercent: number | null = null
    // Only normalize remaining_fraction (documented 0..1 ratio). A bare remaining_amount
    // without a denominator cannot safely drive percentage alerts.
    if (rawFraction !== null && rawFraction >= 0 && rawFraction <= 1.0001) {
      remainingPercent = clampPercent(rawFraction * 100)
      usedPercent = clampPercent(100 - remainingPercent)
    }
    let resetsAt = normalizeQuotaTimestamp(entry.reset_time ?? entry.resets_at)
    if (!resetsAt) {
      const resetInSec = finiteNumber(entry.reset_in_seconds)
      if (resetInSec !== null && resetInSec > 0 && Number.isFinite(nowMs)) {
        resetsAt = new Date(nowMs + resetInSec * 1000).toISOString()
      }
    }
    const meta = AGY_BUCKET_META[key]
    const label = meta?.label ?? (cleanLabel(key.replace(/[-_]+/g, ' ')) ?? key)
    windows.push({
      id: key,
      label,
      usedPercent,
      remainingPercent,
      disabled,
      windowMinutes: meta?.windowMinutes ?? (key.includes('5h') ? 300 : key.includes('weekly') ? 10080 : null),
      resetsAt,
    })
  }
  if (windows.length === 0) return null
  const activeBucketId = cleanLabel(record(root.model).quota_bucket, 64)
  return {
    cli: 'antigravity',
    installed: true,
    planLabel: cleanLabel(root.plan_tier ?? root.planLabel, 48),
    source: 'statusline',
    provisional: false,
    updatedAt: nowIso,
    staleReason: null,
    error: null,
    ...(activeBucketId && windows.some((window) => window.id === activeBucketId) ? { activeBucketId } : {}),
    windows,
  }
}
