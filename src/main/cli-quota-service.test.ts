import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentCliResolution } from './agent-cli.js'
import { rankAutoClis } from './auto-cli.js'
import { CliQuotaService, readLatestCodexRolloutSeed } from './cli-quota-service.js'
import { emptyCliQuotaSnapshot, evaluateCliQuotaSeverity, type CliQuotaSnapshot, type CliQuotasState } from './cli-quota-types.js'
import { CliStatuslineBridge } from './cli-statusline-bridge.js'
import { CopilotRpcError } from './copilot-rpc.js'

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'cli-quota-svc-'))
  try { return await fn(dir) }
  finally { await rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

test('readLatestCodexRolloutSeed walks reverse dates by mtime and reads >64 KiB chunked tails', async () => {
  await withTempDir(async (dir) => {
    const dayDir = join(dir, '2026', '11', '28')
    await mkdir(dayDir, { recursive: true })
    const older = join(dayDir, 'rollout-older.jsonl')
    const newer = join(dayDir, 'rollout-newer.jsonl')
    const bigPadding = JSON.stringify({ type: 'response_item', payload: { text: 'a'.repeat(80 * 1024) } })
    const tokenLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-11-29T04:00:00.000Z',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 42, window_minutes: 10080, resets_at: 1796529733 },
          plan_type: 'prolite',
        },
      },
    })
    await writeFile(older, `${tokenLine.replace('"used_percent":42', '"used_percent":10')}\n`)
    // Put tokenLine BEFORE an 80 KiB trailing record so a 64 KiB tail would miss it,
    // verifying our 512 KiB chunked reader drops partial leading lines and still finds it.
    await writeFile(newer, `${tokenLine}\n${bigPadding}\n`)
    const tOld = new Date('2026-11-29T01:00:00Z')
    const tNew = new Date('2026-11-29T04:10:00Z')
    await utimes(older, tOld, tOld)
    await utimes(newer, tNew, tNew)

    const seed = await readLatestCodexRolloutSeed(dir)
    assert.ok(seed)
    assert.equal(seed.source, 'rollout')
    assert.equal(seed.provisional, true)
    assert.equal(seed.windows[0]?.usedPercent, 42)
  })
})

test('CliQuotaService handles Copilot BYOK/offline/-32601, live Codex RPC superseding provisional seed, and off/on generation guard', async () => {
  await withTempDir(async (dir) => {
    let nowMs = Date.parse('2026-11-29T05:00:00.000Z')
    let providerType = 'github'
    let offline = false
    let copilotMode: 'ok' | 'unsupported' | 'error' = 'ok'
    let releaseSlowCodex!: () => void
    let slowCodexActive = false
    const states: CliQuotasState[] = []

    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      now: () => nowMs,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: join(dir, 'cop') }, providerType, offline }),
      getOtherCliResolution: async (cli) => ({ cli, command: cli, prefixArgs: [], resolvedPath: cli, version: '1.0.0', error: null }),
      hasOpenRegularTab: () => true,
      onChange: (next) => states.push(next),
      readCodexRolloutSeed: async () => ({
        cli: 'codex',
        installed: true,
        planLabel: 'Pro Lite',
        source: 'rollout',
        provisional: true,
        updatedAt: '2026-11-29T04:00:00.000Z',
        staleReason: null,
        error: null,
        windows: [{ id: 'codex:primary', label: 'Weekly', usedPercent: 90, remainingPercent: 10, windowMinutes: 10080, resetsAt: '2026-12-03T00:00:00.000Z' }],
      }),
      fetchCopilotQuota: async () => {
        if (copilotMode === 'unsupported') throw new CopilotRpcError('unsupported', -32601, 'account.getQuota')
        if (copilotMode === 'error') throw new CopilotRpcError('auth failed', -32000, 'account.getQuota')
        return {
          quotaSnapshots: {
            chat: { entitlementRequests: 200, usedRequests: 170, remainingPercentage: 15, hasQuota: true, resetDate: '2026-12-01T00:00:00.000Z' },
          },
        }
      },
      fetchCodexRateLimits: async (_res, _env, signal) => {
        if (slowCodexActive) {
          await new Promise<void>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            releaseSlowCodex = resolve
          })
        }
        return {
          rateLimits: {
            limitId: 'codex',
            primary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: Math.floor(Date.parse('2026-12-03T00:00:00.000Z') / 1000) },
            planType: 'prolite',
          },
        }
      },
    })

    await svc.start()
    try {
      // Provisional Codex rollout seed must NOT trigger sidebar severity coloring.
      const seeded = svc.snapshot()
      assert.equal(seeded.snapshots.codex.provisional, true)
      assert.equal(evaluateCliQuotaSeverity(seeded.snapshots.codex, nowMs).severity, 'normal')

      // Manual refresh verifies both Copilot and Codex live.
      const refreshed = await svc.refresh(undefined, { manual: true })
      assert.equal(refreshed.snapshots.copilot.windows[0]?.usedPercent, 85)
      assert.equal(evaluateCliQuotaSeverity(refreshed.snapshots.copilot, nowMs).severity, 'warning')
      assert.equal(refreshed.snapshots.codex.provisional, false)
      assert.equal(refreshed.snapshots.codex.source, 'rpc')
      assert.equal(evaluateCliQuotaSeverity(refreshed.snapshots.codex, nowMs).severity, 'warning')

      // Copilot -32601 maps cleanly to unsupported.
      nowMs += 10_000
      copilotMode = 'unsupported'
      const unsup = await svc.refresh('copilot', { manual: true })
      assert.equal(unsup.snapshots.copilot.staleReason, 'unsupported')

      // Copilot BYOK skips RPC cleanly.
      nowMs += 10_000
      providerType = 'openai'
      const byok = await svc.refresh('copilot', { manual: true })
      assert.equal(byok.snapshots.copilot.staleReason, 'unsupported')

      // Turning off while a slow RPC is in flight aborts and never repopulates state after off/on.
      nowMs += 10_000
      slowCodexActive = true
      const pendingCodex = svc.refresh('codex', { manual: true })
      await svc.setEnabled(false)
      await pendingCodex
      assert.equal(svc.snapshot().enabled, false)
      releaseSlowCodex?.()
    } finally {
      await svc.stop()
    }
  })
})

