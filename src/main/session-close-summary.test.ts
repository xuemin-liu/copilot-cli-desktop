import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('Claude and Codex use their native model records and ignore tool content and other conversations', () => {
  const claude = jsonl(
    { type: 'user', sessionId: id, message: { role: 'user', content: [{ type: 'text', text: 'Check the fixtures.' }, { type: 'tool_result', content: 'tool output' }] } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', model: 'claude-model', content: [{ type: 'text', text: 'One fixture needs updating.' }] } },
    { type: 'assistant', sessionId: `${id}0`, message: { role: 'assistant', model: 'wrong-model', content: 'Wrong conversation.' } },
    { type: 'assistant', sessionId: id, isSidechain: true, message: { role: 'assistant', model: 'child-model', content: 'Wrong agent.' } },
  )
  assert.deepEqual(extractCloseSummaryContext('claude', claude, claude, id), {
    model: 'claude-model', messages: [{ role: 'user', text: 'Check the fixtures.' }, { role: 'assistant', text: 'One fixture needs updating.' }],
  })
  const codex = jsonl(
    { type: 'session_meta', payload: { id, model_provider: 'openai' } },
    { type: 'turn_context', payload: { model: 'codex-model' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the fixtures.' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'Do not send tool output' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One fixture needs updating.' }] } },
  )
  assert.deepEqual(extractCloseSummaryContext('codex', codex, codex, id), {
    model: 'codex-model', messages: [{ role: 'user', text: 'Check the fixtures.' }, { role: 'assistant', text: 'One fixture needs updating.' }],
  })
  assert.equal(extractCloseSummaryContext('codex', codex.replace('openai', 'another-provider'), codex, id), null)
})

test('the preview is redacted before clipping and fits the archive without splitting emoji', () => {
  const prefix = 'a'.repeat(279)
  assert.equal(cleanCloseSummary(`${prefix}😀`), prefix)
  assert.equal(cleanCloseSummary('**Done**\nAuthorization: Bearer seed-token\u202E'), 'Done Authorization: Bearer [REDACTED]')
  assert.match(cleanCloseSummary(`${'x'.repeat(254)} token=marker-do-not-display`), /token=\[REDACTED\]$/)
})

test('native provider settings that cannot carry over never launch a summary worker', async t => {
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
  await writeFile(join(codex, 'config.toml'), '"openai_base_url" = "https://custom.invalid/v1"\n')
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
  assert.equal(await generateCloseSummary('codex', id, { ...launch, env: { CODEX_HOME: codex } }, signal), null)
  assert.equal(await generateCloseSummary('claude', id, { ...launch, env: { CLAUDE_CONFIG_DIR: claude } }, signal), null)
  assert.equal(existsSync(called), false)
})

