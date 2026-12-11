import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanCloseSummary, extractCloseSummaryContext } from './session-close-summary.js'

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
  )
  assert.deepEqual(extractCloseSummaryContext('copilot', log, log, id), {
    model: 'current-model', messages: [
      { role: 'user', text: 'Repair the build. [REDACTED]' },
      { role: 'assistant', text: 'The unit tests passed.' },
    ],
  })
  assert.equal(extractCloseSummaryContext('copilot', log, log, `${id}0`), null)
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
