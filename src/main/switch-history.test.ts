import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_TRANSFER_CHARS, validateTransfer } from './session-transfer-format.js'
import { switchContext, switchHistory } from './switch-history.js'
import { verifyContinuation } from './switch-destination.js'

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
  await write(reply)
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, entry('4', '3', 'user', 'Do more'))
  await assert.rejects(switchHistory(source, program), /verify/)
  await write(user, reply, 'sensitive invalid record')
  await assert.rejects(switchHistory(source, program), error => !String(error).includes('sensitive') && /verify/.test(String(error)))
})
