import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConversationProjection } from './conversation-records.js'
import { projectConversation } from './conversation-turns.js'
import { conversationView, MAX_TEXT, validConversation } from './conversation-view.js'

const id = 'abcdefab-1234-4321-abcd-ef0123456789'
const question = 'Please explain\nthis example'
const answer = 'See [the docs](https://example.com)\n\n~~~ts\n  const n = 1\n~~~'
const completed = { prompts: [question], updates: [], answer, state: 'complete' }
const pending = { prompts: [question], updates: [], answer: null, state: 'pending' }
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
  const updates: object[] = []
  // Only text from this interaction and call can be an update.
  for (const [message, said] of [
    [{ content: 'INTERNAL' }], [{ ...final, phase: 'commentary' }, true], [{ ...final, interactionId: 'other' }],
    [{ ...final, toolRequests: [{ tool: 'INTERNAL' }] }, true], [{ ...final, chunkCount: 2 }], [{ ...final, turnId: 'other' }],
  ] as const) {
    put('assistant.turn_start', { turnId: 'one' })
    put('assistant.message', message)
    put('assistant.message', final, { agentId: 'child' })
    put('assistant.turn_end', { turnId: 'one' })
    if (said) updates.push({ after: 1, text: answer })
    expect(reader, { ...pending, updates })
  }
  put('assistant.turn_start', { turnId: 'two' })
  put('assistant.message', final)
  put('tool.execution_start', { content: 'INTERNAL' })
  put('assistant.turn_end', { turnId: 'two' })
  put('assistant.turn_start', { turnId: 'three' })
  put('assistant.message', final)
  // A tool ran after the first one, so it was not final.
  updates.push({ after: 1, text: answer })
  expect(reader, { ...pending, updates })
  put('assistant.turn_end', { turnId: 'three' })
  put('session.resume')
  user('first')
  expect(reader, { ...completed, updates })
  user('second')
  put('assistant.turn_start', { turnId: 'four' })
  put('assistant.message', { ...final, interactionId: 'second' })
  put('abort')
  put('assistant.turn_end', { turnId: 'four' })
  user('third')
  put('session.error', { message: 'INTERNAL' })
  put('user.message', { content: question })
  expect(reader, { ...completed, updates }, { ...interrupted, updates: [{ after: 1, text: answer }] },
    { ...pending, state: 'error' }, unavailable)
  assert.throws(() => put('session.start', { sessionId: id }))
})

test('Copilot shows what it says between tools and keeps an unfinished final answer as an update', () => {
  const { reader, put } = copilot()
  const say = (content: string, extra: object = {}) => put('assistant.message', { content, interactionId: 'i', toolRequests: [], ...extra })
  put('user.message', { content: question, interactionId: 'i' })
  put('assistant.turn_start', { turnId: '1' })
  say('Looking.', { phase: 'commentary', toolRequests: [{ name: 'INTERNAL' }] })
  say('', { toolRequests: [{ name: 'INTERNAL' }] })
  say('INTERNAL half', { chunkCount: 2 })
  put('tool.execution_start', { content: 'INTERNAL' })
  put('assistant.turn_end', { turnId: '1' })
  put('assistant.turn_start', { turnId: '2' })
  say('Unmarked.')
  say('Done, I think.', { phase: 'final_answer' })
  put('tool.execution_start')
  put('assistant.turn_end', { turnId: '2' })
  const updates = ['Looking.', 'Unmarked.', 'Done, I think.'].map(text => ({ after: 1, text }))
  expect(reader, { ...pending, updates })
  put('assistant.turn_start', { turnId: '3' })
  say(answer, { phase: 'final_answer' })
  put('assistant.turn_end', { turnId: '3' })
  expect(reader, { ...completed, updates })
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
  message('assistant', 'commentary', 'Checking')
  reader.append({ type: 'response_item', payload: { type: 'function_call_output', output: 'INTERNAL' } })
  send('user_message', { message: question })
  send('item_completed', { item: { type: 'UserMessage', id: 'two', content: [{ type: 'text', text: question }] } })
  reader.append({ type: 'compacted', payload: { message: 'INTERNAL' } })
  message('assistant', 'final_answer', answer)
  const prompts = [question, question]
  const updates = [{ after: 1, text: 'Checking' }]
  expect(reader, { ...pending, prompts, updates })
  send('task_complete', { turn_id: 'a' })
  ask('b')
  send('turn_aborted', { turn_id: 'b' })
  ask('c')
  message('assistant', undefined, 'INTERNAL')
  send('task_complete', { turn_id: 'c' })
  ask('d')
  message('assistant', 'final_answer', 'Unconfirmed')
  send('task_complete', { turn_id: 'different' })
  expect(reader, { ...completed, prompts, updates }, interrupted, unavailable, { ...unavailable, updates: [{ after: 1, text: 'Unconfirmed' }] })
  ask('e')
  send('thread_rolled_back', { num_turns: 3 })
  expect(reader, { ...completed, prompts, updates }, interrupted)
  ask('f')
  message('assistant', 'final_answer', answer)
  send('turn_complete', { turn_id: 'f' })
  ask('f')
  expect(reader, { ...completed, prompts, updates }, interrupted, completed)
  assert.throws(() => send('thread_rolled_back', { num_turns: 30 }))
})

