import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConversationProjection } from './conversation-records.js'
import { projectConversation } from './conversation-turns.js'
import { validConversation } from './conversation-view.js'

const id = 'abcdefab-1234-4321-abcd-ef0123456789'
const question = 'Please explain\nthis example'
const answer = 'See [the docs](https://example.com)\n\n~~~ts\n  const n = 1\n~~~'
const completed = { prompts: [question], answer, state: 'complete' }
const pending = { prompts: [question], answer: null, state: 'pending' }
const interrupted = { ...pending, state: 'interrupted' }
const unavailable = { ...pending, state: 'unconfirmed' }

function expect(reader: ConversationProjection, ...turns: unknown[]) {
  const result = reader.snapshot()
  assert.deepEqual(result, { kind: 'ready', turns })
  assert.ok(validConversation(result))
  assert.doesNotMatch(JSON.stringify(result), /INTERNAL/)
}

function copilot() {
  const reader = projectConversation('copilot', id)
  const put = (type: string, data: object = {}, extra: object = {}) => reader.append({ type, data, ...extra })
  put('session.start', { sessionId: id, context: { cwd: '/repo' } })
  return { reader, put }
}

test('Copilot waits for the right interaction, a final non-tool message and its call end', () => {
  const { reader, put } = copilot()
  const user = (interactionId: string) => put('user.message', { content: question, interactionId })
  const final = { phase: 'final_answer', content: answer, interactionId: 'first', toolRequests: [] }
  put('user.message', { content: 'INTERNAL', source: 'system' })
  put('user.message', { content: 'INTERNAL', isAutopilotContinuation: true })
  put('user.message', { content: '[meeting INTERNAL', interactionId: 'internal' })
  put('assistant.turn_start', { turnId: 'setup' })
  put('assistant.message', { ...final, interactionId: 'internal', content: 'INTERNAL' })
  put('assistant.turn_end', { turnId: 'setup' })
  user('first')
  for (const message of [
    { content: 'INTERNAL' }, { ...final, phase: 'commentary' }, { ...final, interactionId: 'other' },
    { ...final, toolRequests: [{ tool: 'INTERNAL' }] }, { ...final, chunkCount: 2 }, { ...final, turnId: 'other' },
  ]) {
    put('assistant.turn_start', { turnId: 'one' })
    put('assistant.message', message)
    put('assistant.message', final, { agentId: 'child' })
    put('assistant.turn_end', { turnId: 'one' })
    expect(reader, pending)
  }
  put('assistant.turn_start', { turnId: 'two' })
  put('assistant.message', final)
  put('tool.execution_start', { content: 'INTERNAL' })
  put('assistant.turn_end', { turnId: 'two' })
  put('assistant.turn_start', { turnId: 'three' })
  put('assistant.message', final)
  expect(reader, pending)
  put('assistant.turn_end', { turnId: 'three' })
  put('session.resume')
  user('first')
  expect(reader, completed)
  user('second')
  put('assistant.turn_start', { turnId: 'four' })
  put('assistant.message', { ...final, interactionId: 'second' })
  put('abort')
  put('assistant.turn_end', { turnId: 'four' })
  user('third')
  put('session.error', { message: 'INTERNAL' })
  put('user.message', { content: question })
  expect(reader, completed, interrupted, { ...pending, state: 'error' }, unavailable)
  assert.throws(() => put('session.start', { sessionId: id }))
})

function codex() {
  const reader = projectConversation('codex', id)
  reader.append({ type: 'session_meta', payload: { cwd: '/repo', id, source: 'cli', thread_source: 'user' } })
  const send = (type: string, payload: object = {}) => reader.append({ type: 'event_msg', payload: { type, ...payload } })
  const message = (role: string, phase: string | undefined, text: string) => reader.append({
    type: 'response_item', payload: { type: 'message', role, phase, content: [{ type: 'output_text', text }] },
  })
  return { reader, send, message }
}

