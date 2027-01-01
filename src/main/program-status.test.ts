import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import headless from '@xterm/headless'
import { onTerminalData } from '../renderer/terminal-data.js'
import { bundledConsoleAvailable } from './bundled-console.js'
import { isConsoleAnswer, parseProgramStatus, shownScreenActivity } from './program-status.js'
import { PtySession } from './pty-session.js'
import type { PtyLike, SpawnOptions } from './pty-backend.js'
import { TerminalActivity } from './terminal-activity.js'

const report = (text: string) => `\x1b]7501;${text}\x1b\\`
const settle = () => delay(30)

test('a status report names one of the known states, and only for Claude Code', () => {
  for (const [state, shown] of [['working', 'working'], ['blocked', 'approval-needed'], ['idle', 'idle'], ['done', 'idle'], ['error', 'idle'], ['clear', null]] as const) {
    assert.equal(parseProgramStatus(`state=${state}:app=claude-code:msg=YT1i`), shown)
  }
  assert.equal(parseProgramStatus('state=working'), 'working')
  for (const text of ['', '?', 'state', 'state=asleep', 'state=working:app=other', 'state=constructor', `state=working:msg=${'A'.repeat(4096)}`]) {
    assert.equal(parseProgramStatus(text), undefined, text.slice(0, 40))
  }
})

test('the report is shown before what the screen looks like', () => {
  assert.equal(shownScreenActivity({ reportedActivity: 'idle', screenActivity: 'working' }), 'idle')
  assert.equal(shownScreenActivity({ screenActivity: 'working' }), 'working')
  assert.equal(shownScreenActivity({}), undefined)
})

test('only answers to the console count, and no keys', () => {
  for (const data of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[12;40R', '\x1b[?3;7R', '\x1b[1;1R', '\x1b[0n\x1b[5;5R']) assert.ok(isConsoleAnswer(data), JSON.stringify(data))
  for (const data of ['', 'a', '\r', '\x1b[A', '\x1b[1;2R', '\x1b[I', '\x1b[0nx', '\x1b]11;rgb:0/0/0\x07']) assert.ok(!isConsoleAnswer(data), JSON.stringify(data))
})

test('reports survive split output, replace each other, and end with a reset or the terminal', async () => {
  const seen: unknown[] = []
  const screen: TerminalActivity = new TerminalActivity('claude', { cols: 80, rows: 24 }, () => {}, () => seen.push(screen.reportedActivity))
  for (const chunk of ['\x1b]75', '01;state=wor', 'king:app=claude-code\x1b', '\\text']) { screen.output(chunk); await settle() }
  assert.equal(screen.reportedActivity, 'working')
  assert.equal(screen.activity, null, 'a report is never taken for what is on the screen')
  screen.output(report('state=working') + report('state=blocked:kind=permission') + report('state=nonsense'))
  await settle()
  screen.output('\x1bc')
  await settle()
  screen.output(report('state=idle'))
  await settle()
  screen.dispose()
  assert.deepEqual(seen, ['working', 'approval-needed', null, 'idle', null])
})

class Pty implements PtyLike {
  pid = 0
  written: string[] = []
  say: (data: string) => void = () => {}
  exit: (event: { exitCode: number }) => void = () => {}
  constructor(readonly passesQueries: boolean | undefined) {}
  onData(listener: (data: string) => void): void { this.say = listener }
  onExit(listener: (event: { exitCode: number }) => void): void { this.exit = listener }
  write(data: string): void { this.written.push(data) }
  resize(): void {}
  kill(): void { setImmediate(() => this.exit({ exitCode: 0 })) }
}

async function claude(passesQueries: boolean | undefined, reportsStatus = true) {
  const pty = new Pty(passesQueries)
  let options: SpawnOptions | undefined
  const session = new PtySession({ file: 'claude', args: [], cwd: process.cwd(), env: {}, sessionId: null, screenCli: 'claude', reportsStatus,
    monitorSessionPermissions: false, detectApprovals: false, spawnPty: (_file, _args, given) => { options = given; return pty } })
  await session.start()
  return { pty, session, options: options! }
}

test('a console that passes queries on gets each answer once, in order, and no window can add its own', async t => {
  const { pty, session, options } = await claude(true)
  t.after(() => session.stop())
  assert.equal(options.passQueries, true)
  pty.say('\x1b[c\x1b[3;5H\x1b]7501;')
  pty.say('?\x1b\\\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n')
  await settle()
  assert.deepEqual(pty.written, ['\x1b[?1;2c', report('?'), '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[3;5R', '\x1b[?3;5R'])
  pty.written.length = 0
  for (const data of ['\x1b[?1;2c', '\x1b[3;5R', '\x1b[1;2R', '\x1b[I', 'hello']) session.write(data)
  assert.deepEqual(pty.written, ['\x1b[1;2R', '\x1b[I', 'hello'])
})

test('first-row cursor replies arrive once in order and identical modified F3 keys still reach the program', async t => {
  const { pty, session } = await claude(true)
  t.after(() => session.stop())
  const terminal = new headless.Terminal({ allowProposedApi: true })
  t.after(() => terminal.dispose())
  const input = onTerminalData(terminal, (data, cursorReport) => {
    if (cursorReport && session.answeredByConsole(data, true)) return
    session.write(data)
  })
  t.after(() => input.dispose())
  const replies = Array.from({ length: 7 }, (_, i) => '\x1b[1;' + (i + 2) + 'R')
  const queries = replies.map(reply => reply.slice(0, -1) + 'H\x1b[6n').join('') + '\x1b[c'
  pty.say(queries)
  await settle()
  const expected = [...replies, '\x1b[?1;2c']
  assert.deepEqual(pty.written, expected, 'a hidden tab answers every position')
  await new Promise<void>(resolve => terminal.write(queries, resolve))
  assert.deepEqual(pty.written, expected, 'the window does not duplicate the answers')
  for (const key of replies) terminal.input(key, true)
  assert.deepEqual(pty.written, [...expected, ...replies])
})

test('a report reaches the session for display and changes nothing that decides about input', async t => {
  const { pty, session } = await claude(true)
  t.after(() => session.stop())
  let shown = 0, screens = 0
  session.on('reported-activity', () => { shown++ })
  session.on('screen-activity', () => { screens++ })
  pty.say(report('state=blocked:app=claude-code:kind=permission'))
  await settle()
  assert.equal(session.reportedActivity, 'approval-needed')
  assert.deepEqual([session.screenActivity, session.status, session.activity, shown, screens], [null, 'running', null, 1, 0])
})

test('the console built into Windows gets no answers from Desktop, and the window keeps giving its own', async t => {
  const { pty, session } = await claude(undefined)
  t.after(() => session.stop())
  pty.say('\x1b]7501;?\x1b\\\x1b[c')
  await settle()
  assert.deepEqual(pty.written, process.platform === 'win32' ? [] : [report('?')])
  session.write('\x1b[?1;2c')
  assert.equal(pty.written.at(-1), '\x1b[?1;2c')
})

test('a tab that does not report asks for no other console', async t => {
  const { pty, session, options } = await claude(undefined, false)
  t.after(() => session.stop())
  assert.equal(options.passQueries, undefined)
  pty.say('\x1b]7501;?\x1b\\')
  await settle()
  assert.deepEqual(pty.written, [])
})

test('the bundled console needs both of its files', () => {
  assert.equal(bundledConsoleAvailable(), process.platform === 'win32')
  assert.equal(bundledConsoleAvailable('missing'), false)
})
