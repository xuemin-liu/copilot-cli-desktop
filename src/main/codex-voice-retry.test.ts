import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { supportsVoiceRetry } from './codex-voice.js'
import headless from '@xterm/headless'
import { CodexVoiceRetry } from '../renderer/codex-voice-retry.js'

const failure = '■ Failed to start voice mode: voice transport could not connect\r\n\r\n'
const empty = '  Local  ctrl+x b cycle\r\n\r\n› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[3G'
const live = 'voice ● listening     f9 mute     /voice stop\r\n'

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const terminal = new headless.Terminal({ allowProposedApi: true, cols: 100, rows: 25 })
  const sent: number[] = []
  const notices: (number | null)[] = []
  let pid: number | null = 123
  const retry = new CodexVoiceRetry(terminal, () => pid, async p => { sent.push(p); return true }, n => notices.push(n))
  t.after(() => { retry.cancel(); terminal.dispose() })
  const tick = (ms: number) => t.mock.timers.tick(ms)
  let sequence = 0
  const draw = (text: string) => {
    // Have xterm parse the next frame synchronously, independent of the retry clock.
    terminal.input('\r', true)
    terminal.write('\x1b[?2004h\x1b[2J\x1b[H' + text, () => retry.output(++sequence))
  }
  const start = (history = '', command = '/voice') => {
    draw(history + '› ' + command)
    retry.input('\r')?.(true)
  }
  return { terminal, draw, start, retry, tick, sent, notices, focus: (id: number | null) => { pid = id } }
}

test('only a fresh Codex transport failure schedules each voice retry, with a three-retry cap', t => {
  const { draw, start, tick, sent, notices, retry } = fixture(t)
  start(failure)
  draw(failure + empty)
  tick(1200)
  assert.equal(sent.length, 0)
  for (const [i, delay] of [1000, 2000, 4000].entries()) {
    draw(failure.repeat(i + 1) + 'voice ⠋ connecting     f9 mute     /voice stop\r\n' + empty)
    const screen = failure.repeat(i + 2) + empty
    draw(screen)
    assert.equal(notices.at(-1), i + 1)
    retry.input('\x1b[3;4R')
    draw(screen)
    tick(delay - 50)
    assert.equal(sent.length, i)
    tick(60)
    assert.equal(sent.length, i + 1)
    assert.equal(notices.at(-1), null)
    draw(screen)
  }
  draw(failure.repeat(5) + empty)
  tick(15_000)
  assert.deepEqual(sent, [123, 123, 123])
})

test('voice retry ignores history, other errors, controls, a live call and late output', t => {
  const { draw, start, tick, sent } = fixture(t)
  draw(failure + empty)
  tick(1200)
  for (const command of ['/voice stop', '/voice mute', '/voice settings', '/voice please', 'explain /voice']) {
    start('', command)
    draw(failure + empty)
    tick(1200)
  }
  start(live)
  draw(failure + empty)
  tick(1200)
  start()
  draw(failure.replace('voice transport could not connect', 'voice package unavailable') + empty)
  tick(91_000)
  draw(failure + empty)
  tick(2000)
  assert.equal(sent.length, 0)
})

test('voice retry cancels on input, focus loss, process changes, success, disposal or a changed prompt', t => {
  const { draw, start, retry, tick, sent, focus, notices } = fixture(t)
  for (const interrupt of [
    () => retry.input('h'), () => retry.input('\x1b'), () => retry.input('\x03'), () => retry.cancel(),
    () => focus(null), () => focus(456), () => draw(failure + live + empty),
    () => draw(failure + '• Voice conversation started.\r\n' + empty),
    () => draw(failure + '› unsent draft\x1b[3G'), () => draw(failure + 'Allow this action?'),
  ]) {
    focus(123)
    start()
    draw(failure + empty)
    assert.equal(notices.at(-1), 1)
    interrupt()
    tick(1500)
    assert.equal(notices.at(-1), null)
  }
  assert.equal(sent.length, 0)
})

test('voice retry only applies to running, unrestricted local Windows Codex sessions', () => {
  const tab = { cli: 'codex', status: 'running' } as const
  assert.ok(supportsVoiceRetry(tab, true))
  assert.ok(!supportsVoiceRetry(tab, false))
  assert.ok(!supportsVoiceRetry({ status: 'running' }, true))
  for (const excluded of [
    { cli: 'claude' }, { cli: 'antigravity' }, { status: 'starting' }, { wslDistro: 'Ubuntu' },
    { remote: true }, { sideChat: true }, { tempReviewer: {
      seatId: 'seat', groupId: 'group', hostTabId: null, cli: 'codex', repository: 'repo',
      prLabel: 'review', prNumber: null, prUrl: null,
    } }, { reviewer: true },
    { sessionPermissionPreset: 'read-only' }, { otherCliConfig: { sandbox: 'read-only' } },
  ] as const) assert.ok(!supportsVoiceRetry({ ...tab, ...excluded }, true))
})

test('voice retry waits for a complete normal frame, including wrapped diagnostics', t => {
  const { start, draw, tick, sent, notices, retry } = fixture(t)
  start()
  draw('Voice connection closed during startup. Retrying once.\r\n' + empty)
  tick(2000)
  draw('\x1b[?2026h' + failure + empty)
  tick(2000)
  assert.equal(sent.length, 0)
  draw('\x1b[?2026l' + failure.replace('transport could', 'transport\r\n  could') + empty)
  assert.equal(notices.at(-1), 1)
  retry.input('\x1b[<35;2;1M')
  tick(1000)
  assert.deepEqual(sent, [123])
  draw(failure + '• Voice conversation is still stopping.\r\n' + empty)
  draw(failure.repeat(2) + empty)
  tick(3000)
  assert.equal(sent.length, 1)
})

test('inline scrolling can evict old voice events in a full renderer buffer without hiding the new failure', t => {
  const { terminal, retry, sent, tick, notices } = fixture(t)
  const append = (data: string, sequence: number) => {
    terminal.input('\r', true)
    terminal.write(data, () => retry.output(sequence))
  }
  append('\x1b[?2004h' + 'older\r\n'.repeat(1000) + failure + '• Voice conversation ended.\r\n'
    + 'transcript\r\n'.repeat(21) + '› /voice', 1)
  assert.equal(terminal.buffer.active.baseY, 1000)
  retry.input('\r')?.(true)
  append('\r\n' + failure + empty, 2)
  tick(1000)
  assert.deepEqual(sent, [123])
  assert.equal(notices.at(-1), null)
  append('\r\n' + failure + empty, 3)
  tick(2000)
  assert.deepEqual(sent, [123, 123])
  retry.cancel()
  assert.equal(terminal.markers.length, 0)
})

test('only the matching main acknowledgement can show the retry notice, including when output arrives first', t => {
  const { draw, retry, tick, notices, sent } = fixture(t)
  const submit = () => {
    draw('› /voice')
    const confirm = retry.input('\r')!
    draw(failure + empty)
    assert.ok(!notices.some(Boolean))
    return confirm
  }
  submit()(false)
  const stale = submit()
  retry.input('h')
  const current = submit()
  stale(true)
  tick(1500)
  assert.ok(!notices.some(Boolean))
  current(true)
  assert.equal(notices.at(-1), 1)
  tick(1000)
  assert.deepEqual(sent, [123])
})