test('a Codex lookup that could not complete keeps its quota; one that finds no Codex shows it not installed', async () => {
  await withTempDir(async (dir) => {
    let nowMs = Date.parse('2026-11-29T05:00:00.000Z')
    const found: AgentCliResolution = { cli: 'codex', command: 'codex', prefixArgs: [], resolvedPath: 'codex', version: '1.0.0', error: null }
    let lookup: () => Promise<AgentCliResolution | null> = async () => found
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      now: () => nowMs,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: join(dir, 'cop') }, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => cli === 'codex' ? lookup() : null,
      hasOpenRegularTab: (cli) => cli === 'codex',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => ({ quotaSnapshots: {} }),
      fetchCodexRateLimits: async () => ({
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: Math.floor(Date.parse('2026-12-03T00:00:00.000Z') / 1000) },
          planType: 'prolite',
        },
      }),
    })
    await svc.start()
    try {
      const live = await svc.refresh('codex', { manual: true })
      assert.equal(live.snapshots.codex.installed, true)
      assert.equal(live.snapshots.codex.windows[0]?.usedPercent, 40)

      for (const failed of [
        async () => ({ ...found, version: null, error: 'Timed out looking for codex', probeFailed: true }),
        async () => { throw new Error('where.exe timed out') },
      ] satisfies (() => Promise<AgentCliResolution | null>)[]) {
        nowMs += 60_000
        lookup = failed
        const kept = await svc.refresh('codex', { manual: true })
        assert.equal(kept.snapshots.codex.installed, true, 'a failed lookup does not mark Codex not installed')
        assert.equal(kept.snapshots.codex.windows[0]?.usedPercent, 40, 'a failed lookup keeps the windows shown')
      }

      nowMs += 60_000
      lookup = async () => null
      const missing = await svc.refresh('codex', { manual: true })
      assert.equal(missing.snapshots.codex.installed, false)
      assert.equal(missing.snapshots.codex.windows.length, 0)
    } finally {
      await svc.stop()
    }
  })
})

test('CliQuotaService decays expired windows automatically while idle and marks no-telemetry tabs', async () => {
  await withTempDir(async (dir) => {
    const startMs = Date.now()
    let currentMs = startMs
    const states: CliQuotasState[] = []
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      now: () => currentMs,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: join(dir, 'cop') }, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => ({ cli, command: cli, prefixArgs: [], resolvedPath: cli, version: '1.0.0', error: null }),
      hasOpenRegularTab: () => false,
      onChange: (next) => states.push(next),
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => ({
        quotaSnapshots: {
          chat: {
            entitlementRequests: 200,
            usedRequests: 192,
            remainingPercentage: 4,
            hasQuota: true,
            resetDate: new Date(startMs + 600).toISOString(),
          },
        },
      }),
    })
    await svc.start()
    try {
      const before = await svc.refresh('copilot', { manual: true })
      assert.equal(evaluateCliQuotaSeverity(before.snapshots.copilot, currentMs).severity, 'critical')

      // Advance clock past resetDate and wait briefly for the scheduled idle expiry timer to fire.
      currentMs = startMs + 1_200
      await new Promise((r) => setTimeout(r, 1_000))
      const after = svc.snapshot()
      assert.equal(after.snapshots.copilot.staleReason, 'window-reset')
      assert.equal(evaluateCliQuotaSeverity(after.snapshots.copilot, currentMs).severity, 'normal')
      assert.ok(states.some((s) => s.snapshots.copilot.staleReason === 'window-reset'))
    } finally {
      await svc.stop()
    }
  })
})

test('invalidateCopilotContext aborts and discards an in-flight Copilot request from the previous provider context', async () => {
  await withTempDir(async (dir) => {
    let providerType = 'github'
    let releaseFirst!: () => void
    let firstAborted = false
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: join(dir, 'cop') }, providerType, offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => cli === 'copilot',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async (_res, _env, signal) => {
        signal.addEventListener('abort', () => { firstAborted = true }, { once: true })
        await new Promise<void>((resolve) => { releaseFirst = resolve })
        return {
          quotaSnapshots: {
            chat: { entitlementRequests: 200, usedRequests: 196, remainingPercentage: 2, hasQuota: true, resetDate: '2026-12-01T00:00:00.000Z' },
          },
        }
      },
    })
    await svc.start()
    try {
      const pending = svc.refresh('copilot', { manual: true })
      await new Promise((r) => setTimeout(r, 20))
      providerType = 'openai'
      await svc.invalidateCopilotContext()
      releaseFirst()
      await pending
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(firstAborted, true)
      const finalSnap = svc.snapshot().snapshots.copilot
      assert.equal(finalSnap.staleReason, 'unsupported')
      assert.equal(finalSnap.windows.length, 0)
    } finally {
      await svc.stop()
    }
  })
})

test('an unsupported --settings flag stays the reported reason while its tab runs', async () => {
  await withTempDir(async (dir) => {
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => ({ cli, command: cli, prefixArgs: [], resolvedPath: cli, version: '1.0.0', error: null }),
      hasOpenRegularTab: (cli) => cli === 'claude',
      getRunningStatusLineTabs: () => [{ tabId: 'tab-claude-1', cli: 'claude' }],
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svc.start()
    try {
      const prep = await svc.prepareStatusLineSpawn({
        tabId: 'tab-claude-1',
        cli: 'claude',
        cwd: dir,
        helpText: 'Usage: claude [options]\n  (no settings flag)',
        existingArgs: [],
      })
      assert.equal(prep.prepared, null)
      assert.equal(prep.skipReason, 'unsupported-flag')
      const snap = svc.snapshot().snapshots.claude
      assert.equal(snap.staleReason, 'unsupported')
      assert.match(snap.error ?? '', /supporting --settings/i)
    } finally {
      await svc.stop()
    }
  })
})

test('re-enabling live quota tracking while a cancelled RPC is still settling starts a fresh refresh immediately', async () => {
  await withTempDir(async (dir) => {
    let callCount = 0
    let releaseFirst!: () => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: join(dir, 'cop') }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => cli === 'copilot',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => {
        callCount++
        if (callCount === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve })
          return {
            quotaSnapshots: {
              chat: { entitlementRequests: 200, usedRequests: 198, remainingPercentage: 1, hasQuota: true, resetDate: '2026-12-01T00:00:00.000Z' },
            },
          }
        }
        return {
          quotaSnapshots: {
            chat: { entitlementRequests: 200, usedRequests: 40, remainingPercentage: 80, hasQuota: true, resetDate: '2026-12-01T00:00:00.000Z' },
          },
        }
      },
    })
    await svc.start()
    try {
      const firstPending = svc.refresh('copilot', { manual: true })
      await new Promise((r) => setTimeout(r, 20))
      await svc.setEnabled(false)
      await svc.setEnabled(true)
      await new Promise((r) => setTimeout(r, 40))
      releaseFirst()
      await firstPending
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(callCount, 2, 're-enabling must start a fresh RPC instead of joining the cancelled call')
      const snap = svc.snapshot().snapshots.copilot
      assert.equal(snap.source, 'rpc')
      assert.equal(snap.windows[0]?.usedPercent, 20)
    } finally {
      await svc.stop()
    }
  })
})