test('Codex keeps steering and repeated prompts, rolls back whole turns and discards tool and orphan output', () => {
  const { reader, send, message } = codex()
  const ask = (turn_id: string) => {
    send('task_started', { turn_id })
    send('item_completed', { item: { type: 'UserMessage', id: 'one', content: [{ type: 'text', text: question }] } })
    send('user_message', { message: question })
  }
  send('task_started', { turn_id: 'orphan' })
  message('user', undefined, 'INTERNAL')
  message('assistant', 'final_answer', 'INTERNAL')
  send('task_complete', { turn_id: 'orphan' })
  ask('a')
  message('assistant', 'commentary', 'INTERNAL')
  reader.append({ type: 'response_item', payload: { type: 'function_call_output', output: 'INTERNAL' } })
  send('user_message', { message: question })
  send('item_completed', { item: { type: 'UserMessage', id: 'two', content: [{ type: 'text', text: question }] } })
  reader.append({ type: 'compacted', payload: { message: 'INTERNAL' } })
  message('assistant', 'final_answer', answer)
  const prompts = [question, question]
  expect(reader, { ...pending, prompts })
  send('task_complete', { turn_id: 'a' })
  ask('b')
  message('assistant', 'commentary', 'INTERNAL')
  send('turn_aborted', { turn_id: 'b' })
  ask('c')
  message('assistant', undefined, 'INTERNAL')
  send('task_complete', { turn_id: 'c' })
  ask('d')
  message('assistant', 'final_answer', 'INTERNAL')
  send('task_complete', { turn_id: 'different' })
  expect(reader, { ...completed, prompts }, interrupted, unavailable, unavailable)
  ask('e')
  send('thread_rolled_back', { num_turns: 3 })
  expect(reader, { ...completed, prompts }, interrupted)
  ask('f')
  message('assistant', 'final_answer', answer)
  send('turn_complete', { turn_id: 'f' })
  ask('f')
  expect(reader, { ...completed, prompts }, interrupted, completed)
  assert.throws(() => send('thread_rolled_back', { num_turns: 30 }))
})

test('Codex rejects non-interactive sources or a different thread', () => {
  for (const meta of [{ id: 'other' }, { source: 'exec' }, { source: 'subagent' }, { source: { subagent: {} } },
    { agent_role: 'worker' }, { thread_source: 'guardian_review' }, { parent_thread_id: 'parent' }]) {
    assert.throws(() => projectConversation('codex', id).append({ type: 'session_meta', payload: { id, cwd: '/repo', ...meta } }))
  }
})

test('Codex uses stable item IDs on item-only rollouts and never attaches a control reply to earlier steering', () => {
  const { reader, send, message } = codex()
  const ask = (id: string) => send('item_completed', { item: { type: 'UserMessage', id, content: [{ type: 'text', text: question }] } })
  send('turn_started', { turn_id: 'a' })
  ask('1')
  ask('1')
  ask('2')
  message('assistant', 'final_answer', answer)
  send('turn_complete', { turn_id: 'a' })
  send('task_started', { turn_id: 'b' })
  send('user_message', { message: question })
  send('user_message', { message: '[meeting INTERNAL' })
  message('assistant', 'final_answer', 'INTERNAL')
  send('task_complete', { turn_id: 'b' })
  expect(reader, { ...completed, prompts: [question, question] }, unavailable)
})

function claude() {
  const reader = projectConversation('claude', id)
  let tip: string | null = null
  const append = (uuid: string, type: string, data: object) => {
    reader.append({ type, uuid, sessionId: id, cwd: '/repo', parentUuid: tip, ...data })
    tip = uuid
  }
  const user = (uuid: string, content: unknown, extra: object = {}) => append(uuid, 'user', { message: { role: 'user', content }, ...extra })
  const reply = (uuid: string, id: string, content: unknown, extra: object = {}) =>
    append(uuid, 'assistant', { message: { id, role: 'assistant', content, stop_reason: 'end_turn', ...extra } })
  return { reader, append, user, reply }
}

test('Claude follows the active branch and combines split answers, without tool, thinking or synthetic content', () => {
  const { reader, user, append, reply } = claude()
  const text = (text: string) => ({ type: 'text', text })
  user('a', question)
  reply('b', 'm', [text('INTERNAL')])
  reply('c', 'm', [{ type: 'tool_use' }])
  user('d', [{ type: 'tool_result' }, text('INTERNAL')])
  append('n', 'attachment', { attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'INTERNAL' } })
  expect(reader, pending)
  reply('e', 'm2', [{ type: 'thinking', thinking: 'INTERNAL' }])
  expect(reader, unavailable)
  reply('f', 'm2', [text(answer)])
  user('g', 'INTERNAL', { origin: { kind: 'task' } })
  reply('h', 'm3', [text('INTERNAL')])
  user('i', 'abandoned')
  reply('j', 'm4', [text('abandoned')])
  append('k', 'system', { parentUuid: null, subtype: 'compact_boundary', logicalParentUuid: 'h' })
  user('l', 'INTERNAL', { isCompactSummary: true })
  append('m', 'attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: question, promptId: 'queue' } })
  user('o', question, { promptId: 'queue' })
  reply('p', 'm5', [text('INTERNAL')], { stop_reason: 'tool_use' })
  user('q', '[Request interrupted by user for tool use]')
  user('r', question)
  reply('s', 'm6', [text('INTERNAL')], { model: '<synthetic>' })
  user('t', question)
  append('u', 'assistant', { isApiErrorMessage: true, message: { role: 'assistant', content: 'INTERNAL' } })
  reader.append({ sessionId: id, isSidechain: true, type: 'user', message: { content: 'INTERNAL' } })
  expect(reader, completed, interrupted, unavailable, { ...pending, state: 'error' })
})

