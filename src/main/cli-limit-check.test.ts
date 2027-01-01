import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { antigravityListsSubcommand } from './agent-cli-settings.js'
import { antigravityListsUsage, checkCliLimits, claudeAnswersUsage, CLAUDE_CONTROL_ARGS, CLAUDE_USAGE_ARGS, exchangeClaudeUsage, readCliLimits } from './cli-limit-check.js'

const NOW = '2026-12-29T18:00:00.000Z'
const HELP = 'Usage of agy:\n  --model  Model\n\nAvailable subcommands:\n  models          List available models\n  usage           Show account quota usage\n'
const usage = (result: string) => JSON.stringify({ type: 'result', local_command: 'usage', result })

async function home(t: TestContext, settings?: object): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(join(tmpdir(), 'limit-check-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (settings) await writeFile(join(dir, 'settings.json'), JSON.stringify(settings))
  return { CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_GEMINI_DIR: dir }
}

test('only a Claude Code version known to answer /usage by itself is asked', () => {
  for (const version of ['2.1.356', '2.1.400', '2.2.0', '3.0.0', '2.1.358 (Claude Code)']) assert.equal(claudeAnswersUsage(version), true, version)
  for (const version of [null, '', 'unknown', '2.1.355', '2.0.999', '1.9.999', '2.1.356-beta.1']) assert.equal(claudeAnswersUsage(version), false, String(version))
})

test('only an Antigravity CLI that lists the subcommand is asked', () => {
  assert.equal(antigravityListsUsage(HELP), true)
  assert.equal(antigravityListsUsage(HELP.replaceAll('\n', '\r\n')), true)
  for (const help of ['', 'Usage of agy:\n  usage  not a subcommand\n', HELP.replace(/  usage .*\n/, ''), HELP.replace('  usage  ', '  usage-report  ')])
    assert.equal(antigravityListsUsage(help), false, help)
})

test('Claude Code is asked with a command that can never become a paid prompt', async t => {
  const calls: (readonly string[])[] = []
  const snapshot = await readCliLimits('claude', '2.1.358', await home(t), async args => {
    calls.push(args)
    return 'noise\n' + usage('Current session: 6% used · resets Dec 29, 4:10pm (America/Chicago)') + '\n'
  }, () => NOW)
  assert.deepEqual(calls, [CLAUDE_USAGE_ARGS])
  assert.equal(CLAUDE_USAGE_ARGS[CLAUDE_USAGE_ARGS.indexOf('--setting-sources') + 1], '')
  assert.equal(CLAUDE_USAGE_ARGS[CLAUDE_USAGE_ARGS.indexOf('--model') + 1], 'desktop-limit-check')
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.remainingPercent]), [['five_hour', 94]])
})

const REPORTED = {
  subscription_type: 'max', rate_limits_available: true,
  rate_limits: { limits: [
    { kind: 'session', percent: 6, resets_at: '2026-12-29T22:10:00+00:00' },
    { kind: 'weekly_all', percent: 31.4, resets_at: '2027-01-03T07:00:00+00:00' },
    { kind: 'weekly_scoped', percent: 104, resets_at: null, scope: { model: { display_name: 'Fable' } }, scope_key: 'fable' },
    { kind: 'weekly_scoped', percent: 1 }, { kind: 'monthly', percent: 1 }, { kind: 'session', percent: 99 }, null,
  ] },
}

test('the record of Claude Code itself gives the plan and the same limits as its text', async t => {
  const snapshot = await readCliLimits('claude', '2.1.358', await home(t), async () => { throw new Error('must not run') }, () => NOW, async () => REPORTED)
  assert.deepEqual([snapshot.planLabel, snapshot.source, snapshot.staleReason], ['Max', 'check', null])
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.label, w.usedPercent, w.resetsAt]), [
    ['five_hour', '5h', 6, '2026-12-29T22:10:00.000Z'], ['seven_day', 'Weekly', 31.4, '2027-01-03T07:00:00.000Z'], ['seven_day_fable', 'Fable weekly', 100, null],
  ])
})

