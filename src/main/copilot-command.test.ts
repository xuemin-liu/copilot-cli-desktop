import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCopilotCommandArgs, discoverCopilotCapabilities, EMPTY_COPILOT_CAPABILITIES, isCopilotReadCommand, parseCopilotCapabilities } from './copilot-command.js'
import { buildSessionLaunchArgs, DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { CopilotResolution } from './types.js'

const RESOLUTION: CopilotResolution = {
  kind: 'direct',
  command: 'node.exe',
  prefixArgs: ['npm-loader.js'],
  resolvedPath: 'copilot.cmd',
  version: '1.0.60',
  error: null,
}

test('parseCopilotCapabilities detects supported integration surfaces', () => {
  assert.deepEqual(parseCopilotCapabilities(`
    --session-id ID --name NAME --available-tools TOOLS
    --model MODEL --mode MODE --effort LEVEL --remote --connect ID
    --plugin-dir DIRECTORY --acp
  `), {
    sessionIdentity: true,
    toolAllowlist: true,
    launchProfiles: true,
    remoteSessions: true,
    plugins: true,
    acp: true,
    changeDirectory: false,
    additionalMcpConfig: false,
    supportedOptions: [
      '--acp', '--available-tools', '--connect', '--effort', '--mode', '--model', '--name', '--plugin-dir',
      '--remote', '--session-id',
    ],
    probeFailed: false,
  })
  assert.deepEqual(parseCopilotCapabilities('old copilot help'), EMPTY_COPILOT_CAPABILITIES)
})

test('parseCopilotCapabilities detects --additional-mcp-config support', () => {
  assert.equal(parseCopilotCapabilities('Options:\n  --additional-mcp-config <json>\n').additionalMcpConfig, true)
  assert.equal(parseCopilotCapabilities('Options:\n  --model <model>\n').additionalMcpConfig, false)
})

test('-C <directory> in Copilot help means a resumed session can be moved to another folder', () => {
  assert.equal(parseCopilotCapabilities('Options:\n  -C <directory>\n          Change working directory before doing anything else\n').changeDirectory, true)
  // Only the option's own line counts, not a mention in another option's text.
  assert.equal(parseCopilotCapabilities('      --add-dir <directory>\n          session working directory (the --resume/--worktree/-C directory)\n').changeDirectory, false)
})

test('launch profiles are supported when Copilot help only lists the long reasoning effort option', () => {
  const capabilities = parseCopilotCapabilities('--model MODEL --mode MODE --reasoning-effort LEVEL')
  assert.equal(capabilities.launchProfiles, true)
  assert.equal(parseCopilotCapabilities('--model MODEL --mode MODE').launchProfiles, false)
})

test('parseCopilotCapabilities does not mistake --model for --mode', () => {
  assert.equal(parseCopilotCapabilities('--model MODEL --effort LEVEL').launchProfiles, false)
})

test('buildCopilotCommandArgs preserves the resolved executable prefix', () => {
  assert.deepEqual(buildCopilotCommandArgs(
    { prefixArgs: ['entry.js'] },
    ['plugin', 'install', 'source'],
  ), ['entry.js', 'plugin', 'install', 'source'])
})

test('plugin list stays on the cancellable background read path', () => {
  assert.equal(isCopilotReadCommand(['--help']), true)
  assert.equal(isCopilotReadCommand(['plugin', 'list', '--json']), true)
  assert.equal(isCopilotReadCommand(['plugins', 'list', '--json']), true)
  assert.equal(isCopilotReadCommand(['plugin', 'install', 'owner/repo']), false)
  assert.equal(isCopilotReadCommand(['plugin', 'uninstall', 'demo']), false)
  assert.equal(isCopilotReadCommand(['mcp', 'list', '--json']), false)
})

test('capability discovery uses the top-level option reference to validate a configured model', async () => {
  const capabilities = await discoverCopilotCapabilities(RESOLUTION, async (resolution, args) => {
    assert.equal(resolution, RESOLUTION)
    assert.deepEqual(args, ['--help'])
    return {
      stdout: 'Options:\n  --model <model>  Set the AI model\n  --mode <mode>\n  --effort <level>',
      stderr: '',
    }
  })
  const launchArgs = buildSessionLaunchArgs({ ...DEFAULT_SESSION_LAUNCH_CONFIG, model: 'gpt-5.3-codex' }, true)
  assert.deepEqual(launchArgs, ['--model', 'gpt-5.3-codex'])
  assert.deepEqual(launchArgs.filter((arg) => arg.startsWith('--') && !capabilities.supportedOptions.includes(arg)), [])
  assert.equal(capabilities.launchProfiles, true)
})

test('capability discovery allows a cold Windows npm CLI load beyond five seconds', async () => {
  const capabilities = await discoverCopilotCapabilities(RESOLUTION, async (_resolution, args, options) => {
    assert.deepEqual(args, ['--help'])
    assert.equal(options?.timeout, 30_000)
    if ((options?.timeout ?? 0) < 12_000) throw new Error('startup timed out')
    return { stdout: '', stderr: '--model <model>' }
  }, async () => { assert.fail('a successful cold load must not retry') })
  assert.deepEqual(capabilities.supportedOptions, ['--model'])
})

test('capability discovery retries a transient probe failure once', async () => {
  let attempts = 0
  const delays: number[] = []
  const timeouts: number[] = []
  const capabilities = await discoverCopilotCapabilities(RESOLUTION, async (_resolution, args, options) => {
    assert.deepEqual(args, ['--help'])
    timeouts.push(options!.timeout!)
    attempts += 1
    if (attempts === 1) throw new Error('CLI update in progress')
    return { stdout: '--model <model>', stderr: '' }
  }, async (milliseconds) => { delays.push(milliseconds) })
  assert.equal(attempts, 2)
  assert.deepEqual(delays, [1_000])
  assert.deepEqual(timeouts, [30_000, 5_000])
  assert.deepEqual(capabilities.supportedOptions, ['--model'])
  assert.equal(capabilities.probeFailed, false)
})

test('capability discovery stays conservative after both probes fail', async () => {
  let attempts = 0
  const delays: number[] = []
  const timeouts: number[] = []
  const capabilities = await discoverCopilotCapabilities(RESOLUTION, async (_resolution, _args, options) => {
    timeouts.push(options!.timeout!)
    attempts += 1
    throw new Error('CLI unavailable')
  }, async (milliseconds) => { delays.push(milliseconds) })
  assert.equal(attempts, 2)
  assert.deepEqual(delays, [1_000])
  assert.deepEqual(timeouts, [30_000, 5_000])
  assert.equal(timeouts.reduce((sum, value) => sum + value, 0) + delays[0]!, 36_000)
  assert.deepEqual(capabilities, { ...EMPTY_COPILOT_CAPABILITIES, probeFailed: true })
})
