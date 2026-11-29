import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CliStatuslineBridge,
  QUOTA_BRIDGE_ENV_SENTINEL,
  defaultFindGitBash,
  type StatusLineTelemetryEvent,
} from './cli-statusline-bridge.js'
import { buildOtherCliReviewerCliArgs } from './pr-temp-reviewers.js'

function runNodeAsync(
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { stdout += d })
    child.stderr.on('data', (d: string) => { stderr += d })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'quota bridge test '))
  try { return await fn(dir) }
  finally { await rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

test('bridge authenticates loopback POSTs, isolates two spawn files, and retires tokens cleanly', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'Copilot CLI Desktop')
    const cwd = join(dir, 'repo')
    const claudeHome = join(dir, 'claude-home')
    await mkdir(cwd, { recursive: true })
    await mkdir(claudeHome, { recursive: true })

    const events: StatusLineTelemetryEvent[] = []
    const bridge = new CliStatuslineBridge(userData, (event) => events.push(event), {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const port = bridge.listeningPort()
      assert.ok(port && port > 0)

      // Unauthenticated request rejected with 401 before body processing.
      const unauth = await fetch(`http://127.0.0.1:${port}/quota`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'claude', payload: {} }),
      })
      assert.equal(unauth.status, 401)

      const { prepared, skipReason } = await bridge.prepareSpawn({
        tabId: 'tab-1',
        cli: 'claude',
        cwd,
        contextKey: 'ctx-1',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: 'Usage: claude [options]\n  --settings <file-or-json>',
        existingArgs: [],
      })
      assert.equal(skipReason, null)
      assert.ok(prepared)
      assert.equal(prepared.args[0], '--settings')
      const settingsJson = JSON.parse(await readFile(prepared.args[1]!, 'utf8')) as Record<string, unknown>
      // Settings file must contain ONLY statusLine (no token or port).
      assert.deepEqual(Object.keys(settingsJson), ['statusLine'])
      const command = (settingsJson.statusLine as { command: string }).command
      assert.ok(!command.includes('Bearer'))

      // Run bridge.cjs directly with valid statusLine stdin JSON and verify loopback delivery.
      const bridgeJs = join(userData, 'cli-quota-bridge', 'bridge.cjs')
      const bridgeConfigPath = prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')
      const run = await runNodeAsync([bridgeJs, bridgeConfigPath], JSON.stringify({
        cwd: 'C:\\private\\repo',
        rate_limits: { five_hour: { used_percentage: 85, resets_at: 1796129733 } },
      }))
      assert.equal(run.status, 0)
      assert.equal(run.stdout, '')
      assert.equal(events.length, 1)
      assert.equal(events[0]!.tabId, 'tab-1')
      assert.deepEqual(events[0]!.payload, { rate_limits: { five_hour: { used_percentage: 85, resets_at: 1796129733 } } })

      // Retiring token stops telemetry without breaking the bridge script (exits 0).
      prepared.retireToken()
      const runAfterRetire = await runNodeAsync([bridgeJs, bridgeConfigPath], JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 99, resets_at: 1796129733 } },
      }))
      assert.equal(runAfterRetire.status, 0)
      assert.equal(events.length, 1)

      await prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('bridge chains user statusLine preserving >256 KiB raw stdin, stdout, exit code, and self-recursion guard', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'Copilot CLI Desktop')
    const cwd = join(dir, 'repo')
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    await mkdir(cwd, { recursive: true })
    await mkdir(agyHome, { recursive: true })

    // Chained command reads full stdin and prints its exact byte length to stdout.
    const echoLenJs = join(dir, 'echo-len.cjs')
    await writeFile(echoLenJs, `
      let n = 0;
      process.stdin.on('data', (c) => { n += c.length; });
      process.stdin.on('end', () => { process.stdout.write('LEN=' + n); });
    `)
    const userCmd = process.platform === 'win32'
      ? `"${process.execPath}" "${echoLenJs}"`
      : `'${process.execPath}' '${echoLenJs}'`
    await writeFile(join(agyHome, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: userCmd, enabled: true, padding: 1, stack_with_default: false },
    }))

    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
    })
    await bridge.start()
    try {
      const { prepared } = await bridge.prepareSpawn({
        tabId: 'tab-2',
        cli: 'antigravity',
        cwd,
        contextKey: 'ctx-agy',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '  --settings  Settings for this session only',
        existingArgs: [],
      })
      assert.ok(prepared)
      const settingsJson = JSON.parse(await readFile(prepared.args[1]!, 'utf8')) as { statusLine: { padding: number; stack_with_default: boolean } }
      assert.equal(settingsJson.statusLine.padding, 1)
      assert.equal(settingsJson.statusLine.stack_with_default, false)

      const bridgeJs = join(userData, 'cli-quota-bridge', 'bridge.cjs')
      const bridgeConfigPath = prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')
      const bigInput = 'x'.repeat(300 * 1024)
      const run = await runNodeAsync([bridgeJs, bridgeConfigPath], bigInput)
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout, `LEN=${300 * 1024}`)

      // Self-recursion sentinel exits 0 with no output immediately.
      const guardRun = await runNodeAsync([bridgeJs, bridgeConfigPath], bigInput, {
        ...process.env,
        [QUOTA_BRIDGE_ENV_SENTINEL]: '1',
      })
      assert.equal(guardRun.status, 0)
      assert.equal(guardRun.stdout, '')

      await prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('bridge respects Claude managed/project policy, untrusted workspace, and agy enabled:false', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'data')
    const cwd = join(dir, 'repo')
    const claudeHome = join(dir, 'claude-home')
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    const managedPath = join(dir, 'managed-settings.json')
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await mkdir(claudeHome, { recursive: true })
    await mkdir(agyHome, { recursive: true })

    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => managedPath,
    })
    await bridge.start()
    try {
      // Managed allowManagedHooksOnly blocks injection.
      await writeFile(managedPath, JSON.stringify({ allowManagedHooksOnly: true }))
      const resManaged = await bridge.prepareSpawn({
        tabId: 't1', cli: 'claude', cwd, contextKey: 'c1',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings', existingArgs: [],
      })
      assert.equal(resManaged.prepared, null)
      assert.equal(resManaged.skipReason, 'policy-blocked')

      // Project disableAllHooks blocks injection even without managed file.
      await rm(managedPath, { force: true })
      await writeFile(join(cwd, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true }))
      const resDisabled = await bridge.prepareSpawn({
        tabId: 't2', cli: 'claude', cwd, contextKey: 'c1',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings', existingArgs: [],
      })
      assert.equal(resDisabled.prepared, null)
      assert.equal(resDisabled.skipReason, 'policy-blocked')

      // Existing --settings skips cleanly.
      await rm(join(cwd, '.claude', 'settings.json'), { force: true })
      const resExisting = await bridge.prepareSpawn({
        tabId: 't3', cli: 'claude', cwd, contextKey: 'c1',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings', existingArgs: ['--settings', 'custom.json'],
      })
      assert.equal(resExisting.prepared, null)
      assert.equal(resExisting.skipReason, 'existing-settings')

      // Antigravity enabled: false must NOT chain the inert command.
      await writeFile(join(agyHome, 'settings.json'), JSON.stringify({
        statusLine: { type: 'command', command: 'echo SHOULD_NOT_RUN', enabled: false },
      }))
      const resAgy = await bridge.prepareSpawn({
        tabId: 't4', cli: 'antigravity', cwd, contextKey: 'a1',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings', existingArgs: [],
      })
      assert.ok(resAgy.prepared)
      const bridgeCfg = JSON.parse(await readFile(resAgy.prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json'), 'utf8')) as { chainedCommand: string | null }
      assert.equal(bridgeCfg.chainedCommand, null)
      await resAgy.prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('Windows Claude chained command runs bash-only syntax through Git Bash when available', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only Git Bash check')
  const gitBash = defaultFindGitBash()
  if (!gitBash) return t.skip('Git Bash not installed')
  await withTempDir(async (dir) => {
    const userData = join(dir, 'Copilot CLI Desktop')
    const cwd = join(dir, 'repo')
    const claudeHome = join(dir, 'claude-home')
    await mkdir(cwd, { recursive: true })
    await mkdir(claudeHome, { recursive: true })
    await writeFile(join(claudeHome, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'echo "$((1+1))"' },
    }))
    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const { prepared } = await bridge.prepareSpawn({
        tabId: 'tab-bash',
        cli: 'claude',
        cwd,
        contextKey: 'ctx-bash',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepared)
      const bridgeJs = join(userData, 'cli-quota-bridge', 'bridge.cjs')
      const bridgeConfigPath = prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')
      const run = await runNodeAsync([bridgeJs, bridgeConfigPath], '{}')
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout.trim(), '2')
      await prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('reviewer CLI launch args never include the quota statusLine bridge', () => {
  const args = buildOtherCliReviewerCliArgs('claude', {
    configArgs: ['--dangerously-skip-permissions'],
    addDirArgs: ['--settings', '/tmp/helper/claude-settings.json'],
    generation: '1',
    prompt: 'Review PR #1',
    help: '--settings --dangerously-skip-permissions',
  })
  assert.ok(!args.some((arg) => arg.includes('cli-quota-bridge')))
})
