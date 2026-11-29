import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CliQuotaService, readLatestCodexRolloutSeed } from './cli-quota-service.js'
import { evaluateCliQuotaSeverity, type CliQuotasState } from './cli-quota-types.js'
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
    await writeFile(older, `${tokenLine}\n`)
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

test('decorateSnapshotForRead preserves unsupported staleReason even when an unbridged tab is running', async () => {
  await withTempDir(async (dir) => {
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => null,
      getCopilotEnv: async () => ({ env: {}, providerType: 'github', offline: false }),
      getOtherCliResolution: async (cli) => ({ cli, command: cli, prefixArgs: [], resolvedPath: cli, version: '1.0.0', error: null }),
      hasOpenRegularTab: (cli) => cli === 'claude',
      hasUnbridgedRunningTab: (cli) => cli === 'claude',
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
      // Mirrors main.ts: check bridge.hasActiveUnretiredSpawnForTab rather than cleanup map membership.
      hasUnbridgedRunningTab: (cli) => [...openTabs.entries()].some(([tabId, c]) => c === cli && !svc.bridge.hasActiveUnretiredSpawnForTab(tabId)),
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
      assert.equal(svc.snapshot().snapshots.antigravity.staleReason, 'not-installed')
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

test('status-line tabs detect no-telemetry via prompt/output quiet and empty bridge payloads, and restart clears old policy diagnostics', async () => {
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
      turnQuietMs: 40,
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
      // 1. Prompt submitted + PTY output goes quiet without telemetry -> marks no-telemetry without activity: 'idle'.
      const prep1 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-pty',
        cli: 'antigravity',
        cwd: repo,
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep1.prepared)
      liveTabs.set('tab-pty', 'antigravity')
      svc.noteRegularTabOpened('antigravity', { tabId: 'tab-pty', bridged: true, skipReason: null })
      // Startup banner output before any prompt must NOT trigger no-telemetry.
      svc.noteTabOutput('tab-pty', 'antigravity')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-pty'], undefined)

      // Bracketed multiline paste, Alt+Enter, Shift+Enter, bare LF, empty Enter, and slash commands must NOT arm no-telemetry.
      svc.noteTabInput('tab-pty', 'antigravity', '\x1b[200~line one\r\nline two\x1b[201~')
      svc.noteTabOutput('tab-pty', 'antigravity')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-pty'], undefined)

      svc.noteTabInput('tab-pty', 'antigravity', '\x1b\rline three\x1b[13;2u\n')
      svc.noteTabOutput('tab-pty', 'antigravity')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-pty'], undefined)

      // Clear draft with Ctrl+C, then try empty Enter, open slash menu navigation (dialogShown: true), and Claude shell mode (`! echo`).
      svc.noteTabInput('tab-pty', 'antigravity', '\x03\r/help\r')
      svc.noteTabInput('tab-pty', 'antigravity', '\x1b[B\r', true)
      svc.noteTabInput('tab-pty', 'antigravity', '! echo hello\r')
      svc.noteTabOutput('tab-pty', 'antigravity')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-pty'], undefined)

      // After a non-menu slash command (`/clear` with dialogShown: false), Up + Enter still recalls history and marks no-telemetry.
      svc.noteTabInput('tab-pty', 'antigravity', '/clear\r')
      svc.noteTabInput('tab-pty', 'antigravity', '\x1b[A\r', false)
      svc.noteTabOutput('tab-pty', 'antigravity')
      await new Promise((r) => setTimeout(r, 90))
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-pty']?.staleReason, 'no-telemetry')
      liveTabs.delete('tab-pty')
      svc.noteRegularTabExited('antigravity', 'tab-pty')
      await prep1.prepared.cleanupFiles()

      // 2. Startup and mid-turn empty ({}) callbacks without apiResponded stay awaiting-session; post-API turn ({ apiResponded: true }) marks no-telemetry.
      const prep2 = await svc.prepareStatusLineSpawn({
        tabId: 'tab-empty-hook',
        cli: 'claude',
        cwd: repo,
        env: { ...process.env, CLAUDE_CONFIG_DIR: join(dir, 'claude-home') },
        helpText: '--settings',
        existingArgs: [],
        deferDiagnostic: true,
      })
      assert.ok(prep2.prepared)
      liveTabs.set('tab-empty-hook', 'claude')
      svc.noteRegularTabOpened('claude', { tabId: 'tab-empty-hook', bridged: true, skipReason: null })
      // Startup callback with no rate_limits and no apiResponded must NOT trigger no-telemetry.
      emitTelemetry({
        spawnId: prep2.prepared.spawnId,
        tabId: 'tab-empty-hook',
        cli: 'claude',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: {},
      })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-empty-hook'], undefined)
      assert.equal(svc.snapshot().snapshots.claude.staleReason, 'awaiting-session')

      // Empty callback arriving between prompt submit and first response (e.g. permission-mode toggle) must NOT mark no-telemetry early.
      svc.noteTabInput('tab-empty-hook', 'claude', 'explain this file\r')
      emitTelemetry({
        spawnId: prep2.prepared.spawnId,
        tabId: 'tab-empty-hook',
        cli: 'claude',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: {},
      })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-empty-hook'], undefined)
      assert.equal(svc.snapshot().snapshots.claude.staleReason, 'awaiting-session')

      // Actual API response without rate_limits (e.g. API-key auth) reports apiResponded: true -> marks no-telemetry.
      emitTelemetry({
        spawnId: prep2.prepared.spawnId,
        tabId: 'tab-empty-hook',
        cli: 'claude',
        contextKey: 'ctx',
        generation: svc.bridge.currentGeneration(),
        observedAt: new Date().toISOString(),
        payload: { apiResponded: true },
      })
      assert.equal(svc.snapshot().tabDiagnostics?.['tab-empty-hook']?.staleReason, 'no-telemetry')
      assert.equal(svc.snapshot().snapshots.claude.staleReason, 'no-telemetry')
      liveTabs.delete('tab-empty-hook')
      svc.noteRegularTabExited('claude', 'tab-empty-hook')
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
            windows: [{ id: 'chat', label: 'Chat', usedPercent: 5, remainingPercent: 95, resetsAt: future }],
          },
        },
      },
    }))

    let envCalls = 0
    let releaseCacheEnv!: () => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.117', error: null }),
      getCopilotEnv: async () => {
        envCalls++
        if (envCalls === 1) {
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
      await new Promise((r) => setTimeout(r, 40))
      const liveState = await svc.refresh('copilot', { manual: true })
      assert.equal(liveState.snapshots.copilot.source, 'rpc')
      assert.equal(liveState.snapshots.copilot.windows[0]?.usedPercent, 98)
      assert.equal(evaluateCliQuotaSeverity(liveState.snapshots.copilot).severity, 'critical')

      releaseCacheEnv()
      await startPromise
      const afterStart = svc.snapshot().snapshots.copilot
      assert.equal(afterStart.source, 'rpc')
      assert.equal(afterStart.provisional, false)
      assert.equal(afterStart.windows[0]?.usedPercent, 98)
      assert.equal(evaluateCliQuotaSeverity(afterStart).severity, 'critical')
    } finally {
      await svc.stop()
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
    let releaseCacheEnv!: () => void
    const svc = new CliQuotaService({
      userDataDir: dir,
      initialEnabled: true,
      skipStartupDeferredRefresh: true,
      getCopilotResolution: () => ({ kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: 'copilot', version: '1.0.100', error: null }),
      getCopilotEnv: async () => {
        envCalls++
        if (envCalls === 1) {
          await new Promise<void>((resolve) => { releaseCacheEnv = resolve })
        }
        return { env: { COPILOT_HOME: copHome }, providerType: 'github', offline: false }
      },
      getOtherCliResolution: async () => null,
      hasOpenRegularTab: (cli) => cli === 'copilot',
      onChange: () => {},
      readCodexRolloutSeed: async () => null,
      fetchCopilotQuota: async () => { throw new CopilotRpcError('Method not found', -32601) },
    })

    const startPromise = svc.start()
    try {
      await new Promise((r) => setTimeout(r, 40))
      const liveState = await svc.refresh('copilot', { manual: true })
      assert.equal(liveState.snapshots.copilot.staleReason, 'unsupported')
      assert.equal(liveState.snapshots.copilot.windows.length, 0)

      releaseCacheEnv()
      await startPromise
      const afterStart = svc.snapshot().snapshots.copilot
      assert.equal(afterStart.staleReason, 'unsupported')
      assert.equal(afterStart.windows.length, 0)
      assert.match(afterStart.error ?? '', /Update Copilot CLI/i)
    } finally {
      await svc.stop()
    }
  })
})
