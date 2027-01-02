import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  AntigravitySessionDiscovery,
  CodexSessionDiscovery,
  agentCliHelp,
  antigravityConversationInFolder,
  antigravityDataRoot,
  antigravitySessionStored,
  buildAgentCliArgs,
  claudeProjectTrusted,
  claudeSessionCwd,
  claudeSessionSelection,
  claudeSessionStored,
  codexAcceptsMcpOverride,
  codexSessionCwd,
  resolveAgentCli,
  storedOtherCliConfig,
} from './agent-cli.js'
import { OTHER_CLI_CACHE_MS } from './agent-cli-cache.js'
import { newSessionOptions } from './session-name.js'
import { createTab, EMPTY_TABS_STATE } from './session-tab-machine.js'

const ID = '01a1c5e3-4f84-70f1-88f0-9544f1e7e546'
const OTHER_ID = '11111111-2222-4333-8444-555555555555'

test('buildAgentCliArgs names a new Claude Code session and resumes a stored one', () => {
  assert.deepEqual(buildAgentCliArgs('claude', { id: ID, stored: false }), ['--session-id', ID])
  assert.deepEqual(buildAgentCliArgs('claude', { id: ID, stored: true }), ['--resume', ID])
  assert.deepEqual(buildAgentCliArgs('claude', { id: null, stored: false }), [])
})

test('buildAgentCliArgs uses inline Codex when available and resumes only a stored session', () => {
  assert.deepEqual(buildAgentCliArgs('codex', { id: null, stored: false }), [])
  assert.deepEqual(buildAgentCliArgs('codex', { id: ID, stored: false }), [])
  assert.deepEqual(buildAgentCliArgs('codex', { id: ID, stored: true }), ['resume', ID])
  assert.deepEqual(buildAgentCliArgs('codex', { id: null, stored: false, inlineCodex: true }), ['--no-alt-screen'])
  assert.deepEqual(buildAgentCliArgs('codex', { id: ID, stored: false, inlineCodex: true }), ['--no-alt-screen'])
  assert.deepEqual(buildAgentCliArgs('codex', { id: ID, stored: true, inlineCodex: true }), ['--no-alt-screen', 'resume', ID])
})

test('buildAgentCliArgs starts Antigravity bare and resumes only a stored conversation', () => {
  assert.deepEqual(buildAgentCliArgs('antigravity', { id: null, stored: false }), [])
  assert.deepEqual(buildAgentCliArgs('antigravity', { id: ID, stored: false }), [])
  assert.deepEqual(buildAgentCliArgs('antigravity', { id: ID, stored: true }), ['--conversation', ID])
})

test('buildAgentCliArgs forks a Claude Code side chat at launch into its own new id, and nothing else forks', () => {
  assert.deepEqual(buildAgentCliArgs('claude', { id: OTHER_ID, stored: false, forkFrom: ID }), ['--resume', ID, '--fork-session', '--session-id', OTHER_ID])
  assert.throws(() => buildAgentCliArgs('claude', { id: OTHER_ID, stored: true, forkFrom: ID }), /Invalid session fork/)
  assert.throws(() => buildAgentCliArgs('claude', { id: null, stored: false, forkFrom: ID }), /Invalid session fork/)
  assert.throws(() => buildAgentCliArgs('claude', { id: OTHER_ID, stored: false, forkFrom: '--continue' }), /Invalid session fork/)
  assert.throws(() => buildAgentCliArgs('codex', { id: OTHER_ID, stored: false, forkFrom: ID }), /Invalid session fork/)
  assert.throws(() => buildAgentCliArgs('antigravity', { id: OTHER_ID, stored: false, forkFrom: ID }), /Invalid session fork/)
})

test('buildAgentCliArgs refuses an id that is not a UUID, so nothing else can become an argument', () => {
  assert.throws(() => buildAgentCliArgs('claude', { id: '--dangerously-skip-permissions', stored: true }), /Invalid session id/)
  assert.throws(() => buildAgentCliArgs('codex', { id: 'exec', stored: true }), /Invalid session id/)
  assert.throws(() => buildAgentCliArgs('antigravity', { id: '--dangerously-skip-permissions', stored: true }), /Invalid session id/)
})