test('restored status-line tabs check installation automatically, including when usage is re-enabled with the window hidden', async () => {
  await withTempDir(async (dir) => {
    const lookups: string[] = []
    let failAntigravity = true
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => {
        lookups.push(cli)
        if (cli !== 'antigravity') return null
        if (failAntigravity) throw new Error('Temporary resolver failure')
        return { cli, command: 'agy', prefixArgs: [], resolvedPath: 'agy', version: '1.5.20', error: null }
      },
      hasOpenRegularTab: (cli) => cli === 'antigravity' || cli === 'claude',
      getRunningStatusLineTabs: () => [],
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svc.start()
    try {
      assert.equal(svc.snapshot().snapshots.antigravity.installed, null)
      svc.noteStatusLineTabRestored('antigravity')
      svc.noteStatusLineTabRestored('antigravity')
      assert.deepEqual(lookups, ['antigravity'])
      const failed = (await svc.refresh('antigravity')).snapshots.antigravity
      assert.equal(failed.installed, null)
      assert.equal(failed.staleReason, null)

      await svc.setEnabled(false)
      svc.noteWindowVisibility(false)
      svc.noteStatusLineTabRestored('claude')
      assert.deepEqual(lookups, ['antigravity'])
      failAntigravity = false
      await svc.setEnabled(true)
      assert.deepEqual(lookups, ['antigravity', 'claude', 'antigravity'])

      const { snapshots } = await svc.refresh('antigravity')
      assert.equal(snapshots.claude.installed, false)
      assert.equal(snapshots.claude.staleReason, 'not-installed')
      assert.equal(snapshots.antigravity.installed, true)
      assert.equal(snapshots.antigravity.staleReason, 'awaiting-session')
      assert.equal(evaluateCliQuotaSeverity(snapshots.antigravity).severity, 'normal')
    } finally {
      await svc.stop()
    }
  })
})

test('Settings can recheck installation immediately after a version probe fails or a CLI is missing', async () => {
  await withTempDir(async (dir) => {
    const cli = { cli: 'antigravity' as const, command: 'agy', prefixArgs: [], resolvedPath: 'agy' }
    let resolution: AgentCliResolution | null = { ...cli, version: null, error: 'Version probe failed', probeFailed: true }
    let lookups = 0
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async (target) => {
        if (target !== 'antigravity') return null
        lookups++
        return resolution
      },
      hasOpenRegularTab: (target) => target === 'antigravity',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svc.start()
    try {
      const unchecked = (await svc.refresh('antigravity')).snapshots.antigravity
      assert.equal(unchecked.installed, null)
      assert.equal(unchecked.staleReason, null)

      resolution = null
      svc.noteSettingsOpen(true)
      svc.noteSettingsOpen(true)
      assert.equal(lookups, 2)
      const missing = (await svc.refresh('antigravity')).snapshots.antigravity
      assert.equal(missing.staleReason, 'not-installed')

      resolution = { ...cli, version: '1.5.20', error: null }
      svc.noteSettingsOpen(false)
      svc.noteSettingsOpen(true)
      assert.equal(lookups, 3)
      const installed = (await svc.refresh('antigravity')).snapshots.antigravity
      assert.equal(installed.installed, true)
      assert.equal(installed.staleReason, 'awaiting-session')
    } finally {
      await svc.stop()
    }
  })
})

test('a delayed installation miss cannot override a new launch or live quota', async () => {
  await withTempDir(async (dir) => {
    let finishLaunchCheck!: (resolution: AgentCliResolution | null) => void
    let finishTelemetryCheck!: (resolution: AgentCliResolution | null) => void
    const launchCheck = new Promise<AgentCliResolution | null>((resolve) => { finishLaunchCheck = resolve })
    const telemetryCheck = new Promise<AgentCliResolution | null>((resolve) => { finishTelemetryCheck = resolve })
    let emitTelemetry!: (event: import('./cli-statusline-bridge.js').StatusLineTelemetryEvent) => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: (cli) => cli === 'claude' ? launchCheck : telemetryCheck,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => {
        emitTelemetry = onTelemetry
        return new CliStatuslineBridge(dir, onTelemetry)
      },
    })
    await svc.start()
    try {
      svc.noteRegularTabOpened('claude')
      const pendingLaunchCheck = svc.refresh('claude', { manual: true })
      svc.noteRegularTabOpened('claude', { tabId: 'new-claude', bridged: true, skipReason: null })
      finishLaunchCheck(null)
      const { claude } = (await pendingLaunchCheck).snapshots
      assert.equal(claude.installed, true)
      assert.equal(claude.staleReason, 'awaiting-session')

      const pendingTelemetryCheck = svc.refresh('antigravity', { manual: true })
      emitTelemetry({
        spawnId: 'test-spawn',
        tabId: 'live-agy',
        cli: 'antigravity',
        contextKey: 'test-context',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: { quota: { gemini_pro: { remaining_fraction: 0.04, reset_in_seconds: 3600 } } },
      })
      finishTelemetryCheck(null)
      const { antigravity } = (await pendingTelemetryCheck).snapshots
      assert.equal(antigravity.installed, true)
      assert.equal(antigravity.staleReason, null)
      assert.equal(evaluateCliQuotaSeverity(antigravity).severity, 'critical')
    } finally {
      finishLaunchCheck(null)
      finishTelemetryCheck(null)
      await svc.stop()
    }
  })
})

test('successful Antigravity launch marks installed/awaiting-session, and off/on with an open tab reports restart-required', async () => {
  await withTempDir(async (dir) => {
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const cwd = join(dir, 'repo')
    await mkdir(agyHome, { recursive: true })
    await mkdir(cwd, { recursive: true })
    const openTabs = new Map<string, 'claude' | 'antigravity'>()
    let svc!: CliQuotaService
    svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => [...openTabs.values()].some((c) => c === cli),
      getRunningStatusLineTabs: () => [...openTabs.entries()].map(([tabId, cli]) => ({ tabId, cli })),
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => new CliStatuslineBridge(dir, onTelemetry, {
        findNode: async () => process.execPath,
      }),
    })
    await svc.start()
    try {
      const prep = await svc.prepareStatusLineSpawn({
        tabId: 'tab-agy-1',
        cli: 'antigravity',
        cwd,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: 'Usage: agy [options]\n  --settings <path>',
        existingArgs: [],
      })
      assert.ok(prep.prepared)
      openTabs.set('tab-agy-1', 'antigravity')
      svc.noteRegularTabOpened('antigravity')

      // Fresh successful launch must report installed + awaiting-session (never not-installed).
      const initial = svc.snapshot().snapshots.antigravity
      assert.equal(initial.installed, true)
      assert.equal(initial.staleReason, 'awaiting-session')

      // Off -> On retires the existing tab's bridge token while the tab stays open.
      await svc.setEnabled(false)
      await svc.setEnabled(true)
      svc.noteTabActivityCompleted('tab-agy-1', 'antigravity')

      const afterToggle = svc.snapshot().snapshots.antigravity
      assert.equal(afterToggle.installed, true)
      assert.equal(afterToggle.staleReason, 'restart-required')

      await prep.prepared.cleanupFiles()
    } finally {
      await svc.stop()
    }
  })
})

