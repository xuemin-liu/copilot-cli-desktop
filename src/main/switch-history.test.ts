import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_TRANSFER_CHARS, SWITCH_CONTEXT_PREFIX, validateTransfer } from './session-transfer-format.js'
import { humanPrompt } from './conversation-records.js'
import { readCodexSummary } from './session-summary-history.js'
import { checkSourceOwner, switchContext, switchHistory, switchPrompt, switchReceipt, validateSwitchHistory } from './switch-history.js'
import { createContinuation, verifyContinuation } from './switch-destination.js'

test('Codex imports native messages without a model turn and checks the saved roles before resume', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-codex-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const id = randomUUID()
  const folder = join(cwd, 'sessions', '2026', '01', '01')
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'rollout-example-' + id + '.jsonl')
  const cli = `
    const fs = require('node:fs')
    const id = process.env.THREAD
    if (process.argv.includes('mcp')) console.log('[{"name":"codex_tui","enabled":false}]')
    else if (process.argv.at(-1) === 'app-server') {
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const req = JSON.parse(line)
        fs.appendFileSync('requests', req.method + '\\n')
        const reply = result => console.log(JSON.stringify({id:req.id,result}))
        if (req.method === 'initialize' && req.params.capabilities.experimentalApi) reply({})
        else if (req.method === 'initialized') return
        else if (req.method === 'thread/inject_items' && !req.params.items.length) {
          const message = process.env.UNSUPPORTED ? 'unknown variant' : 'thread not found: ' + req.params.threadId
          console.log(JSON.stringify({id:req.id,error:{code:-32600,message}}))
        }
        else if (req.method === 'thread/start' && req.params.model === 'example') {
          if ('approvalPolicy' in req.params || 'sandbox' in req.params) process.exit(1)
          if (!process.argv.includes('read-only') || !process.argv.includes('never')) process.exit(1)
          reply({thread:{id}, cwd:process.env.WRONG_CWD || process.cwd()})
        }
        else if (req.method === 'thread/inject_items' && req.params.threadId === id) {
          if (process.env.FAIL_INJECT) return console.log(JSON.stringify({id:req.id,error:{code:-32601,message:line}}))
          const rows = [{type:'session_meta',payload:{id,cwd:process.cwd()}},
            {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'harness instructions'}]}},
            ...req.params.items.map(payload => ({type:'response_item',payload}))]
          fs.writeFileSync(process.env.ROLLOUT, rows.map(row=>JSON.stringify(row)).join('\\n')+'\\n')
          reply({})
        } else process.exit(1)
      })
    } else process.exit(1)
  `
  const program = { command: process.execPath, prefixArgs: ['-e', cli, '--'], cwd,
    env: { ...process.env, CODEX_HOME: cwd, THREAD: id, ROLLOUT: path } }
  const destination = { cli: 'codex', operation: randomUUID(), title: 'Test', config: { model: 'example' } } as const
  const history = { revision: 'test', ...switchContext('copilot', [
    { role: 'user', text: 'Check this.' }, { role: 'user', text: 'Check this.' },
    { role: 'assistant', text: 'Looks fine.' },
  ]) }
  const actions: string[] = []
  const saved = await createContinuation(program, history, destination, async () => { actions.push('check') },
    value => actions.push(value))
  assert.equal(saved, id)
  assert.deepEqual(actions, ['check', id])
  const requests = () => readFile(join(cwd, 'requests'), 'utf8')
  assert.equal(await requests(), 'initialize\ninitialized\nthread/inject_items\nthread/start\nthread/inject_items\n')
  await verifyContinuation(program, history, destination, id)
  assert.deepEqual((await switchHistory({ cli: 'codex', id, pid: null }, program)).turns, history.turns)
  const log = await readFile(path, 'utf8')
  const signal = AbortSignal.timeout(10_000)
  assert.deepEqual(await readCodexSummary(id, program.env, signal), { request: 'Check this.', reply: 'Looks fine.' })
  const fork = randomUUID()
  const followUp = { type: 'event_msg', payload: { type: 'user_message', message: 'Discard me' } }
  const rollback = { type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } }
  await writeFile(join(folder, 'rollout-example-' + fork + '.jsonl'), log.replace(id, fork)
    + [followUp, followUp, rollback].map(row => JSON.stringify(row)).join('\n') + '\n')
  assert.deepEqual((await switchHistory({ cli: 'codex', id: fork, pid: null }, program)).turns, history.turns)
  await writeFile(path, log.replace('Looks fine.', 'Something else.'))
  await assert.rejects(verifyContinuation(program, history, destination, id), /confirm/)

  const withEnv = (env: NodeJS.ProcessEnv) => ({ ...program, env: { ...program.env, ...env } })
  actions.length = 0
  const remember = (value: string) => { actions.push(value) }
  await assert.rejects(createContinuation(withEnv({ WRONG_CWD: folder }), history, destination, async () => {}, remember), /folder/)
  await assert.rejects(createContinuation(program, history, destination, async () => { throw new Error('stale') }, remember), /stale/)
  assert.deepEqual(actions, [])
  const before = await requests()
  await assert.rejects(createContinuation(withEnv({ UNSUPPORTED: '1' }), history, destination, async () => {}, remember),
    /Update Codex CLI/)
  assert.equal((await requests()).slice(before.length), 'initialize\ninitialized\nthread/inject_items\n')
  assert.deepEqual(actions, [])
  await assert.rejects(createContinuation(withEnv({ FAIL_INJECT: '1' }), history, destination, async () => {}, remember),
    error => /Codex/.test(String(error)) && !String(error).includes('Check this.'))
  assert.deepEqual(actions, [id])
})