test('Codex answers steering prompts during one long turn, each below its own prompt', () => {
  const { reader, send, message } = codex()
  send('task_started', { turn_id: 'a' })
  message('assistant', 'commentary', 'INTERNAL before any prompt')
  for (const [prompt, reply] of [['Deliver it', 'Starting.'], ['Are you done?', 'No. CI is running.'], ['What is left?', 'Two issues.']] as const) {
    send('user_message', { message: prompt })
    message('developer', undefined, 'INTERNAL')
    message('assistant', 'commentary', reply)
    // The same message again on the event channel.
    send('agent_message', { message: reply, phase: 'commentary' })
    send('item_completed', { item: { type: 'AgentMessage', content: [{ type: 'Text', text: reply }], phase: 'commentary' } })
    reader.append({ type: 'response_item', payload: { type: 'reasoning', summary: 'INTERNAL' } })
  }
  message('assistant', 'final_answer', 'All merged.')
  send('user_message', { message: 'And the docs?' })
  const turn = { prompts: ['Deliver it', 'Are you done?', 'What is left?', 'And the docs?'], updates: [
    { after: 1, text: 'Starting.' }, { after: 2, text: 'No. CI is running.' }, { after: 3, text: 'Two issues.' }, { after: 3, text: 'All merged.' }] }
  const before = reader.snapshot()
  expect(reader, { ...pending, ...turn })
  message('assistant', 'final_answer', answer)
  send('task_complete', { turn_id: 'a' })
  expect(reader, { ...completed, ...turn })
  assert.deepEqual(before, { kind: 'ready', turns: [{ ...pending, ...turn }] }, 'an earlier view does not change')
})

test('Codex keeps updates valid when prompt events replace earlier prompt items', () => {
  const { reader, send, message } = codex()
  send('task_started', { turn_id: 'a' })
  for (const id of ['1', '2']) {
    send('item_completed', { item: { type: 'UserMessage', id, content: [{ type: 'text', text: question }] } })
    message('assistant', 'commentary', 'Reply ' + id)
  }
  send('user_message', { message: question })
  expect(reader, { ...pending, updates: [{ after: 1, text: 'Reply 1' }, { after: 1, text: 'Reply 2' }] })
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
  const updates = [{ after: 1, text: 'Reading' }]
  user('a', question)
  reply('b', 'm', [text('Reading')])
  reply('c', 'm', [{ type: 'tool_use' }])
  user('d', [{ type: 'tool_result' }, text('INTERNAL')])
  append('n', 'attachment', { attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'INTERNAL' } })
  expect(reader, { ...pending, updates })
  reply('e', 'm2', [{ type: 'thinking', thinking: 'INTERNAL' }])
  expect(reader, { ...unavailable, updates })
  reply('f', 'm2', [text(answer)])
  user('g', 'INTERNAL', { origin: { kind: 'task' } })
  reply('h', 'm3', [text('INTERNAL')])
  user('i', 'abandoned')
  reply('j', 'm4', [text('abandoned')])
  append('k', 'system', { parentUuid: null, subtype: 'compact_boundary', logicalParentUuid: 'h' })
  user('l', 'INTERNAL', { isCompactSummary: true })
  append('m', 'attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: question, promptId: 'queue' } })
  user('o', question, { promptId: 'queue' })
  reply('p', 'm5', [text('Stopping here')], { stop_reason: 'tool_use' })
  user('q', '[Request interrupted by user for tool use]')
  user('r', question)
  reply('s', 'm6', [text('INTERNAL')], { model: '<synthetic>' })
  user('t', question)
  append('u', 'assistant', { isApiErrorMessage: true, message: { role: 'assistant', content: 'INTERNAL' } })
  reader.append({ sessionId: id, isSidechain: true, type: 'user', message: { content: 'INTERNAL' } })
  expect(reader, { ...completed, updates }, { ...interrupted, updates: [{ after: 1, text: 'Stopping here' }] },
    unavailable, { ...pending, state: 'error' })
})