test('Antigravity tabs share quota amounts but track their own active models', async () => {
  await withTempDir(async dir => {
    let report!: (event: import('./cli-statusline-bridge.js').StatusLineTelemetryEvent) => void
    const svc = new CliQuotaService({
      userDataDir: dir, initialEnabled: true, skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false, onChange: () => {}, readCodexRolloutSeed: async () => null,
      createBridge: onTelemetry => {
        report = onTelemetry
        return new CliStatuslineBridge(dir, onTelemetry)
      },
    })
    await svc.start()
    try {
      const now = Date.now()
      const send = (tabId: string, bucket: string, offset: number, plan?: string) => report({
        tabId, spawnId: tabId, cli: 'antigravity', contextKey: 'ctx', generation: svc.bridge.currentGeneration(),
        observedAt: new Date(now + offset).toISOString(),
        payload: { plan_tier: plan, model: { quota_bucket: bucket }, quota: {
          'gemini-5h': { remaining_fraction: 0.7 }, '3p-5h': { remaining_fraction: 0.3 },
        } },
      })
      send('a', 'gemini-5h', 0, 'Pro')
      assert.equal(svc.snapshot().snapshots.antigravity.planLabel, 'Pro')
      send('b', '3p-5h', 2)
      assert.equal(svc.snapshot().snapshots.antigravity.planLabel, null)
      assert.deepEqual(svc.snapshot().activeBucketByTab, { a: 'gemini-5h', b: '3p-5h' })
      assert.equal(svc.snapshot().snapshots.antigravity.activeBucketId, undefined)
      send('a', '3p-5h', 1)
      send('a', 'gemini-5h', 0)
      assert.deepEqual(svc.snapshot().activeBucketByTab, { a: '3p-5h', b: '3p-5h' })
      send('b', 'unknown', 3)
      svc.noteRegularTabExited('antigravity', 'a')
      assert.deepEqual(svc.snapshot().activeBucketByTab, {})
      send('b', '3p-5h', 4)
      await svc.setEnabled(false)
      assert.deepEqual(svc.snapshot().activeBucketByTab, {})
    } finally {
      await svc.stop()
    }
  })
})

test('off/on shows restart-required for tabs after a no-telemetry turn and alongside retained windows after reported quota', async () => {
  await withTempDir(async (dir) => {
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const cwd = join(dir, 'repo')
    await mkdir(agyHome, { recursive: true })
    await mkdir(cwd, { recursive: true })
    const openTabs = new Map<string, 'claude' | 'antigravity'>()
    let emitTelemetry!: (event: import('./cli-statusline-bridge.js').StatusLineTelemetryEvent) => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => [...openTabs.values()].some((c) => c === cli),
      getRunningStatusLineTabs: () => [...openTabs.entries()].map(([tabId, cli]) => ({ tabId, cli })),
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => {
        emitTelemetry = onTelemetry
        return new CliStatuslineBridge(dir, onTelemetry, {
          findNode: async () => process.execPath,
          claudeTrusted: async () => true,
          managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
        })
      },
    })
    await svc.start()
    try {
      // Scenario A: tab completes a turn without telemetry, then tracking toggles off -> on.
      const prepA = await svc.prepareStatusLineSpawn({
        tabId: 'tab-no-tel',
        cli: 'antigravity',
        cwd,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepA.prepared)
      openTabs.set('tab-no-tel', 'antigravity')
      svc.noteRegularTabOpened('antigravity')
      svc.noteTabActivityCompleted('tab-no-tel', 'antigravity')
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-no-tel']?.staleReason, 'no-telemetry')

      await svc.setEnabled(false)
      await svc.setEnabled(true)
      const afterNoTel = svc.snapshot()
      assert.equal(afterNoTel.tabDiagnostics?.['tab-no-tel']?.staleReason, 'restart-required')
      assert.equal(afterNoTel.snapshots.antigravity.staleReason, 'restart-required')
      openTabs.delete('tab-no-tel')
      svc.noteRegularTabExited('antigravity', 'tab-no-tel')
      await prepA.prepared.cleanupFiles()

      // Scenario B: tab reports 96% quota, then tracking toggles off -> on.
      const prepB = await svc.prepareStatusLineSpawn({
        tabId: 'tab-96',
        cli: 'antigravity',
        cwd,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepB.prepared)
      openTabs.set('tab-96', 'antigravity')
      svc.noteRegularTabOpened('antigravity')
      emitTelemetry({
        spawnId: prepB.prepared.spawnId,
        tabId: 'tab-96',
        cli: 'antigravity',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: { quota: { gemini_pro: { remaining_fraction: 0.04, reset_in_seconds: 3600 } } },
      })
      assert.equal(svc.snapshot().snapshots.antigravity.windows[0]?.usedPercent, 96)
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-96'], undefined)

      await svc.setEnabled(false)
      await svc.setEnabled(true)
      const afterQuota = svc.snapshot()
      assert.equal(afterQuota.snapshots.antigravity.windows[0]?.usedPercent, 96)
      assert.equal(afterQuota.snapshots.antigravity.staleReason, 'restart-required')
      assert.equal(afterQuota.tabDiagnostics?.['tab-96']?.staleReason, 'restart-required')
      await prepB.prepared.cleanupFiles()
    } finally {
      await svc.stop()
    }
  })
})

test('per-tab diagnostics preserve a blocked workspace policy message alongside a bridged tab in another workspace', async () => {
  await withTempDir(async (dir) => {
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const blockedRepo = join(dir, 'repo-blocked')
    const cleanRepo = join(dir, 'repo-clean')
    await mkdir(agyHome, { recursive: true })
    await mkdir(join(blockedRepo, '.gemini'), { recursive: true })
    await mkdir(cleanRepo, { recursive: true })
    await writeFile(join(blockedRepo, '.gemini', 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'echo BLOCKED' },
    }))
    const openTabs = new Map<string, 'claude' | 'antigravity'>()
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => [...openTabs.values()].some((c) => c === cli),
      getRunningStatusLineTabs: () => [...openTabs.entries()].map(([tabId, cli]) => ({ tabId, cli })),
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => new CliStatuslineBridge(dir, onTelemetry, { findNode: async () => process.execPath }),
    })
    await svc.start()
    try {
      const prepBlocked = await svc.prepareStatusLineSpawn({
        tabId: 'tab-blocked',
        cli: 'antigravity',
        cwd: blockedRepo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.equal(prepBlocked.prepared, null)
      assert.equal(prepBlocked.skipReason, 'policy-blocked')
      openTabs.set('tab-blocked', 'antigravity')
      svc.noteRegularTabOpened('antigravity')

      const prepClean = await svc.prepareStatusLineSpawn({
        tabId: 'tab-clean',
        cli: 'antigravity',
        cwd: cleanRepo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepClean.prepared)
      openTabs.set('tab-clean', 'antigravity')
      svc.noteRegularTabOpened('antigravity')

      const state = svc.snapshot()
      // Blocked tab keeps its exact policy diagnostic; bridged tab has no spurious restart-required/unsupported diagnostic.
      assert.equal(state.tabDiagnostics?.['tab-blocked']?.staleReason, 'unsupported')
      assert.match(state.tabDiagnostics?.['tab-blocked']?.message ?? '', /policy blocks automatic quota telemetry/i)
      assert.equal(state.tabDiagnostics?.['tab-clean'], undefined)
      assert.equal(state.snapshots.antigravity.staleReason, 'awaiting-session')
      await prepClean.prepared.cleanupFiles()
    } finally {
      await svc.stop()
    }
  })
})