test('a saved Copilot login is pinned and the worker skips generation without a verified account', async t => {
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
    if (process.argv.includes('--headless')) {
      const staged = JSON.parse(fs.readFileSync(require('node:path').join(process.env.COPILOT_HOME, 'config.json'), 'utf8'))
      assert.deepEqual(staged.lastLoggedInUser, { host: 'github.com', login: 'fixture-user' })
      assert.equal(staged.copilotTokens, undefined)
      process.stdin.on('data', () => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
          isAuthenticated: true, authType: 'user', host: 'github.com', login: process.env.SUMMARY_FIXTURE_ACCOUNT,
        } })
        process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
      })
    } else if (process.argv.includes('--help')) {
      console.log('--model --output-format --available-tools --disable-builtin-mcps --no-custom-instructions --no-ask-user --sync-session --trust-folder')
    } else {
      assert.equal(process.env.COPILOT_GITHUB_TOKEN, process.env.CODESPACES ? 'github_pat_fixture' : process.env.SUMMARY_FIXTURE_ACCOUNT ? undefined : 'gho_fixture_native')
      assert.equal(process.env.GITHUB_TOKEN, undefined)
      fs.appendFileSync(${JSON.stringify(called)}, 'prompt\\n')
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'Summary from pinned login.' } }))
      console.log(JSON.stringify({ type: 'result' }))
    }
  `)
  const launch = { command: process.execPath, prefixArgs: [fakeCli], version: '1.0.0', cwd: home, env: { COPILOT_HOME: home } }
  const signal = AbortSignal.timeout(5000)
  assert.equal(await generateCloseSummary('copilot', id, launch, signal), null)
  await writeFile(join(home, 'config.json'), JSON.stringify({ lastLoggedInUser: native, loggedInUsers: [native],
    copilotTokens: { 'github.com:fixture-user': 'gho_fixture_native', 'github.com:other-user': 'gho_fixture_other' } }))
  assert.equal(await generateCloseSummary('copilot', id, launch, signal), 'Summary from pinned login.')
  const codespaces = { ...launch, env: { ...launch.env, CODESPACES: 'true', GITHUB_TOKEN: 'github_pat_fixture', COPILOT_GH_HOST: 'github.com' } }
  assert.equal(await generateCloseSummary('copilot', id, codespaces, signal), 'Summary from pinned login.')
  await writeFile(join(home, 'config.json'), JSON.stringify({ lastLoggedInUser: native, loggedInUsers: [native] }))
  const keychain = (login: string) => ({ ...launch, env: { ...launch.env, SUMMARY_FIXTURE_ACCOUNT: login } })
  assert.equal(await generateCloseSummary('copilot', id, keychain('different-user'), signal), null)
  assert.equal(await generateCloseSummary('copilot', id, keychain(native.login), signal), 'Summary from pinned login.')
  assert.equal(await readFile(called, 'utf8'), 'prompt\nprompt\nprompt\n')
})

test('Claude receives a conversation only after its worker verifies hook-free effective settings', async t => {
  const home = await mkdtemp(join(tmpdir(), 'summary-claude-policy-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const project = join(home, 'projects', 'workspace')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, `${id}.jsonl`), jsonl(
    { type: 'user', sessionId: id, message: { role: 'user', content: 'Sensitive fixture text' } },
    { type: 'assistant', sessionId: id, message: { role: 'assistant', model: 'claude-model', content: 'Work complete' } },
  ))
  const called = join(home, 'prompt-calls')
  const fakeCli = join(home, 'fake-claude.cjs')
  await writeFile(fakeCli, `
    const fs = require('node:fs')
    if (process.argv.includes('--help')) {
      console.log('--print --restricted --tools --strict-mcp-config --settings --no-session-persistence --disable-slash-commands --input-format --output-format --model')
    } else {
      let checked = false
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const packet = JSON.parse(line)
        if (packet.type === 'control_request') {
          checked = packet.request.subtype === 'get_settings'
          const mode = process.env.SUMMARY_FIXTURE_POLICY
          const settings = { effective: { disableAllHooks: true }, sources: [{ source: 'flagSettings' }], served_settings_state: 'ineligible' }
          if (mode === 'managed') settings.sources.push({ source: 'policySettings' })
          if (mode === 'unknown') delete settings.served_settings_state
          console.log(JSON.stringify({ type: 'control_response', response: { request_id: packet.request_id, subtype: 'success', response: settings } }))
        } else if (packet.type === 'user') {
          require('node:assert/strict').ok(checked && line.includes('Sensitive fixture text'))
          fs.appendFileSync(${JSON.stringify(called)}, process.env.SUMMARY_FIXTURE_POLICY + '\\n')
          console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'A verified summary.' }))
        }
      })
    }
  `)
  const launch = (mode: string) => ({ command: process.execPath, prefixArgs: [fakeCli], version: '1.0.0', cwd: home,
    env: { CLAUDE_CONFIG_DIR: home, SUMMARY_FIXTURE_POLICY: mode } })
  const signal = AbortSignal.timeout(5_000)
  assert.equal(await generateCloseSummary('claude', id, launch('managed'), signal), null)
  assert.equal(await generateCloseSummary('claude', id, launch('unknown'), signal), null)
  assert.equal(await generateCloseSummary('claude', id, launch('clear'), signal), 'A verified summary.')
  assert.equal(await readFile(called, 'utf8'), 'clear\n')
})
