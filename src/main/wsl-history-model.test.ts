import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { generateLinuxHistoryResult } from './session-close-summary.js'
import { historyModelMessages, readAntigravitySummary } from './session-summary-history.js'
import { readHistoryModel, validHistoryModel, type WslHistoryModel } from './wsl-history-model.js'
import { wslKey } from './wsl-location.js'

const id = 'bb656a7c-c55a-4ffa-86be-9039f27c6345'
const target = { guid: id, name: 'Ubuntu', root: '/home/test/work' }
const grant: WslHistoryModel = {
  location: wslKey(target), title: true, summary: true, auth: 'gh-cli', model: 'test-model', host: 'github.com', login: 'test',
}

test('WSL history requires an explicit model, account and operation bound to one distribution and folder', () => {
  assert.deepEqual(readHistoryModel({ ...grant, extra: 'discard' }, target), grant)
  assert.equal(readHistoryModel(grant, undefined), undefined)
  assert.equal(readHistoryModel(grant, { ...target, guid: id.replace(/^b/, 'a') }), undefined)
  assert.equal(readHistoryModel(grant, { ...target, root: '/home/test/other' }), undefined)
  for (const change of [
    { model: 'default' }, { model: 'synthetic' }, { model: '--flag' }, { model: 'test\nmodel' }, { model: '' },
    { auth: 'inherit' }, { title: 1 }, { title: false, summary: false }, { login: '' }, { login: 'foo@other' },
    { host: 'github.com.example.net' }, { host: 'https://github.com' }, { host: 'a.b.ghe.com' },
  ]) assert.equal(validHistoryModel({ ...grant, ...change }), false, JSON.stringify(change))
  assert.ok(validHistoryModel({ ...grant, model: 'auto', summary: false }))
  assert.ok(validHistoryModel({ ...grant, auth: 'copilot', host: 'example.ghe.com', title: false }))
})

const signal = () => AbortSignal.timeout(10_000)
const planted = 'ghp_' + 'z'.repeat(36)
const privateText = ' ' + planted + ' 1234567890 ~~~js\nPRIVATE_CODE\n~~~'
const request = 'Repair timer scheduling' + privateText
const reply = 'A timer fails' + privateText
const jsonl = async (file: string, rows: unknown[]) => {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, rows.map(row => JSON.stringify(row) + '\n').join(''))
}

test('both model operations receive bounded, filtered active turns for all four WSL history formats', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-model-text-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { COPILOT_HOME: home, CLAUDE_CONFIG_DIR: home, CODEX_HOME: home, ANTIGRAVITY_GEMINI_DIR: home }
  await jsonl(join(home, 'session-state', id, 'events.jsonl'), [
    { type: 'session.start', data: { sessionId: id } },
    { type: 'user.message', data: { content: request } },
    { type: 'user.message', data: { source: 'agent', content: 'PRIVATE_INJECTED' } },
    { type: 'assistant.message', data: { content: reply } },
    { type: 'assistant.message', data: { content: 'PRIVATE_CHILD', parentToolCallId: 'child' } },
  ])
  const claude = (role: string, content: string, model?: string) => ({ sessionId: id, type: role, message: { role, content, model } })
  await jsonl(join(home, 'projects', 'test', id + '.jsonl'), [
    claude('user', request), claude('assistant', reply),
    claude('user', '<command-name>/model</command-name><command-args>PRIVATE_MODEL</command-args>'),
    claude('user', '<local-command-stdout>PRIVATE_COMMAND</local-command-stdout>'),
    claude('assistant', 'PRIVATE_GENERATED', '<synthetic>'), { ...claude('assistant', 'PRIVATE_ERROR'), isApiErrorMessage: true },
  ])
  const codex = join(home, 'sessions', '2026', '12', '10', 'rollout-test-' + id + '.jsonl')
  const meta = { type: 'session_meta', payload: { id } }
  const user = (message: string) => ({ type: 'event_msg', payload: { type: 'user_message', message } })
  const rollback = { type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } }
  await jsonl(codex, [meta, user('PRIVATE_ROLLBACK'), rollback, user(request), {
    type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
  }])
  await jsonl(join(home, 'antigravity-cli', 'history.jsonl'), [
    { conversationId: id, display: '/model PRIVATE_COMMAND' }, { conversationId: id, display: request },
    { conversationId: 'other', display: 'PRIVATE_FOREIGN' },
  ])
  for (const cli of ['copilot', 'claude', 'codex', 'antigravity'] as const) {
    for (const action of ['summary', 'title'] as const) {
      const messages = await historyModelMessages(cli, id, env, action, signal())
      const label = cli + '/' + action
      assert.match(messages[0]?.text ?? '', /Repair timer scheduling/i, label)
      assert.doesNotMatch(JSON.stringify(messages), /ghp_|PRIVATE_|1234567890/, label)
      assert.ok(messages.length <= 16 && messages.every(({ text }) => text.length <= 280), label)
      if (cli === 'claude' || cli === 'copilot' || (cli === 'codex' && action === 'summary')) {
        assert.match(messages.find(m => m.role === 'assistant')?.text ?? '', /A timer fails/, label)
      }
    }
  }
  await jsonl(codex, [meta, user(request), rollback])
  assert.deepEqual(await historyModelMessages('codex', id, env, 'summary', signal()), [])
})