test('resolveAgentCli runs the executable an npm shim declares, never the shim', async () => {
  const shim = 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd'
  const exe = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'
  const files: Record<string, string> = {
    [shim]: '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\package.json': JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'bin/claude.exe' } }),
  }
  const calls: string[] = []
  const found = await resolveAgentCli('claude', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
    pathExists: (path) => path === exe || path in files,
    readTextFile: async (path) => { if (path in files) return files[path]!; throw new Error('missing') },
    execFile: async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`)
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: `C:\\Users\\me\\AppData\\Roaming\\npm\\claude\r\n${shim}\r\n`, stderr: '' }
      if (file === exe) return { stdout: '2.1.206 (Claude Code)\n', stderr: '' }
      throw new Error(`unexpected ${file}`)
    },
  })
  assert.equal(found.error, null)
  assert.equal(found.command, exe)
  assert.deepEqual(found.prefixArgs, [])
  assert.equal(found.version, '2.1.206')
  assert.ok(!calls.some((call) => call.startsWith(shim)))
})

test('resolveAgentCli runs a script shim with node and its script', async () => {
  const shim = 'C:\\npm\\codex.cmd'
  const script = 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'
  const node = 'C:\\npm\\node.exe'
  const files: Record<string, string> = {
    [shim]: '"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    'C:\\npm\\node_modules\\@openai\\codex\\package.json': JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }),
  }
  const found = await resolveAgentCli('codex', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', Path: 'C:\\Windows' },
    pathExists: (path) => path === script || path === node || path in files,
    readTextFile: async (path) => { if (path in files) return files[path]!; throw new Error('missing') },
    execFile: async (file, args) => {
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: `${shim}\r\n`, stderr: '' }
      if (file === node && args[0] === script) return { stdout: 'codex-cli 0.167.0\n', stderr: '' }
      throw new Error(`unexpected ${file}`)
    },
  })
  assert.equal(found.command, node)
  assert.deepEqual(found.prefixArgs, [script])
  assert.equal(found.version, '0.167.0')
  assert.deepEqual(found.pathAdditions, ['C:\\npm'])
})

test('resolveAgentCli refuses a shim that points outside its package, and says how to install', async () => {
  const shim = 'C:\\npm\\codex.cmd'
  const found = await resolveAgentCli('codex', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    pathExists: () => true,
    readTextFile: async () => '"%dp0%\\evil\\run.exe" %*',
    execFile: async (file) => {
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: `${shim}\r\n`, stderr: '' }
      throw new Error('must not run')
    },
  })
  assert.equal(found.version, null)
  assert.match(found.error ?? '', /Codex CLI was not found/)
  assert.match(found.error ?? '', /npm install -g @openai\/codex/)
})

test('resolveAgentCli falls back to the Windows Codex Store app when codex is not on PATH or npm', async () => {
  const installLocation = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0'
  const appExe = `${installLocation}\\app\\resources\\codex.exe`
  const calls: Array<{ file: string; args: string[]; cwd: string | undefined }> = []
  const found = await resolveAgentCli('codex', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
    pathExists: (path) => path === appExe,
    execFile: async (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd })
      if (file.toLowerCase().endsWith('where.exe')) throw new Error('INFO: Could not find files')
      if (file.toLowerCase().endsWith('powershell.exe')) {
        assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
        assert.equal(options.cwd, 'C:\\Windows\\System32')
        return { stdout: `relative\\ignored\r\n${installLocation}\r\n`, stderr: '' }
      }
      assert.equal(file, appExe)
      assert.deepEqual(args, ['--version'])
      return { stdout: 'codex-cli 0.171.0-alpha.13.2\n', stderr: '' }
    },
  })
  assert.equal(found.error, null)
  assert.equal(found.command, appExe)
  assert.equal(found.resolvedPath, appExe)
  assert.deepEqual(found.prefixArgs, [])
  assert.equal(found.version, '0.171.0-alpha.13.2')
  assert.equal(calls.length, 3)
})

test('resolveAgentCli prefers codex on Windows PATH and falls back to the Store app only if PATH fails', async () => {
  const pathExe = 'C:\\Tools\\codex.exe'
  const installLocation = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1'
  const appExe = `${installLocation}\\app\\resources\\codex.exe`

  // When PATH succeeds, PowerShell is never invoked.
  const fromPath = await resolveAgentCli('codex', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    pathExists: (path) => path === appExe,
    execFile: async (file, args) => {
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: `${pathExe}\r\n`, stderr: '' }
      if (file.toLowerCase().endsWith('powershell.exe')) assert.fail('must not query Windows Store when PATH succeeds')
      assert.equal(file, pathExe)
      assert.deepEqual(args, ['--version'])
      return { stdout: 'codex-cli 0.170.0\n', stderr: '' }
    },
  })
  assert.equal(fromPath.command, pathExe)
  assert.equal(fromPath.version, '0.170.0')

  // When PATH fails its version probe, fall back to the Store app.
  const fromApp = await resolveAgentCli('codex', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    pathExists: (path) => path === appExe,
    execFile: async (file) => {
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: `${pathExe}\r\n`, stderr: '' }
      if (file === pathExe) throw new Error('broken executable')
      if (file.toLowerCase().endsWith('powershell.exe')) return { stdout: `${installLocation}\r\n`, stderr: '' }
      if (file === appExe) return { stdout: 'codex-cli 0.171.0-alpha.13.2\n', stderr: '' }
      throw new Error(`unexpected ${file}`)
    },
  })
  assert.equal(fromApp.error, null)
  assert.equal(fromApp.command, appExe)
  assert.equal(fromApp.version, '0.171.0-alpha.13.2')
})

test('resolveAgentCli memoizes Windows Codex Store lookups across routine misses until expiry or fresh launch', async () => {
  const installLocation = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2'
  const appExe = `${installLocation}\\app\\resources\\codex.exe`
  let clock = 1_000
  let storeInstalled = false
  let powershellCalls = 0
  let releaseFirstLookup!: () => void
  const firstLookupGate = new Promise<void>((resolve) => { releaseFirstLookup = resolve })
  const execFile = async (file: string) => {
    if (file.toLowerCase().endsWith('where.exe')) throw new Error('INFO: Could not find files')
    if (file.toLowerCase().endsWith('powershell.exe')) {
      powershellCalls += 1
      if (powershellCalls === 1) await firstLookupGate
      return { stdout: storeInstalled ? `${installLocation}\r\n` : '', stderr: '' }
    }
    if (file === appExe) return { stdout: 'codex-cli 0.172.0\n', stderr: '' }
    throw new Error(`unexpected ${file}`)
  }
  const deps = () => ({
    platform: 'win32' as const,
    env: { SystemRoot: 'C:\\Windows' },
    pathExists: (path: string) => storeInstalled && path === appExe,
    execFile,
    now: () => clock,
  })

  // Concurrent routine misses share the same in-flight PowerShell lookup.
  const firstPending = resolveAgentCli('codex', deps())
  const secondPending = resolveAgentCli('codex', deps())
  releaseFirstLookup()
  const [first, second] = await Promise.all([firstPending, secondPending])
  assert.equal(first.version, null)
  assert.equal(second.version, null)
  assert.equal(powershellCalls, 1)

  // Another routine miss within OTHER_CLI_CACHE_MS reuses the memoized empty result without running PowerShell.
  clock += OTHER_CLI_CACHE_MS - 1
  assert.equal((await resolveAgentCli('codex', deps())).version, null)
  assert.equal(powershellCalls, 1)

  // A fresh launch bypasses the memo, finds the newly installed Store app, and refreshes the memo for routine checks.
  storeInstalled = true
  const freshFound = await resolveAgentCli('codex', { ...deps(), fresh: true })
  assert.equal(freshFound.error, null)
  assert.equal(freshFound.command, appExe)
  assert.equal(freshFound.version, '0.172.0')
  assert.equal(powershellCalls, 2)

  // A routine check immediately after reuses the refreshed Store location without running PowerShell again.
  const routineFound = await resolveAgentCli('codex', deps())
  assert.equal(routineFound.command, appExe)
  assert.equal(powershellCalls, 2)

  // Once OTHER_CLI_CACHE_MS passes, a routine check queries PowerShell again.
  clock += OTHER_CLI_CACHE_MS
  const afterExpiry = await resolveAgentCli('codex', deps())
  assert.equal(afterExpiry.command, appExe)
  assert.equal(powershellCalls, 3)
})

test('resolveAgentCli finds the program on PATH outside Windows', async () => {
  const found = await resolveAgentCli('claude', {
    platform: 'linux',
    env: { PATH: '/usr/local/bin' },
    findExecutable: async (name) => name === 'claude' ? '/usr/local/bin/claude' : null,
    execFile: async (file) => {
      assert.equal(file, '/usr/local/bin/claude')
      return { stdout: '2.1.206 (Claude Code)\n', stderr: '' }
    },
  })
  assert.equal(found.command, '/usr/local/bin/claude')
  assert.equal(found.version, '2.1.206')
})

test('resolveAgentCli prefers agy.exe on Windows PATH and falls back to Google’s install location', async () => {
  const pathExe = 'C:\\Tools\\Antigravity\\agy.exe'
  const localAppData = 'C:\\Users\\me\\AppData\\Local'
  const installedExe = `${localAppData}\\agy\\bin\\agy.exe`
  for (const expected of [pathExe, installedExe]) {
    const found = await resolveAgentCli('antigravity', {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      pathExists: (path) => path === installedExe,
      readTextFile: async () => assert.fail('Antigravity uses a native binary'),
      execFile: async (file, args) => {
        if (file.toLowerCase().endsWith('where.exe')) {
          assert.deepEqual(args, ['agy'])
          const paths = ['C:\\Tools\\agy.cmd', ...(expected === pathExe ? [pathExe] : [])]
          return { stdout: paths.join('\r\n'), stderr: '' }
        }
        assert.equal(file, expected)
        assert.deepEqual(args, ['--version'])
        return { stdout: 'agy version 1.5.0\n', stderr: '' }
      },
    })
    assert.equal(found.command, expected)
    assert.equal(found.version, '1.5.0')
    assert.deepEqual(found.prefixArgs, [])
  }
})

test('resolveAgentCli checks the Antigravity installer bin folder on POSIX', async () => {
  const home = join(tmpdir(), 'agy-home')
  const bin = join(home, '.local', 'bin')
  const executable = join(bin, 'agy')
  const found = await resolveAgentCli('antigravity', {
    platform: 'linux',
    env: { HOME: home, PATH: '/usr/local/bin' },
    findExecutable: async (name, env) => {
      assert.equal(name, 'agy')
      assert.deepEqual(env.PATH?.split(delimiter), ['/usr/local/bin', bin])
      return executable
    },
    execFile: async (file, args) => {
      assert.equal(file, executable)
      assert.deepEqual(args, ['--version'])
      return { stdout: 'agy version 1.5.0\n', stderr: '' }
    },
  })
  assert.equal(found.command, executable)
  assert.equal(found.version, '1.5.0')
})

test('a missing Antigravity CLI points to the official download', async () => {
  const found = await resolveAgentCli('antigravity', { platform: 'linux', findExecutable: async () => null })
  assert.equal(found.version, null)
  assert.equal(found.probeFailed, undefined)
  assert.match(found.error ?? '', /Antigravity CLI was not found.*https:\/\/antigravity\.google\/docs\/getting-started\?tab=cli/)
})

test('a failed version probe for a located Antigravity CLI is distinguishable from a missing executable', async () => {
  const executable = 'C:\\Tools\\Antigravity\\agy.exe'
  const found = await resolveAgentCli('antigravity', {
    platform: 'win32',
    env: {},
    execFile: async (file, args) => {
      if (file.toLowerCase().endsWith('where.exe')) return { stdout: executable, stderr: '' }
      assert.equal(file, executable)
      assert.deepEqual(args, ['--version'])
      throw new Error('Version probe timed out')
    },
  })
  assert.equal(found.version, null)
  assert.equal(found.probeFailed, true)
  assert.match(found.error ?? '', /Version probe timed out/)
})

test('Antigravity on Windows distinguishes a timed-out PATH lookup from no match and can still use the installer path', async () => {
  const localAppData = 'C:\\Users\\me\\AppData\\Local'
  const installedExe = `${localAppData}\\agy\\bin\\agy.exe`
  const noMatch = Object.assign(new Error('Could not find files for the given pattern'), { code: 1 })
  const timedOut = Object.assign(new Error('where.exe timed out'), { code: null, killed: true, signal: 'SIGTERM' })
  for (const error of [noMatch, timedOut]) {
    const found = await resolveAgentCli('antigravity', {
      platform: 'win32',
      env: { LOCALAPPDATA: localAppData },
      pathExists: () => false,
      execFile: async () => { throw error },
    })
    assert.equal(found.version, null)
    assert.equal(found.probeFailed, error === timedOut ? true : undefined)
  }

  const fallback = await resolveAgentCli('antigravity', {
    platform: 'win32',
    env: { LOCALAPPDATA: localAppData },
    pathExists: (path) => path === installedExe,
    execFile: async (file) => {
      if (file.toLowerCase().endsWith('where.exe')) throw timedOut
      assert.equal(file, installedExe)
      return { stdout: 'agy version 1.5.20', stderr: '' }
    },
  })
  assert.equal(fallback.version, '1.5.20')
  assert.equal(fallback.probeFailed, undefined)
})

test('claudeSessionStored finds a session only once Claude Code has written it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-claude-'))
  try {
    const env = { CLAUDE_CONFIG_DIR: root }
    assert.equal(await claudeSessionStored(ID, env), false)
    await mkdir(join(root, 'projects', 'D--work-project'), { recursive: true })
    assert.equal(await claudeSessionStored(ID, env), false)
    await writeFile(join(root, 'projects', 'D--work-project', `${ID}.jsonl`), '{}\n')
    assert.equal(await claudeSessionStored(ID, env), true)
    assert.equal(await claudeSessionStored('../../etc/passwd', env), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('claudeSessionCwd reads the folder from the first record that has one, in whichever project the session is filed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-claude-'))
  try {
    const env = { CLAUDE_CONFIG_DIR: root }
    assert.equal(await claudeSessionCwd(ID, env), undefined)
    await mkdir(join(root, 'projects', 'D--work-project'), { recursive: true })
    await mkdir(join(root, 'projects', 'D--other'), { recursive: true })
    await writeFile(join(root, 'projects', 'D--work-project', `${ID}.jsonl`), [
      JSON.stringify({ type: 'summary', summary: 'no folder here' }),
      'not json',
      JSON.stringify({ type: 'user', cwd: 'D:\\work\\project', sessionId: ID }),
      JSON.stringify({ type: 'user', cwd: 'D:\\elsewhere' }),
    ].join('\n'))
    assert.equal(await claudeSessionCwd(ID, env), 'D:\\work\\project')
    // Stored, but nothing says where it ran: not the same as not stored.
    await writeFile(join(root, 'projects', 'D--other', `${OTHER_ID}.jsonl`), `${JSON.stringify({ type: 'summary' })}\n`)
    assert.equal(await claudeSessionCwd(OTHER_ID, env), null)
    assert.equal(await claudeSessionCwd('../../etc/passwd', env), undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('claudeSessionCwd counts only a missing session as not stored, never one it cannot read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-claude-'))
  try {
    const env = { CLAUDE_CONFIG_DIR: root }
    await mkdir(join(root, 'projects'), { recursive: true })
    // A stray file among the project folders is not a project: nothing is filed under it.
    await writeFile(join(root, 'projects', 'stray.txt'), 'not a folder')
    assert.equal(await claudeSessionCwd(ID, env), undefined)
    // A session path that exists but cannot be read as a file may be the session: no folder can be read for it.
    await mkdir(join(root, 'projects', 'A--unreadable', `${ID}.jsonl`), { recursive: true })
    assert.equal(await claudeSessionCwd(ID, env), null)
    // A readable project listed after it still answers.
    await mkdir(join(root, 'projects', 'B--work-project'), { recursive: true })
    await writeFile(join(root, 'projects', 'B--work-project', `${ID}.jsonl`), `${JSON.stringify({ type: 'user', cwd: 'D:\\work\\project' })}\n`)
    assert.equal(await claudeSessionCwd(ID, env), 'D:\\work\\project')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('claudeSessionSelection reads the last effort and the commands that changed it, from this session only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-claude-'))
  try {
    const env = { CLAUDE_CONFIG_DIR: root }
    const file = join(root, 'projects', 'D--work-project', `${ID}.jsonl`)
    const nothing = { effort: null, ultracode: null, model: null, askedModel: null, modelRestored: true }
    assert.deepEqual(await claudeSessionSelection(ID, env), nothing)
    assert.deepEqual(await claudeSessionSelection('../../etc/passwd', env), nothing)
    await mkdir(join(root, 'projects', 'A--other'), { recursive: true })
    await mkdir(join(root, 'projects', 'D--work-project'), { recursive: true })

    const turn = (effort: string, more: object = {}) => ({ type: 'assistant', sessionId: ID, effort, message: { role: 'assistant', model: 'm' }, ...more })
    const wrap = (text: string) => `<local-command-stdout>${text}</local-command-stdout>`
    const ran = (command: string, text: string, more: object = {}) =>
      ({ type: 'system', subtype: 'local_command', sessionId: ID, content: wrap(text), commandRun: { command, args: '' }, ...more })
    const printed = (text: string, more: object = {}) => ({ type: 'user', sessionId: ID, message: { role: 'user', content: wrap(text) }, ...more })
    const read = async (...records: (object | string)[]) => {
      await writeFile(file, records.map((record) => typeof record === 'string' ? record : JSON.stringify(record)).join('\n') + '\n')
      return claudeSessionSelection(ID, env)
    }
    const LOW = 'Set effort level to low (this session only): Quick'

    assert.deepEqual(await read({ type: 'user', sessionId: ID }), nothing)
    assert.deepEqual(await read(turn('low'), 'not json with "assistant"', 'null', turn('max')), { ...nothing, effort: 'max' })
    // Not this session's own turns.
    assert.deepEqual(await read(turn('high'), turn('low', { isSidechain: true }), turn('low', { agentId: 'a' }), turn('low', { sessionId: OTHER_ID }),
      turn('low', { message: { model: '<synthetic>' } })), { ...nothing, effort: 'high' })
    assert.equal((await read(turn('high'), turn('ultra9'))).effort, 'inherit', 'a newer level never revives an older one')

    // Commands after the last turn.
    assert.deepEqual(await read(turn('high'), ran('effort', LOW)), { ...nothing, effort: 'low', ultracode: 'off' })
    assert.equal((await read(turn('high'), printed(`\u001b[1m${LOW}\u001b[22m`))).effort, 'low')
    assert.equal((await read(turn('high'), ran('effort', 'Effort level set to auto (this session only)'))).effort, 'inherit')
    for (const refused of ['Unknown option: bogus. Options: low', 'Usage: /effort <low>']) {
      assert.deepEqual(await read(turn('high'), ran('effort', refused)), { ...nothing, effort: 'high' })
    }

    // Ultracode names the level it leaves alone; a chosen level still counts after more turns.
    assert.deepEqual(await read(turn('xhigh'), ran('effort', 'Ultracode on (this session only): x. Effort stays xhigh.')), { ...nothing, effort: 'xhigh', ultracode: 'on' })
    assert.deepEqual(await read(ran('effort', 'Ultracode off. Effort stays medium.')), { ...nothing, effort: 'medium', ultracode: 'off' })
    assert.deepEqual(await read(ran('effort', 'Set effort level to xhigh: x'), turn('xhigh')), { ...nothing, effort: 'xhigh', ultracode: 'off' })
    assert.deepEqual(await read(ran('effort', 'Set effort level to ultracode: x'), turn('xhigh')), { ...nothing, effort: 'xhigh', ultracode: 'on' })

    // A model choice, typed or picked, keeps the effort and ultracode unless it names a new effort.
    const typed = (args: string) => ({ type: 'user', sessionId: ID, message: { role: 'user', content: `<command-name>/model</command-name>\n  <command-message>model</command-message>\n  <command-args>${args}</command-args>` } })
    const saved = ' and saved as your default for new sessions'
    const chose = async (args: string, text: string) => (await read(turn('high'), typed(args), printed(text))).model
    const ultra = ran('effort', 'Ultracode on (this session only): x. Effort stays xhigh.')
    const sonnet = [typed('sonnet'), printed('Set model to `Sonnet 5.5`' + saved)]
    assert.deepEqual(await read(turn('xhigh'), ultra, ...sonnet), { ...nothing, effort: 'xhigh', ultracode: 'on', model: 'sonnet' })
    assert.deepEqual(await read(turn('low'), ...sonnet, turn('low')), { ...nothing, effort: 'low', ultracode: null, model: 'sonnet' })
    assert.deepEqual(await read(turn('low'), ran('model', 'Set model to `Opus 5.5` for this session only', { commandRun: { command: 'model', args: 'opus' } })),
      { ...nothing, effort: 'low', ultracode: null, model: 'opus' })
    assert.deepEqual(await read(turn('xhigh'), ultra, typed(''), printed(`Set model to \`Fable 5.2\`${saved} with \`medium\` effort`)),
      { ...nothing, effort: 'medium', ultracode: 'off', model: 'claude-fable-5-2' })
    assert.equal(await chose('claude-sonnet-5-5', 'Set model to `Sonnet 5.5`' + saved), 'claude-sonnet-5-5')
    assert.equal(await chose('sonnet[1m]', 'Set model to `Sonnet 5.5`' + saved), 'sonnet[1m]')
    assert.equal(await chose('', 'Set model to `Opus 5.5 (1M context)`' + saved), 'claude-opus-5-5[1m]')
    assert.equal(await chose('', 'Set model to `Opus 5.5 (default)`' + saved), 'default')
    assert.equal(await chose('', 'Set model to `Opus 4.8` for this session only with `medium` effort'), 'claude-opus-4-8', 'the menu also lists an older model in use')
    for (const [variable, expected] of [[{ ANTHROPIC_DEFAULT_OPUS_MODEL: 'mine' }, 'opus'], [{ CLAUDE_CODE_USE_BEDROCK: '1' }, 'opus'],
      [{ ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5' }, 'claude-opus-4-8'], [{ ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mine' }, 'claude-opus-4-8']] as const) {
      assert.equal((await claudeSessionSelection(ID, { ...env, ...variable })).model, expected, JSON.stringify(variable))
    }
    assert.equal(await chose('', 'Set model to \u001b[1mHaiku 5.5\u001b[22m'), 'claude-haiku-5-5')
    assert.equal(await chose('', 'Set model to `my-gateway/model`' + saved + "\nClaude Code doesn't recognize the model"), 'my-gateway/model')
    assert.equal(await chose('', 'Set model to `Our own model`' + saved), 'inherit')
    for (const name of ['01-prod/opus', '@prod/claude-opus-5-5']) {
      assert.equal(await chose(name, `Set model to \`${name}\`${saved}`), name)
      assert.equal(await chose('', `Set model to \`${name}\`${saved}`), name)
    }
    for (const unsafe of ['--settings', 'a b', 'a"b', 'a&b', '%PATH%']) assert.equal(await chose(unsafe, 'Set model to `Our own model`' + saved), 'inherit', unsafe)
    assert.equal(await chose('--settings x', 'Set model to `Our own model`' + saved), 'inherit', 'never another flag')
    assert.equal(await chose('sonnet', 'Kept model as `Opus 5.5`'), null)
    // The turns say which model was asked for since the last choice, whether or not Claude Code recorded one.
    const on = (model: string) => turn('low', { message: { model } })
    const answered = (model: string) => ({ ...nothing, effort: 'low', askedModel: model })
    assert.deepEqual(await read(on('claude-opus-5-5'), on('claude-sonnet-5-5')), answered('claude-sonnet-5-5'))
    assert.deepEqual(await read(on('claude-opus-5-5'), ...sonnet), { ...nothing, effort: 'low', model: 'sonnet' })
    assert.deepEqual(await read(...sonnet, on('claude-sonnet-5-5')), { ...answered('claude-sonnet-5-5'), model: 'sonnet' })
    assert.equal((await claudeSessionSelection(ID, { ...env, CLAUDE_CODE_USE_BEDROCK: '1' })).askedModel, null, 'not a deployment ID')
    assert.equal((await read(on('claude-opus-5-5'), on('gateway/opus'))).askedModel, null)
    // A gateway can report another name than the one it was asked for, and Claude Code would resume on that one.
    const asked = (requestedModel: string, model: string) => turn('low', { requestedModel, message: { model } })
    assert.deepEqual(await read(asked('my-gateway/opus', 'claude-opus-5-5')), { ...answered('my-gateway/opus'), modelRestored: false })
    assert.deepEqual(await read(asked('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929')), answered('claude-sonnet-4-5'))

    // What a skill or `ultrathink` uses for one turn is not the session's.
    const prompt = { type: 'user', sessionId: ID, promptSource: 'typed', message: { role: 'user', content: 'next' } }
    const result = { type: 'user', sessionId: ID, message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }
    const attached = (attachment: object) => ({ type: 'attachment', sessionId: ID, attachment })
    const ultrathink = attached({ type: 'ultrathink_effort' })
    const skill = (model?: string) => [{ type: 'user', sessionId: ID, message: { role: 'user', content: '<command-message>s</command-message>\n<command-name>/s</command-name>' } },
      { type: 'user', sessionId: ID, isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Skill text' }] } },
      attached({ type: 'command_permissions', allowedTools: [], ...(model ? { model } : {}) })]
    const opus = { message: { model: 'claude-opus-5-5' } }
    const haiku = { attributionSkill: 's', message: { model: 'claude-haiku-5-5' } }
    assert.equal((await read(turn('low'), ...skill(), turn('max', { attributionSkill: 's' }))).effort, 'low')
    assert.equal((await read(...skill(), turn('max', { attributionSkill: 's' }))).effort, null, 'the saved effort stands')
    assert.equal((await read(turn('low'), prompt, ultrathink, turn('xhigh'), result, ...sonnet, turn('xhigh'))).effort, 'low')
    assert.equal((await read(turn('low'), prompt, ultrathink, turn('xhigh'), prompt, turn('high'))).effort, 'high')
    assert.equal((await read(turn('low'), prompt, ultrathink, turn('xhigh'), ...skill(), prompt, turn('high'))).effort, 'high')
    // Claude Code would resume on the skill's model. It neither replaces the session's own nor uses up a choice.
    const skilled = { ...answered('claude-opus-5-5'), modelRestored: false }
    assert.deepEqual(await read(turn('low', opus), ...skill('claude-haiku-5-5'), turn('low', haiku)), skilled)
    assert.deepEqual(await read(turn('low', opus), ...skill('claude-haiku-5-5'), turn('low', haiku), prompt, turn('low', opus)), answered('claude-opus-5-5'))
    assert.deepEqual(await read(...skill('claude-haiku-5-5'), turn('low', haiku)), { ...nothing, modelRestored: false })
    assert.deepEqual(await read(turn('low', opus), ...skill('claude-haiku-5-5'), turn('low', { ...opus, attributionSkill: 's' })), answered('claude-opus-5-5'), 'a skill the model calls keeps the session model')
    for (const model of ['claude-haiku-5-5', 'claude-opus-5-5']) {
      assert.deepEqual(await read(turn('low', opus), ...sonnet, ...skill(model), turn('max', { attributionSkill: 's', message: { model } })),
        { ...nothing, effort: 'low', model: 'sonnet', modelRestored: false })
    }
    // Compacting within a turn does not end it.
    assert.equal((await read(turn('low'), prompt, ultrathink, turn('xhigh'),
      { type: 'user', sessionId: ID, isCompactSummary: true, message: { role: 'user', content: 'Summary' } }, turn('xhigh'))).effort, 'low')
    await read(on('claude-opus-5-5'), ...skill('claude-haiku-5-5'), turn('low', haiku))
    assert.equal((await claudeSessionSelection(ID, { ...env, CLAUDE_CODE_USE_BEDROCK: '1' })).model, null, 'the saved model stands')

    // The session's own model is recorded with its first turn, even when a skill answers it.
    const session = (modelId: string) => attached({ type: 'model', identity: { modelId, marketingName: null } })
    assert.deepEqual(await read(session('claude-sonnet-5-5'), ...skill('claude-haiku-5-5'), turn('max', haiku)), { ...nothing, askedModel: 'claude-sonnet-5-5', modelRestored: false })
    assert.deepEqual(await storedOtherCliConfig('claude', {}, ID, env), { model: 'claude-sonnet-5-5' }, 'nothing saved: never the skill\'s model')
    assert.deepEqual(await read(session('claude-opus-5-5'), on('claude-opus-5-5'), session('claude-sonnet-5-5'), ...skill('claude-haiku-5-5'), turn('max', haiku)),
      { ...answered('claude-sonnet-5-5'), modelRestored: false }, 'a change that only this records')
    assert.deepEqual(await read(session('claude-opus-5-5'), on('claude-opus-5-5')), answered('claude-opus-5-5'))
    const behind = { requestedModel: 'my-gateway/haiku', attributionSkill: 's', message: { model: 'claude-haiku-5-5' } }
    assert.deepEqual(await read(on('claude-opus-5-5'), ...skill('my-gateway/haiku'), turn('low', behind)), skilled)

    // Ultracode is recorded with the next turn too, however it was turned on or off.
    const ultraOn = attached({ type: 'ultra_effort_enter', reminderType: 'full' })
    const ultraOff = attached({ type: 'ultra_effort_exit' })
    assert.equal((await read(prompt, ultraOn, turn('xhigh'))).ultracode, 'on')
    assert.equal((await read(prompt, ultraOn, turn('xhigh'), prompt, ultraOff, turn('xhigh'))).ultracode, 'off')

    // From 2.1.284 it is a switch of its own: choosing a level leaves it as it was.
    const now = { version: '2.1.284' }, before = { version: '2.1.283' }
    const on284 = ran('effort', 'Ultracode on (this session only): x. Effort stays high.', now)
    assert.deepEqual(await read(turn('high', now), on284, ran('effort', LOW, now)), { ...nothing, effort: 'low', ultracode: 'on' })
    assert.equal((await read(turn('high', before), { ...on284, ...before }, ran('effort', LOW, before))).ultracode, 'off')
    assert.equal((await read(turn('high', now), ran('effort', LOW, now))).ultracode, null, 'the level says nothing about it')
    assert.equal((await read(turn('high', before))).ultracode, 'off', 'another level had it off')
    assert.deepEqual(await storedOtherCliConfig('claude', { reasoningEffort: 'ultracode' }, ID, env, '2.1.358'), { reasoningEffort: 'high' })
    await read(prompt, ultraOn, turn('high', now))
    assert.deepEqual(await storedOtherCliConfig('claude', {}, ID, env, '2.1.358'), { reasoningEffort: 'high', ultracode: 'on' })
    assert.deepEqual(await storedOtherCliConfig('claude', {}, ID, env, '2.1.283'), { reasoningEffort: 'high' })

    // A cancelled choice does not name the next one, and text typed as a prompt names none.
    assert.equal((await read(typed('sonnet'), typed(''), printed('Set model to `Haiku 5.5`' + saved))).model, 'claude-haiku-5-5')
    assert.equal((await read({ ...typed('sonnet'), promptSource: 'typed' }, printed('Set model to `Haiku 5.5`' + saved))).model, 'claude-haiku-5-5')

    // Text in a prompt, another command's output, or another session's is not a change.
    for (const record of [
      printed(LOW, { promptSource: 'typed', permissionMode: 'default' }),
      { type: 'user', sessionId: ID, message: { role: 'user', content: `Why does it say ${wrap(LOW)}?` } },
      { type: 'user', sessionId: ID, message: { role: 'user', content: [{ type: 'text', text: wrap(LOW) }] } },
      ran('context', LOW), ran('effort', LOW, { sessionId: OTHER_ID }), ran('effort', LOW, { isSidechain: true }),
    ]) assert.deepEqual(await read(turn('high'), record), { ...nothing, effort: 'high' }, JSON.stringify(record))

    // Only the end of a long transcript is read, from the first whole line.
    const filler = JSON.stringify({ type: 'attachment', sessionId: ID, text: 'x'.repeat(1024 * 1024) })
    assert.equal((await read(turn('low'), filler, filler, turn('max'), filler, filler)).effort, 'max')
    const long = [filler, filler, filler, filler, filler]
    assert.equal((await read(turn('low'), ...long, turn('max'))).effort, 'max')
    assert.equal((await read(turn('low'), ...long, turn('max', { attributionSkill: 's' }))).effort, 'low', 'more is read when the end is one long skill turn')
    // What a turn uses is recorded at its start, which the end of the transcript may not have.
    assert.equal((await read(turn('low'), prompt, ultrathink, ...long, turn('xhigh'))).effort, 'low')
    assert.deepEqual(await read(turn('low', opus), ...skill('claude-haiku-5-5'), ...long, turn('low', haiku)), skilled)
    assert.deepEqual(await read(turn('low', opus), ...skill('claude-haiku-5-5'), ...long, turn('low', haiku), ran('effort', LOW)),
      { ...skilled, ultracode: 'off' }, 'a known effort does not settle the model')
    assert.equal((await read(prompt, turn('low'), ...long, prompt, turn('high'))).effort, 'high')
    // A whole turn at `xhigh` does not say whether ultracode is on.
    const off = ran('effort', 'Ultracode off. Effort stays xhigh.')
    assert.deepEqual(await read(turn('xhigh'), off, ...long, prompt, turn('xhigh')), { ...nothing, effort: 'xhigh', ultracode: 'off' })

    assert.equal((await read(prompt, ultraOn, turn('high', now), ...long, prompt, turn('high', now))).ultracode, 'on', 'more is read for it')
    for (const tail of [
      [turn('low', now), turn('high', { message: { model: '<synthetic>' } })],
      [turn('low')],
      [...sonnet, ran('effort', LOW, now)],
    ]) {
      await read(prompt, ultraOn, ...long, prompt, ...tail)
      const resumed = await storedOtherCliConfig('claude', {}, ID, env, '2.1.358')
      assert.equal(resumed.reasoningEffort, 'low')
      assert.equal(resumed.ultracode, 'on', 'a partial transcript cannot rule out an earlier Ultracode switch')
    }

    // What the launch gets.
    const launch = (model: string, more: object = {}) => storedOtherCliConfig('claude', { approval: 'plan', model, reasoningEffort: 'high' }, ID, { ...env, ...more })
    const plan = { approval: 'plan', reasoningEffort: 'low' }
    await read(on('claude-opus-5-5'), ...sonnet)
    assert.deepEqual(await launch('opus'), { ...plan, model: 'sonnet' }, 'restarted before the next turn')
    await read(on('claude-opus-5-5'), ...sonnet, on('claude-sonnet-5-5'))
    assert.deepEqual(await launch('opus'), plan)
    assert.deepEqual(await launch('opus', { ANTHROPIC_MODEL: 'haiku' }), { ...plan, model: 'sonnet' })
    for (const name of ['my-gateway/opus', '01-prod/opus', '@prod/claude-opus-5-5', 'a name with spaces']) {
      await read(asked(name, 'claude-opus-5-5'))
      assert.deepEqual(await launch(name), { ...plan, model: name })
    }
    // Plan mode answers on another model than the rest of the session.
    for (const turns of [[on('claude-sonnet-5-5')], [on('claude-sonnet-5-5'), on('claude-opus-5-5')], [on('claude-opus-5-5'), on('claude-sonnet-5-5')]]) {
      await read(...turns)
      assert.deepEqual(await launch('opusplan'), { ...plan, model: 'opusplan' })
    }
    await read(on('claude-sonnet-4-5-20250929'))
    assert.deepEqual(await launch('claude-sonnet-4-5[1m]'), { ...plan, model: 'claude-sonnet-4-5[1m]' })
    await read(on('claude-opus-4-8'), typed(''), printed('Set model to `Opus 4.8` for this session only with `low` effort'))
    assert.deepEqual(await launch('claude-opus-4-8'), { ...plan, model: 'claude-opus-4-8' })
    assert.deepEqual(await storedOtherCliConfig('codex', { approval: 'never', model: 'gpt-x' }, ID, env), { approval: 'never' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('codexSessionCwd finds a rollout by id in any day folder and reads its first record only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  try {
    const env = { CODEX_HOME: root }
    assert.equal(await codexSessionCwd(ID, env), undefined)
    const old = join(root, 'sessions', '2025', '03', '07')
    await mkdir(old, { recursive: true })
    await writeFile(join(old, `rollout-2025-03-07T10-00-00-${ID}.jsonl`), `${rollout(ID, 'D:\\work\\project')}${JSON.stringify({ type: 'session_meta', payload: { cwd: 'D:\\copied' } })}\n`)
    assert.equal(await codexSessionCwd(ID, env), 'D:\\work\\project')
    assert.equal(await codexSessionCwd(ID.toUpperCase(), env), 'D:\\work\\project')
    await writeFile(join(old, `rollout-2025-03-07T10-00-01-${OTHER_ID}.jsonl`), `${JSON.stringify({ type: 'event' })}\n`)
    assert.equal(await codexSessionCwd(OTHER_ID, env), null)
    assert.equal(await codexSessionCwd('not-an-id', env), undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

function dayFolder(root: string, time: number): string {
  const day = new Date(time)
  return join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
}

function rollout(id: string, cwd: string): string {
  return `${JSON.stringify({ timestamp: 'now', type: 'session_meta', payload: { id, cwd, base_instructions: 'x'.repeat(20_000) } })}\n`
}

test('CodexSessionDiscovery takes the new session in the tab folder and nothing else', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  try {
    const now = Date.now()
    const folder = dayFolder(root, now)
    const cwd = join(root, 'project')
    await mkdir(folder, { recursive: true })
    // There before the tab started: someone else's, even though it ran in the same folder.
    await writeFile(join(folder, `rollout-2026-01-01T00-00-00-${OTHER_ID}.jsonl`), rollout(OTHER_ID, cwd))
    let polls = 0
    const claimed: string[] = []
    const discovery = new CodexSessionDiscovery({
      root, cwd, now: () => now,
      claim: (id) => { claimed.push(id); return true },
      sleep: async () => {
        polls += 1
        if (polls === 1) {
          // Started meanwhile in another folder, and one whose first record is not written yet.
          await writeFile(join(folder, 'rollout-2026-01-01T00-00-01-22222222-2222-4333-8444-555555555555.jsonl'), rollout('22222222-2222-4333-8444-555555555555', join(root, 'elsewhere')))
          await writeFile(join(folder, `rollout-2026-01-01T00-00-02-${ID}.jsonl`), '')
        }
        if (polls === 2) await writeFile(join(folder, `rollout-2026-01-01T00-00-02-${ID}.jsonl`), rollout(ID, cwd))
        if (polls > 5) throw new Error('not found')
      },
    })
    await discovery.ready()
    assert.equal(await discovery.find(), ID)
    assert.deepEqual(claimed, [ID])
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function writeRollout(root: string, time: number, id: string, text: string): Promise<void> {
  const folder = dayFolder(root, time)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, `rollout-test-${id}.jsonl`), text)
}

test('a saved Codex session keeps its folder even when the full header is too large for discovery', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'sessions')
  const now = Date.now()
  const discovery = new CodexSessionDiscovery({ root, cwd: home, now: () => now, claim: () => true })
  await discovery.ready()
  const payload = { id: ID, cwd: home, base_instructions: { text: 'x'.repeat(270_000) } }
  await writeRollout(root, now, ID, JSON.stringify({ type: 'session_meta', payload }) + '\n')
  assert.equal(await codexSessionCwd(ID, { CODEX_HOME: home }), home)
  assert.equal(await discovery.check(), null)
})

test('Codex discovery waits for a complete header and never claims the guardian before its user', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const now = Date.now()
  const candidates: string[] = []
  const discovery = new CodexSessionDiscovery({
    root, cwd: root, now: () => now,
    mayClaim: async id => { candidates.push(id); return true },
    claim: id => { assert.equal(id, ID); return true },
  })
  await discovery.ready()
  const guardian = JSON.stringify({ type: 'session_meta', payload: {
    cwd: root, id: OTHER_ID, base_instructions: 'x'.repeat(20_000),
    session_id: ID, parent_thread_id: ID, source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review',
  } })
  await writeRollout(root, now, OTHER_ID, guardian.slice(0, 12_000))
  assert.equal(await discovery.check(), null)
  await writeRollout(root, now, OTHER_ID, guardian + '\n' + rollout(OTHER_ID, root))
  assert.equal(await discovery.check(), null)
  assert.deepEqual(candidates, [])
  await writeRollout(root, now, ID, rollout(ID, root))
  assert.equal(await discovery.check(), ID)
  assert.deepEqual(candidates, [ID])
})

test('Codex discovery ignores an exec rollout even before a switch returns its ID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const now = Date.now()
  const discovery = new CodexSessionDiscovery({ root, cwd: root, claim: () => true })
  await discovery.ready()
  await writeRollout(root, now, ID, JSON.stringify({ type: 'session_meta', payload: { cwd: root, id: ID, source: 'exec' } }) + '\n')
  assert.equal(await discovery.check(), null)
  await writeRollout(root, now, OTHER_ID, rollout(OTHER_ID, root))
  assert.equal(await discovery.check(), OTHER_ID)
})

test('Codex polling finds a delayed first write in the launch folder without searching intervening days', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  const day = (date: number) => new Date(2026, 11, date, 12).getTime()
  let now = day(15)
  await writeRollout(root, now, OTHER_ID, rollout(OTHER_ID, cwd))
  let polls = 0
  const discovery = new CodexSessionDiscovery({
    root, cwd, now: () => now, claim: () => true,
    sleep: async () => {
      now = day(20)
      polls++
      assert.ok(polls <= 2, 'the second poll should find the completed header')
      await writeRollout(root, day(15), ID, polls === 1 ? '{"type":' : rollout(ID, cwd))
    },
  })
  await discovery.ready()
  for (const date of [12, 17]) await writeRollout(root, day(date), OTHER_ID, rollout(OTHER_ID, cwd))
  assert.equal(await discovery.find(), ID)
  assert.equal(polls, 2)
})

