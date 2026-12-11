import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanCloseSummary, extractCloseSummaryContext, generateCloseSummary } from './session-close-summary.js'

const id = '12345678-1234-4234-8234-123456789012'
const jsonl = (...entries: unknown[]): string => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'

test('Copilot uses the native model change and sends only redacted root messages', () => {
  const log = jsonl(
    { type: 'session.start', data: { sessionId: id, selectedModel: 'old-model' } },
    { type: 'user.message', data: { content: 'Repair the build.\n-----BEGIN PRIVATE KEY-----\nsensitive\n-----END PRIVATE KEY-----' } },
    { type: 'assistant.message', data: { model: 'older-model', content: 'The unit tests passed.' } },
    { type: 'assistant.message', data: { parentAgentTaskId: 'child', model: 'child-model', content: 'Child output' } },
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

test('native Copilot routes and quoted Codex endpoint overrides never launch a summary worker', async t => {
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
  const signal = AbortSignal.timeout(5000)
  assert.equal(await generateCloseSummary('copilot', id, { ...launch, env: { COPILOT_HOME: copilot } }, signal), null)
  assert.equal(await generateCloseSummary('codex', id, { ...launch, env: { CODEX_HOME: codex } }, signal), null)
  assert.equal(existsSync(called), false)
})