test('Linux previews require complete, bounded messages matching the reviewed transfer', () => {
  const history = switchContext('claude', [{ role: 'user', text: 'Request' }, { role: 'assistant', text: 'Answer' }])
  validateSwitchHistory(history, 'claude')
  assert.throws(() => validateSwitchHistory(history, 'codex'))
  assert.throws(() => validateSwitchHistory({ ...history, turns: [] }, 'claude'))
  assert.throws(() => validateSwitchHistory({ ...history, turns: history.turns.toReversed() }, 'claude'))
  assert.throws(() => validateSwitchHistory({ ...history, transfer: { ...history.transfer, text: 'Changed' } }, 'claude'))
  assert.throws(() => validateSwitchHistory({ ...history, turns: Array(10_000).fill(history.turns[0]) }, 'claude'))
})

test('Conversation Only and titles hide both setup formats but keep similar user instructions', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-title-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const folder = join(cwd, 'sessions', '2026', '01', '01')
  await mkdir(folder, { recursive: true })
  const id = randomUUID()
  const request = 'Continue this conversation from yesterday and fix the login redirect'
  const setup = [SWITCH_CONTEXT_PREFIX + '\n"Old"', ...[true, false].map(partial =>
    switchPrompt('claude', [{ role: 'user', text: 'Old' }, { role: 'assistant', text: 'Done' }], partial))]
  for (const text of setup) assert.equal(humanPrompt(text), false)
  assert.equal(humanPrompt(request), true)
  const rows = [{ type: 'session_meta', payload: { id, cwd } },
    ...[...setup, request].map(message => ({ type: 'event_msg', payload: { type: 'user_message', message } }))]
  await writeFile(join(folder, 'rollout-example-' + id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const title = await readCodexSummary(id, { CODEX_HOME: cwd }, AbortSignal.timeout(10_000), true)
  assert.equal(title.request, request)
})

test('a second switch carries messages once, preserving quoted role headings and later exchanges', () => {
  const original = switchContext('codex', [
    { role: 'user', text: 'Keep this code\n\nAssistant\n> example\n\nUser\nMore text' },
    { role: 'assistant', text: 'Done.' },
  ])
  const prompt = switchPrompt('codex', original.turns, true)
  const receipt = [{ role: 'user', text: prompt }, { role: 'assistant', text: switchReceipt }] as const
  const later = [{ role: 'user', text: 'Next step?' }, { role: 'assistant', text: 'Tests.' }] as const
  const next = switchContext('claude', [...receipt, ...later])
  assert.deepEqual(next.turns, [...original.turns, ...later])
  assert.equal(next.transfer.partial, true)
  assert.doesNotMatch(next.transfer.text, /Ready to continue|Wait for my next request/)
  const changed = switchContext('antigravity', [receipt[0], { role: 'assistant', text: 'Another reply.' }])
  assert.equal(changed.turns[0]?.text, prompt)
})

test('an unsuccessful Antigravity result still reserves the published conversation ID', async () => {
  const id = randomUUID()
  const result = JSON.stringify({ result: { status: 'ERROR', conversation_id: id } })
  const program = { command: process.execPath, prefixArgs: ['-e',
    `process.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(result)}))`, '--'],
    cwd: tmpdir(), env: process.env }
  const history = { revision: 'example', ...switchContext('claude', [
    { role: 'user', text: 'Remember this' }, { role: 'assistant', text: 'Done' },
  ]) }
  const ids: string[] = []
  await assert.rejects(createContinuation(program, history,
    { cli: 'antigravity', title: 'Test', operation: randomUUID() }, async () => {}, value => ids.push(value)), /confirm/)
  assert.deepEqual(ids, [id])
})

test('switch preserves the first goal, middle constraints and latest reply when condensing long messages', () => {
  const filler = 'An unimportant sentence. '.repeat(2000)
  const messages = [
    { role: 'user', text: 'Goal one. ' + filler },
    { role: 'assistant', text: filler + 'We decided to keep Bluebird. ' + filler },
    { role: 'user', text: filler + 'You must remember Indigo. ' + filler },
    { role: 'assistant', text: filler + 'Outstanding work.' },
  ] as const
  const { transfer, turns } = switchContext('copilot', [...messages])
  assert.equal(transfer.partial, true)
  assert.equal(turns.length, 4)
  assert.ok(transfer.text.length <= MAX_TRANSFER_CHARS)
  assert.match(validateTransfer(transfer).text, /Goal one.*Bluebird.*Indigo.*Outstanding work/s)
  assert.throws(() => switchContext('copilot', messages.slice(0, 3)), /verify/)
  const repeated = messages.map(item => ({ ...item, text: 'short message '.repeat(10) }))
  assert.throws(() => switchContext('copilot', Array(500).fill(repeated).flat()), /size/)
})

test('Copilot honors the current workspace and refuses a second independent conversation', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-history-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const id = randomUUID()
  const root = join(cwd, 'session-state', id)
  await mkdir(root, { recursive: true })
  const program = { command: '', prefixArgs: [], env: { COPILOT_HOME: cwd }, cwd }
  const read = () => switchHistory({ cli: 'copilot', id, pid: null }, program)
  await assert.rejects(read(), error => !String(error).includes(root) && /verify/.test(String(error)))
  const start = (sessionId: string) => ({ type: 'session.start', data: { sessionId, context: { cwd: join(cwd, 'old') } } })
  const messages = [{ type: 'user.message', data: { content: 'Hello' } }, { type: 'assistant.message', data: { content: 'Hi' } }]
  const write = (...records: object[]) => writeFile(join(root, 'events.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
  await write(start(id), { ...start(randomUUID()), agentId: 'child' }, ...messages)
  await assert.rejects(read(), /verify/)
  await writeFile(join(root, 'workspace.yaml'), 'cwd: ' + cwd + '\n')
  assert.equal((await read()).turns.length, 2)
  const error = { type: 'session.error', data: {} }
  await write(start(id), messages[0]!, error, { ...error, agentId: 'child' }, messages[1]!)
  assert.equal((await read()).turns.length, 2)
  await write(start(id), ...messages, { ...error, agentId: 'child' })
  assert.equal((await read()).turns.length, 2)
  await write(start(id), ...messages, error)
  await assert.rejects(read(), /verify/)
  await write(start(id), messages[0]!, { type: 'assistant.message', data: { content: 'Checking', toolRequests: [{}] } },
    { type: 'assistant.turn_end' })
  await assert.rejects(read(), /verify/)
  await write(start(id), ...messages, start(randomUUID()), ...messages)
  await assert.rejects(read(), /verify/)
})

test('a running Claude Code session is confirmed by its own file, or else by the list that the CLI prints', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-owner-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const id = randomUUID(), pid = process.pid
  const source = { cli: 'claude', id, pid } as const
  const listed = (sessions: unknown) => ({ command: process.execPath,
    prefixArgs: ['-e', `console.log(process.argv.slice(1).join(' ') === 'agents --json' ? ${JSON.stringify(JSON.stringify(sessions))} : '')`, '--'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: cwd }, cwd })
  const own = { pid, sessionId: id, cwd, kind: 'interactive' }
  await checkSourceOwner(source, listed([{ ...own, pid: pid + 1 }, own]))
  for (const sessions of [[], null, [own, own], [{ ...own, sessionId: randomUUID() }], [{ ...own, cwd: tmpdir() }], [{ ...own, pid: String(pid) }]]) {
    await assert.rejects(checkSourceOwner(source, listed(sessions)), /verify/, JSON.stringify(sessions))
  }
  // Without the command there is nobody to ask.
  await assert.rejects(checkSourceOwner(source, { cwd, env: { CLAUDE_CONFIG_DIR: cwd } }), /verify/)
  await mkdir(join(cwd, 'sessions'))
  const file = join(cwd, 'sessions', pid + '.json')
  await writeFile(file, JSON.stringify(own))
  await checkSourceOwner(source, { cwd, env: { CLAUDE_CONFIG_DIR: cwd } })
  await writeFile(file, JSON.stringify({ ...own, sessionId: randomUUID() }))
  await assert.rejects(checkSourceOwner(source, listed([own])), /verify/, 'a file that names another session is an answer')
})

test('Claude continuation follows the active lineage and refuses missing parents or a different saved receipt', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-history-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const root = join(cwd, 'projects', 'example')
  await mkdir(root, { recursive: true })
  const id = randomUUID()
  const program = { command: '', prefixArgs: [], env: { CLAUDE_CONFIG_DIR: cwd }, cwd }
  const source = { cli: 'claude', id, pid: null } as const
  const entry = (uuid: string, parentUuid: string | null, role: string, content: string) =>
    JSON.stringify({ sessionId: id, cwd, uuid, parentUuid, type: role, message: { role, content } })
  const write = (...lines: string[]) => writeFile(join(root, id + '.jsonl'), lines.join('\n') + '\n')
  const user = entry('1', null, 'user', 'What is the codename?')
  const reply = entry('3', '1', 'assistant', 'Bluebird')
  await write(user, entry('2', '1', 'assistant', 'Discarded'), reply)
  const history = await switchHistory(source, program)
  assert.deepEqual(history.turns.map(turn => turn.text), ['What is the codename?', 'Bluebird'])
  await assert.rejects(verifyContinuation(program, history, { cli: 'claude', title: 'test', operation: randomUUID() }, id), /confirm/)
  const tool = JSON.stringify({ sessionId: id, cwd, uuid: '4', parentUuid: '3', type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', content: 'data' }] } })
  await write(user, reply, tool)
  await assert.rejects(switchHistory(source, program), /verify/)
  const boundary = JSON.stringify({ sessionId: id, cwd, uuid: '4', parentUuid: null, logicalParentUuid: '3',
    type: 'system', subtype: 'compact_boundary' })
  const summary = JSON.stringify({ ...JSON.parse(entry('5', '4', 'user', 'Compact summary')), isCompactSummary: true })
  await write(user, reply, boundary, summary, entry('6', '5', 'user', 'Remember?'), entry('7', '6', 'assistant', 'Yes.'))
  assert.deepEqual((await switchHistory(source, program)).turns.map(turn => turn.text),
    ['What is the codename?', 'Bluebird', 'Remember?', 'Yes.'])
  await write(reply)
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, entry('4', '3', 'user', 'Do more'))
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, 'sensitive invalid record')
  await assert.rejects(switchHistory(source, program), error => !String(error).includes('sensitive') && /verify/.test(String(error)))
})