test('Codex discovery prefers the launch date and still checks the current date after rejection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const start = new Date(2026, 11, 30, 12).getTime()
  let now = start
  const options = { root, cwd: root, now: () => now, claim: () => true }
  const discovery = new CodexSessionDiscovery(options)
  await discovery.ready()
  now = new Date(2027, 0, 5, 12).getTime()
  await writeRollout(root, now, OTHER_ID, rollout(OTHER_ID, root))
  await writeRollout(root, start, ID, rollout(ID, root))
  assert.equal(await discovery.check(), ID)
  discovery.reject(ID)
  assert.equal(await discovery.check(), OTHER_ID)

  // Even an empty pre-spawn snapshot must prevent a replacement WSL worker from taking a new one.
  const restored = new CodexSessionDiscovery({ ...options, before: discovery.snapshotEntries() })
  assert.equal(await restored.check(), OTHER_ID)
})

test('overlapping Codex scans inspect a pending fork once per pass and share claims across tabs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let now = new Date(2026, 11, 15, 12).getTime()
  const launch = now
  const taken = new Set<string>()
  let checks = 0
  const options = {
    root, cwd: root, now: () => now,
    claim: (id: string) => {
      if (taken.has(id)) return false
      taken.add(id)
      return true
    },
  }
  const first = new CodexSessionDiscovery({ ...options, skipFork: () => { checks++; return true } })
  await first.ready()
  now = new Date(2026, 11, 16, 12).getTime()
  const second = new CodexSessionDiscovery({ ...options, skipFork: () => true })
  await second.ready()
  const pending = JSON.stringify({ type: 'session_meta', payload: { cwd: root, forked_from_id: ID } })
  await writeRollout(root, launch, OTHER_ID, pending + '\n')
  assert.equal(await first.check(), null)
  assert.equal(checks, 1)
  now = new Date(2026, 11, 20, 12).getTime()
  await writeRollout(root, launch, ID, rollout(ID, root))
  assert.equal(await second.check(), ID, 'the first claimant wins even when the other tab launched earlier')
  assert.equal(await first.check(), null, 'the other tab already claimed this ID')
})

