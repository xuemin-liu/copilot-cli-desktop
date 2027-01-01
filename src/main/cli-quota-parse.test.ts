import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizeQuotaTimestamp,
  parseAntigravityStatusLineQuota,
  parseAntigravityUsage,
  parseClaudeStatusLineQuota,
  parseClaudeUsageText,
  parseCodexRateLimitsResult,
  parseCodexRolloutLine,
  parseCopilotQuotaResult,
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

  const withMeta = parseAntigravityStatusLineQuota({
    plan_tier: 'Pro',
    model: { id: 'gemini-4-neon-high', quota_bucket: 'gemini-weekly' },
    quota: {
      'gemini-5h': { remaining_fraction: 0.82, reset_time: FUTURE_ISO },
      'gemini-weekly': { remaining_fraction: 0.16, reset_time: '2026-12-03T07:01:55Z' },
    },
  }, NOW_ISO)
  assert.equal(withMeta?.planLabel, 'Pro')
  assert.equal(withMeta?.activeBucketId, 'gemini-weekly')

  const unknownBucket = parseAntigravityStatusLineQuota({
    plan_tier: 'Ultra',
    model: { quota_bucket: 'nonexistent-bucket' },
    quota: { 'gemini-5h': { remaining_fraction: 0.9 } },
  }, NOW_ISO)
  assert.equal(unknownBucket?.planLabel, 'Ultra')
  assert.equal(unknownBucket?.activeBucketId, undefined)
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

test('a used-up Copilot quota shows nothing left, while a plan without that quota stays out', () => {
  const bucket = { isUnlimitedEntitlement: false, usedRequests: 300, resetDate: FUTURE_ISO, hasQuota: false }
  const { windows } = parseCopilotQuotaResult({ quotaSnapshots: {
    premium_interactions: { ...bucket, entitlementRequests: 300, remainingPercentage: 0 },
    chat: { ...bucket, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 0 },
  } }, NOW_ISO)
  assert.deepEqual(windows.map((w) => [w.id, w.remainingPercent]), [['premium_interactions', 0]])
})

test('Claude Code usage text gives its session and weekly limits, and no other percentage', () => {
  const now = '2026-12-29T18:00:00.000Z'
  const snapshot = parseClaudeUsageText([
    'You are currently using your subscription to power your Claude Code usage',
    '',
    'Current session: 6% used · resets Dec 29, 4:10pm (America/Chicago)',
    'Current week (all models): 2% used · resets Jan 5, 2027, 10am (America/Chicago)',
    'Current week (Opus): 37.5% used · resets Jan 5, 10am (America/Chicago)',
    'What is using your limits: 80% of your usage came from subagents',
    '  Current habits: 90% used',
  ].join('\r\n'), now)!
  assert.deepEqual(snapshot.windows.map((w) => [w.id, w.label, w.remainingPercent, w.resetsAt]), [
    ['five_hour', '5h', 94, '2026-12-29T22:10:00.000Z'],
    ['seven_day', 'Weekly', 98, '2027-01-05T16:00:00.000Z'],
    ['seven_day_opus', 'Opus weekly', 62.5, '2027-01-05T16:00:00.000Z'],
  ])
  assert.deepEqual([snapshot.source, snapshot.provisional, snapshot.updatedAt], ['check', false, now])
  assert.equal(parseClaudeUsageText('Total cost: $0.00\nUsage: 0 input', now), null)
  assert.deepEqual(parseClaudeUsageText('Current week (Sonnet only): 95% used', now)!.windows.map((w) => [w.id, w.label]), [['seven_day_sonnet', 'Sonnet weekly']])
  // It is already 2027 in UTC, but not yet in Chicago.
  assert.equal(parseClaudeUsageText('Current session: 100% used · resets Dec 31, 11pm (America/Chicago)', '2027-01-01T01:00:00.000Z')!.windows[0]!.resetsAt,
    '2027-01-01T05:00:00.000Z')
  // A limit counts without a readable reset time.
  for (const reset of ['', ' · resets Foo 5, 10am (America/Chicago)', ' · resets Jan 5, 10am (Nowhere/Land)', ' · resets Jan 5, 13pm (UTC)'])
    assert.deepEqual(parseClaudeUsageText('Current session: 100% used' + reset, now)!.windows.map((w) => [w.remainingPercent, w.resetsAt]), [[0, null]])
})

test('Antigravity usage JSON gives the same limits as its status line', () => {
  const answer = (name: string) => ({ command: { name, data: { groups: [
    { buckets: [{ id: 'gemini-5h', remaining_fraction: 0.958, reset_time: FUTURE_ISO }, { id: 'gemini-weekly', remaining_fraction: 0 }] },
    { buckets: [{ id: '3p-5h', remaining_fraction: 1 }] }, {}, null,
  ] } } })
  const snapshot = parseAntigravityUsage(answer('usage'), NOW_ISO)!
  assert.deepEqual(snapshot.windows.map((w) => [w.id, w.remainingPercent]), [['gemini-5h', 95.8], ['gemini-weekly', 0], ['3p-5h', 100]])
  assert.equal(snapshot.windows[0]!.resetsAt, FUTURE_ISO)
  assert.equal(snapshot.source, 'check')
  for (const other of [null, {}, answer('models'), { command: { name: 'usage', data: {} } }]) assert.equal(parseAntigravityUsage(other, NOW_ISO), null)
})