test('no-telemetry hint stays scoped to the tab that completed a turn, rejected launches publish no diagnostic, and exited tabs never report restart-required', async () => {
  await withTempDir(async (dir) => {
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const blockedRepo = join(dir, 'repo-blocked')
    const cleanRepo = join(dir, 'repo-clean')
    await mkdir(agyHome, { recursive: true })
    await mkdir(join(blockedRepo, '.gemini'), { recursive: true })
    await mkdir(cleanRepo, { recursive: true })
    await writeFile(join(blockedRepo, '.gemini', 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'echo BLOCKED' },
    }))
    const liveTabs = new Map<string, { cli: 'claude' | 'antigravity'; status: 'running' | 'completed' }>()
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => [...liveTabs.values()].some((t) => t.cli === cli),
      getRunningStatusLineTabs: () => [...liveTabs.entries()]
        .filter(([, t]) => t.status === 'running')
        .map(([tabId, t]) => ({ tabId, cli: t.cli })),
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => new CliStatuslineBridge(dir, onTelemetry, { findNode: async () => process.execPath }),
    })
    await svc.start()
    try {
      // 1. Rejected policy-blocked launch (deferDiagnostic: true, never admitted) must publish zero diagnostics.
      const rejected = await svc.prepareStatusLineSpawn({
        tabId: 'tab-rejected',
        cli: 'antigravity',
        cwd: blockedRepo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.equal(rejected.prepared, null)
      assert.equal(rejected.skipReason, 'policy-blocked')
      assert.equal(svc.snapshot().snapshots.antigravity.installed, null)
      assert.equal(svc.snapshot().snapshots.antigravity.staleReason, null)
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-rejected'], undefined)

      // 2. Two bridged tabs: tab-1 finishes a turn without telemetry; tab-2 must keep awaiting-session even after tab-1 exits.
      const prep1 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-1',
        cli: 'antigravity',
        cwd: cleanRepo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep1.prepared)
      liveTabs.set('tab-1', { cli: 'antigravity', status: 'running' })
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-1', bridged: true, skipReason: null })

      const prep2 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-2',
        cli: 'antigravity',
        cwd: cleanRepo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep2.prepared)
      liveTabs.set('tab-2', { cli: 'antigravity', status: 'running' })
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-2', bridged: true, skipReason: null })

      svc.noteTabActivityCompleted('tab-1', 'antigravity')
      const withBoth = svc.snapshot()
      assert.equal(withBoth.tabDiagnostics?.['tab-1']?.staleReason, 'no-telemetry')
      assert.equal(withBoth.tabDiagnostics?.['tab-2'], undefined)
      assert.equal(withBoth.snapshots.antigravity.staleReason, 'awaiting-session')

      // 3. tab-1 completes and exits (retained in map with status='completed'): must NOT turn into restart-required.
      liveTabs.set('tab-1', { cli: 'antigravity', status: 'completed' })
      svc.noteRegularTabExited('antigravity', 'tab-1')
      const afterExit1 = svc.snapshot()
      assert.equal(afterExit1.tabDiagnostics?.['tab-1'], undefined)
      assert.equal(afterExit1.tabDiagnostics?.['tab-2'], undefined)
      assert.equal(afterExit1.snapshots.antigravity.staleReason, 'awaiting-session')

      // 4. tab-2 completes and exits: Usage summary must stay awaiting-session (neither restart-required nor stale policy error).
      liveTabs.set('tab-2', { cli: 'antigravity', status: 'completed' })
      svc.noteRegularTabExited('antigravity', 'tab-2')
      const afterExit2 = svc.snapshot()
      assert.equal(afterExit2.tabDiagnostics?.['tab-2'], undefined)
      assert.equal(afterExit2.snapshots.antigravity.staleReason, 'awaiting-session')
      assert.equal(afterExit2.snapshots.antigravity.error, null)

      await prep1.prepared.cleanupFiles()
      await prep2.prepared.cleanupFiles()
    } finally {
      await svc.stop()
    }
  })
})

test('status-line tabs stay awaiting-session until explicit completion or quota payload, and restart clears old policy diagnostics', async () => {
  await withTempDir(async (dir) => {
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const repo = join(dir, 'repo')
    await mkdir(agyHome, { recursive: true })
    await mkdir(join(repo, '.gemini'), { recursive: true })
    const liveTabs = new Map<string, 'claude' | 'antigravity'>()
    let emitTelemetry!: (event: import('./cli-statusline-bridge.js').StatusLineTelemetryEvent) => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => [...liveTabs.values()].some((c) => c === cli),
      getRunningStatusLineTabs: () => [...liveTabs.entries()].map(([tabId, cli]) => ({ tabId, cli })),
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      createBridge: (onTelemetry) => {
        emitTelemetry = onTelemetry
        return new CliStatuslineBridge(dir, onTelemetry, {
          findNode: async () => process.execPath,
          claudeTrusted: async () => true,
          managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
        })
      },
    })
    await svc.start()
    try {
      // 1. Startup/mid-turn empty ({}) callbacks stay awaiting-session even across long response pauses;
      // a delayed live quota response populates cleanly without flashing no-telemetry.
      const prep1 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-slow',
        cli: 'claude',
        cwd: repo,
        env: { ...process.env, CLAUDE_CONFIG_DIR: join(dir, 'claude-home') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep1.prepared)
      liveTabs.set('tab-slow', 'claude')
      svc.noteRegularTabOpened('claude', { tabId: 'tab-slow', bridged: true, skipReason: null })
      emitTelemetry({
        spawnId: prep1.prepared.spawnId,
        tabId: 'tab-slow',
        cli: 'claude',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: {},
      })
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-slow'], undefined)
      assert.equal(svc.snapshot().snapshots.claude.staleReason, 'awaiting-session')

      // Slow first response delivers live quota later.
      emitTelemetry({
        spawnId: prep1.prepared.spawnId,
        tabId: 'tab-slow',
        cli: 'claude',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: { rate_limits: { five_hour: { used_percentage: 25, resets_at: Math.floor((Date.now() + 3_600_000) / 1000) } } },
      })
      assert.equal(svc.snapshot().snapshots.claude.windows[0]?.usedPercent, 25)
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-slow'], undefined)
      liveTabs.delete('tab-slow')
      svc.noteRegularTabExited('claude', 'tab-slow')
      await prep1.prepared.cleanupFiles()

      // 2. Post-API response without quota fields ({ apiResponded: true }) marks no-telemetry immediately.
      const prep2 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-empty-hook',
        cli: 'antigravity',
        cwd: repo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep2.prepared)
      liveTabs.set('tab-empty-hook', 'antigravity')
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-empty-hook', bridged: true, skipReason: null })
      emitTelemetry({
        spawnId: prep2.prepared.spawnId,
        tabId: 'tab-empty-hook',
        cli: 'antigravity',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: {},
      })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-empty-hook'], undefined)
      assert.equal(svc.snapshot().snapshots.antigravity.staleReason, 'awaiting-session')

      emitTelemetry({
        spawnId: prep2.prepared.spawnId,
        tabId: 'tab-empty-hook',
        cli: 'antigravity',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: { apiResponded: true },
      })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-empty-hook']?.staleReason, 'no-telemetry')
      assert.equal(svc.snapshot().snapshots.antigravity.staleReason, 'no-telemetry')
      liveTabs.delete('tab-empty-hook')
      svc.noteRegularTabExited('antigravity', 'tab-empty-hook')
      await prep2.prepared.cleanupFiles()

      // 3. Policy-blocked tab restarts with tracking OFF after policy removal; re-enabling shows restart-required, NOT old policy warning.
      await writeFile(join(repo, '.gemini', 'settings.json'), JSON.stringify({
        statusLine: { type: 'command', command: 'echo BLOCKED' },
      }))
      const blockedPrep = await svc.prepareStatusLineSpawn({
        tabId: 'tab-restart',
        cli: 'antigravity',
        cwd: repo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.equal(blockedPrep.skipReason, 'policy-blocked')
      liveTabs.set('tab-restart', 'antigravity')
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-restart', bridged: false, skipReason: 'policy-blocked' })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-restart']?.staleReason, 'unsupported')

      // Policy removed, tracking turned off, and tab restarts (mirroring restartSessionTab cleanup before prepareStatusLineSpawn).
      await rm(join(repo, '.gemini', 'settings.json'), { force: true })
      await svc.setEnabled(false)
      liveTabs.delete('tab-restart')
      svc.noteRegularTabExited('antigravity', 'tab-restart')
      const disabledPrep = await svc.prepareStatusLineSpawn({
        tabId: 'tab-restart',
        cli: 'antigravity',
        cwd: repo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.equal(disabledPrep.skipReason, 'disabled')
      liveTabs.set('tab-restart', 'antigravity')
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-restart', bridged: false, skipReason: 'disabled' })

      await svc.setEnabled(true)
      const afterRestart = svc.snapshot()
      assert.equal(afterRestart.tabDiagnostics?.['tab-restart']?.staleReason, 'restart-required')
      assert.equal(afterRestart.tabDiagnostics?.['tab-restart']?.message, null)
    } finally {
      await svc.stop()
    }
  })
})

