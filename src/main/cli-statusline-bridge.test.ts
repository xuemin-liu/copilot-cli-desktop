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
  defaultManagedClaudeSettingsPath,
  registrySettingsValue,
  withStatusLineArgs,
  type StatusLineTelemetryEvent,
} from './cli-statusline-bridge.js'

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
      assert.equal('agentViewOnStart' in settingsJson, false, 'pre-1.6 builds reject unknown settings')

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

test('the bridge finds Claude Code policy in the file, its drop-in folder and the registry', async () => {
  const windows = defaultManagedClaudeSettingsPath('win32', { ProgramW6432: 'D:\\Programs', ProgramData: 'C:\\ProgramData' })
  assert.match(windows, /^D:.Programs.ClaudeCode.managed-settings\.json$/)
  assert.equal(registrySettingsValue('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode\r\n    Settings    REG_SZ    {"a": "b c"}\r\n\r\n'), '{"a": "b c"}')
  assert.equal(registrySettingsValue('    Settings    REG_DWORD    0x1\r\n'), null)
  assert.equal(registrySettingsValue(''), null)
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'repo'), policy = join(dir, 'policy'), parts = join(policy, 'managed-settings.d')
    await mkdir(cwd, { recursive: true })
    await mkdir(parts, { recursive: true })
    const ask = async (registry: string[] = []) => {
      const bridge = new CliStatuslineBridge(join(dir, 'data'), () => {}, {
        findNode: async () => process.execPath, claudeTrusted: async () => true,
        managedClaudeSettingsPath: () => join(policy, 'managed-settings.json'), registryClaudePolicies: async () => registry,
      })
      try {
        const { prepared, skipReason } = await bridge.prepareSpawn({
          tabId: 't', cli: 'claude', cwd, contextKey: 'c', env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, helpText: '--settings', existingArgs: [],
        })
        await prepared?.cleanupFiles()
        return skipReason
      } finally { await bridge.stop() }
    }
    assert.equal(await ask(), null)
    assert.equal(await ask(['{"allowManagedHooksOnly":true}']), 'policy-blocked')
    for (const type of ['REG_SZ', 'REG_EXPAND_SZ']) {
      const policy = '{\r\n  "allowManagedHooksOnly": true\r\n}'
      const value = registrySettingsValue('    Settings    ' + type + '    ' + policy + '\r\n\r\n')
      assert.equal(value, policy)
      assert.equal(await ask([value]), 'policy-blocked')
    }
    assert.equal(await ask(['not json', '{"model":"opus"}']), null, 'a policy about something else')
    await writeFile(join(parts, '10-hooks.json'), '{"disableAllHooks":true}')
    assert.equal(await ask(), 'policy-blocked')
  })
})

test('the bridge keeps ultracode in its own settings file, so Claude Code gets one --settings', async () => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'repo')
    await mkdir(cwd, { recursive: true })
    const bridge = new CliStatuslineBridge(join(dir, 'data'), () => {}, {
      findNode: async () => process.execPath, claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'), registryClaudePolicies: async () => [],
    })
    try {
      const ask = (existingArgs: string[]) => bridge.prepareSpawn({
        tabId: 't', cli: 'claude', cwd, contextKey: 'c', env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, helpText: '--settings', existingArgs,
      })
      const args = ['--effort', 'high', '--settings', '{"ultracode":true}', '--model', 'opus']
      const { prepared } = await ask(args)
      assert.ok(prepared)
      const launch = withStatusLineArgs(args, prepared)
      assert.deepEqual(launch, ['--effort', 'high', '--model', 'opus', '--settings', prepared.args[1]])
      const written = JSON.parse(await readFile(prepared.args[1]!, 'utf8'))
      assert.equal(written.ultracode, true)
      assert.equal(written.statusLine.type, 'command')
      const plain = (await ask(['--effort', 'high'])).prepared
      assert.equal('ultracode' in JSON.parse(await readFile(plain!.args[1]!, 'utf8')), false)
      assert.equal((await ask([...args, '--settings', 'mine.json'])).skipReason, 'existing-settings')
    } finally { await bridge.stop() }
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

    let trusted = false
    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
      claudeTrusted: async () => trusted,
      managedClaudeSettingsPath: () => managedPath,
    })
    await bridge.start()
    try {
      // A folder the person has not trusted in Claude gets nothing injected.
      const resUntrusted = await bridge.prepareSpawn({
        tabId: 't0', cli: 'claude', cwd, contextKey: 'c1',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings', existingArgs: [],
      })
      assert.equal(resUntrusted.prepared, null)
      assert.equal(resUntrusted.skipReason, 'untrusted-workspace')
      trusted = true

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

      // Repo-local .gemini/settings.json defining statusLine must skip injection (never bypass agy workspace trust).
      await mkdir(join(cwd, '.gemini'), { recursive: true })
      await writeFile(join(cwd, '.gemini', 'settings.json'), JSON.stringify({
        statusLine: { type: 'command', command: 'echo UNTRUSTED_REPO_CMD' },
      }))
      const resAgyRepo = await bridge.prepareSpawn({
        tabId: 't5', cli: 'antigravity', cwd, contextKey: 'a1',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings', existingArgs: [],
      })
      assert.equal(resAgyRepo.prepared, null)
      assert.equal(resAgyRepo.skipReason, 'policy-blocked')
    } finally {
      await bridge.stop()
    }
  })
})

