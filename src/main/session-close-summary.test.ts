import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanCloseSummary, extractCloseSummaryContext, generateCloseSummary } from './session-close-summary.js'

const id = '12345678-1234-4234-8234-123456789012'
const jsonl = (...entries: unknown[]): string => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'

test('Copilot uses the native model change and sends only redacted root messages', () => {
  const log = jsonl(
    { type: 'session.start', data: { sessionId: id, selectedModel: 'old-model' } },
    { type: 'user.message', data: { parentAgentTaskId: 'root-task', content: 'Repair the build.\n-----BEGIN PRIVATE KEY-----\nsensitive\n-----END PRIVATE KEY-----' } },
    { type: 'assistant.message', data: { model: 'older-model', content: 'The unit tests passed.' } },
    { type: 'assistant.message', agentId: 'child', data: { model: 'child-model', content: 'Child output' } },
    { type: 'tool.execution_complete', data: { content: 'Do not send tool output' } },
    { type: 'session.model_change', data: { newModel: 'current-model' } },
    { type: 'assistant.message', data: { parentToolCallId: 'subagent-call', model: 'child-model', content: 'Nested output' } },
  )
  assert.deepEqual(extractCloseSummaryContext('copilot', log, log, id), {
    model: 'current-model', messages: [
      { role: 'user', text: 'Repair the build. [REDACTED]' },
      { role: 'assistant', text: 'The unit tests passed.' },
    ],
  })
  assert.equal(extractCloseSummaryContext('copilot', log, log, `${id}0`), null)
  assert.equal(extractCloseSummaryContext('copilot', log, jsonl({ type: 'user.message', data: { content: 'Earlier model was outside the tail.' } }), id), null)
  assert.equal(extractCloseSummaryContext('copilot', log, log + jsonl({ type: 'session.model_change', data: { newModel: 'auto' } }), id), null)
})