test('startup persisted cache load does not overwrite a live quota refresh that completes concurrently', async () => {
  await withTempDir(async (dir) => {
    const copHome = join(dir, 'cop')
    const claudeHome = join(dir, 'claude-home')
    const { quotaContextHash } = await import('./cli-quota-parse.js')
    const copContextHash = quotaContextHash('copilot', { copilotHome: copHome, providerType: 'github', offline: '0' })
    const claudeContextHash = quotaContextHash('claude', { claudeConfigDir: claudeHome })
    const future = new Date(Date.now() + 3_600_000).toISOString()
    await writeFile(join(dir, 'cli-quotas.json'), JSON.stringify({
      version: 1,
      entries: {
        copilot: {
          contextHash: copContextHash,
          snapshot: {
            cli: 'copilot',
            installed: true,
            planLabel: 'GitHub Copilot',
            source: 'rpc',
            provisional: false,
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
            staleReason: null,
            error: null,
            windows: [{ id: 'chat', label: 'Chat', usedPercent: 5, remainingPercent: 95, resetsAt: future }],
          },
        },
        claude: {
          contextHash: claudeContextHash,
          snapshot: {
            cli: 'claude',
            installed: true,
            planLabel: 'Claude Max',
            source: 'statusline',
            provisional: false,
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
            staleReason: null,
            error: null,
            windows: [{ id: 'five_hour', label: '5h', usedPercent: 60, remainingPercent: 40, resetsAt: future }],
          },
        },
      },
    }))

    let envCalls = 0
    let markCacheEnvEntered!: () => void
    const cacheEnvEntered = new Promise<void>((resolve) => { markCacheEnvEntered = resolve })
    let releaseCacheEnv: () => void = () => {}
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => {
        envCalls++
        if (envCalls === 1) {
          markCacheEnvEntered()
          await new Promise<void>((resolve) => { releaseCacheEnv = resolve })
        }
        return { env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }
      },
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => cli === 'copilot',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => ({
        quotaSnapshots: {
          chat: { entitlementRequests: 200, usedRequests: 196, remainingPercentage: 2, hasQuota: true, resetDate: future },
        },
      }),
    })

    const startPromise = svc.start()
    try {
      await cacheEnvEntered
      const liveState = await svc.refresh('copilot', { manual: true })
      assert.equal(liveState.snapshots.copilot.source, 'rpc')
      assert.equal(liveState.snapshots.copilot.windows[0]?.usedPercent, 98)
      assert.equal(evaluateCliQuotaSeverity(liveState.snapshots.copilot).severity, 'critical')

      releaseCacheEnv?.()
      await startPromise
      const afterStart = svc.snapshot()
      assert.equal(afterStart.snapshots.copilot.source, 'rpc')
      assert.equal(afterStart.snapshots.copilot.provisional, false)
      assert.equal(afterStart.snapshots.copilot.windows[0]?.usedPercent, 98)
      assert.equal(evaluateCliQuotaSeverity(afterStart.snapshots.copilot).severity, 'critical')
      assert.equal(afterStart.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      releaseCacheEnv?.()
      await startPromise.catch(() => {})
      await svc.stop()
    }

    // Reopening the service must retain BOTH the refreshed Copilot 98% and Claude's previously persisted 60%.
    const svc2 = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svc2.start()
    try {
      const reopened = svc2.snapshot()
      assert.equal(reopened.snapshots.copilot.windows[0]?.usedPercent, 98)
      assert.equal(reopened.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      await svc2.stop()
    }
  })

  // Also verify a fresh RPC -32601 (unsupported, zero windows) completing during startup is not overwritten by cached data.
  await withTempDir(async (dir) => {
    const copHome = join(dir, 'cop')
    const { quotaContextHash } = await import('./cli-quota-parse.js')
    const contextHash = quotaContextHash('copilot', { copilotHome: copHome, providerType: 'github', offline: '0' })
    const future = new Date(Date.now() + 3_600_000).toISOString()
    await writeFile(join(dir, 'cli-quotas.json'), JSON.stringify({
      version: 1,
      entries: {
        copilot: {
          contextHash,
          snapshot: {
            cli: 'copilot',
            installed: true,
            planLabel: 'GitHub Copilot',
            source: 'rpc',
            provisional: false,
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
            staleReason: null,
            error: null,
            windows: [{ id: 'chat', label: 'Chat', usedPercent: 82, remainingPercent: 18, resetsAt: future }],
          },
        },
      },
    }))

    let envCalls = 0
    let markCacheEnvEntered!: () => void
    const cacheEnvEntered = new Promise<void>((resolve) => { markCacheEnvEntered = resolve })
    let releaseCacheEnv: () => void = () => {}
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.100', error: null }),
      getCopilotEnv: async () => {
        envCalls++
        if (envCalls === 1) {
          markCacheEnvEntered()
          await new Promise<void>((resolve) => { releaseCacheEnv = resolve })
        }
        return { env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }
      },
      getOtherCliResolution: async (cli) => cli === 'codex'
        ? { cli: 'codex', command: 'codex', prefixArgs: [], resolvedPath: 'codex', version: '0.1.0', error: null }
        : null,
      hasOpenRegularTab: (cli) => cli === 'copilot' || cli === 'codex',
      onChange: () => {},
      readCodexRolloutSeed: async () => ({
        cli: 'codex',
        installed: true,
        planLabel: 'Plus',
        source: 'rollout',
        provisional: true,
        updatedAt: new Date(Date.now() - 30_000).toISOString(),
        staleReason: null,
        error: null,
        windows: [{ id: 'codex:primary', label: '5h', usedPercent: 45, remainingPercent: 55, resetsAt: future }],
      }),
      fetchCopilotQuota: async () => { throw new CopilotRpcError('Method not found', -32601) },
      fetchCodexRateLimits: async () => { throw new CopilotRpcError('Method not found', -32601) },
    })

    const startPromise = svc.start()
    try {
      await cacheEnvEntered
      const liveState = await svc.refresh('copilot', { manual: true })
      assert.equal(liveState.snapshots.copilot.staleReason, 'unsupported')
      assert.equal(liveState.snapshots.copilot.windows.length, 0)

      // Also complete a Codex -32601 unsupported refresh BEFORE loadPersistedCache finishes and seedCodexFromRollout begins.
      const codexState = await svc.refresh('codex', { manual: true })
      assert.equal(codexState.snapshots.codex.staleReason, 'unsupported')
      assert.equal(codexState.snapshots.codex.windows.length, 0)

      releaseCacheEnv?.()
      await startPromise
      const afterStart = svc.snapshot()
      assert.equal(afterStart.snapshots.copilot.staleReason, 'unsupported')
      assert.equal(afterStart.snapshots.copilot.windows.length, 0)
      assert.match(afterStart.snapshots.copilot.error ?? '', /Update Copilot CLI/i)
      assert.equal(afterStart.snapshots.codex.staleReason, 'unsupported')
      assert.equal(afterStart.snapshots.codex.windows.length, 0)
      assert.match(afterStart.snapshots.codex.error ?? '', /Update Codex CLI/i)
    } finally {
      releaseCacheEnv?.()
      await startPromise.catch(() => {})
      await svc.stop()
    }
  })

  // First-enable cases: (a) -32601 refresh while bridge.start() is pending, and (b) invalidateCopilotContext() while disabled.
  await withTempDir(async (dir) => {
    const copHome = join(dir, 'cop')
    const claudeHome = join(dir, 'claude-home')
    const { quotaContextHash } = await import('./cli-quota-parse.js')
    const copContextHash = quotaContextHash('copilot', { copilotHome: copHome, providerType: 'github', offline: '0' })
    const claudeContextHash = quotaContextHash('claude', { claudeConfigDir: claudeHome })
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const seedCache = async (): Promise<void> => {
      await writeFile(join(dir, 'cli-quotas.json'), JSON.stringify({
        version: 1,
        entries: {
          copilot: {
            contextHash: copContextHash,
            snapshot: {
              cli: 'copilot', installed: true, planLabel: 'GitHub Copilot', source: 'rpc', provisional: false,
              updatedAt: new Date(Date.now() - 60_000).toISOString(), staleReason: null, error: null,
              windows: [{ id: 'chat', label: 'Chat', usedPercent: 5, remainingPercent: 95, resetsAt: future }],
            },
          },
          claude: {
            contextHash: claudeContextHash,
            snapshot: {
              cli: 'claude', installed: true, planLabel: 'Claude Max', source: 'statusline', provisional: false,
              updatedAt: new Date(Date.now() - 60_000).toISOString(), staleReason: null, error: null,
              windows: [{ id: 'five_hour', label: '5h', usedPercent: 60, remainingPercent: 40, resetsAt: future }],
            },
          },
        },
      }))
    }

    // (a) Started disabled; during setEnabled(true) while bridge.start() is pending, a -32601 refresh lands.
    await seedCache()
    let markBridgeEntered!: () => void
    const bridgeEntered = new Promise<void>((resolve) => { markBridgeEntered = resolve })
    let releaseBridge: () => void = () => {}
    const svcA = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: false,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.100', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => { throw new CopilotRpcError('Method not found', -32601) },
      createBridge: (onTelemetry) => {
        const b = new CliStatuslineBridge(dir, onTelemetry, { findNode: async () => process.execPath })
        const origStart = b.start.bind(b)
        b.start = async () => {
          markBridgeEntered()
          await new Promise<void>((resolve) => { releaseBridge = resolve })
          await origStart()
        }
        return b
      },
    })
    await svcA.start()
    const enablePromise = svcA.setEnabled(true)
    try {
      await bridgeEntered
      const live = await svcA.refresh('copilot', { manual: true })
      assert.equal(live.snapshots.copilot.staleReason, 'unsupported')
      releaseBridge?.()
      await enablePromise
      const after = svcA.snapshot()
      assert.equal(after.snapshots.copilot.staleReason, 'unsupported')
      assert.equal(after.snapshots.copilot.windows.length, 0)
      assert.equal(after.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      releaseBridge?.()
      await enablePromise.catch(() => {})
      await svcA.stop()
    }

    // (b) Started disabled; invalidateCopilotContext() runs while disabled; first enable drops stale Copilot cache while keeping Claude's.
    await seedCache()
    const svcB = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: false,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svcB.start()
    try {
      await svcB.invalidateCopilotContext()
      await svcB.setEnabled(true)
      const afterEnable = svcB.snapshot()
      assert.equal(afterEnable.snapshots.copilot.windows.length, 0)
      assert.equal(afterEnable.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      await svcB.stop()
    }

    // Reopening confirms Copilot removal was persisted while Claude's 60% remained on disk.
    const svcC = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svcC.start()
    try {
      const reopened = svcC.snapshot()
      assert.equal(reopened.snapshots.copilot.windows.length, 0)
      assert.equal(reopened.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      await svcC.stop()
    }

    // (c) Started disabled; invalidateCopilotContext() runs while disabled and app quits BEFORE enabling -> Copilot removed on disk, Claude preserved.
    await seedCache()
    const svcD = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: false,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svcD.start()
    try {
      await svcD.invalidateCopilotContext()
    } finally {
      await svcD.stop()
    }
    const svcE = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => ({ env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
    })
    await svcE.start()
    try {
      const reopenedAfterQuit = svcE.snapshot()
      assert.equal(reopenedAfterQuit.snapshots.copilot.windows.length, 0)
      assert.equal(reopenedAfterQuit.snapshots.claude.windows[0]?.usedPercent, 60)
    } finally {
      await svcE.stop()
    }

    // (d) Interrupted Codex rollout read on disable retries on re-enable, and earlier read cannot publish into a later enable.
    let rolloutCalls = 0
    let markFirstRolloutEntered!: () => void
    const firstRolloutEntered = new Promise<void>((resolve) => { markFirstRolloutEntered = resolve })
    let releaseFirstRollout: () => void = () => {}
    const svcF = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getBaseEnv: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeHome }),
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => {
        rolloutCalls++
        if (rolloutCalls === 1) {
          markFirstRolloutEntered()
          await new Promise<void>((resolve) => { releaseFirstRollout = resolve })
          return {
            cli: 'codex', installed: true, planLabel: 'Plus', source: 'rollout', provisional: true,
            updatedAt: new Date(Date.now() - 60_000).toISOString(), staleReason: null, error: null,
            windows: [{ id: 'codex:primary', label: '5h', usedPercent: 11, remainingPercent: 89, resetsAt: future }],
          }
        }
        return {
          cli: 'codex', installed: true, planLabel: 'Plus', source: 'rollout', provisional: true,
          updatedAt: new Date(Date.now() - 10_000).toISOString(), staleReason: null, error: null,
          windows: [{ id: 'codex:primary', label: '5h', usedPercent: 42, remainingPercent: 58, resetsAt: future }],
        }
      },
    })
    const startF = svcF.start()
    try {
      await firstRolloutEntered
      await svcF.setEnabled(false)
      releaseFirstRollout()
      await startF
      assert.equal(svcF.snapshot().snapshots.codex.windows.length, 0)

      await svcF.setEnabled(true)
      assert.equal(rolloutCalls, 2)
      assert.equal(svcF.snapshot().snapshots.codex.source, 'rollout')
      assert.equal(svcF.snapshot().snapshots.codex.windows[0]?.usedPercent, 42)
    } finally {
      releaseFirstRollout()
      await startF.catch(() => {})
      await svcF.stop()
    }
  })
})

