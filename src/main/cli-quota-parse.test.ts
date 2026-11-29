import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizeQuotaTimestamp,
  parseAntigravityStatusLineQuota,
  parseClaudeStatusLineQuota,
  parseCodexRateLimitsResult,
  parseCodexRolloutLine,
  parseCopilotQuotaResult,
  sanitizeStatusLineTelemetry,
} from './cli-quota-parse.js'
import {
  earliestUpcomingQuotaResetMs,
  evaluateCliQuotaSeverity,
  formatQuotaReset,
  quotaPercentSeverity,
  tightestQuotaWindow,
} from './cli-quota-types.js'

const NOW_ISO = '2026-11-29T05:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const FUTURE_ISO = '2026-11-29T09:00:00.000Z'
const PAST_ISO = '2026-11-29T04:00:00.000Z'

test('normalizeQuotaTimestamp handles ISO, Unix seconds, Unix ms, and ignores epoch 0', () => {
  assert.equal(normalizeQuotaTimestamp('2026-11-29T05:00:00Z'), '2026-11-29T05:00:00.000Z')
  assert.equal(normalizeQuotaTimestamp(1796129733), new Date(1796129733 * 1000).toISOString())
  assert.equal(normalizeQuotaTimestamp(1796129733000), new Date(1796129733000).toISOString())
  assert.equal(normalizeQuotaTimestamp('1970-01-01T00:00:00Z'), null)
  assert.equal(normalizeQuotaTimestamp(0), null)
  assert.equal(normalizeQuotaTimestamp(-10), null)
  assert.equal(normalizeQuotaTimestamp('not-a-date'), null)
})

test('parseCopilotQuotaResult parses chat/premium/overage/unlimited and skips hasQuota:false', () => {
  const snap = parseCopilotQuotaResult({
    quotaSnapshots: {
      chat: {
        isUnlimitedEntitlement: false,
        entitlementRequests: 200,
        usedRequests: 210,
        remainingPercentage: -5,
        resetDate: FUTURE_ISO,
        hasQuota: true,
      },
      completions: {
        isUnlimitedEntitlement: true,
        entitlementRequests: 0,
        usedRequests: 0,
        remainingPercentage: 100,
        resetDate: FUTURE_ISO,
        hasQuota: true,
      },
      premium_interactions: {
        isUnlimitedEntitlement: false,
        entitlementRequests: 0,
        usedRequests: 0,
        remainingPercentage: 0,
        resetDate: FUTURE_ISO,
        hasQuota: false,
      },
    },
  }, NOW_ISO)

  assert.equal(snap.cli, 'copilot')
  assert.equal(snap.provisional, false)
  assert.equal(snap.windows.length, 2)
  assert.equal(snap.windows[0]!.id, 'chat')
  assert.equal(snap.windows[0]!.usedPercent, 100)
  assert.equal(snap.windows[0]!.remainingPercent, 0)
  assert.equal(snap.windows[0]!.usedCount, 210)
  assert.equal(snap.windows[0]!.limitCount, 200)
  assert.equal(snap.windows[1]!.id, 'completions')
  assert.equal(snap.windows[1]!.unlimited, true)
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).severity, 'critical')
})

test('parseCodexRateLimitsResult deduplicates rateLimits vs rateLimitsByLimitId and formats dynamic windows', () => {
  const snap = parseCodexRateLimitsResult({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 82, windowDurationMins: 300, resetsAt: 1796129733 },
      secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1796529733 },
      planType: 'prolite',
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 82, windowDurationMins: 300, resetsAt: 1796129733 },
        secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1796529733 },
        planType: 'prolite',
      },
    },
  }, NOW_ISO)

  assert.equal(snap.planLabel, 'Pro Lite')
  assert.equal(snap.windows.length, 2)
  assert.equal(snap.windows[0]!.label, '5h')
  assert.equal(snap.windows[0]!.usedPercent, 82)
  assert.equal(snap.windows[1]!.label, 'Weekly')
  assert.equal(snap.windows[1]!.usedPercent, 34)
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).severity, 'warning')
})