test('only a Linux root Antigravity session may use the filtered preview when the index and history are missing', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-model-index-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { ANTIGRAVITY_GEMINI_DIR: home }
  const folder = join(home, 'antigravity-cli')
  await mkdir(folder)
  const db = new DatabaseSync(join(folder, 'conversation_summaries.db'))
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id, preview, step_count, non_top_level, parent_conversation_id, nesting_depth)')
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, 2, 1, '', 0)").run(id, request)
    assert.deepEqual(await readAntigravitySummary(id, env, signal()), {})
    const checkPreview = async () => {
      for (const action of ['title', 'summary'] as const) {
        const input = await historyModelMessages('antigravity', id, env, action, signal())
        assert.match(input[0]?.text ?? '', /Repair timer scheduling/)
        assert.doesNotMatch(JSON.stringify(input), /ghp_|PRIVATE_|1234567890/)
      }
    }
    await checkPreview()
    const history = join(folder, 'history.jsonl')
    await jsonl(history, [{ conversationId: 'other', display: 'PRIVATE_FOREIGN' }])
    await checkPreview()
    // A filtered record for this conversation must still prevent resurrecting an older preview.
    await jsonl(history, [{ conversationId: id.toUpperCase(), display: '/logout' }])
    assert.deepEqual(await readAntigravitySummary(id, env, signal(), false, true), {})
    await rm(history)
    for (const update of ["parent_conversation_id='other'", 'nesting_depth=1', 'step_count=0', "preview='/logout PRIVATE_COMMAND'"]) {
      db.prepare("UPDATE conversation_summaries SET parent_conversation_id='', nesting_depth=0, step_count=2, " + update).run()
      assert.deepEqual(await historyModelMessages('antigravity', id, env, 'summary', signal()), [])
    }
  } finally { db.close() }
})