test('Claude answers queued prompts mid-turn and keeps an answer when the same turn goes on', () => {
  const { reader, user, append, reply } = claude()
  const text = (text: string) => ({ type: 'text', text })
  user('a', question)
  reply('b', 'm1', [text('Starting.'), { type: 'tool_use' }], { stop_reason: 'tool_use' })
  user('c', [{ type: 'tool_result', content: 'INTERNAL' }])
  append('d', 'attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Done?', promptId: 'q' } })
  reply('e', 'm2', [text('Not yet.')], { stop_reason: 'tool_use' })
  reply('f', 'm2', [{ type: 'tool_use' }], { stop_reason: 'tool_use' })
  user('g', [{ type: 'tool_result', content: 'INTERNAL' }])
  reply('h', 'm3', [text('First answer.')])
  const turn = { prompts: [question, 'Done?'], updates: [{ after: 1, text: 'Starting.' }, { after: 2, text: 'Not yet.' }] }
  expect(reader, { ...completed, ...turn, answer: 'First answer.' })
  reply('i', 'm4', [text(answer)])
  expect(reader, { ...completed, ...turn, updates: [...turn.updates, { after: 2, text: 'First answer.' }] })
})

test('Claude keeps the turn open when a message ends it without text and another one follows', () => {
  const start = () => {
    const session = claude()
    session.user('a', question)
    session.reply('b', 'm1', [{ type: 'thinking', thinking: 'INTERNAL' }])
    session.reply('c', 'm2', [{ type: 'text', text: 'Checking' }, { type: 'tool_use' }], { stop_reason: 'tool_use' })
    session.user('d', [{ type: 'tool_result', content: 'INTERNAL' }])
    return session
  }
  const updates = [{ after: 1, text: 'Checking' }]
  const running = start()
  expect(running.reader, { ...pending, updates })
  running.append('e', 'attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Done?', promptId: 'q' } })
  expect(running.reader, { ...pending, prompts: [question, 'Done?'], updates })
  running.reply('f', 'm3', answer)
  expect(running.reader, { ...completed, prompts: [question, 'Done?'], updates })
  const stopped = start()
  stopped.user('e', '[Request interrupted by user]')
  expect(stopped.reader, { ...interrupted, updates })
  const failed = start()
  failed.append('e', 'assistant', { isApiErrorMessage: true, message: { role: 'assistant', content: 'INTERNAL' } })
  expect(failed.reader, { ...pending, state: 'error', updates })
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
    { ...completed, answer: '\x1b[2J' }, { ...completed, answer: 'a'.repeat(100000) }, { ...completed, updates: undefined },
    ...[{ after: 0, text: 'x' }, { after: 2, text: 'x' }, { after: 1, text: ' ' }, { after: 1, text: 'x', raw: 'INTERNAL' }]
      .map(update => ({ ...completed, updates: [update] }))]) {
    assert.equal(validConversation({ kind: 'ready', turns: [bad] }), false)
  }
  assert.equal(validConversation({ kind: 'ready', turns: [], path: '/path' }), false)
  assert.equal(validConversation({ kind: 'unverified', log: 'INTERNAL' }), false)
})

test('Long histories drop the oldest updates, never a prompt or answer', () => {
  const big = 'a'.repeat(90_000)
  const update = (text: string) => ({ after: 1, text })
  const turn = { ...completed, state: 'complete' as const }
  const view = conversationView([{ ...turn, updates: [update('oldest'), update(big), update(big), update(big)] },
    { ...turn, updates: [update(big), update('bad \x1b[2J'), update('b'.repeat(100_000)), update(big), update(big)] }])
  assert.ok(view.kind === 'ready' && validConversation(view))
  assert.deepEqual(view.turns.map(item => item.updates.map(({ text }) => text.length)), [[90_000, 90_000], [90_000, 90_000, 90_000]])
  assert.deepEqual(view.turns.map(item => item.answer), [answer, answer])
  const many = conversationView([{ ...turn, updates: Array.from({ length: 2500 }, (_, i) => update('n' + i)) }])
  assert.ok(many.kind === 'ready')
  assert.deepEqual([many.turns[0]!.updates.length, many.turns[0]!.updates[0]!.text], [2000, 'n500'])
  const full = Array.from({ length: Math.floor(MAX_TEXT / big.length) + 1 }, () => ({ ...turn, prompts: [big] }))
  assert.deepEqual(conversationView(full), { kind: 'limit' })
})