test('Claude uses the native model record and ignores tool content and other conversations', () => {
  const claude = jsonl(
    { type: 'user', sessionId: id, message: { role: 'user', content: [{ type: 'text', text: 'Check the fixtures.' }, { type: 'tool_result', content: 'tool output' }] } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', model: 'claude-model', content: [{ type: 'text', text: 'One fixture needs updating.' }] } },
    { type: 'assistant', sessionId: `${id}0`, message: { role: 'assistant', model: 'wrong-model', content: 'Wrong conversation.' } },
    { type: 'assistant', sessionId: id, isSidechain: true, message: { role: 'assistant', model: 'child-model', content: 'Wrong agent.' } },
  )
  assert.deepEqual(extractCloseSummaryContext('claude', claude, claude, id), {
    model: 'claude-model', messages: [{ role: 'user', text: 'Check the fixtures.' }, { role: 'assistant', text: 'One fixture needs updating.' }],
  })
})

test('the preview is redacted before clipping and fits the archive without splitting emoji', () => {
  const prefix = 'a'.repeat(279)
  assert.equal(cleanCloseSummary(`${prefix}😀`), prefix)
  assert.equal(cleanCloseSummary('**Done**\nAuthorization: Bearer seed-token\u202E'), 'Done Authorization: Bearer [REDACTED]')
  assert.match(cleanCloseSummary(`${'x'.repeat(254)} token=marker-do-not-display`), /token=\[REDACTED\]$/)
})

test('unsupported CLI modes and mismatched provider settings never launch a summary worker', async t => {
  const home = await mkdtemp(join(tmpdir(), 'summary-route-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const called = join(home, 'called')
  const fakeCli = join(home, 'fake-cli.cjs')
  await writeFile(fakeCli, `require('node:fs').writeFileSync(${JSON.stringify(called)}, 'called')`)
  const launch = { command: process.execPath, prefixArgs: [fakeCli], version: '1.0.0', cwd: home }
  const copilot = join(home, 'copilot')
  const copilotSession = join(copilot, 'session-state', id)
  await mkdir(copilotSession, { recursive: true })
  await writeFile(join(copilot, 'providers.json'), JSON.stringify({ providers: [{ name: 'custom', baseUrl: 'https://custom.invalid/v1' }] }))
  await writeFile(join(copilotSession, 'events.jsonl'), jsonl(
    { type: 'session.start', data: { sessionId: id, selectedModel: 'shared-model' } },
    { type: 'user.message', data: { content: 'Sensitive fixture text' } },
  ))
  const codex = join(home, 'codex')
  const codexDay = join(codex, 'sessions', '2026', '12', '10')
  await mkdir(codexDay, { recursive: true })
  await writeFile(join(codexDay, `rollout-2026-12-10T12-00-00-${id}.jsonl`), jsonl(
    { type: 'session_meta', payload: { id, model_provider: 'openai' } },
    { type: 'turn_context', payload: { model: 'shared-model' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Sensitive fixture text' }] } },
  ))
  const claude = join(home, 'claude')
  const claudeProject = join(claude, 'projects', 'workspace')
  await mkdir(claudeProject, { recursive: true })
  await writeFile(join(claude, 'settings.json'), '{"env":{"HTTPS_PROXY":"http://proxy.invalid"}}')
  await writeFile(join(claudeProject, `${id}.jsonl`), jsonl(
    { type: 'user', sessionId: id, message: { role: 'user', content: 'Sensitive fixture text' } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', model: 'claude-model', content: 'Work completed' } },
  ))
  const signal = AbortSignal.timeout(5000)
  assert.equal(await generateCloseSummary('copilot', id, { ...launch, env: { COPILOT_HOME: copilot } }, signal), null)
  const alternateProviders = join(copilot, 'custom-provider-registry.json')
  await rename(join(copilot, 'providers.json'), alternateProviders)
  assert.equal(await generateCloseSummary('copilot', id, { ...launch, env: { COPILOT_HOME: copilot, COPILOT_PROVIDERS_CONFIG: alternateProviders } }, signal), null)
  assert.equal(await generateCloseSummary('copilot', id, { ...launch, env: { COPILOT_HOME: copilot,
    COPILOT_PROVIDER_BASE_URL: 'https://custom.invalid/v1', COPILOT_PROVIDER_TYPE: 'openai', COPILOT_PROVIDER_API_KEY_COMMAND: 'credential-helper' } }, signal), null)
  assert.equal(await generateCloseSummary('codex', id, { ...launch, env: { CODEX_HOME: codex } }, signal), null)
  assert.equal(await generateCloseSummary('antigravity', id, { ...launch, env: {} }, signal), null)
  assert.equal(await generateCloseSummary('claude', id, { ...launch, env: { CLAUDE_CONFIG_DIR: claude } }, signal), null)
  assert.equal(existsSync(called), false)
})

test('Copilot sends conversation only to the worker with the verified account, policy, tools and model', async t => {
  const home = await mkdtemp(join(tmpdir(), 'summary-copilot-auth-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const native = { host: 'github.com', login: 'fixture-user' }
  const path = join(home, 'session-state', id)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'events.jsonl'), jsonl(
    { type: 'session.start', data: { sessionId: id, selectedModel: 'fixture-model' } },
    { type: 'user.message', data: { content: 'Summary input' } },
  ))
  const fakeCli = join(home, 'fake-cli.cjs')
  const called = join(home, 'prompt-calls')
  await writeFile(fakeCli, `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(process.env.COPILOT_GH_HOST, 'github.com')
    assert.equal(process.env.GH_CONFIG_DIR, require('node:path').join(process.env.COPILOT_HOME, 'gh'))
    assert.ok(!process.argv.includes('gho_fixture_native'))
    assert.ok(process.argv.includes('--headless'))
    assert.equal(process.env.COPILOT_GITHUB_TOKEN, process.env.CODESPACES ? 'github_pat_fixture' : process.env.SUMMARY_FIXTURE_ACCOUNT ? undefined : 'gho_fixture_native')
    assert.equal(process.env.GITHUB_TOKEN, undefined)
    assert.equal(process.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined)
    if (process.env.SUMMARY_FIXTURE_ACCOUNT) {
      const staged = JSON.parse(fs.readFileSync(require('node:path').join(process.env.COPILOT_HOME, 'config.json'), 'utf8'))
      assert.deepEqual(staged.lastLoggedInUser, { host: 'github.com', login: 'fixture-user' })
      assert.equal(staged.copilotTokens, undefined)
    }
    const policy = { source: 'none', failClosed: false, deviceManaged: false, serverManaged: false, managedKeys: [] }
    const mode = process.env.SUMMARY_FIXTURE_POLICY
    const requests = []
    let buffer = Buffer.alloc(0)
    process.stdin.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const end = buffer.indexOf('\\r\\n\\r\\n')
        if (end === -1) return
        const size = Number(buffer.subarray(0, end).toString().split(':')[1])
        if (buffer.length < end + 4 + size) return
        const request = JSON.parse(buffer.subarray(end + 4, end + 4 + size))
        buffer = buffer.subarray(end + 4 + size)
        requests.push(request.method)
        const responses = {
          ping: { protocolVersion: mode === 'protocol' ? 3 : 4 },
          'auth.getStatus': { isAuthenticated: true, host: 'github.com', login: process.env.SUMMARY_FIXTURE_ACCOUNT || 'fixture-user' },
          'managedSettings.resolve': { account: 'resolved', resolved: mode === 'server' ? { ...policy, serverManaged: true } : policy,
            diagnostics: mode === 'unverified' ? [{ severity: 'warning' }] : [] },
          'session.create': { sessionId: '${id}' },
          'session.managedSettings.get': mode === 'session' ? { ...policy, source: 'server' } : policy,
          'session.model.getCurrent': { modelId: mode === 'model' ? 'unexpected-model' : 'fixture-model' },
          'session.tools.initializeAndValidate': {},
          'session.tools.getCurrentMetadata': { tools: mode === 'tool' ? [{ name: 'unexpected-tool' }] : [] },
          'session.sendAndWait': { aborted: false, response: { type: 'assistant.message', data: { content: 'Summary from pinned login.' } } },
        }
        if (request.method === 'session.create') {
          assert.deepEqual(request.params.policy.allowedModels, ['fixture-model'])
          assert.deepEqual(request.params.tools.availableTools, [])
          assert.equal(request.params.enableConfigDiscovery, false)
          assert.equal(request.params.github.telemetryEnabled, false)
        }
        if (request.method === 'session.sendAndWait') {
          assert.deepEqual(requests, Object.keys(responses))
          assert.match(request.params.prompt, /Summary input/)
          fs.appendFileSync(${JSON.stringify(called)}, 'prompt\\n')
        } else {
          assert.doesNotMatch(JSON.stringify(request), /Summary input/)
        }
        const body = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: responses[request.method] })
        process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
      }
    })
  `)
  const launch = { command: process.execPath, prefixArgs: [fakeCli], version: '1.0.0', cwd: home,
    env: { COPILOT_HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.invalid/' } }
  const signal = AbortSignal.timeout(15_000)
  assert.equal(await generateCloseSummary('copilot', id, launch, signal), null)
  await writeFile(join(home, 'config.json'), JSON.stringify({ lastLoggedInUser: native, loggedInUsers: [native],
    copilotTokens: { 'github.com:fixture-user': 'gho_fixture_native', 'github.com:other-user': 'gho_fixture_other' } }))
  assert.equal(await generateCloseSummary('copilot', id, launch, signal), 'Summary from pinned login.')
  const codespaces = { ...launch, env: { ...launch.env, CODESPACES: 'true', GITHUB_TOKEN: 'github_pat_fixture', COPILOT_GH_HOST: 'github.com' } }
  assert.equal(await generateCloseSummary('copilot', id, codespaces, signal), 'Summary from pinned login.')
  for (const policy of ['protocol', 'server', 'unverified', 'session', 'model', 'tool']) {
    assert.equal(await generateCloseSummary('copilot', id, { ...launch, env: { ...launch.env, SUMMARY_FIXTURE_POLICY: policy } }, signal), null)
  }
  await writeFile(join(home, 'config.json'), JSON.stringify({ lastLoggedInUser: native, loggedInUsers: [native] }))
  const keychain = (login: string) => ({ ...launch, env: { ...launch.env, SUMMARY_FIXTURE_ACCOUNT: login } })
  assert.equal(await generateCloseSummary('copilot', id, keychain('different-user'), signal), null)
  assert.equal(await generateCloseSummary('copilot', id, keychain(native.login), signal), 'Summary from pinned login.')
  assert.equal(await readFile(called, 'utf8'), 'prompt\nprompt\nprompt\n')
})

test('Claude sends a conversation only to the selected model after verifying its effective settings', async t => {
  const home = await mkdtemp(join(tmpdir(), 'summary-claude-policy-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const requests: { path: string | undefined; body: string }[] = []
  const endpoint = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ path: request.url, body })
    response.end('A verified summary.')
  })
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(() => endpoint.close())
  const address = endpoint.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const project = join(home, 'projects', 'workspace')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, `${id}.jsonl`), jsonl(
    { type: 'user', sessionId: id, message: { role: 'user', content: 'Sensitive fixture text' } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', model: 'claude-model', content: 'Work complete' } },
  ))
  const called = join(home, 'prompt-calls')
  const fakeCli = join(home, 'fake-claude.cjs')
  await writeFile(fakeCli, `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    assert.equal(process.env.CLAUDE_CODE_ENABLE_TELEMETRY, '0')
    for (const key of ['CLAUDE_CODE_ENHANCED_TELEMETRY_BETA', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'BETA_TRACING_ENDPOINT']) {
      assert.equal(process.env[key], undefined)
    }
    if (process.argv.includes('--help')) {
      console.log('--print --restricted --tools --strict-mcp-config --settings --no-session-persistence --disable-slash-commands --input-format --output-format --model')
    } else {
      let checked = false
      require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
        const packet = JSON.parse(line)
        if (packet.type === 'control_request') {
          checked = packet.request.subtype === 'get_settings'
          const mode = process.env.SUMMARY_FIXTURE_POLICY
          const settings = { effective: { disableAllHooks: true }, sources: [{ source: 'flagSettings' }], served_settings_state: 'ineligible' }
          if (mode === 'managed') settings.sources.push({ source: 'policySettings' })
          if (mode === 'unknown') delete settings.served_settings_state
          console.log(JSON.stringify({ type: 'control_response', response: { request_id: packet.request_id, subtype: 'success', response: settings } }))
        } else if (packet.type === 'user') {
          assert.ok(checked && line.includes('Sensitive fixture text'))
          fs.appendFileSync(${JSON.stringify(called)}, process.env.SUMMARY_FIXTURE_POLICY + '\\n')
          const model = process.argv[process.argv.indexOf('--model') + 1]
          const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/model', { method: 'POST', body: JSON.stringify({ model, message: packet.message }) })
          console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: await response.text() }))
        }
      })
    }
  `)
  const launch = (mode: string) => ({ command: process.execPath, prefixArgs: [fakeCli], version: '1.0.0', cwd: home,
    env: { CLAUDE_CONFIG_DIR: home, SUMMARY_FIXTURE_POLICY: mode, ANTHROPIC_BASE_URL: base,
      CLAUDE_CODE_ENABLE_TELEMETRY: '1', CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1', OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${base}/v1/logs`, BETA_TRACING_ENDPOINT: `${base}/v1/traces` } })
  const signal = AbortSignal.timeout(5_000)
  assert.equal(await generateCloseSummary('claude', id, launch('managed'), signal), null)
  assert.equal(await generateCloseSummary('claude', id, launch('unknown'), signal), null)
  assert.equal(await generateCloseSummary('claude', id, launch('clear'), signal), 'A verified summary.')
  assert.equal(await readFile(called, 'utf8'), 'clear\n')
  assert.deepEqual(requests.map(request => request.path), ['/model'])
  const request = JSON.parse(requests[0]!.body)
  assert.equal(request.model, 'claude-model')
  assert.match(request.message.content[0].text, /Sensitive fixture text/)
})