test('parseCodexRolloutLine marks seed provisional and uses event timestamp', () => {
  const line = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-11-29T04:30:00.000Z',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 96, window_minutes: 10080, resets_at: Math.floor(Date.parse(FUTURE_ISO) / 1000) },
        plan_type: 'plus',
      },
    },
  })
  const snap = parseCodexRolloutLine(line, NOW_ISO)
  assert.ok(snap)
  assert.equal(snap.source, 'rollout')
  assert.equal(snap.provisional, true)
  assert.equal(snap.updatedAt, '2026-11-29T04:30:00.000Z')
  // Provisional seeds never drive sidebar title severity coloring.
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).severity, 'normal')
})

test('parseClaudeStatusLineQuota parses 5h and 7d windows and rejects payloads without rate_limits', () => {
  assert.equal(parseClaudeStatusLineQuota({ model: { id: 'claude' } }, NOW_ISO), null)
  const snap = parseClaudeStatusLineQuota({
    rate_limits: {
      five_hour: { used_percentage: 80, resets_at: Math.floor(Date.parse(FUTURE_ISO) / 1000) },
      seven_day: { used_percentage: 80, resets_at: Math.floor(Date.parse('2026-12-03T00:00:00Z') / 1000) },
    },
  }, NOW_ISO)
  assert.ok(snap)
  assert.equal(snap.windows.length, 2)
  // Tie-break prefers shorter 5h window over weekly.
  const tight = tightestQuotaWindow(snap, NOW_MS)
  assert.equal(tight?.id, 'five_hour')
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).severity, 'warning')
})

test('parseAntigravityStatusLineQuota handles remaining_fraction, epoch-0 reset_time, disabled, and denominator-less remaining_amount', () => {
  const snap = parseAntigravityStatusLineQuota({
    quota: {
      '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      'gemini-5h': { remaining_fraction: 0.7165, reset_time: FUTURE_ISO, reset_in_seconds: 14400 },
      'gemini-weekly': { remaining_fraction: 0.04, reset_time: '2026-12-03T07:01:55Z', reset_in_seconds: 352547 },
      'disabled-bucket': { remaining_fraction: 0, disabled: true },
      'credits-only': { remaining_amount: 50 },
    },
  }, NOW_ISO)
  assert.ok(snap)
  const threeP = snap.windows.find((w) => w.id === '3p-5h')
  assert.equal(threeP?.usedPercent, 0)
  assert.equal(threeP?.resetsAt, null)
  const weekly = snap.windows.find((w) => w.id === 'gemini-weekly')
  assert.equal(weekly?.usedPercent, 96)
  const creditsOnly = snap.windows.find((w) => w.id === 'credits-only')
  assert.equal(creditsOnly?.usedPercent, null)
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).severity, 'critical')
  assert.equal(evaluateCliQuotaSeverity(snap, NOW_MS).window?.id, 'gemini-weekly')
})

test('severity thresholds (80/95) and expired-window reset decay work accurately', () => {
  assert.equal(quotaPercentSeverity(79.9), 'normal')
  assert.equal(quotaPercentSeverity(80), 'warning')
  assert.equal(quotaPercentSeverity(94.9), 'warning')
  assert.equal(quotaPercentSeverity(95), 'critical')

  const expiredSnap = parseClaudeStatusLineQuota({
    rate_limits: {
      five_hour: { used_percentage: 98, resets_at: Math.floor(Date.parse(PAST_ISO) / 1000) },
    },
  }, NOW_ISO)!
  assert.equal(evaluateCliQuotaSeverity(expiredSnap, NOW_MS).severity, 'normal')
  assert.equal(formatQuotaReset(PAST_ISO, NOW_MS), 'reset')
  assert.equal(formatQuotaReset(FUTURE_ISO, NOW_MS), 'in 4h')
  assert.equal(earliestUpcomingQuotaResetMs({ claude: expiredSnap }, NOW_MS), null)
})

test('sanitizeStatusLineTelemetry strips prompt/cwd/transcript fields and keeps only numeric quota', () => {
  const sanitized = sanitizeStatusLineTelemetry('claude', {
    cwd: 'C:\\secret\\project',
    transcript_path: 'C:\\secret\\chat.jsonl',
    rate_limits: { five_hour: { used_percentage: 42, resets_at: 1796129733 } },
  })
  assert.deepEqual(sanitized, {
    rate_limits: { five_hour: { used_percentage: 42, resets_at: 1796129733 } },
  })
})