test('without a usable record, Claude Code is asked for its text', async t => {
  const text = async () => usage('Current session: 6% used · resets Dec 29, 4:10pm (America/Chicago)')
  for (const ask of [async () => null, async () => ({}), async () => ({ rate_limits: { limits: [] } }), async () => { throw new Error('no answer') }]) {
    const snapshot = await readCliLimits('claude', '2.1.358', await home(t), text, () => NOW, ask)
    assert.deepEqual(snapshot.windows.map(w => w.usedPercent), [6])
  }
})

test('the control requests carry no prompt, and usage is requested only where it is offered', async () => {
  for (const flag of ['--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'desktop-limit-check']) assert.ok(CLAUDE_CONTROL_ARGS.includes(flag), flag)
  assert.ok(!CLAUDE_CONTROL_ARGS.includes('/usage'))
  const exchange = async (capabilities: unknown, subtype = 'success') => {
    const sent: { type?: string; request_id?: string; request?: { subtype: string } }[] = []
    const replies: Record<string, unknown>[] = []
    const result = await exchangeClaudeUsage(message => {
      const request = message as typeof sent[number]
      sent.push(request)
      replies.push({ type: 'system' }, { type: 'control_response', response: { request_id: 'other' } }, { type: 'control_response', response: {
        subtype, request_id: request.request_id, response: request.request!.subtype === 'initialize' ? { capabilities } : REPORTED } })
    }, async () => replies.shift()!)
    return { result, sent: sent.map(message => [message.type, message.request!.subtype]) }
  }
  assert.deepEqual(await exchange(['get_usage_detached_v1']), { result: REPORTED, sent: [['control_request', 'initialize'], ['control_request', 'get_usage']] })
  for (const capabilities of [undefined, [], ['other']]) assert.deepEqual(await exchange(capabilities), { result: null, sent: [['control_request', 'initialize']] })
  assert.equal((await exchange(['get_usage_detached_v1'], 'error')).result, null)
})

test('Claude Code is not run when another account or provider pays, or the version is too old', async t => {
  const never = async () => { throw new Error('must not run') }
  const cases: [string, NodeJS.ProcessEnv][] = [
    ['2.1.300', await home(t)],
    ['2.1.358', { ...await home(t), ANTHROPIC_API_KEY: 'x' }],
    ['2.1.358', { ...await home(t), ANTHROPIC_BASE_URL: 'http://localhost' }],
    ['2.1.358', { ...await home(t), CLAUDE_CODE_USE_BEDROCK: '1' }],
    ['2.1.358', await home(t, { env: { ANTHROPIC_AUTH_TOKEN: 'x' } })],
    ['2.1.358', await home(t, { apiKeyHelper: 'print-key' })],
  ]
  for (const [version, env] of cases) {
    const snapshot = await readCliLimits('claude', version, env, never, () => NOW)
    assert.deepEqual([snapshot.staleReason, snapshot.windows], ['unsupported', []])
  }
})

test('without limits, Claude Code is signed out only when it says so', async t => {
  const env = await home(t)
  const ask = async (status: string) => {
    const snapshot = await readCliLimits('claude', '2.1.358', env, async args => args[0] === 'auth' ? status : usage('Total cost: $0'), () => NOW)
    return snapshot.staleReason
  }
  assert.equal(await ask('{\n  "loggedIn": false,\n  "authMethod": "none"\n}\n'), 'signed-out')
  assert.equal(await ask('{ "loggedIn": true }'), 'unsupported')
  assert.equal(await ask('error: unknown command'), 'unsupported')
  await assert.rejects(readCliLimits('claude', '2.1.358', env, async () => '', () => NOW), /did not report/)
  const prompt = await readCliLimits('claude', '2.1.358', env, async () => JSON.stringify({ result: 'Current session: 1% used' }), () => NOW)
  assert.deepEqual(prompt.windows, [], 'an answer of a model is not a limit')
})

test('Antigravity is asked for JSON only after its help offers it', async t => {
  const env = await home(t)
  const calls: string[] = []
  const run = (offers: string) => async (args: readonly string[], help?: boolean) => {
    calls.push(args.join(' ') + (help ? ' (help)' : ''))
    if (args[0] === '--help') return HELP
    if (args[1] === '--help') return offers
    return JSON.stringify({ command: { name: 'usage', data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5 }] }] } } })
  }
  assert.deepEqual((await readCliLimits('antigravity', '1.6.5', env, run('Flags:\n  --output-format  text\n'), () => NOW)).windows, [])
  assert.deepEqual(calls, ['--help (help)', 'usage --help (help)'])
  calls.length = 0
  const snapshot = await readCliLimits('antigravity', '1.6.5', env, run('Flags:\n  --json  Shorthand\n'), () => NOW)
  assert.deepEqual(calls, ['--help (help)', 'usage --help (help)', 'usage --json'])
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.remainingPercent]), [['gemini-5h', 50]])
})