// The errors and states that Codex 0.180.0 and Copilot gave without a sign-in. `other` is a provider that needs none.
const SIGN_IN_FIXTURE = `
  const { signedIn, other } = JSON.parse(process.argv[2]), codex = process.argv.includes('app-server')
  const answers = {
    initialize: {}, 'account/read': { account: signedIn ? { type: 'apiKey' } : null, requiresOpenaiAuth: !other },
    'auth.getStatus': { isAuthenticated: signedIn },
  }
  const reply = ({ id, method }) => {
    if (id === undefined) return
    const result = answers[method]
    const body = JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: codex ? -32600 : -32603, message: 'authentication required' } }) })
    process.stdout.write(codex ? body + '\\n' : 'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
  }
  let input = ''
  process.stdin.on('data', chunk => {
    input += chunk
    for (;;) {
      const end = codex ? input.indexOf('\\n') : input.indexOf('\\r\\n\\r\\n')
      if (end < 0) return
      const size = codex ? 0 : Number(/\\d+/.exec(input)[0]), from = codex ? 0 : end + 4, to = codex ? end : from + size
      if (input.length < to) return
      const message = JSON.parse(input.slice(from, to))
      input = input.slice(codex ? end + 1 : to)
      reply(message)
    }
  })`

test('Auto puts Codex and Copilot last when they say that nobody is signed in, and no other failure does that', async () => {
  await withTempDir(async (dir) => {
    const script = join(dir, 'cli.cjs')
    await writeFile(script, SIGN_IN_FIXTURE)
    const read = async (state: { signedIn: boolean; other?: boolean }) => {
      const program = { command: process.execPath, prefixArgs: [script, JSON.stringify(state)], resolvedPath: script, version: '1.0.0', error: null }
      const svc = new CliQuotaService({
        userDataDir: dir, initialEnabled: true, skipStartupDeferredRefresh: true,
        getCopilotResolution: () => ({ kind: 'direct', ...program }),
        getCopilotEnv: async () => ({ env: process.env, providerType: 'github', offline: false }),
        getOtherCliResolution: async (cli) => ({ cli, ...program }),
        hasOpenRegularTab: () => false,
        onChange: () => {},
        readCodexRolloutSeed: async () => null,
      })
      await svc.start()
      try {
        await Promise.all([svc.readLimits('codex'), svc.readLimits('copilot')])
        return rankAutoClis((['codex', 'copilot'] as const).map((cli) => ({ cli, snapshot: svc.reading(cli) })), 'codex', Date.now())
          .map(({ cli, standing }) => cli + ':' + standing)
      } finally { await svc.stop() }
    }
    assert.deepEqual(await read({ signedIn: false }), ['codex:signed-out', 'copilot:signed-out'])
    assert.deepEqual(await read({ signedIn: true }), ['codex:unknown', 'copilot:unknown'])
    assert.deepEqual(await read({ signedIn: false, other: true }), ['codex:unknown', 'copilot:signed-out'])
  })
})