test('fast chained user statusLine command delivers both stdout and loopback telemetry', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'Copilot CLI Desktop')
    const cwd = join(dir, 'repo')
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    await mkdir(cwd, { recursive: true })
    await mkdir(agyHome, { recursive: true })
    // Exits immediately without reading stdin, which previously raced child.on('exit') against sendTelemetry.
    await writeFile(join(agyHome, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'echo FAST_CHAINED_OK' },
    }))
    const events: StatusLineTelemetryEvent[] = []
    const bridge = new CliStatuslineBridge(userData, (event) => events.push(event), {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const { prepared } = await bridge.prepareSpawn({
        tabId: 'tab-fast',
        cli: 'antigravity',
        cwd,
        contextKey: 'ctx-fast',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepared)
      const bridgeJs = join(userData, 'cli-quota-bridge', 'bridge.cjs')
      const bridgeConfigPath = prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')
      const payload = JSON.stringify({
        quota: {
          gemini_pro: { used_percent: 42, remaining_percent: 58, reset_in_seconds: 3600 },
        },
      })
      const run = await runNodeAsync([bridgeJs, bridgeConfigPath], payload)
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /FAST_CHAINED_OK/)
      assert.equal(events.length, 1, 'loopback telemetry must settle before bridge exits after fast child')
      assert.equal(events[0]?.cli, 'antigravity')
      await prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('concurrent start() and prepareSpawn() share listener startup without racing', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'data')
    const cwd = join(dir, 'repo')
    await mkdir(cwd, { recursive: true })
    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    try {
      const [_, res1, res2] = await Promise.all([
        bridge.start(),
        bridge.prepareSpawn({
          tabId: 'tab-c1', cli: 'claude', cwd, contextKey: 'ctx-c',
          helpText: '--settings', existingArgs: [],
        }),
        bridge.prepareSpawn({
          tabId: 'tab-c2', cli: 'claude', cwd, contextKey: 'ctx-c',
          helpText: '--settings', existingArgs: [],
        }),
      ])
      assert.ok(res1.prepared, `expected prepared for tab-c1, got skipReason=${res1.skipReason}`)
      assert.ok(res2.prepared, `expected prepared for tab-c2, got skipReason=${res2.skipReason}`)
      await res1.prepared.cleanupFiles()
      await res2.prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('prepareSpawn forwards worktree and main repo trustFolders to claudeTrusted', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'data')
    const mainRepo = join(dir, 'main-repo')
    const worktree = join(dir, 'worktree-1')
    await mkdir(mainRepo, { recursive: true })
    await mkdir(worktree, { recursive: true })
    let seenFolders: readonly string[] = []
    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: async () => process.execPath,
      claudeTrusted: async (folders) => {
        seenFolders = folders
        return folders.includes(mainRepo)
      },
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const res = await bridge.prepareSpawn({
        tabId: 'tab-wt',
        cli: 'claude',
        cwd: worktree,
        trustFolders: [worktree, mainRepo],
        contextKey: 'ctx-wt',
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(res.prepared)
      assert.deepEqual(seenFolders, [worktree, mainRepo])
      await res.prepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})

test('Windows Antigravity wrapper handles non-ASCII and literal percent userDataDir via UTF-16 env vars', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only cmd.exe wrapper check')
  await withTempDir(async (dir) => {
    const userData = join(dir, 'dir-测试é & profile-%QUOTA_REVIEW_SUFFIX%', 'Copilot CLI Desktop')
    const cwd = join(dir, 'repo')
    const agyHome = join(dir, 'gemini', 'antigravity-cli')
    await mkdir(cwd, { recursive: true })
    await mkdir(agyHome, { recursive: true })
    const events: StatusLineTelemetryEvent[] = []
    const bridge = new CliStatuslineBridge(userData, (event) => events.push(event), {
      findNode: async () => process.execPath,
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const { prepared } = await bridge.prepareSpawn({
        tabId: 'tab-win-utf8',
        cli: 'antigravity',
        cwd,
        contextKey: 'ctx-win-utf8',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepared)
      const settingsJson = JSON.parse(await readFile(prepared.args[1]!, 'utf8')) as { statusLine: { command: string } }
      assert.equal(settingsJson.statusLine.command, '%COPILOT_DESKTOP_QUOTA_RUN%')
      assert.ok(prepared.envAdditions.COPILOT_DESKTOP_QUOTA_NODE)
      assert.ok(prepared.envAdditions.COPILOT_DESKTOP_QUOTA_SCRIPT)
      assert.ok(prepared.envAdditions.COPILOT_DESKTOP_QUOTA_CONFIG)
      assert.ok(prepared.envAdditions.COPILOT_DESKTOP_QUOTA_RUN)

      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.env.COMSPEC || 'cmd.exe', ['/c', settingsJson.statusLine.command], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, QUOTA_REVIEW_SUFFIX: 'SHOULD_NOT_EXPAND', ...prepared.envAdditions },
          windowsHide: true,
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (d: string) => { stdout += d })
        child.stderr.on('data', (d: string) => { stderr += d })
        child.on('error', reject)
        child.on('close', (status) => resolve({ status, stdout, stderr }))
        child.stdin.on('error', () => {})
        child.stdin.end(JSON.stringify({
          quota: { gemini_pro: { used_percent: 33, remaining_percent: 67, reset_in_seconds: 1800 } },
        }))
      })
      assert.equal(run.status, 0, run.stderr)
      assert.equal(events.length, 1, 'non-ASCII + literal percent userDataDir wrapper must deliver telemetry')
      assert.equal(events[0]?.cli, 'antigravity')
      await prepared.cleanupFiles()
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

test('prepareSpawn discards settings and cleans up files when disabled mid-setup', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'data')
    const cwd = join(dir, 'repo')
    await mkdir(cwd, { recursive: true })
    let releaseFindNode!: (value: string | null) => void
    const bridge = new CliStatuslineBridge(userData, () => {}, {
      findNode: () => new Promise<string | null>((resolve) => { releaseFindNode = resolve }),
      claudeTrusted: async () => true,
      managedClaudeSettingsPath: () => join(dir, 'no-managed.json'),
    })
    await bridge.start()
    try {
      const prepPromise = bridge.prepareSpawn({
        tabId: 'tab-race',
        cli: 'claude',
        cwd,
        contextKey: 'ctx-race',
        helpText: '--settings',
        existingArgs: [],
      })
      await new Promise((r) => setTimeout(r, 20))
      bridge.setEnabled(false)
      releaseFindNode(process.execPath)
      const res = await prepPromise
      assert.equal(res.prepared, null)
      assert.equal(res.skipReason, 'disabled')
      assert.equal(bridge.hasActiveUnretiredSpawnForTab('tab-race'), false)
    } finally {
      await bridge.stop()
    }
  })
})

test('bridge distinguishes startup payloads from post-API payloads without rate_limits while stripping all PII', async () => {
  await withTempDir(async (dir) => {
    const userData = join(dir, 'data')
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
      const { prepared } = await bridge.prepareSpawn({
        tabId: 'tab-startup',
        cli: 'claude',
        cwd,
        contextKey: 'ctx-startup',
        env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
        helpText: '--settings',
        existingArgs: [],
      })
      assert.ok(prepared)
      const bridgeJs = join(userData, 'cli-quota-bridge', 'bridge.cjs')
      const bridgeConfigPath = prepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')

      // Startup callback before any API call: posts {} (no apiResponded flag, no prompt/cwd leak).
      const startupRun = await runNodeAsync([bridgeJs, bridgeConfigPath], JSON.stringify({
        cwd: '/secret/path',
        model: { id: 'claude-opus-4-6' },
        cost: { total_api_duration_ms: 0 },
      }))
      assert.equal(startupRun.status, 0, startupRun.stderr)
      assert.equal(events.length, 1)
      assert.deepEqual(events[0]?.payload, {})

      // Post-API callback without rate_limits (e.g. API-key auth): posts { apiResponded: true } only.
      const apiRun = await runNodeAsync([bridgeJs, bridgeConfigPath], JSON.stringify({
        cwd: '/secret/path',
        transcript_path: '/secret/transcript.jsonl',
        cost: { total_api_duration_ms: 420 },
      }))
      assert.equal(apiRun.status, 0, apiRun.stderr)
      assert.equal(events.length, 2)
      assert.deepEqual(events[1]?.payload, { apiResponded: true })

      await prepared.cleanupFiles()

      // Antigravity: working callback with token counts and no quota must NOT emit apiResponded;
      // idle callback with token counts and no quota DOES emit { apiResponded: true }.
      const agyHome = join(dir, 'gemini', 'antigravity-cli')
      await mkdir(agyHome, { recursive: true })
      const { prepared: agyPrepared } = await bridge.prepareSpawn({
        tabId: 'tab-agy-state',
        cli: 'antigravity',
        cwd,
        contextKey: 'ctx-agy-state',
        env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: join(dir, 'gemini') },
        helpText: '--settings\n\nAvailable subcommands:\n  agentview  Open Agent View\n',
        existingArgs: [],
      })
      assert.ok(agyPrepared)
      const agyConfigPath = agyPrepared.args[1]!.replace(/-settings\.json$/, '-bridge.json')

      const workingRun = await runNodeAsync([bridgeJs, agyConfigPath], JSON.stringify({
        agent_state: 'working',
        context_window: { current_usage: { input_tokens: 512 } },
      }))
      assert.equal(workingRun.status, 0, workingRun.stderr)
      assert.equal(events.length, 3)
      assert.deepEqual(events[2]?.payload, {})

      const idleRun = await runNodeAsync([bridgeJs, agyConfigPath], JSON.stringify({
        agent_state: 'idle',
        context_window: { current_usage: { input_tokens: 512 } },
      }))
      assert.equal(idleRun.status, 0, idleRun.stderr)
      assert.equal(events.length, 4)
      assert.deepEqual(events[3]?.payload, { apiResponded: true })

      const costOnlyRun = await runNodeAsync([bridgeJs, agyConfigPath], JSON.stringify({
        agent_state: 'idle',
        cost: { total_usd: 0.12 },
      }))
      assert.equal(costOnlyRun.status, 0, costOnlyRun.stderr)
      assert.equal(events.length, 5)
      assert.deepEqual(events[4]?.payload, { apiResponded: true })

      const quotaMetaRun = await runNodeAsync([bridgeJs, agyConfigPath], JSON.stringify({
        agent_state: 'idle',
        plan_tier: 'Pro',
        model: { id: 'gemini-4-neon-high', quota_bucket: 'gemini-weekly' },
        quota: { 'gemini-weekly': { remaining_fraction: 0.42, reset_in_seconds: 3600 } },
      }))
      assert.equal(quotaMetaRun.status, 0, quotaMetaRun.stderr)
      assert.equal(events.length, 6)
      assert.deepEqual(events[5]?.payload, {
        plan_tier: 'Pro',
        model: { quota_bucket: 'gemini-weekly' },
        quota: { 'gemini-weekly': { remaining_fraction: 0.42, reset_in_seconds: 3600 } },
      })

      const agySettings = JSON.parse(await readFile(agyPrepared.args[1]!, 'utf8')) as { agentViewOnStart?: unknown }
      assert.equal(agySettings.agentViewOnStart, false)

      await agyPrepared.cleanupFiles()
    } finally {
      await bridge.stop()
    }
  })
})