test('Codex launch windows include the next calendar day across daylight saving changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  const previous = process.env.TZ
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
    return rm(root, { recursive: true, force: true })
  })
  process.env.TZ = 'America/Chicago'
  for (const start of [new Date(2026, 2, 7, 23, 30), new Date(2026, 10, 1, 0, 30)]) {
    let now = start.getTime()
    const adjacent = new Date(2026, start.getMonth(), start.getDate() + 1, 12).getTime()
    await writeRollout(root, adjacent, OTHER_ID, rollout(OTHER_ID, root))
    const discovery = new CodexSessionDiscovery({ root, cwd: root, now: () => now, claim: () => true })
    await discovery.ready()
    now = new Date(2026, start.getMonth(), start.getDate() + 5).getTime()
    assert.equal(await discovery.check(), null)
    await writeRollout(root, adjacent, ID, rollout(ID, root))
    assert.equal(await discovery.check(), ID)
  }
})

test('a final Codex rollout check claims a newly written conversation only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  try {
    const now = Date.now()
    const folder = dayFolder(root, now)
    const cwd = join(root, 'project')
    await mkdir(folder, { recursive: true })
    const claimed: string[] = []
    const discovery = new CodexSessionDiscovery({ root, cwd, now: () => now, claim: id => { claimed.push(id); return true } })
    await discovery.ready()
    assert.equal(await discovery.check(), null)
    await writeFile(join(folder, `rollout-2026-01-01T00-00-02-${ID}.jsonl`), rollout(ID, cwd))
    discovery.cancel()
    assert.equal(await discovery.find(), null)
    assert.deepEqual(await Promise.all([discovery.check(), discovery.check()]), [ID, ID])
    assert.deepEqual(claimed, [ID])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('CodexSessionDiscovery never takes a fork the desktop is making for a side chat, in either order', async () => {
  const SIDE_SOURCE = '33333333-3333-4333-8333-333333333333'
  for (const forkFirst of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
    try {
      const now = Date.now()
      const folder = dayFolder(root, now)
      const cwd = join(root, 'project')
      await mkdir(folder, { recursive: true })
      const fork = `${JSON.stringify({ type: 'session_meta', payload: { id: OTHER_ID, forked_from_id: SIDE_SOURCE.toUpperCase(), cwd } })}\n`
      // Both appear in the same poll; the file names decide which one the search looks at first.
      const [forkTime, ownTime] = forkFirst ? ['00-00-01', '00-00-02'] : ['00-00-02', '00-00-01']
      let polls = 0
      const claimed: string[] = []
      const discovery = new CodexSessionDiscovery({
        root, cwd, now: () => now,
        claim: (id) => { claimed.push(id); return true },
        skipFork: (source) => source === SIDE_SOURCE,
        sleep: async () => {
          polls += 1
          if (polls === 1) {
            await writeFile(join(folder, `rollout-2026-01-01T${forkTime}-${OTHER_ID}.jsonl`), fork)
            await writeFile(join(folder, `rollout-2026-01-01T${ownTime}-${ID}.jsonl`), rollout(ID, cwd))
          }
          if (polls > 5) throw new Error('not found')
        },
      })
      await discovery.ready()
      assert.equal(await discovery.find(), ID)
      assert.deepEqual(claimed, [ID])
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  // With only the side chat's fork there, nothing is ever taken; a fork made in the tab itself (`/fork`) is its own.
  for (const sideFork of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
    try {
      const now = Date.now()
      const folder = dayFolder(root, now)
      const cwd = join(root, 'project')
      await mkdir(folder, { recursive: true })
      const claimed: string[] = []
      let polls = 0
      const discovery: CodexSessionDiscovery = new CodexSessionDiscovery({
        root, cwd, now: () => now,
        claim: (id) => { claimed.push(id); return true },
        skipFork: (source) => sideFork && source === ID,
        sleep: async () => {
          polls += 1
          if (polls === 1) await writeFile(join(folder, `rollout-2026-01-01T00-00-01-${OTHER_ID}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id: OTHER_ID, forked_from_id: ID, cwd } })}\n`)
          if (polls === 4) discovery.cancel()
        },
      })
      assert.equal(await discovery.find(), sideFork ? null : OTHER_ID)
      assert.deepEqual(claimed, sideFork ? [] : [OTHER_ID])
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  // A `/fork` made while the desktop forks the same session waits, then is found once the side chat has its own fork.
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  try {
    const now = Date.now()
    const folder = dayFolder(root, now)
    const cwd = join(root, 'project')
    await mkdir(folder, { recursive: true })
    const SIDE_CHILD = '44444444-4444-4444-8444-444444444444'
    const forkOf = (id: string) => `${JSON.stringify({ type: 'session_meta', payload: { id, forked_from_id: ID, cwd } })}\n`
    let pending = true
    const sideClaimed = new Set<string>()
    const claimed: string[] = []
    let polls = 0
    const discovery = new CodexSessionDiscovery({
      root, cwd, now: () => now,
      claim: (id) => { if (sideClaimed.has(id)) return false; claimed.push(id); return true },
      skipFork: (source) => pending && source === ID,
      sleep: async () => {
        polls += 1
        if (polls === 1) {
          await writeFile(join(folder, `rollout-2026-01-01T00-00-01-${SIDE_CHILD}.jsonl`), forkOf(SIDE_CHILD))
          await writeFile(join(folder, `rollout-2026-01-01T00-00-02-${OTHER_ID}.jsonl`), forkOf(OTHER_ID))
        }
        if (polls === 3) { sideClaimed.add(SIDE_CHILD); pending = false }
        if (polls > 6) throw new Error('not found')
      },
    })
    await discovery.ready()
    assert.equal(await discovery.find(), OTHER_ID)
    assert.deepEqual(claimed, [OTHER_ID])
    assert.ok(polls >= 3, 'nothing was taken while the side chat fork was pending')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('CodexSessionDiscovery leaves a session another tab already has, and stops when cancelled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-codex-'))
  try {
    const now = Date.now()
    const folder = dayFolder(root, now)
    const cwd = join(root, 'project')
    await mkdir(folder, { recursive: true })
    let polls = 0
    const discovery: CodexSessionDiscovery = new CodexSessionDiscovery({
      root, cwd, now: () => now,
      claim: () => false,
      sleep: async () => {
        polls += 1
        if (polls === 1) await writeFile(join(folder, `rollout-2026-01-01T00-00-02-${ID}.jsonl`), rollout(ID, cwd))
        if (polls === 3) discovery.cancel()
      },
    })
    assert.equal(await discovery.find(), null)
    assert.equal(polls, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('newSessionOptions carries the selected CLI and worktree', () => {
  assert.deepEqual(newSessionOptions({ cli: 'claude' }), { cli: 'claude' })
  assert.deepEqual(newSessionOptions({ cli: 'codex', worktreePath: 'D:\\repo.worktrees\\a' }), { cli: 'codex', worktreePath: 'D:\\repo.worktrees\\a' })
  assert.deepEqual(newSessionOptions({ cli: 'antigravity', worktreePath: 'D:\\repo.worktrees\\a' }), { cli: 'antigravity', worktreePath: 'D:\\repo.worktrees\\a' })
  assert.deepEqual(newSessionOptions({ cli: 'copilot', worktree: true }), { worktree: true })
  assert.throws(() => newSessionOptions({ cli: 'bash' }), /Invalid session options/)
  assert.deepEqual(newSessionOptions({ cli: 'codex', worktree: true }), { cli: 'codex', worktree: true })
})

test('a tab keeps the CLI it runs', () => {
  const state = createTab(EMPTY_TABS_STATE, { id: 'tab-1', title: 'Claude Code', cli: 'claude', workspaceProfileId: 'p', cliVersion: '2.1.206',
    sessionPermissionPreset: null, permissionWarning: null, remote: false })
  assert.equal(state.tabs[0]?.cli, 'claude')
  const copilot = createTab(EMPTY_TABS_STATE, { id: 'tab-1', title: 'x', workspaceProfileId: 'p', cliVersion: null, sessionPermissionPreset: null, permissionWarning: null, remote: false })
  assert.equal('cli' in copilot.tabs[0]!, false)
})

test('agentCliHelp reads the resolved executable help, including output from a non-zero exit', async () => {
  const calls: string[][] = []
  const launch = { command: 'C:\tools\node.exe', prefixArgs: ['C:\pkg\cli.js'], pathAdditions: [] }
  const ok = await agentCliHelp(launch, { env: {}, execFile: async (file, args) => { calls.push([file, ...args]); return { stdout: 'Options:\n  --model <m>', stderr: '' } } })
  assert.equal(ok, 'Options:\n  --model <m>')
  assert.deepEqual(calls, [['C:\tools\node.exe', 'C:\pkg\cli.js', '--help']])
  const failedWithOutput = await agentCliHelp(launch, { env: {}, execFile: async () => { throw Object.assign(new Error('exit 1'), { stdout: '', stderr: 'Usage: x --sandbox' }) } })
  assert.equal(failedWithOutput, 'Usage: x --sandbox')
  assert.equal(await agentCliHelp(launch, { env: {}, execFile: async () => { throw new Error('ENOENT') } }), null)
})

test('codexAcceptsMcpOverride asks Codex itself, in the tab folder, whether the override still loads', async () => {
  const calls: Array<{ argv: string[]; cwd: string | undefined }> = []
  const launch = { command: 'C:/codex/codex.exe', prefixArgs: [], pathAdditions: [] }
  const override = ['-c', 'mcp_servers.copilot-meeting.url=http://127.0.0.1:1/mcp?tab=x']
  const loads = await codexAcceptsMcpOverride(launch, override, 'copilot-meeting', 'D:/repo', { env: {}, execFile: async (file, args, options) => { calls.push({ argv: [file, ...args], cwd: options.cwd }); return { stdout: 'copilot-meeting', stderr: '' } } })
  assert.equal(loads, true)
  assert.deepEqual(calls, [{ argv: ['C:/codex/codex.exe', ...override, 'mcp', 'get', 'copilot-meeting'], cwd: 'D:/repo' }])
  // A stdio entry of the person's own plus a url: "failed to load bootstrap configuration", so the tab keeps that entry.
  assert.equal(await codexAcceptsMcpOverride(launch, override, 'copilot-meeting', 'D:/repo', { env: {}, execFile: async () => { throw Object.assign(new Error('exit 1'), { stderr: 'url is not supported for stdio' }) } }), false)
})

test('issue delivery requires an enabled Codex meeting endpoint and host tools in the launch folder', async () => {
  const launch = { command: 'codex', prefixArgs: [], pathAdditions: [] }
  const name = 'copilot-meeting'
  const url = 'http://127.0.0.1:1/mcp?tab=x'
  const overrides = ['-c', 'mcp_servers.' + name + '.url=' + url]
  const config = { name, enabled: true, transport: { type: 'streamable_http', url } }
  const probe = (output: unknown) => codexAcceptsMcpOverride(launch, overrides, name, 'D:/repo', {
    env: {}, requiredMeetingUrl: url, execFile: async (_, args, options) => {
      assert.deepEqual(args, [...overrides, 'mcp', 'get', name, '--json'])
      assert.equal(options.cwd, 'D:/repo')
      if (output instanceof Error) throw output
      return { stdout: JSON.stringify(output), stderr: '' }
    },
  })
  assert.equal(await probe(config), true)
  for (const incompatible of [{ ...config, enabled: false }, new Error('url is not supported for stdio'),
    { ...config, transport: { ...config.transport, url: url + 'y' } }, { ...config, disabled_tools: ['meeting_start'] },
    { ...config, enabled_tools: ['meeting_start'] }, null]) assert.equal(await probe(incompatible), false)
})

test('settings HTTP MCP probe validates streamable_http url, bearer_token_env_var, and settings tools', async () => {
  const launch = { command: 'codex', prefixArgs: [], pathAdditions: [] }
  const name = 'desktop-settings-1234567890abcdef1234'
  const url = 'http://127.0.0.1:4242/settings/mcp'
  const bearerTokenEnvVar = 'COPILOT_DESKTOP_SETTINGS_TOKEN'
  const tools = ['settings_get', 'settings_search', 'settings_open']
  const overrides = [
    '-c', `mcp_servers.${name}.url=${JSON.stringify(url)}`,
    '-c', `mcp_servers.${name}.bearer_token_env_var=${JSON.stringify(bearerTokenEnvVar)}`,
  ]
  const valid = {
    name,
    enabled: true,
    transport: { type: 'streamable_http', url, bearer_token_env_var: bearerTokenEnvVar },
  }
  const probe = (output: unknown) => codexAcceptsMcpOverride(launch, overrides, name, 'D:/repo', {
    env: {},
    requiredSettingsServer: { url, bearerTokenEnvVar, tools },
    execFile: async (_, args, options) => {
      assert.deepEqual(args, [...overrides, 'mcp', 'get', name, '--json'])
      assert.equal(options.cwd, 'D:/repo')
      if (output instanceof Error) throw output
      return { stdout: JSON.stringify(output), stderr: '' }
    },
  })
  assert.equal(await probe(valid), true)
  for (const bad of [
    { ...valid, enabled: false },
    { ...valid, transport: { ...valid.transport, type: 'stdio' } },
    { ...valid, transport: { ...valid.transport, url: url + '?x=1' } },
    { ...valid, transport: { ...valid.transport, bearer_token_env_var: 'WRONG_ENV' } },
    { ...valid, disabled_tools: ['settings_open'] },
    { ...valid, enabled_tools: ['settings_get', 'settings_search'] },
    new Error('config error'),
    null,
  ]) assert.equal(await probe(bad), false)
})

function writeAntigravitySummary(
  root: string,
  row: { id: string; workspaces: string[]; parentId?: string; nestingDepth?: number },
): void {
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0
    )`)
    db.prepare(`INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?)`).run(
      row.id,
      JSON.stringify(row.workspaces.map((folder) => pathToFileURL(folder).href)),
      row.parentId ?? '',
      row.nestingDepth ?? 0,
    )
  } finally { db.close() }
}

test('antigravitySessionStored checks stored conversation files and summaries safely', async () => {
  const gemini = await mkdtemp(join(tmpdir(), 'agent-cli-agy-stored-'))
  try {
    const env = { ANTIGRAVITY_GEMINI_DIR: gemini }
    const root = antigravityDataRoot(env)
    assert.equal(root, join(gemini, 'antigravity-cli'))
    assert.equal(await antigravitySessionStored(ID, env), false)
    assert.equal(await antigravitySessionStored('../../etc/passwd', env), false)
    await mkdir(join(root, 'conversations'), { recursive: true })
    await writeFile(join(root, 'conversations', `${ID}.db`), '')
    assert.equal(await antigravitySessionStored(ID, env), true)
    assert.equal(await antigravitySessionStored(OTHER_ID, env), false)
    writeAntigravitySummary(root, { id: OTHER_ID, workspaces: [join(gemini, 'project')] })
    assert.equal(await antigravitySessionStored(OTHER_ID, env), true)
  } finally { await rm(gemini, { recursive: true, force: true }) }
})

test('Antigravity exact resume needs a top-level payload in the recorded workspace', async () => {
  const gemini = await mkdtemp(join(tmpdir(), 'agent-cli-agy-resume-'))
  try {
    const env = { ANTIGRAVITY_GEMINI_DIR: gemini }
    const root = antigravityDataRoot(env)
    const cwd = join(gemini, 'project')
    await mkdir(cwd)
    const conversations = join(root, 'conversations')
    await mkdir(conversations, { recursive: true })
    writeAntigravitySummary(root, { id: ID, workspaces: [cwd] })
    assert.equal(await antigravityConversationInFolder(ID, cwd, env), false)
    await writeFile(join(conversations, `${ID}.pb`), 'conversation payload')
    assert.equal(await antigravityConversationInFolder(ID, cwd, env), true)
    assert.equal(await antigravityConversationInFolder(ID, gemini, env), false)
    writeAntigravitySummary(root, { id: ID, workspaces: [cwd], parentId: OTHER_ID, nestingDepth: 1 })
    assert.equal(await antigravityConversationInFolder(ID, cwd, env), false)
  } finally { await rm(gemini, { recursive: true, force: true }) }
})

test('AntigravitySessionDiscovery claims the new top-level conversation for the tab folder and ignores others', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-agy-discover-'))
  try {
    const now = Date.now()
    const cwd = join(root, 'my project')
    const elsewhere = join(root, 'elsewhere')
    await mkdir(cwd, { recursive: true })
    await mkdir(elsewhere, { recursive: true })
    // Existed before the tab started: must never be claimed even though it shares the folder.
    writeAntigravitySummary(root, { id: OTHER_ID, workspaces: [cwd] })
    const subagentId = '22222222-2222-4333-8444-555555555555'
    const otherFolderId = '33333333-3333-4333-8444-555555555555'
    let polls = 0
    const claimed: string[] = []
    const discovery = new AntigravitySessionDiscovery({
      root, cwd, now: () => now,
      claim: (id) => { claimed.push(id); return true },
      sleep: async () => {
        polls += 1
        if (polls === 1) {
          // Subagent in same folder, unrelated folder, and target conversation before workspace_uris is populated.
          writeAntigravitySummary(root, { id: subagentId, workspaces: [cwd], parentId: OTHER_ID, nestingDepth: 1 })
          writeAntigravitySummary(root, { id: otherFolderId, workspaces: [elsewhere] })
          writeAntigravitySummary(root, { id: ID, workspaces: [] })
        }
        if (polls === 2) writeAntigravitySummary(root, { id: ID, workspaces: [cwd] })
        if (polls > 5) throw new Error('not found')
      },
    })
    await discovery.ready()
    assert.equal(await discovery.find(), ID)
    assert.deepEqual(claimed, [ID])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('AntigravitySessionDiscovery falls back to history.jsonl and supports immediate check()', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-agy-history-'))
  try {
    const cwd = join(root, 'repo')
    await mkdir(cwd, { recursive: true })
    await writeFile(join(root, 'history.jsonl'), `${JSON.stringify({ workspace: cwd, conversationId: OTHER_ID })}\n`)
    const discovery = new AntigravitySessionDiscovery({ root, cwd, claim: () => true })
    await discovery.ready()
    assert.equal(await discovery.check(), null)
    await writeFile(
      join(root, 'history.jsonl'),
      `${JSON.stringify({ workspace: cwd, conversationId: OTHER_ID })}\n${JSON.stringify({ workspace: cwd, conversationId: ID })}\n`,
    )
    assert.equal(await discovery.check(), ID)
    // Repeated check returns the already-claimed id without claiming again.
    assert.equal(await discovery.check(), ID)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('AntigravitySessionDiscovery skips a conversation another tab claimed and stops on cancel', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-cli-agy-cancel-'))
  try {
    const cwd = join(root, 'repo')
    await mkdir(cwd, { recursive: true })
    let polls = 0
    const discovery = new AntigravitySessionDiscovery({
      root, cwd,
      claim: () => false,
      sleep: async () => {
        polls += 1
        if (polls === 1) writeAntigravitySummary(root, { id: ID, workspaces: [cwd] })
        if (polls === 3) discovery.cancel()
      },
    })
    assert.equal(await discovery.find(), null)
    assert.equal(polls, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('claudeProjectTrusted reads trust for a project folder from Claude Code\'s own record, under the exact key Claude Code uses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-trust-'))
  try {
    const env = { CLAUDE_CONFIG_DIR: dir }
    // Claude Code's key for a folder: forward slashes, letter case as spelled.
    const key = (folder: string): string => folder.split('\\').join('/')
    const record = (projects: Record<string, unknown>): Promise<void> => writeFile(join(dir, '.claude.json'), JSON.stringify({ projects }))
    const project = join(dir, 'Work', 'project')
    // No record yet: not trusted.
    assert.equal(await claudeProjectTrusted([project], env), false)
    await record({
      [key(project)]: { hasTrustDialogAccepted: true },
      [key(join(dir, 'declined'))]: { hasTrustDialogAccepted: false },
      [key(join(dir, 'odd'))]: { hasTrustDialogAccepted: 'true' },
    })
    assert.equal(await claudeProjectTrusted([project], env), true)
    assert.equal(await claudeProjectTrusted([key(project)], env), true)
    assert.equal(await claudeProjectTrusted([`${project}/`], env), true, 'a trailing separator is the same folder')
    assert.equal(await claudeProjectTrusted([join(dir, 'worktree'), null, project], env), true)
    assert.equal(await claudeProjectTrusted([join(dir, 'declined')], env), false)
    assert.equal(await claudeProjectTrusted([join(dir, 'odd')], env), false)
    assert.equal(await claudeProjectTrusted([join(dir, 'Work')], env), false, 'a parent folder is not the project')
    assert.equal(await claudeProjectTrusted([null, undefined, ''], env), false)
    // A record under a spelling Claude Code does not look up is not trust: another letter case (a drive letter, on
    // Windows), or backslashes.
    await record({ [key(project).toLowerCase()]: { hasTrustDialogAccepted: true }, [key(project).toUpperCase()]: { hasTrustDialogAccepted: true } })
    assert.equal(await claudeProjectTrusted([project], env), false)
    await record({ [key(project).split('/').join('\\')]: { hasTrustDialogAccepted: true } })
    assert.equal(await claudeProjectTrusted([project], env), false)
    // A linked worktree with its own trust record, and none for its main repository: asked about the main folder
    // alone (as the reviewer launch does), it is not trusted.
    await record({ [key(join(dir, 'feature-wt'))]: { hasTrustDialogAccepted: true } })
    assert.equal(await claudeProjectTrusted([join(dir, 'main')], env), false)
    assert.equal(await claudeProjectTrusted([join(dir, 'feature-wt')], env), true)
    // An unreadable record counts as not trusted.
    await writeFile(join(dir, '.claude.json'), '{ not json')
    assert.equal(await claudeProjectTrusted([project], env), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