test('Auto and a manual refresh ask the CLI itself, a timed refresh does not, and usage that is off asks nothing', async () => {
  await withTempDir(async (dir) => {
    let now = Date.parse('2026-12-29T12:00:00Z')
    const checks: string[] = []
    let result: () => Promise<CliQuotaSnapshot> = async () => { throw new Error('Too slow') }
    const svc = new CliQuotaService({
      userDataDir: dir, initialEnabled: true, skipStartupDeferredRefresh: true, now: () => now,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => ({ cli, command: cli, prefixArgs: [], resolvedPath: cli, version: '9.9.9', error: null }),
      hasOpenRegularTab: () => false,
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      checkLimits: (cli) => { checks.push(cli); return result() },
    })
    const windows = [{ id: 'five_hour', label: '5h', usedPercent: 20, remainingPercent: 80, windowMinutes: 300, resetsAt: null }]
    const answer = (more: Partial<CliQuotaSnapshot>): CliQuotaSnapshot => ({ ...emptyCliQuotaSnapshot('claude', true), source: 'check', staleReason: null,
      updatedAt: new Date(now).toISOString(), ...more })
    await svc.start()
    try {
      svc.noteStatusLineTabRestored('claude')
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(checks, [])
      await svc.readLimits('claude')
      assert.deepEqual([checks, svc.asked('claude')], [['claude'], { at: now, answered: false }])
      result = async () => answer({ windows })
      await Promise.all([svc.readLimits('claude'), svc.readLimits('claude')])
      assert.equal(checks.length, 2, 'two starts share one check')
      assert.equal(svc.reading('claude').windows[0]?.remainingPercent, 80)
      assert.deepEqual(svc.asked('claude'), { at: now, answered: true })
      // It has nothing to report: the last reading stays, with its own age.
      result = async () => answer({ staleReason: 'unsupported' })
      await svc.readLimits('claude')
      assert.equal(svc.reading('claude').windows.length, 1)
      result = async () => answer({ staleReason: 'signed-out' })
      now += 120_000
      await svc.refresh('claude', { manual: true })
      assert.equal(checks.length, 4)
      assert.equal(svc.reading('claude').staleReason, 'signed-out')
      // Signed in again, now with an account that has no limits.
      result = async () => answer({ staleReason: 'unsupported' })
      await svc.readLimits('claude')
      assert.equal(svc.reading('claude').staleReason, 'unsupported')
      await svc.setEnabled(false)
      await svc.readLimits('claude')
      assert.equal(checks.length, 5)
      assert.equal(svc.asked('claude'), undefined)
    } finally { await svc.stop() }
  })
})