test('Antigravity is signed out only when it asks to sign in', async t => {
  const env = await home(t)
  const ask = (error: string) => readCliLimits('antigravity', '1.6.5', env, async (args, stderr) => (
    args.includes('--help') ? HELP + '  --json  Shorthand\n' : stderr ? error : ''), () => NOW)
  assert.equal((await ask('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n')).staleReason, 'signed-out')
  await assert.rejects(ask('Error: network unreachable\n'), /did not report/)
})

test('Antigravity skips usage checks for Gemini API key mode and prefers agy login --status when available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-limit-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const agyDir = join(dir, 'antigravity-cli')
  await mkdir(agyDir, { recursive: true })
  await writeFile(join(agyDir, 'settings.json'), '\uFEFF' + JSON.stringify({ modelProvider: 'gemini' }))
  const apiKeySnap = await readCliLimits('antigravity', '1.6.7', { ANTIGRAVITY_GEMINI_DIR: dir }, async () => {
    throw new Error('must not spawn agy in Gemini API key mode')
  }, () => NOW)
  assert.deepEqual([apiKeySnap.staleReason, apiKeySnap.windows], ['unsupported', []])

  await writeFile(join(agyDir, 'settings.json'), JSON.stringify({}))
  const helpWithLogin = 'Usage of agy:\n\nAvailable subcommands:\n  login           Sign in to your account\n  usage           Show account quota usage\n'
  assert.equal(antigravityListsSubcommand(helpWithLogin, 'login'), true)
  const calls: string[] = []
  const runWithLogin = (statusText: string) => readCliLimits('antigravity', '1.6.7', { ANTIGRAVITY_GEMINI_DIR: dir }, async (args) => {
    calls.push(args.join(' '))
    if (args[0] === '--help') return helpWithLogin
    if (args[0] === 'usage' && args[1] === '--help') return '  --json  Shorthand\n'
    if (args[0] === 'usage') return ''
    if (args[0] === 'login' && args[1] === '--status') return statusText
    return ''
  }, () => NOW)

  const signedOut = await runWithLogin('Not signed in.\n')
  assert.equal(signedOut.staleReason, 'signed-out')
  assert.deepEqual(calls, ['--help', 'usage --help', 'usage --json', 'login --status'])

  calls.length = 0
  await assert.rejects(runWithLogin('Signed in as dev@example.com (Google OAuth).\n'), /did not report/)
  assert.deepEqual(calls, ['--help', 'usage --help', 'usage --json', 'login --status'])
})

test('a check reads help from stderr, keeps errors out of the answer, stops on time and leaves no folder', async t => {
  const env = { ...process.env, ...await home(t) }
  const left = async () => (await readdir(tmpdir())).filter(name => name.startsWith('copilot-desktop-limits-'))
  const before = await left()
  const program = (code: string) => ({ command: process.execPath, prefixArgs: ['-e', code, '--'], pathAdditions: [], version: '1.6.5' })
  const agy = `const a = process.argv.slice(1).join(' ')
    if (a.endsWith('--help')) console.error(${JSON.stringify(HELP + '  --json  Shorthand')})
    else { console.error('{"command":"noise"}'); console.log(JSON.stringify({ command: { name: 'usage', data: { groups: [{ buckets: [{ id: '3p-5h', remaining_fraction: 0.25 }] }] } } })) }`
  const snapshot = await checkCliLimits('antigravity', program(agy), env, AbortSignal.timeout(30_000))
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.remainingPercent]), [['3p-5h', 25]])
  await assert.rejects(checkCliLimits('antigravity', program('setInterval(() => {}, 1000)'), env, AbortSignal.timeout(500)), /too long/)
  assert.deepEqual((await left()).filter(name => !before.includes(name)), [])
})