// No account or network. The child can only read the fixture mode and writes proof of each send and its private home.
const fixture = String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict')
const fs = require('node:fs')
const mode = fs.readFileSync(__dirname + '/mode', 'utf8')
const env = process.env
assert.equal(env.HOME, process.cwd())
assert.equal(env.TMPDIR, env.HOME)
assert.equal(env.COPILOT_HOME, env.HOME)
assert.equal(env.GH_PROMPT_DISABLED, '1')
assert.equal(env.GH_CONFIG_DIR, (mode === 'native' || mode === 'token' ? env.HOME : __dirname) + '/gh')
const host = mode === 'enterprise' ? 'example.ghe.com' : 'github.com'
assert.equal(env.COPILOT_GH_HOST, host)
assert.equal(env.GH_HOST, undefined)
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
  assert.equal(env[key], key + '-upper')
  assert.equal(env[key.toLowerCase()], key + '-lower')
}
assert.equal(env.NODE_EXTRA_CA_CERTS, '/etc/ssl/certs/ca-certificates.crt')
assert.equal(env.SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt')
assert.equal(env.SSL_CERT_DIR, '/etc/ssl/certs')
assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, undefined)
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_DESKTOP_MEETING_HELPER', 'COPILOT_MODEL']) assert.equal(env[key], undefined)
assert.equal(Boolean(env.COPILOT_GITHUB_TOKEN), mode === 'token')
assert.equal(JSON.parse(fs.readFileSync('settings.json')).disableAllHooks, true)
assert.ok(!process.argv.join(' ').includes('timer'))
fs.writeFileSync(__dirname + '/worker', JSON.stringify({ pid: process.pid, cwd: process.cwd() }))
const policy = { source: 'none', failClosed: false, deviceManaged: false, serverManaged: false, managedKeys: [] }
let authReads = 0
function handle({ method, id, params }) {
  if (method === 'auth.getStatus') authReads++
  const model = mode === 'auto' ? 'auto' : 'test-model'
  const authType = mode === 'native' ? 'user' : mode === 'token' ? 'env' : mode === 'foreign' ? 'api-key' : 'gh-cli'
  const results = {
    ping: { protocolVersion: mode === 'protocol' ? 3 : 4 },
    'auth.getStatus': { isAuthenticated: mode !== 'signed-out', authType, host: mode === 'host' ? 'http://github.com' : 'https://' + host.toUpperCase() + '/',
      login: mode === 'login' || (mode === 'switched' && authReads > 1) ? 'different' : 'TEST' },
    'managedSettings.resolve': { account: 'test', resolved: policy, diagnostics: mode === 'diagnostic' ? ['failure'] : [] },
    'session.create': { sessionId: '00000000-1111-4222-8333-444444444444' },
    'session.managedSettings.get': mode === 'policy' ? { ...policy, serverManaged: true } : policy,
    'session.model.getCurrent': { modelId: mode === 'model' ? 'different' : model },
    'session.tools.initializeAndValidate': {},
    'session.tools.getCurrentMetadata': { tools: mode === 'tool' ? ['shell'] : [] },
  }
  if (method === 'session.create') {
    assert.equal(params.model, model)
    assert.deepEqual(params.policy?.allowedModels, model === 'auto' ? undefined : [model])
    assert.deepEqual(params.tools.availableTools, [])
    assert.equal(params.enableConfigDiscovery, false)
    assert.equal(params.skills.enabled, false)
    assert.equal(params.hooks.enableRepositoryHooks, false)
    assert.equal(params.workingDirectory, env.HOME)
  }
  const out = { jsonrpc: '2.0', id, result: results[method] }
  if (method === 'session.sendAndWait') {
    assert.equal(authReads, 2)
    assert.match(params.prompt, /timer/)
    fs.writeFileSync(__dirname + '/sent', mode)
    if (mode === 'hang') return
    if (mode === 'quota') out.error = { message: 'quota PRIVATE_ERROR', code: 429 }
    else out.result = { aborted: false, response: { type: 'assistant.message', data: { content: 'Timer Repair' } } }
  }
  const response = JSON.stringify(out)
  process.stdout.write('Content-Length: ' + Buffer.byteLength(response) + '\r\n\r\n' + response)
}
let input = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  for (;;) {
    const end = input.indexOf('\r\n\r\n')
    if (end < 0) return
    const size = Number(/Content-Length: (\d+)/i.exec(input.toString('utf8', 0, end))[1])
    if (input.length < end + 4 + size) return
    handle(JSON.parse(input.toString('utf8', end + 4, end + 4 + size)))
    input = input.subarray(end + 4 + size)
  }
})
`

test('Linux history RPC checks sign-in twice, rejects unsafe routes before sending and removes every temporary home',
  { skip: process.platform !== 'linux' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'wsl-model-rpc-'))
    const original = process.env
    const file = (name: string) => join(home, name)
    process.env = {
      HOME: home, COPILOT_HOME: home, GH_CONFIG_DIR: file('gh'), PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      GH_TOKEN: 'unrelated', GITHUB_TOKEN: 'unrelated', COPILOT_GITHUB_TOKEN: 'unrelated',
      COPILOT_DESKTOP_MEETING_HELPER: 'unrelated', COPILOT_MODEL: 'unrelated',
      COPILOT_GH_HOST: 'wrong.example', GH_HOST: 'wrong.example', NODE_TLS_REJECT_UNAUTHORIZED: '0',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      SSL_CERT_DIR: '/etc/ssl/certs',
    }
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      process.env[key] = key + '-upper'
      process.env[key.toLowerCase()] = key + '-lower'
    }
    t.after(async () => {
      process.env = original
      await rm(home, { recursive: true, force: true })
    })
    await mkdir(file('gh'))
    const command = file('copilot')
    await writeFile(command, fixture, { mode: 0o700 })
    const sent = async () => readFile(file('sent'), 'utf8').catch(() => '')
    const ready = async (mode: string) => {
      await writeFile(file('mode'), mode)
      await rm(file('sent'), { force: true })
      await rm(file('worker'), { force: true })
    }
    const cleaned = async () => {
      const { pid, cwd } = JSON.parse(await readFile(file('worker'), 'utf8'))
      assert.match(cwd, /^\/tmp\/desktop-close-summary-/)
      await assert.rejects(stat(cwd), { code: 'ENOENT' })
      // POSIX process group termination returns after signalling. Allow Node to reap the child.
      for (let i = 0; i < 100 && await stat('/proc/' + pid).catch(() => null); i++) await delay(20)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
    const run = (selection = grant, cancel = signal(), verify = async () => {}) =>
      generateLinuxHistoryResult(command, selection, selection.title ? 'title' : 'summary', [{ role: 'user', text: 'Repair timer scheduling' }], cancel, verify)
    for (const mode of ['signed-out', 'foreign', 'host', 'login', 'switched', 'diagnostic', 'protocol', 'policy', 'model', 'tool', 'changed', 'quota']) {
      await ready(mode)
      const result = await run(grant, signal(), async () => { if (mode === 'changed') throw Error('PRIVATE_DETAILS') })
      const expected = ['signed-out', 'foreign', 'host', 'login', 'switched'].includes(mode) ? 'account'
        : ['policy', 'diagnostic'].includes(mode) ? 'policy' : mode === 'changed' ? 'changed' : 'unavailable'
      assert.deepEqual(result, { reason: expected }, mode)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/)
      assert.equal(await sent(), mode === 'quota' ? 'quota' : '', mode)
      await cleaned()
    }
    for (const mode of ['normal', 'auto', 'enterprise', 'native', 'token']) {
      await ready(mode)
      const native = mode === 'native' || mode === 'token'
      const account = { host: 'https://github.com/', login: 'test' }
      if (native) await writeFile(file('config.json'), JSON.stringify({
        lastLoggedInUser: account, loggedInUsers: [{ ...account, ...(mode === 'token' ? { token: 'gho_fixture' } : {}) }],
      }))
      const host = mode === 'enterprise' ? 'EXAMPLE.ghe.com' : 'github.com'
      assert.deepEqual(await run({ ...grant, host, model: mode === 'auto' ? mode : grant.model, title: !native, auth: native ? 'copilot' : 'gh-cli' }),
        { text: 'Timer Repair' }, mode)
      assert.equal(await sent(), mode)
      await cleaned()
    }
    await ready('native')
    assert.deepEqual(await run({ ...grant, auth: 'copilot', login: 'other' }), { reason: 'account' })
    await writeFile(file('config.json'), '{broken')
    assert.deepEqual(await run(), { reason: 'policy' })
    await rm(file('config.json'))
    await assert.rejects(run(grant, AbortSignal.abort()), { name: 'AbortError' })
    await writeFile(file('providers.json'), '')
    assert.deepEqual(await run(), { reason: 'policy' })
    await rm(file('providers.json'))
    await writeFile(file('settings.json'), JSON.stringify({ modelProviders: {} }))
    assert.deepEqual(await run(), { reason: 'policy' })
    await rm(file('settings.json'))
    process.env.COPILOT_PROVIDER_BASE_URL = 'https://example.invalid'
    assert.deepEqual(await run(), { reason: 'policy' })
    delete process.env.COPILOT_PROVIDER_BASE_URL
    await assert.rejects(stat(file('worker')), { code: 'ENOENT' })

    for (const timeout of [false, true]) {
      await ready('hang')
      const abort = new AbortController()
      const pending = run(grant, timeout ? AbortSignal.timeout(1500) : abort.signal)
      const rejected = assert.rejects(pending, { name: timeout ? 'TimeoutError' : 'AbortError' })
      if (!timeout) {
        for (let i = 0; i < 200 && !await sent(); i++) await delay(20)
        abort.abort()
      }
      await rejected
      assert.equal(await sent(), 'hang')
      await cleaned()
    }
  })