test('Claude accepts typed and queued human input, but not task notifications or nonhuman origins', () => {
  const { reader, user, reply, append } = claude()
  const origin = { kind: 'human' }
  user('a', question, { origin, promptSource: 'typed' })
  reply('b', 'm1', answer)
  append('c', 'attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', origin, prompt: question, promptId: 'q' } })
  user('d', question, { origin, promptSource: 'queued', promptId: 'q' })
  user('e', question, { origin, promptSource: 'queued', promptId: 'q2' })
  reply('f', 'm2', answer)
  user('g', 'INTERNAL', { origin: { kind: 'agent' }, promptSource: 'typed' })
  reply('h', 'm3', 'INTERNAL')
  user('i', 'INTERNAL', { promptSource: 'task-notification' })
  reply('j', 'm4', 'INTERNAL')
  expect(reader, completed, { ...completed, prompts: [question, question] })
})

test('Claude tool-supplied skill instructions stay hidden without ending the human turn', () => {
  const { reader, user, reply } = claude()
  user('a', question)
  reply('b', 'm1', [{ type: 'tool_use', name: 'Skill', id: 'skill' }], { stop_reason: 'tool_use' })
  user('c', [{ type: 'tool_result', tool_use_id: 'skill', content: 'INTERNAL' }])
  user('d', 'INTERNAL', { isMeta: true, sourceToolUseID: 'skill' })
  expect(reader, pending)
  reply('e', 'm2', answer)
  user('f', 'INTERNAL', { isMeta: true })
  reply('g', 'm3', 'INTERNAL')
  expect(reader, completed)
})

const skill = '<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>'

test('Claude keeps a human slash skill and its final answer, without the attached instructions', () => {
  const { reader, user, reply } = claude()
  const origin = { kind: 'human' }
  const prompts = ['/review-pr 12\ncheck tests']
  user('a', question)
  reply('b', 'm1', answer)
  user('c', skill + '\n<command-args>12\ncheck tests</command-args>', { origin, promptSource: 'typed' })
  user('d', [{ type: 'text', text: 'INTERNAL skill instructions' }], { isMeta: true })
  expect(reader, completed, { ...pending, prompts })
  reply('e', 'm2', answer)
  user('f', skill, { origin })
  user('g', 'INTERNAL skill instructions', { isMeta: true })
  user('h', '[Request interrupted by user]')
  expect(reader, completed, { ...completed, prompts }, { ...interrupted, prompts: ['/review-pr'] })
})

test('Claude keeps local commands and injected skill exchanges out and only skips adjacent skill context', () => {
  const { reader, user, reply } = claude()
  user('a', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>INTERNAL</command-args>')
  user('b', '<local-command-stdout>INTERNAL</local-command-stdout>')
  user('c', skill, { origin: { kind: 'agent' } })
  reply('d', 'm1', 'INTERNAL')
  user('e', skill, { origin: { kind: 'human' }, promptSource: 'task-notification' })
  reply('f', 'm2', 'INTERNAL')
  user('g', skill + '\n<command-args></command-args>', { origin: { kind: 'human' } })
  user('h', 'INTERNAL skill instructions', { isMeta: true })
  user('i', 'INTERNAL automation', { isMeta: true })
  reply('j', 'm3', 'INTERNAL')
  user('k', question)
  reply('l', 'm4', answer)
  expect(reader, { ...unavailable, prompts: ['/review-pr'] }, completed)
})

test('Claude falls back for ambiguous skill records on the active branch', () => {
  for (const [text, extra] of [[skill, {}], [skill + '\n<command-args>INTERNAL', { origin: { kind: 'human' } }]] as const) {
    const { reader, user, reply } = claude()
    user('a', question)
    reply('b', 'm1', answer)
    user('c', text, extra)
    reply('d', 'm2', 'INTERNAL')
    assert.deepEqual(reader.snapshot(), { kind: 'unsupported' })
    user('e', question, { parentUuid: 'b' })
    expect(reader, completed, pending)
  }
})

test('Claude rejects missing parents, cycles, missing compaction links and unlinked messages', () => {
  for (const data of [{ parentUuid: 'absent' }, { parentUuid: 'a' }, { subtype: 'compact_boundary' }, { parentUuid: undefined }]) {
    const { reader, user } = claude()
    assert.throws(() => { user('a', question, data); reader.snapshot() })
  }
})

test('WSL response validation rejects raw records, excessive data and inconsistent answers', () => {
  for (const bad of [{ ...completed, raw: 'INTERNAL' }, { ...completed, state: 'pending' }, { ...completed, prompts: [] },
    { ...completed, answer: '\x1b[2J' }, { ...completed, answer: 'a'.repeat(100000) }]) {
    assert.equal(validConversation({ kind: 'ready', turns: [bad] }), false)
  }
  assert.equal(validConversation({ kind: 'ready', turns: [], path: '/path' }), false)
  assert.equal(validConversation({ kind: 'unverified', log: 'INTERNAL' }), false)
})
