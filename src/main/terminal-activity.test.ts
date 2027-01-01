import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import headless from '@xterm/headless'
import { classifyScreen, parseOsc7501Activity, TerminalActivity, type Composer } from './terminal-activity.js'
import { pasteLanded } from './session-task.js'
import type { ScreenActivity } from './types.js'

const rule = '─'.repeat(32)
const box = (prompt: string, footer: string) => [rule, prompt, rule, footer]
const ready = '› Ask Codex to do anything\r\nGPT-6.3-Astra medium · ~/repo\r\n← for agents · ? for shortcuts'
const working = '• Working (3s • esc to interrupt)'
const redraw = '\x1b[2J\x1b[H'

// Representative English controls from Codex 0.177.3, Claude Code 2.1.346,
// Antigravity 1.5.30 and the Copilot 1.0.124 terminal.
test('recognizes controls even when the composer remains visible during work', () => {
  const codex = ready.split('\r\n')
  assert.equal(classifyScreen('codex', codex), 'idle')
  assert.equal(classifyScreen('codex', [working, ...codex]), 'working')
  assert.equal(classifyScreen('codex', [working, ...box('› text', '? for shortcuts')]), 'working')
  assert.equal(classifyScreen('claude', box('❯ Try something', '⏵⏵ auto mode on (shift+tab to cycle) · ← for agents')), 'idle')
  assert.equal(classifyScreen('claude', box('❯', '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt')), 'working')
  assert.equal(classifyScreen('antigravity', box('> draft', 'auto · Gemini 4 Neon · high')), 'idle')
  assert.equal(classifyScreen('antigravity', box('>', 'esc to cancel     auto · Gemini 4 Neon · high')), 'working')
  assert.equal(classifyScreen('copilot', box('❯', '← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab')), 'idle')
  assert.equal(classifyScreen('copilot', box('❯', '◉ Working ctrl+c interrupt   ui-check-model')), 'working')
})

test('compact Linux Copilot controls distinguish an empty prompt, a draft and a running turn', () => {
  const idle = '← open sidebar · Interactive · Manual Approval · / commands      ui-check-model'
  const draft = 'Interactive · Manual Approval · @ files · # issues      ui-check-model'
  for (const mode of ['Interactive', 'Plan', 'Autopilot']) {
    assert.equal(classifyScreen('copilot', box('❯', idle.replace('Interactive', mode))), 'idle')
    assert.equal(classifyScreen('copilot', box('❯ Why?', draft.replace('Interactive', mode))), 'idle')
  }
  assert.equal(classifyScreen('copilot', box('❯', draft.replace('Interactive', 'Loading'))), null)
  assert.equal(classifyScreen('copilot', box('❯', '● Working esc esc edit prompt     ui-check-model')), 'working')
  assert.equal(classifyScreen('copilot', [...box('❯', idle), 'Thinking (Esc to cancel)']), null)
  assert.equal(classifyScreen('copilot', ['Do you trust this folder?', ...box('❯', draft)]), null)
  assert.equal(classifyScreen('copilot', [...box('❯', draft), 'Enter to select · Esc to cancel']), null)
})

test('Codex queued messages separate the active turn from the still-visible idle footer', () => {
  const composer = box('› Ask Codex to do anything', '← for agents · ? for shortcuts')
  const queued = ['• Queued follow-up inputs', '↳ a followup', 'shift+← edit last queued message']
  assert.equal(classifyScreen('codex', [working, ...queued, ...composer]), 'working')
  assert.equal(classifyScreen('codex', [working, ...queued.slice(1), ...ready.split('\r\n')]), 'working')
  assert.equal(classifyScreen('codex', [...queued, ...composer]), null)
})

test('rejects transcript fragments, draft text, trust screens, loading and menus', () => {
  assert.equal(classifyScreen('codex', [working, 'previous answer', '› esc to interrupt', '? for shortcuts']), 'idle')
  assert.equal(classifyScreen('claude', ['esc to interrupt', ...box('❯ esc to interrupt', '? for shortcuts')]), 'idle')
  assert.equal(classifyScreen('claude', ['❯', '? for shortcuts']), null)
  assert.equal(classifyScreen('copilot', box('❯', 'Loading…')), null)
  assert.equal(classifyScreen('codex', ['› Pick a model', 'enter to select · esc to cancel']), null)
  assert.equal(classifyScreen('antigravity', ['Do you trust the contents of this project?', '> Yes, I trust this folder',
    'No, exit', '↑/↓ Navigate · enter Confirm', 'auto · Gemini 4 Neon · high']), null)
  assert.equal(classifyScreen('codex', ['Would you like to run the following command?', '› 1. Yes, proceed (y)', '2. No, and tell Codex what to do differently (esc)']), 'approval-needed')
  assert.equal(classifyScreen('claude', ['Do you want to proceed?', '❯ 1. Yes', '2. No', 'Esc to cancel']), 'approval-needed')
  assert.equal(classifyScreen('codex', ['Would you like to run the following command?', '1. Yes', '2. No', ...ready.split('\r\n')]), 'idle')
})

async function expectState(screen: TerminalActivity, expected: ScreenActivity | null) {
  for (let attempt = 0; attempt < 100 && screen.activity !== expected; attempt++) await delay(20)
  assert.equal(screen.activity, expected)
}

test('an empty Copilot box while loading identifies Enter but cannot authorize a paste', async t => {
  const screen = new TerminalActivity('copilot', { cols: 80, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  const prompt = redraw + box('❯ ', 'Interactive · Manual Approval · / commands').join('\r\n')
  screen.output(prompt.replace('/ commands', 'Loading…'))
  for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(10)
  assert.equal(screen.emptyCopilotInput, true)
  assert.equal(screen.wslPasteComposer, null)
  screen.input('\r', false, 'receipt')
  screen.output(prompt)
  await delay(150)
  assert.equal(screen.idleCopilotPrompt, null, 'the first idle redraw still needs the Linux check')
  screen.confirmEmptyCopilotPrompt()
  assert.equal(screen.idleCopilotPrompt, 'empty')
})

test('a relay-less Copilot empty Enter waits for a fresh redraw and cannot clear a submitted turn', async t => {
  const screen = new TerminalActivity('copilot', { cols: 80, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  const prompt = redraw + box('❯ ', 'Interactive · Manual Approval · / commands').join('\r\n')
  screen.output(prompt)
  await expectState(screen, 'idle')
  assert.equal(screen.emptyCopilotInput, true)
  screen.input('\r', false, 'redraw')
  screen.input('\r', false, 'redraw')
  await delay(150)
  assert.equal(screen.idleCopilotPrompt, null)
  screen.output(prompt)
  await expectState(screen, 'idle')
  assert.equal(screen.wslPasteComposer?.state, 'empty')
  screen.input('question\r')
  screen.input('\r', false, 'redraw')
  screen.output(prompt)
  await delay(150)
  assert.equal(screen.idleCopilotPrompt, null, 'a real submission still needs a turn')
  assert.equal(screen.wslPasteComposer, null)
})

test('Copilot rechecks a wrapped draft and split footer as logical lines on Enter', async t => {
  const screen = new TerminalActivity('copilot', { cols: 20, rows: 30 }, () => {})
  t.after(() => screen.dispose())
  const footer = 'Interactive · Manual Approval · @ files · # issues'
  screen.output(box('❯ ' + 'long question '.repeat(22), footer).join('\r\n'))
  await expectState(screen, 'idle')
  assert.equal(screen.idleCopilotPrompt, 'draft')
  screen.output(redraw + box('❯', footer).join('\r\n'))
  assert.equal(screen.idleCopilotPrompt, null, 'a partial frame is not ready')
  for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(20)
  assert.equal(screen.idleCopilotPrompt, 'empty')
  screen.input('why?')
  screen.input('\r')
  assert.equal(screen.idleCopilotPrompt, null, 'the old idle screen cannot be reused after submission')
})

test('background normal and alternate screens, wrapped lines, real submit, stale echo and in-place updates', async t => {
  for (const cols of [24, 80]) {
    const events: (ScreenActivity | null)[] = []
    const screen = new TerminalActivity('codex', { cols, rows: 24 }, () => events.push(screen.activity))
    t.after(() => screen.dispose())
    screen.output((cols === 24 ? '\x1b[?1049h' : '') + ready)
    await expectState(screen, 'idle')
    for (const key of ['\x1b[I', '\x1b\r', '\n', '\x1b[13;2u', '\x1b[200~hello', '\rworld\x1b[201~']) screen.input(key)
    assert.equal(screen.activity, 'idle')
    screen.input(cols === 24 ? '\x1b[13u' : '\r')
    assert.equal(screen.activity, null)
    screen.output(redraw + ready)
    await delay(150)
    assert.equal(screen.activity, null)
    screen.output('\x1b[?2026h' + redraw + working + '\r\n' + ready)
    await delay(150)
    assert.equal(screen.activity, null)
    screen.output('\x1b[?2026l')
    await expectState(screen, 'working')
    screen.output('\x1b[1;1H\x1b[2K' + (cols === 24 ? '\x1b[2;1H\x1b[2K' : ''))
    await expectState(screen, 'idle')
    assert.deepEqual(events, ['idle', null, 'working', 'idle'])
  }
})

test('resizes stay ordered with writes and overflow or disposal permanently clears hints', async () => {
  const screen = new TerminalActivity('codex', { cols: 80, rows: 24 }, () => {})
  screen.output('earlier text')
  screen.resize({ cols: 34, rows: 12 })
  screen.output(redraw + ready)
  await expectState(screen, 'idle')
  screen.output('x'.repeat(600_000))
  assert.equal(screen.diagnostic, 'output-overflow')
  screen.output(redraw + ready)
  assert.equal(screen.activity, null)
  const next = new TerminalActivity('codex', { cols: 80, rows: 24 }, () => assert.fail('late update'))
  next.output(ready)
  next.dispose()
  assert.equal(next.diagnostic, 'closed')
  await delay(150)
  assert.equal(screen.activity, null)
})

const normal = { cols: 80, rows: 24 }
const tooWide = { cols: 513, rows: 30 }
const tooTall = { cols: 120, rows: 257 }

function unavailable(screen: TerminalActivity): void {
  assert.equal(screen.activity, null)
  assert.equal(screen.currentRows(), null)
  assert.equal(screen.composer, null)
  assert.equal(screen.idleCopilotPrompt, null)
}

for (const cli of ['codex', 'claude'] as const) {
  test(cli + ' recovers after either size limit, only on a complete fresh frame', async t => {
    const idle = cli === 'codex' ? ready : box('❯', '? for shortcuts').join('\r\n')
    const busy = cli === 'codex' ? working + '\r\n' + ready : box('❯', 'esc to interrupt').join('\r\n')
    const screen = new TerminalActivity(cli, normal, () => {})
    t.after(() => screen.dispose())
    screen.output(idle)
    await expectState(screen, 'idle')
    screen.resize({ cols: 512, rows: 256 })
    assert.equal(screen.currentRows()?.length, 256)
    for (const size of [tooWide, tooTall]) {
      screen.resize(size)
      unavailable(screen)
      assert.equal(screen.diagnostic, 'unsupported-size')
      screen.output(redraw + idle)
      screen.resize(normal)
      screen.output('\x1b[H' + idle)
      await delay(150)
      unavailable(screen)
      assert.equal(screen.diagnostic, 'awaiting-redraw')
      screen.output('\x1b[2J\x1b[3J')
      await delay(100)
      screen.output('\x1b[1;1H' + busy)
      await expectState(screen, 'working')
      assert.equal(screen.currentRows()?.length, normal.rows)
      screen.output(redraw + idle)
      await expectState(screen, 'idle')
    }
  })
}

test('ConPTY home + erase to end on every row must replace even the first column', async t => {
  const screen = new TerminalActivity('copilot', tooWide, () => {})
  t.after(() => screen.dispose())
  screen.resize({ cols: 80, rows: 6 })
  const rows = box('❯', 'Interactive · Manual Approval · / commands')
  const paint = (row: string) => row + '\x1b[K'
  screen.output('\x1b[?25l\x1b[H' + rows.map(paint).join('\r\n') + '\r\n\x1b[2G\x1b[K')
  await delay(150)
  unavailable(screen)
  screen.output('\r\n\x1b[K')
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[5;1H\x1b[K')
  await expectState(screen, 'idle')
  assert.equal(screen.idleCopilotPrompt, 'empty')
  assert.deepEqual(screen.composer, { state: 'empty' })
  screen.resize(tooTall)
  screen.resize({ cols: 80, rows: 6 })
  screen.output('\x1b[?25l\x1b[H' + [...rows, '', ''].map(paint).join('\r\n') + '\x1b[2;3H\x1b[?25h')
  await expectState(screen, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
})

test('a cursor-dependent erase before home cannot establish redraw coverage', async t => {
  const screen = new TerminalActivity('codex', tooWide, () => {})
  t.after(() => screen.dispose())
  // At 513 columns this leaves the cursor after the working indicator.
  // The bounded copy clamps the move to column 80 and backs up to column 1.
  screen.output('\x1b[H' + working + '\x1b[131G\x1b[80D')
  screen.resize(normal)
  const prompt = '\x1b[H\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
  screen.output('\x1b[J' + prompt)
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[2J' + prompt)
  await expectState(screen, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
  screen.resize(tooWide)
  screen.resize(normal)
  screen.output('\x1b[H\x1b[2J' + ready)
  await expectState(screen, 'idle')
})

test('text between clear and home invalidates the clear even if the bounded screen looks blank', async t => {
  const screen = new TerminalActivity('codex', normal, () => {})
  t.after(() => screen.dispose())
  screen.resize({ cols: 513, rows: 24 })
  screen.output('\x1b[H\x1b[131G\x1b[90D')
  screen.resize(normal)
  const prompt = '\x1b[H\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
  // The real cursor is at column 41, so erasing columns 1–40 misses the progress row.
  screen.output('\x1b[2J' + working + '\r\x1b[40X' + prompt)
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[2J\x1b[3J\x1b[?25l' + prompt)
  await expectState(screen, 'idle')
})

test('a same-size return resets scroll margins before the first recovered turn', async t => {
  for (const buffer of ['', '\x1b[?1049h']) {
    const screen = new TerminalActivity('codex', normal, () => {})
    t.after(() => screen.dispose())
    screen.output(buffer + '\x1b[1;23r')
    screen.resize({ cols: 513, rows: 24 })
    screen.resize(normal)
    screen.output(redraw + working + '\x1b[23;1H\r\n\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H')
    await expectState(screen, 'working')
    assert.equal(screen.composer, null)
  }
})

test('restoring an unsynchronized cursor invalidates coverage even after home', async t => {
  for (const [save, restore] of [['\x1b7', '\x1b8'], ['\x1b[s', '\x1b[u'], ['\x1b[?1048h', '\x1b[?1048l']] as const) {
    const screen = new TerminalActivity('codex', normal, () => {})
    t.after(() => screen.dispose())
    screen.resize(tooWide)
    screen.output('\x1b[H' + working + '\x1b[131G\x1b[80D')
    screen.resize(normal)
    const idle = '\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
    screen.output(save + '\x1b[H' + restore + '\x1b[J' + idle)
    await delay(150)
    unavailable(screen)
    screen.output(redraw + idle)
    await expectState(screen, 'idle')
    screen.output(restore)
    await delay(150)
    unavailable(screen)
    screen.output(redraw + save + restore + idle)
    await expectState(screen, 'idle')
  }
})

test('switching away from a stale cursor invalidates a previously recovered alternate screen', async t => {
  const screen = new TerminalActivity('codex', normal, () => {})
  t.after(() => screen.dispose())
  screen.resize({ cols: 513, rows: 24 })
  screen.output('\x1b[H\x1b[131G\x1b[90D\x1b[?1049h')
  screen.resize(normal)
  const prompt = '\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
  screen.output(redraw + working + prompt)
  await expectState(screen, 'working')
  screen.output('\x1b[?1049l\x1b[?1049h' + working + '\r\x1b[40X' + prompt)
  await delay(150)
  unavailable(screen)
  screen.output(redraw + prompt)
  await expectState(screen, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
})

test('a second resize invalidates cursors saved during incomplete coverage', async t => {
  const screen = new TerminalActivity('codex', normal, () => {})
  t.after(() => screen.dispose())
  screen.resize(tooWide)
  screen.resize(normal)
  screen.output('\x1b[H\x1b7')
  await delay(100)
  unavailable(screen)
  screen.resize({ cols: 60, rows: 24 })
  const prompt = working + '\x1b[2;1H\x1b[J' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
  screen.output(redraw + '\x1b8' + prompt)
  await delay(150)
  unavailable(screen)
  screen.output(redraw + prompt)
  await expectState(screen, 'working')
  assert.equal(screen.composer, null)
})

test('a narrower alternate screen recovers from a ConPTY erase-to-end repaint', async t => {
  const screen = new TerminalActivity('claude', { cols: 200, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  screen.output('\x1b[?1049h' + 'x'.repeat(190))
  screen.resize({ cols: 600, rows: 24 })
  screen.resize(normal)
  const rows = box('❯', '? for shortcuts')
  screen.output('\x1b[H' + Array.from({ length: normal.rows }, (_, i) =>
    (rows[i] ?? '') + '\x1b[K').join('\r\n') + '\x1b[2;3H')
  await expectState(screen, 'idle')
  assert.deepEqual(screen.currentRows()?.slice(0, 4), rows)
  assert.deepEqual(screen.composer, { state: 'empty' })
})

// Replay the same stream at the actual PTY dimensions, including the
// renderer's scrollback. The observer deliberately bounds both resources.
function pairedScreens(t: test.TestContext, cols = 80) {
  const size = { cols, rows: 24 }
  const screen = new TerminalActivity('codex', size, () => {})
  const reference = new headless.Terminal({ ...size, allowProposedApi: true, scrollback: 1000 })
  t.after(() => { screen.dispose(); reference.dispose() })
  const resize = (cols: number, rows = 24) => {
    screen.resize({ cols, rows })
    reference.resize(cols, rows)
  }
  const write = async (data: string) => {
    screen.output(data)
    await new Promise<void>(done => reference.write(data, done))
  }
  const checkProgress = async (row: number) => {
    const buffer = reference.buffer.active
    assert.ok(buffer.getLine(buffer.baseY + row - 1)?.translateToString(true).includes(working))
    await delay(150)
    unavailable(screen)
    await write(redraw + ready)
    await expectState(screen, 'idle')
  }
  return { screen, reference, resize, write, checkProgress }
}

const emptyBox = box('›', '? for shortcuts')
for (const cols of [80, 200]) {
  for (const action of ['widen', 'delete']) {
    test('alternate repaint at ' + cols + ' columns cannot certify hidden cells on ' + action, async t => {
      const { screen, resize, write, checkProgress } = pairedScreens(t, 200)
      await write('\x1b[?1049h')
      resize(600)
      await write('\x1b[1;' + (cols + 1) + 'H' + working)
      resize(cols)
      await write('\x1b[H' + Array.from({ length: 24 }, (_, i) =>
        (emptyBox[i - 1] ?? '') + '\x1b[K').join('\r\n') + '\x1b[3;3H')
      await expectState(screen, 'idle')
      assert.deepEqual(screen.composer, { state: 'empty' })
      if (action === 'widen') resize(cols + 40)
      else await write('\x1b[H\x1b[' + cols + 'P')
      await write('\x1b[3;3H')
      await checkProgress(1)
    })
  }
}

for (const edit of ["\x1b[40'~", "\x1b[80'}"]) {
  test('column edit at a pending alternate wrap cannot erase progress after ED 2: ' + edit.slice(2), async t => {
    const { screen, resize, write, checkProgress } = pairedScreens(t)
    await write('\x1b[?1049h')
    resize(513)
    resize(80)
    const prompt = '\x1b[2;1H' + emptyBox.join('\r\n') + '\x1b[3;3H'
    await write(redraw + prompt)
    await expectState(screen, 'idle')
    await write('\x1b[H' + working.padEnd(80) + edit + prompt)
    await checkProgress(1)
  })
}

for (const action of ['reflow', 'reverse wrap', 'progress after reflow']) {
  test('a visible repaint leaves wrap flags uncertain on ' + action, async t => {
    const { screen, resize, write, checkProgress } = pairedScreens(t)
    resize(80, 257)
    await write('\x1b[H' + 'x'.repeat(81))
    resize(80)
    const prompt = emptyBox.join('\r\n')
    if (action === 'progress after reflow') {
      await write('\x1b[H\x1b[K\x1b[2;1Hnote\x1b[K\x1b[3;1H\x1b[J\x1b[10;1H' + prompt + '\x1b[11;3H')
      await expectState(screen, 'idle')
      resize(120)
      await write('\x1b[5A\r' + working + '\x1b[6;1H\x1b[J\x1b[7;1H' + prompt + '\x1b[8;3H')
      await checkProgress(5)
    } else {
      await write('\x1b[H\x1b[K\x1b[2;1H' + working + '\x1b[K\x1b[3;1H\x1b[J' + prompt + '\x1b[4;3H')
      await expectState(screen, 'working')
      if (action === 'reflow') resize(120)
      else await write('\x1b[?45h\x1b[2;1H\b\r' + working)
      await write('\x1b[2;1H\x1b[J' + prompt + '\x1b[3;3H')
      await checkProgress(1)
    }
  })
}

test('growing a recovered pane can restore scrollback and move the cursor even after ED 2', async t => {
  const { screen, resize, write, checkProgress } = pairedScreens(t)
  resize(80, 257)
  await write('\x1b[257;1H')
  resize(80)
  await write(redraw + ready + '\x1b[24;1H')
  await expectState(screen, 'idle')
  resize(80, 30)
  unavailable(screen)
  await write('\x1b[5A' + working + '\x1b[19;1H\x1b[K\x1b[26;1H' + emptyBox.join('\r\n') + '\x1b[27;3H')
  await checkProgress(25)
})

for (const action of ['scroll', 'clear scrollback']) {
  test('restoring an absolute cursor after ' + action + ' can land on a different row', async t => {
    const { screen, resize, write, checkProgress } = pairedScreens(t)
    resize(80, 257)
    if (action === 'clear scrollback') await write('\x1b[25;1H')
    resize(80)
    const prompt = '\x1b[3;1H' + emptyBox.join('\r\n') + '\x1b[4;3H'
    await write(redraw + prompt)
    await expectState(screen, 'idle')
    if (action === 'scroll') {
      await write('\x1b[2;1H\x1b7\x1b[24;1H\r\n\x1b8' + working + '\x1b[2;1H\x1b[J' + prompt)
      await checkProgress(1)
    } else {
      await write('\x1b[H\x1b7\x1b[3J\x1b8' + working + '\x1b[H\x1b[K' + prompt)
      await checkProgress(2)
    }
    // A new save and an ordinary line feed above the bottom remain safe.
    await write(redraw + '\x1b7\r\n\x1b8' + prompt)
    await delay(150)
    assert.deepEqual(screen.composer, { state: 'empty' })
  })
}

for (const action of ['restore', 'grow']) {
  test('a previously inactive alternate screen can retain scrollback on ' + action, async t => {
    const { screen, resize, write, checkProgress } = pairedScreens(t)
    resize(80, 257)
    resize(80)
    const prompt = '\x1b[3;1H' + emptyBox.join('\r\n') + '\x1b[4;3H'
    await write(redraw + prompt)
    await expectState(screen, 'idle')
    await write('\x1b[?1049h' + redraw + prompt)
    await delay(150)
    assert.deepEqual(screen.composer, { state: 'empty' })
    if (action === 'restore') {
      await write('\x1b[2;1H\x1b7\x1b[24;1H\r\n\x1b8' + working + '\x1b[2;1H\x1b[J' + prompt)
      await checkProgress(1)
    } else {
      await write('\x1b[24;1H' + '\r\n'.repeat(6) + redraw + prompt + '\x1b[24;1H')
      resize(80, 30)
      await write('\x1b[5A' + working + '\x1b[19;1H\x1b[K\x1b[26;1H' + emptyBox.join('\r\n') + '\x1b[27;3H')
      await checkProgress(25)
    }
  })
}

for (const rows of [257, 1000]) {
  test('alternate rows stay aligned after a skipped height of ' + rows + ' and growth following scroll', async t => {
    const { screen, reference, resize, write } = pairedScreens(t)
    const frame = redraw + emptyBox.join('\r\n') + '\x1b[2;3H'
    resize(80, rows)
    resize(80)
    await write(frame)
    await expectState(screen, 'idle')
    resize(80, 20)
    await write(frame)
    await write('\x1b[?1049h' + frame + '\x1b[20;1H\r\n' + frame)
    resize(80, 24)
    await write(redraw + '\x1b[17;1H' + working + '\r\n' + emptyBox.join('\r\n') + '\x1b[19;3H')
    await expectState(screen, 'working')
    await write('\x1b[H\x1bM\x1b[16;1H\x1b[2M\x1b[17;3H')
    await delay(150)
    const buffer = reference.buffer.active
    assert.equal(buffer.getLine(buffer.baseY + 15)?.translateToString(true), working)
    assert.equal(screen.currentRows()?.[15], working)
    assert.equal(screen.activity, 'working')
    assert.equal(screen.composer, null)
  })
}

for (const [cols, rows, enterDuring] of [[513, 30, false], [80, 257, false], [513, 30, true]] as const) {
  test('alternate exit at ' + cols + 'x' + rows + ' keeps PTY height in order, enter during=' + enterDuring, async t => {
    const { screen, reference, resize, write } = pairedScreens(t)
    if (!enterDuring) await write('\x1b[?1049h')
    resize(cols, rows)
    await write((enterDuring ? '\x1b[?1049h' : '') + '\x1b[?1049l')
    resize(80, 20)
    await write('\x1b[?1049h\x1b[20;1H\r\n\x1b[H')
    resize(80)
    await write(redraw + '\x1b[17;1H' + working + '\r\n' + emptyBox.join('\r\n') + '\x1b[19;3H')
    await expectState(screen, 'working')
    await write('\x1b[H\x1bM\x1b[16;1H\x1b[2M\x1b[17;3H')
    await delay(150)
    const buffer = reference.buffer.active
    assert.equal(buffer.getLine(buffer.baseY + 15)?.translateToString(true), working)
    assert.equal(screen.currentRows()?.[15], working)
    assert.equal(screen.activity, 'working')
    assert.equal(screen.composer, null)
  })
}

for (const cols of [79, 80, 81]) {
  test('normal reflow before suspension leaves distinct rows on return to ' + cols + ' columns', async t => {
    const { screen, reference, resize, write } = pairedScreens(t, 200)
    await write('a'.repeat(180) + '\x1b[23;1H')
    resize(80)
    resize(513)
    resize(cols)
    await write(redraw + '\x1b[17;1H' + working + '\r\n' + emptyBox.join('\r\n') + '\x1b[19;3H')
    await expectState(screen, 'working')
    await write('\x1b[H\x1bM\x1b[16;1H\x1b[2M\x1b[17;3H')
    await delay(150)
    const buffer = reference.buffer.normal
    assert.equal(buffer.getLine(buffer.baseY + 15)?.translateToString(true), working)
    assert.equal(screen.currentRows()?.[15], working)
    assert.equal(screen.activity, 'working')
    assert.equal(screen.composer, null)
    await write(redraw + ready)
    await expectState(screen, 'idle')
  })
}

async function checkHiddenProgress({ screen, reference, write }: ReturnType<typeof pairedScreens>) {
  const prompt = emptyBox.join('\r\n') + '\x1b[19;3H'
  await write(redraw + '\x1b[17;1H' + working + '\r\n' + prompt)
  await write('\x1b[H\x1bM\x1b[18;1H\x1b[J' + prompt)
  await delay(150)
  const buffer = reference.buffer.alternate
  assert.equal(buffer.baseY, 1)
  assert.equal(buffer.getLine(buffer.baseY + 16)?.translateToString(true), working)
  unavailable(screen)
}

for (const recovery of ['shrink', 'partial trim', 'leave']) {
  test('a renderer-only alternate scroll blocks readiness across clears until ' + recovery, async t => {
    const pair = pairedScreens(t)
    const { screen, reference, resize, write } = pair
    resize(513, 20)
    // Only the observer queues resizes behind an asynchronous write.
    const partial = recovery === 'partial trim'
    const pending = write('\x1b[?1049h\x1b[20;1H' + '\r\n'.repeat(partial ? 2 : 1) + '\x1b[H')
    screen.resize(normal)
    await pending
    reference.resize(normal.cols, normal.rows)
    if (partial) {
      assert.equal(reference.buffer.alternate.baseY, 2)
      resize(80, 23) // One row trimmed, one still hidden in the renderer.
    }
    await checkHiddenProgress(pair)
    await write(redraw + ready)
    await delay(150)
    unavailable(screen)
    if (recovery === 'leave') await write('\x1b[?1049l')
    else {
      resize(80, 20)
      assert.equal(reference.buffer.alternate.baseY, 0)
    }
    await write(redraw + ready)
    await expectState(screen, 'idle')
  })
}

for (const [action, data] of [['line feed', '\r\n'], ['index', '\x1bD'], ['wrap', 'x'.repeat(81)]]) {
  test('alternate ' + action + ' before cursor alignment can scroll only the renderer', async t => {
    const pair = pairedScreens(t)
    const { screen, reference, resize, write } = pair
    resize(513, 30)
    await write('\x1b[30;1H\x1b[10A')
    resize(80, 20)
    // The normal cursor is on row 20 in the renderer and row 14 in the
    // observer. The alternate buffer inherits it before the first home.
    await write('\x1b[?1049h' + data + '\x1b[H')
    assert.equal(reference.buffer.alternate.baseY, 1)
    resize(80, 30)
    await checkHiddenProgress(pair)
    await write('\x1b[?1049l' + redraw + ready)
    await expectState(screen, 'idle')
  })
}

for (const [lines, cursor] of [[1, 20], [1, 24], [2, 24]] as const) {
  test('a skipped growth preserves alternate history: lines=' + lines + ', cursor=' + cursor, async t => {
    const pair = pairedScreens(t)
    const { screen, reference, resize, write } = pair
    resize(80, 20)
    await write('\x1b[?1049h\x1b[20;1H' + '\r\n'.repeat(lines) + '\x1b[H')
    assert.equal(reference.buffer.alternate.baseY, lines)
    resize(513, 24)
    await write('\x1b[' + cursor + ';1H')
    resize(80)
    if (lines === 2) resize(80, 23)
    await checkHiddenProgress(pair)
    resize(80, 20)
    await write(redraw + ready)
    await expectState(screen, 'idle')
  })
}

for (const scenario of ['full ring', 'active tall', 'active wide', 'recreated']) {
  test('hidden alternate rows prevent trust after growth and a full erase: ' + scenario, async t => {
    const { screen, reference, resize, write } = pairedScreens(t)
    const frame = redraw + emptyBox.join('\r\n') + '\x1b[2;3H'
    const paint = (row: number) => write(redraw + '\x1b[' + row + ';1H' + working + '\r\n'
      + emptyBox.join('\r\n') + '\x1b[' + (row + 2) + ';3H')
    if (scenario === 'recreated') {
      await write('\x1b[?1049h')
      resize(513, 30)
      await write('\x1b[?1049l')
      resize(80)
      await write('\x1b[?1049h\x1b[24;1H\r\n' + frame)
      resize(80, 30)
      await paint(17)
      assert.equal(reference.buffer.active.baseY, 1)
    } else {
      const full = scenario === 'full ring'
      resize(80, full ? 300 : 40)
      resize(80)
      await write(frame)
      await write('\x1b[?1049h' + frame + '\x1b[24;1H' + '\r\n'.repeat(full ? 240 : 3) + frame)
      if (!full) resize(scenario === 'active tall' ? 80 : 600, scenario === 'active tall' ? 257 : 24)
      resize(80, full ? 30 : 40)
      await paint(full ? 23 : 34)
      await write(full ? '\x1b[2T\x1b[27;3H' : '\x1b[1T\x1b[?25l')
      const buffer = reference.buffer.active
      assert.equal(buffer.getLine(buffer.baseY + (full ? 24 : 34))?.translateToString(true), working)
    }
    await delay(150)
    unavailable(screen)
    await write('\x1b[?1049l' + frame)
    await expectState(screen, 'idle')
    await write('\x1b[?1049h' + frame)
    await delay(150)
    assert.deepEqual(screen.composer, { state: 'empty' })
  })
}

for (const mode of ['normal', 'alternate']) {
  test('a skipped width can repopulate tab stops on the ' + mode + ' screen', async t => {
    const { screen, resize, write, checkProgress } = pairedScreens(t)
    await write((mode === 'alternate' ? '\x1b[?1049h' : '') + '\x1b[3g\x1b[45G\x1bH')
    resize(40, 257)
    resize(80)
    const prompt = '\x1b[2;1H' + emptyBox.join('\r\n') + '\x1b[3;3H'
    await write(redraw + prompt)
    await expectState(screen, 'idle')
    await write('\x1b[H\t' + working + '\x1b[45G\x1b[K' + prompt)
    await checkProgress(1)
    await write('\x1b[3g\x1b[9G\x1bH' + redraw + '\t' + working + prompt)
    await expectState(screen, 'working')
  })
}

test('narrowing a partial repaint does not reflow unseen cells into scrollback', async t => {
  const { screen, reference, resize, write } = pairedScreens(t, 100)
  resize(600)
  resize(100)
  await write('\x1b[Hhello')
  resize(60)
  await write(redraw + '\x1b[16;1H' + working + '\r\n' + emptyBox.join('\r\n') + '\x1b[18;3H')
  await expectState(screen, 'working')
  await write('\x1b[H\x1bM\x1b[15;1H\x1b[2M\x1b[17;3H\x1b[?25l')
  await delay(150)
  const buffer = reference.buffer.active
  assert.equal(buffer.getLine(buffer.baseY + 14)?.translateToString(true), working)
  assert.equal(screen.currentRows()?.[14], working)
  assert.equal(screen.activity, 'working')
  assert.equal(screen.composer, null)
})

test('a full display erase synchronizes hidden cells and wraps before widening', async t => {
  for (const mode of ['', '\x1b[?1049h']) {
    const { screen, resize, write } = pairedScreens(t)
    await write(mode + '\x1b[H')
    resize(600)
    await write('\x1b[1;81H' + working)
    resize(80)
    await write(redraw + emptyBox.join('\r\n') + '\x1b[2;3H')
    await expectState(screen, 'idle')
    resize(120)
    await write('\x1b[2;3H')
    await delay(150)
    assert.deepEqual(screen.composer, { state: 'empty' })
  }
})

test('selective erases cannot certify an unseen protected working row', async t => {
  for (const erase of ['\x1b[?2J', '\x1b[?2K\x1b[2;1H\x1b[J']) {
    const screen = new TerminalActivity('codex', normal, () => {})
    t.after(() => screen.dispose())
    screen.resize(tooWide)
    screen.output('\x1b[H\x1b[1"q' + working + '\x1b[0"q')
    screen.resize(normal)
    const prompt = '\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
    screen.output('\x1b[H' + erase + prompt)
    await delay(150)
    unavailable(screen)
    screen.output('\x1b[H\x1b[2J' + prompt)
    await expectState(screen, 'idle')
    assert.deepEqual(screen.composer, { state: 'empty' })
  }
})

test('custom tab stops set at an unknown cursor cannot validate a partial erase', async t => {
  for (const move of ['\t', '\x1b[I', '\x1b[70G\x1b[Z']) {
    const screen = new TerminalActivity('codex', normal, () => {})
    t.after(() => screen.dispose())
    screen.resize({ cols: 513, rows: 24 })
    screen.output('\x1b[3g\x1b[131G\x1b[90D\x1bH')
    screen.resize(normal)
    const prompt = '\x1b[2;1H' + box('›', '? for shortcuts').join('\r\n') + '\x1b[3;3H'
    screen.output(redraw + move + working + '\r\x1b[40X' + prompt)
    await delay(150)
    unavailable(screen)
    screen.output(redraw + prompt)
    await expectState(screen, 'idle')
    screen.output('\x1b[3g\x1b[41G\x1bH' + redraw + move + working + '\r\x1b[40X' + prompt)
    await expectState(screen, 'working')
    assert.equal(screen.composer, null)
  }
})

test('HVP must address home for recovery', async t => {
  const screen = new TerminalActivity('codex', tooWide, () => {})
  t.after(() => screen.dispose())
  screen.resize(normal)
  screen.output('\x1b[2J\x1b[2;1f' + ready)
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[2J\x1b[1;1f' + working + '\r\n' + ready)
  await expectState(screen, 'working')
  screen.resize(tooWide)
  screen.resize(normal)
  screen.output('\x1b[2J\x1b[f' + ready)
  await expectState(screen, 'idle')
})

test('a brief alternate visit restores the recovered normal prompt and saved cursor', async t => {
  const screen = new TerminalActivity('claude', tooWide, () => {})
  t.after(() => screen.dispose())
  screen.resize(normal)
  screen.output(boxFrame(['❯'], '? for shortcuts'))
  await expectState(screen, 'idle')
  screen.output('\x1b[?1049hpartial\x1b[?1049l')
  await delay(150)
  assert.equal(screen.activity, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
  screen.output('\x1b[?1049h\x1b[Hpartial')
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[?1049l')
  await expectState(screen, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
})

test('a parser exception after alternate-screen growth stops only the affected observer', async t => {
  const screen = new TerminalActivity('codex', { cols: 80, rows: 22 }, () => {})
  t.after(() => screen.dispose())
  screen.resize({ cols: 80, rows: 14 })
  screen.output('\x1b[?1049h\x1b[14;1H' + '\r\n'.repeat(6) + '\x1b[7;1H')
  screen.resize({ cols: 513, rows: 16 })
  for (const rows of [18, 20, 29]) {
    screen.resize({ cols: 80, rows })
    // Repaint at the bottom so LF reaches a missing line on the last growth.
    screen.output(redraw + '\x1b[' + (rows - 3) + ';1H' + emptyBox.join('\r\n'))
  }
  for (let i = 0; i < 100 && screen.diagnostic !== 'error'; i++) await delay(10)
  assert.equal(screen.diagnostic, 'error')
  unavailable(screen)
  screen.output(redraw + ready)
  const next = new TerminalActivity('codex', normal, () => {})
  t.after(() => next.dispose())
  next.output(redraw + ready)
  await expectState(next, 'idle')
  unavailable(screen)
})

test('erase to start at the last cell after a shrink is safe even while oversized', async t => {
  const screen = new TerminalActivity('codex', normal, () => {})
  t.after(() => screen.dispose())
  screen.resize({ cols: 80, rows: 23 })
  screen.resize(tooWide)
  screen.output('\x1b[?1049h\x1b[23;80H\x1b[1J')
  screen.resize({ cols: 80, rows: 23 })
  screen.output(redraw + working + '\x1b[23;80H\x1b[1J\x1b[H' + ready)
  await expectState(screen, 'idle')
  assert.equal(screen.currentRows()?.[0], ready.split('\r\n')[0])
})

test('combined buffer and cursor modes cannot certify a stale normal save', async t => {
  const screen = new TerminalActivity('codex', tooWide, () => {})
  t.after(() => screen.dispose())
  screen.output('\x1b[131G\x1b[90D\x1b7')
  screen.resize(normal)
  screen.output(redraw + ready)
  await expectState(screen, 'idle')
  screen.output('\x1b[?47;1049h\x1b[?1049l')
  await delay(150)
  unavailable(screen)
  screen.output(redraw + ready)
  await expectState(screen, 'idle')
})

test('positioned ConPTY rows do not inherit wraps from the bounded screen', async t => {
  const screen = new TerminalActivity('claude', tooWide, () => {})
  t.after(() => screen.dispose())
  screen.output('a'.repeat(100))
  screen.resize(normal)
  const rows = box('❯', '? for shortcuts')
  screen.output(Array.from({ length: normal.rows }, (_, i) =>
    '\x1b[' + (i + 1) + ';1H' + (rows[i] ?? '') + '\x1b[K').join('') + '\x1b[2;3H')
  await expectState(screen, 'idle')
  assert.deepEqual(screen.composer, { state: 'empty' })
})

test('queued generations, split control sequences, synchronized output and alternate buffers stay isolated', async t => {
  const screen = new TerminalActivity('codex', normal, () => {})
  t.after(() => screen.dispose())
  screen.output(ready)
  await expectState(screen, 'idle')
  screen.output(redraw + ready)
  screen.resize(tooWide)
  screen.resize(normal)
  screen.output(redraw + ready)
  screen.resize(tooTall)
  unavailable(screen)
  screen.output('\x1b[?2026h\x1b[2')
  screen.resize(normal)
  screen.output('J\x1b[H' + ready)
  await delay(150)
  unavailable(screen)
  assert.equal(screen.diagnostic, 'synchronized-output')
  screen.output('\x1b[?2026l')
  await expectState(screen, 'idle')

  screen.resize(tooWide)
  screen.resize(normal)
  screen.output('\x1b[2J\x1b[?1049h\x1b[H' + ready)
  await delay(150)
  unavailable(screen)
  screen.output(redraw + ready)
  await expectState(screen, 'idle')
  screen.output('\x1b[?1049l')
  await delay(150)
  unavailable(screen)
  screen.output('\x1b[2')
  await delay(20)
  screen.output('J\x1b[H' + ready)
  await expectState(screen, 'idle')
})

// A prompt can report 'submitted' before its echo has been sampled.
// Wait for the work to finish without waiting for a particular classification.
async function waitForTerminal(screen: TerminalActivity, phase: 'writes' | 'sample') {
  const deadline = performance.now() + 5_000
  for (;;) {
    if (screen['disposed']) assert.fail(`Terminal closed during ${phase} (${screen.diagnostic})`)
    const written = !screen['writing'] && !screen['queue'].length
    if (written && (phase === 'writes' || (!screen['timer'] && !screen['sampleDue']))) return
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for terminal ${phase} (${screen.diagnostic})`)
    await delay(10)
  }
}

const waitForSample = (screen: TerminalActivity) => waitForTerminal(screen, 'sample')
const waitForWrites = (screen: TerminalActivity) => waitForTerminal(screen, 'writes')

test('a resize cannot clear a pending submission, including history recall while oversized', async t => {
  const idle = boxFrame(['❯'], '? for shortcuts')
  const busy = boxFrame(['❯'], 'esc to interrupt')
  for (const keys of ['before\r', 'during\r', '\x1b[A\r']) {
    const screen = await shownIn(t, 'claude', idle)
    await expectState(screen, 'idle')
    if (keys === 'before\r') screen.input(keys)
    screen.resize(tooWide)
    if (keys !== 'before\r') screen.input(keys)
    screen.output(busy)
    await waitForSample(screen)
    assert.equal(screen.diagnostic, 'unsupported-size')
    assert.equal(screen.activity, null)
    screen.resize(normal)
    screen.output(idle)
    await waitForSample(screen)
    assert.equal(screen.diagnostic, 'submitted')
    assert.equal(screen.activity, null)
    assert.equal(screen.composer, null)
    screen.output(busy)
    await expectState(screen, 'working')
    screen.output(idle)
    await expectState(screen, 'idle')
    assert.deepEqual(screen.composer, { state: 'empty' })
  }
})

test('history Enter before the first recovered classification still waits for a turn', async t => {
  const screen = new TerminalActivity('claude', tooWide, () => {})
  t.after(() => screen.dispose())
  // Leave the cancelled timer in place so this screen cannot schedule a
  // classification during the resize or the first asynchronous write.
  assert.ok(screen['timer'])
  clearTimeout(screen['timer'])
  try {
    screen.input('\x1b[A')
    screen.resize(normal)
    screen.output(boxFrame(['❯ run tests'], '? for shortcuts'))
    await waitForWrites(screen)
    assert.equal(screen.diagnostic, 'awaiting-redraw')
    assert.equal(screen.activity, null)
    assert.equal(screen.composer, null)
    assert.equal(screen['sampleDue'], false)
    screen.input('\r')
  } finally {
    screen['timer'] = undefined
  }
  screen.output(boxFrame(['❯'], '? for shortcuts'))
  await waitForSample(screen)
  assert.equal(screen.diagnostic, 'submitted')
  assert.equal(screen.activity, null)
  assert.equal(screen.composer, null)
})

test('history Enter during a queued resize keeps the recovered prompt guarded', async t => {
  for (const size of [{ cols: 72, rows: 24 }, { cols: 100, rows: 24 }, { cols: 80, rows: 30 }]) {
    const changes: (ScreenActivity | null)[] = []
    const screen = new TerminalActivity('codex', tooWide, () => { changes.push(screen.activity) })
    t.after(() => screen.dispose())
    screen.resize(normal)
    const prompt = redraw + emptyBox.join('\r\n') + '\x1b[2;3H'
    screen.output(prompt)
    await expectState(screen, 'idle')
    screen.input('\x1b[A')
    screen.output('\x1b[2;1H› run tests')
    await waitForSample(screen)
    assert.equal(screen.diagnostic, 'idle')
    assert.equal(screen.activity, 'idle')
    assert.equal(screen.currentRows()?.[1]?.trim(), '› run tests')

    const start = changes.length
    screen.output('\x1b[?25h')
    screen.resize(size)
    assert.equal(screen.diagnostic, 'updating')
    assert.equal(screen.activity, null)
    assert.equal(screen['pendingResizes'], 1)
    screen.input('\r')
    screen.output(prompt)
    await waitForSample(screen)
    assert.equal(screen.diagnostic, 'submitted')
    assert.equal(screen.activity, null)
    assert.equal(screen.composer, null)
    assert.deepEqual(changes.slice(start), [null])

    screen.output(redraw + working + '\r\n' + ready)
    await expectState(screen, 'working')
  }
})

test('a queued idle sample keeps a history submission guarded through the next write', async t => {
  const idle = boxFrame(['❯'], '? for shortcuts')
  const screen = await shownIn(t, 'claude', idle)
  await expectState(screen, 'idle')
  screen.input('\x1b[A')
  screen.output(boxFrame(['❯ run tests'], '? for shortcuts', [0, 11]))
  await waitForWrites(screen)
  assert.ok(screen.currentRows())
  // Make the timer due at the first of two write boundaries.
  screen.output('\x1b[?25h')
  screen.output('\x1b[2;12H')
  screen['sampleDue'] = true
  assert.equal(screen.composer, null)
  await waitForWrites(screen)
  assert.ok(screen.currentRows())
  assert.equal(screen.activity, 'idle')
  assert.deepEqual(screen.composer, { state: 'text', text: 'runtests', cursorAtEnd: true })
  screen.input('\r')
  screen.output(idle)
  await waitForSample(screen)
  assert.equal(screen.diagnostic, 'submitted')
  assert.equal(screen.activity, null)
  assert.equal(screen.composer, null)
})

for (const resize of [false, true]) test('continuous writes cannot hide a submitted turn, resize=' + resize, async t => {
  const idle = boxFrame(['❯'], '? for shortcuts')
  const screen = await shownIn(t, 'claude', idle)
  await expectState(screen, 'idle')
  screen.input('do it\r')
  if (resize) {
    screen.resize(tooWide)
    screen.resize(normal)
  }
  const busy = boxFrame(['❯'], 'esc to interrupt')
  // Feed the next frame while xterm is still processing the previous one.
  const term = screen['term']
  const write = term.write.bind(term)
  let streaming = true
  t.mock.method(term, 'write', (data: string, done: () => void) => write(data, () => {
    if (streaming) screen.output(busy)
    done()
  }))
  screen.output(busy)
  try { await expectState(screen, 'working') } finally { streaming = false }
  screen.output(idle)
  await expectState(screen, 'idle')
})

test('a blank Enter after a local command preserves the composer, a recalled command still waits', async t => {
  const idle = boxFrame(['❯'], '? for shortcuts')
  const screen = await shownIn(t, 'claude', idle)
  await expectState(screen, 'idle')
  for (const input of ['/usage\r', '\r', '\x1b[A\r']) {
    screen.input(input)
    screen.output(idle)
    await delay(150)
    assert.deepEqual(screen.composer, input.startsWith('\x1b') ? null : { state: 'empty' })
  }
})

test('pre-Enter writes cannot confirm a local command and queue overflow remains terminal', async t => {
  const idle = boxFrame(['❯'], '? for shortcuts')
  const screen = await shownIn(t, 'claude', idle)
  await expectState(screen, 'idle')
  screen.output(idle)
  screen.input('/usage\r')
  await delay(150)
  assert.equal(screen.composer, null)
  screen.output(idle)
  await delay(150)
  assert.deepEqual(screen.composer, { state: 'empty' })
  screen.output(idle)
  for (let i = 0; i < 130; i++) screen.resize(normal)
  screen.output(idle)
  assert.equal(screen.diagnostic, 'resize-overflow')
  unavailable(screen)
})

test('boxed multiline drafts separate prompt text from the progress row and footer', () => {
  const draft = [rule, '› line 1', '  line 2', '  line 3', '  line 4', rule, '? for shortcuts']
  assert.equal(classifyScreen('codex', [working, ...draft]), 'working')
  for (const cli of ['claude', 'copilot', 'antigravity'] as const) {
    const marker = cli === 'antigravity' ? '>' : '❯'
    assert.equal(classifyScreen(cli, [rule, marker + ' line 1', 'line 2', rule, 'esc to interrupt']), 'working')
  }
  assert.equal(classifyScreen('antigravity', ['When thinking, press Esc to cancel.', ...box('>', 'auto · Gemini 4 Neon · high')]), 'idle')
  assert.equal(classifyScreen('antigravity', ['✦ Thinking (esc to interrupt)', ...box('>', 'auto · Gemini 4 Neon · high')]), 'working')
  assert.equal(classifyScreen('claude', [rule, '❯ first', 'esc to interrupt', rule, '? for shortcuts']), 'idle')
})

test('arrows and mouse selection on a startup menu do not submit a draft', async t => {
  const screen = new TerminalActivity('codex', { cols: 80, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  screen.output('Do you trust this folder?')
  screen.input('\x1b[A\x1b[B\x1b[<0;10;6M\x1b[<0;10;6m\r')
  screen.output(redraw + ready)
  await expectState(screen, 'idle')
})

test('Codex progress with reduced motion, inline context and detail rows outranks the ready footer', () => {
  const composer = box('» Ask Codex to do anything', 'GPT-6.3-Astra ultra · C:\\work\\repo')
  assert.equal(classifyScreen('codex', composer), 'idle')
  for (const rows of [
    ['Working (1s • esc to interrupt)'],
    ['• Ran ls', '  └ file.txt', '  Inspecting files (5s • esc to interrupt)'],
    ['Inspecting files (1h 02m 03s · esc to interrupt) · 1 background terminal running'],
    ['• Reviewing (src) (2s • esc to interrupt)', '  └ Reading', '    configuration', '    and tests', '↳ follow up', 'shift+← edit last queued message'],
    ['◦ Working (1m 03s • esc to interrupt) · 1 background terminal running'],
    ['• Working (2s • esc to interrupt)', '└ Checking files', '  and configuration'],
  ]) assert.equal(classifyScreen('codex', [...rows, ...composer]), 'working')
  assert.equal(classifyScreen('codex', ['Use esc to interrupt', 'previous answer', ...composer]), 'idle')
  assert.equal(classifyScreen('codex', ['Working (1s • esc to interrupt)', 'previous answer', ...composer]), 'idle')
})

test('Codex detail scans stop at transcript boundaries and ambiguous controls stay unknown', () => {
  const composer = ready.split('\r\n')
  for (const rows of [
    ['• Ran ls', '└ file.txt'],
    [working, '└ Checking', 'final answer'],
    [working, '└ Checking', '  • Ran ls'],
    [working, '└ Checking', '  two', '  three', '  four'],
  ]) assert.equal(classifyScreen('codex', [...rows, ...composer]), 'idle')
  for (const suffix of ['inter', 'inter…', 'inter...']) {
    assert.equal(classifyScreen('codex', ['• Ran ls', '  └ file.txt', '  Working (2s • esc to ' + suffix, ...composer]), null)
  }
  for (const row of ['• Press (esc to interrupt) to stop', 'Inspecting (esc to interrupt)', '• Working (1m 03s • esc to inter…']) {
    assert.equal(classifyScreen('codex', [row, ...composer]), null)
    assert.equal(classifyScreen('codex', [row, '└ Checking', ...composer]), null)
  }
})

test('Codex recognizes the double-chevron marker on either approval option', () => {
  for (const selected of [1, 2]) {
    assert.equal(classifyScreen('codex', ['Would you like to run the following command?',
      (selected === 1 ? '» ' : '') + '1. Yes, proceed (y)', (selected === 2 ? '» ' : '') + '2. No, tell Codex why (esc)']), 'approval-needed')
  }
})

test('Codex ConPTY dividers keep both the prompt and footer separate through a turn', async t => {
  const cols = 227
  const bar = '─'.repeat(cols)
  const prompt = '› Ask Codex to do anything'.padEnd(cols)
  const footer = '  GPT-6.3 Astra high · ~/project\r\n  ← for agents · ? for shortcuts'
  const screen = new TerminalActivity('codex', { cols, rows: 73 }, () => {})
  t.after(() => screen.dispose())
  const frame = bar + prompt + '\r\n' + bar + footer
  screen.output('\x1b[69;1H' + frame)
  await expectState(screen, 'idle')
  screen.input('question\r')
  screen.output('\x1b[69;1H' + frame)
  await waitForSample(screen)
  assert.equal(screen.diagnostic, 'submitted', 'the echoed prompt cannot answer its own submission')
  screen.output('\x1b[67;1H' + working.padEnd(cols) + '\r\n\r\n' + frame)
  await expectState(screen, 'working')
  assert.equal(screen.composer, null)
  screen.output('\x1b[67;1H\x1b[2K')
  await expectState(screen, 'idle')
})

test('Codex accepts wrapped model and shortcut rows before and after a turn', async t => {
  const cols = 227
  const bar = '─'.repeat(cols)
  const screen = new TerminalActivity('codex', { cols, rows: 73 }, () => {})
  t.after(() => screen.dispose())
  const footer = '  GPT-6.3 Astra high · ~/project'.padEnd(cols) + '  ← for agents · ? for shortcuts'
  const frame = bar + '› Ask Codex to do anything'.padEnd(cols) + bar + footer
  screen.output('\x1b[68;1H' + frame)
  await expectState(screen, 'idle')
  screen.input('question\r')
  screen.output('\x1b[66;1H' + working)
  await expectState(screen, 'working')
  screen.output('\x1b[66;1H\x1b[2K')
  await expectState(screen, 'idle')
})

test('an unrelated wrapped transcript divider does not change a Codex footer', async t => {
  const cols = 60
  const bar = '─'.repeat(cols)
  const model = 'GPT-6.3 Astra high · ~/project'
  const screen = new TerminalActivity('codex', { cols, rows: 20 }, () => {})
  t.after(() => screen.dispose())
  for (const footer of [model.padEnd(cols) + '← for agents · ? for shortcuts', '? for shortcuts\r\n' + model,
    '100% context left · ? for shortcuts', 'custom label · ? for shortcuts']) {
    screen.output(redraw + bar + 'section note\r\n' + [bar, '› Ask', bar, footer].join('\r\n'))
    await expectState(screen, 'idle')
    screen.output(redraw)
    await expectState(screen, null)
  }
})

test('Codex handles either wrapped seam and keeps a split progress hint above the box', async t => {
  for (const [top, bottom] of [['', '\r\n'], ['\r\n', ''], ['', ''], ['\r\n', '\r\n']]) {
    const cols = 24
    const bar = '━'.repeat(cols)
    const screen = new TerminalActivity('codex', { cols, rows: 16 }, () => {})
    t.after(() => screen.dispose())
    const frame = bar + top + '» Ask\r\n' + bar + bottom + '? for shortcuts'
    screen.output(frame)
    for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(5)
    screen.input('\r') // Recalled prompt, possibly before the first activity sample.
    assert.equal(screen.diagnostic, 'submitted')
    screen.output(redraw + working + '\r\n' + frame)
    await expectState(screen, 'working')
    screen.output(redraw + frame)
    await expectState(screen, 'idle')
  }
})

test('Codex preserves Working when a divider moves onto a previously wrapped row', async t => {
  const cols = 60
  const bar = '─'.repeat(cols)
  const screen = new TerminalActivity('codex', { cols, rows: 20 }, () => {})
  t.after(() => screen.dispose())
  const box = bar + '› Ask\x1b[K\r\n' + bar + '? for shortcuts\x1b[K'
  screen.output('\x1b[5;1H' + box)
  await expectState(screen, 'idle')
  screen.input('ask\r')
  screen.output('\x1b[4;1H' + working + '\r\n' + box)
  await expectState(screen, 'working')
  // Cursor-addressed repaints can leave the old prompt's wrap flag on the bottom rule.
  screen.output('\x1b[3;1H' + working + '\x1b[K\r\n' + box + '\r\n\x1b[K')
  await delay(150)
  assert.equal(screen.activity, 'working')
  screen.output('\x1b[4;1H' + bar + '› longer draft\x1b[K\r\nsecond line\x1b[K\r\n' + bar + '? for shortcuts')
  await delay(150)
  assert.equal(screen.activity, 'working')
  screen.output(redraw + working.padEnd(cols) + bar + '› Ask'.padEnd(cols) + bar + '? for shortcuts')
  await delay(150)
  assert.equal(screen.activity, 'working')
})

test('Codex keeps reflowed divider fragments together even for one remaining cell', async t => {
  for (const cols of [59, 40]) {
    const screen = new TerminalActivity('codex', { cols: 60, rows: 20 }, () => {})
    t.after(() => screen.dispose())
    const bar = '─'.repeat(60)
    screen.output([working, bar, '› Ask', bar, '? for shortcuts'].join('\r\n'))
    await expectState(screen, 'working')
    screen.resize({ cols, rows: 20 })
    await delay(150)
    assert.equal(screen.activity, 'working')
  }
})

test('a wrapped divider alone or quoted prompt is not new Codex activity evidence', async t => {
  const bar = '─'.repeat(60)
  const screen = new TerminalActivity('codex', { cols: 60, rows: 20 }, () => {})
  t.after(() => screen.dispose())
  for (const text of [
    bar + '› example\r\nmore text\r\n? for shortcuts',
    bar + '› example\r\n' + bar + 'quoted ? for shortcuts\r\nactual response',
    bar + '› example\r\n' + bar + '? for shortcuts\r\nactual response',
  ]) {
    screen.output(redraw + ready)
    await expectState(screen, 'idle')
    screen.output(redraw + text)
    await expectState(screen, null)
  }
  screen.output(redraw + working + '\r\n' + bar + '› Ask\r\n' + bar + 'other hint · ? for shortcuts')
  await expectState(screen, 'working')
  const claude = new TerminalActivity('claude', { cols: 60, rows: 20 }, () => {})
  t.after(() => claude.dispose())
  claude.output(bar + '❯ Ask\r\n' + bar + '? for shortcuts')
  await expectState(claude, 'idle')
})

test('Codex follows cursor-positioned Windows-style repaints through submission and completion', async t => {
  const screen = new TerminalActivity('codex', { cols: 80, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  screen.output('\x1b[20;1H» Ask Codex to do anything\x1b[22;3HGPT-6.3-Astra ultra · C:\\work\\repo\x1b[20;3H')
  await expectState(screen, 'idle')
  screen.input('test\r')
  assert.equal(screen.activity, null)
  screen.output('\x1b[18;3HWorking (2s • esc to inter')
  screen.output('rupt) · 1 background terminal running\x1b[20;3H')
  await expectState(screen, 'working')
  screen.output('\x1b[18;1H' + 'Finished checking the project.'.padEnd(78) + '\x1b[20;3H')
  await expectState(screen, 'idle')
})

test('narrow docked Linux Copilot footers, clipped hints, model slugs, exit warnings, and all working spinner glyphs', () => {
  // Real Copilot v1.0.104 footers across 34-100 cols (with and without open sidebar / model slug)
  const validIdleFooters = [
    '← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab',
    '← open sidebar · Interactive · Manual Approval · / commands  claude-sonnet-4.5',
    'Interactive · Allow All · / commands · ? help · tab next tab',
    'Interactive · Manual Approval · / commands · tab next tab',
    'Interactive · Manual Approval · / commands   claude-sonnet-4.5',
    'Plan · Manual Approval · / commands · ? help · tab next tab',
    'Autopilot · Allow All · / commands · tab next tab',
    'Interactive · Assisted Approval · / commands',
    'Interactive · Future Mode · / commands',
    'Interactive · Manual Approval · / com',
    'Interactive · Allow All · / com',
    'Interactive · Manual Approval ·',
    'Interactive · Manual Approval ·  claude-sonnet-4.5',
    'Interactive · Manual Approval · @ files · # issues',
    'Interactive · Manual Approval · @ files · #  claude-sonnet-4.5',
    'Interactive · Manual Approval · @ files · #  claude-sonnet-4.5 (1x)',
    'Interactive · Manual Approval · / comm  claude-sonnet-4.5 (1x)',
    'Interactive · Manual Approval ·  claude-haiku-4.5 (0.33x)',
    'Interactive · Allow All ·  gpt-5-mini (0x)',
    'Interactive · Manual Approval ·  Auto',
    'Interactive · Manual Approval · @ files ·  Auto',
    'Interactive · Manual Approval ·  openai/gpt-5',
    'Interactive · Manual Approval · / com  ollama:llama3',
    'Interactive · Manual Approval · @ files · # issue',
    'Interactive · Manual Approval · @ files ·',
    'Interactive · Manual Approval · @',
    'INTERACTIVE · MANUAL APPROVAL · / COM TEST-MODEL',
    // Copilot CLI v1.0.128 / v1.0.129 draft footers, trailing plan hint, ellipsis clipping, Plan/Autopilot no-hint drafts, and narrow <=42 col footers
    'Interactive · Allow All · @ files/sessions · # issues',
    '← open sidebar · Interactive · Allow All · @ files/sessions · # issues',
    'Interactive · Allow All · @ files/sessions · # issues claude-sonnet-4.5',
    'Interactive · Allow All · @ files/sessions · # issues · ctrl+y view/edit plan',
    'Interactive · Allow All · @ files/sessions · # issues · ctrl+y view/edit plan claude-opus-4.6 (1x)',
    'Interactive · Future Mode · @ files/sessions · # issues',
    'Interactive · Allow All · @ files/sessions … claude-sonnet-4.5',
    'Interactive · Allow All · @ fil… claude-sonnet-4.5',
    'Interactive · Allow All · / com… claude-sonnet-4.5',
    'Interactive · Manual Approval · / comma… claude-sonnet-4.5',
    'Interactive · Allow All · … claude-sonnet-4.5',
    'Interactive · Allow All · ctrl+y view/edit plan',
    'Interactive · Allow All · ctrl+y view/edit… claude-sonnet-4.5',
    'Plan · Allow All · / commands · ctrl+y view/edit plan',
    'Plan · Allow All',
    'Plan · Allow All claude-sonnet-4.5',
    'Plan · Manual Approval claude-sonnet-4.5',
    'Autopilot · Allow All claude-sonnet-4.5',
    'Interactive · Allow · claude-sonnet-4.5',
    'Interactive · Allow ·',
    'Interactive · Manual · claude-sonnet-4.5',
    'Interactive claude-sonnet-4.5',
    'Interactive gpt-5.4 (high) (1x)',
    'Plan claude-opus-4.6 (medium) (3x)',
    'Interactive · Manual Approval · gpt-5.4 (none) (1x)',
    'Interactive · Manual Approval · gpt-5.4 (minimal) (0.33x)',
    'Interactive · Manual Approval · gpt-5.4 (xhigh) (1x)',
    'Interactive · Manual Approval · claude-opus-4.6 (fast) (2x)',
  ]
  for (const footer of validIdleFooters) {
    assert.equal(classifyScreen('copilot', box('❯', footer)), 'idle', `empty: ${footer}`)
    assert.equal(classifyScreen('copilot', box('❯ [Paste #1 - 20 lines]', footer)), 'idle', `draft: ${footer}`)
  }

  // All four live working spinner glyphs observed in Copilot CLI v1.0.104+
  for (const glyph of ['○', '◎', '◉', '●']) {
    assert.equal(classifyScreen('copilot', box('❯', `${glyph} Working esc esc edit prompt`)), 'working', glyph)
  }
  assert.equal(classifyScreen('copilot', box('❯', '● Retrying model request · 0s ctrl+c interrupt')), 'working')

  // Exit warning must reject both standalone and appended two-line forms on wide and narrow footers
  assert.equal(classifyScreen('copilot', box('❯', 'ctrl+c again to exit')), null)
  assert.equal(classifyScreen('copilot', [...box('❯', 'Interactive · Manual Approval · / commands'), 'ctrl+c again to exit']), null)
  assert.equal(classifyScreen('copilot', [...box('❯', 'Interactive · Allow All · @ files/sessions · # issues'), 'ctrl+c again to exit']), null)
  assert.equal(classifyScreen('copilot', [...box('❯', '← open sidebar · Interactive · Manual Approval · / commands · ? help'), 'Press Ctrl+C again to exit']), null)

  // Unknown/short approval labels, arbitrary trailing words, and ctrl+ prefixes must not match
  for (const invalid of [
    'Interactive · Unknown state ·',
    'Interactive · Unknown state · / com',
    'Interactive · Unknown state · claude-sonnet-4.5',
    'Interactive · Unknown state claude-sonnet-4.5',
    'Interactive · AllowX · claude-sonnet-4.5',
    'Interactive · Man · claude-sonnet-4.5',
    'Interactive · Manual Approval · paused',
    'Interactive · Manual Approval · paused…',
    'Interactive · Manual Approval · random text',
    'Interactive · Manual Approval · random text gpt-5',
    'Interactive · Manual Approval · Loading…',
    'Interactive · Manual Approval · error.',
    'Interactive · Manual Approval · c',
    'Interactive · Manual Approval · ctrl+',
    'Interactive · Manual Approval · ctrl+c',
    'Plan · Allow All random text gpt-5',
    'Plan · Allow All-foo',
    'Plan · Allow All /',
    'Plan · Allow All @',
    'Interactive',
    'Interactive random text',
    'Interactive random text gpt-5',
    'Interactive · foo-bar',
  ]) {
    assert.equal(classifyScreen('copilot', box('❯', invalid)), null, `empty invalid: ${invalid}`)
    assert.equal(classifyScreen('copilot', box('❯ draft', invalid)), null, `draft invalid: ${invalid}`)
  }
})

test('TerminalActivity tracks narrow Linux Copilot empty -> clipped draft -> Enter -> ○ Working -> narrow idle', async t => {
  for (const [cols, emptyFooter, draftFooter] of [
    [64, 'Interactive · Manual Approval · / commands   claude-sonnet-4.5', 'Interactive · Manual Approval · @ files · #  claude-sonnet-4.5'],
    [80, 'Interactive · Allow All · / commands         claude-sonnet-4.5', 'Interactive · Allow All · @ files/sessions · # issues'],
    [64, 'Interactive · Allow All · / com… claude-sonnet-4.5', 'Interactive · Allow All · @ files/sessions … claude-sonnet-4.5'],
    [96, 'Interactive · Allow All · / commands         claude-sonnet-4.5', 'Interactive · Allow All · @ files/sessions · # issues · ctrl+y view/edit plan'],
  ] as const) {
    const screen = new TerminalActivity('copilot', { cols, rows: 24 }, () => {})
    t.after(() => screen.dispose())
    const promptState = (): 'empty' | 'draft' | null => screen.idleCopilotPrompt

    // 1. Narrow docked idle empty prompt (no `open sidebar`)
    screen.output(redraw + box('❯', emptyFooter).join('\r\n'))
    await expectState(screen, 'idle')
    assert.equal(promptState(), 'empty', emptyFooter)

    // 2. Multiline paste renders draft footer
    screen.input('\u001b[200~Question line 1\nQuestion line 2\u001b[201~')
    screen.output(redraw + box('❯ [Paste #1 - 20 lines]', draftFooter).join('\r\n'))
    for (let i = 0; i < 100 && promptState() !== 'draft'; i++) await delay(20)
    assert.equal(promptState(), 'draft', draftFooter)

    // 3. Submit with Enter -> submitted=true suppresses stale idle until working arrives
    screen.input('\r')
    assert.equal(promptState(), null)
    screen.output(redraw + box('❯', emptyFooter).join('\r\n'))
    await delay(140)
    assert.equal(promptState(), null, 'stale idle before working must stay suppressed')

    // 4. ○ Working spinner clears submitted and transitions to working
    screen.output(redraw + box('❯', '○ Working esc esc edit prompt').join('\r\n'))
    await expectState(screen, 'working')
    assert.equal(promptState(), null)

    // 5. Return to narrow docked idle empty prompt -> idleCopilotPrompt === 'empty' again
    screen.output(redraw + box('❯', emptyFooter).join('\r\n'))
    await expectState(screen, 'idle')
    assert.equal(promptState(), 'empty', `return to idle: ${emptyFooter}`)
  }
})

// Prompt boxes captured from Copilot 1.0.129 (Windows and WSL), Claude Code 2.1.358, Codex 0.180.0 and Antigravity 1.6.4.
const dim = (text: string) => `\x1b[2m${text}\x1b[22m`
const grey = (text: string) => `\x1b[90m${text}\x1b[39m`
/** A whole frame; the cursor is left `[row, column]` from the top of the box, or on its first row. */
function boxFrame(body: string[], footer: string, cursor: [number, number] = [0, 2], above: string[] = []): string {
  const lines = [...above, rule, ...body, rule, footer]
  return redraw + lines.join('\r\n') + `\x1b[${above.length + 2 + cursor[0]};${cursor[1] + 1}H`
}
async function shownIn(t: { after(fn: () => void): void }, cli: ConstructorParameters<typeof TerminalActivity>[0], frame: string, size = { cols: 100, rows: 36 }) {
  const screen = new TerminalActivity(cli, size, () => {})
  t.after(() => screen.dispose())
  screen.output(frame)
  for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(10)
  return screen
}

const emptyBoxes = [
  ['copilot', '❯', ' Interactive             Claude Sonnet 5.5 · M…'],
  ['copilot', '❯', ' Interactive                  Claude Sonnet 5.5'],
  ['copilot', '❯', ' Interactive · Manual Approval · / … Claude Sonnet 5.5 · Medium'],
  ['copilot', '❯', ' Interactive · Manual Approval · / commands          Claude Sonnet 5.5 · Medium'],
  ['copilot', '❯', ' ← open sidebar · Interactive · Manual Approval · / commands · tab next tab       Claude Sonnet 5.5'],
  ['claude', '❯\u00a0' + dim('Try "fix lint errors"'), '  ⏵⏵ auto mode on (shift+tab to cycle)'],
  ['codex', '› ' + dim('Ask Codex to do anything'), '  ? for shortcuts'],
  ['antigravity', '> ' + grey('Auto mode: edits & safe commands auto-appr...'), '? for shortcuts        auto · Gemini Neon · high'],
] as const

test('the composer is empty only with nothing but the hint of its CLI in it', async t => {
  for (const [cli, prompt, footer] of emptyBoxes) {
    assert.deepEqual((await shownIn(t, cli, boxFrame([prompt], footer))).composer, { state: 'empty' }, `${cli}: ${footer}`)
  }
  // Text the person can see but Desktop did not type, such as a prompt that Esc brought back.
  for (const [cli, prompt, footer] of [
    ['copilot', '❯ restored', ' Interactive · Manual Approval · @ files/sessions ·… Claude Sonnet 5.5 · Medium'],
    ['claude', '❯\u00a0restored', '  ⏵⏵ auto mode on (shift+tab to cycle)'],
    ['codex', '› restored', '  ? for shortcuts'],
    ['antigravity', '> restored', '? for shortcuts        auto · Gemini Neon · high'],
  ] as const) {
    assert.deepEqual((await shownIn(t, cli, boxFrame([prompt], footer, [0, 10]))).composer, { state: 'text', text: 'restored', cursorAtEnd: true }, cli)
    assert.equal((await shownIn(t, cli, boxFrame([prompt], footer))).composer?.state, 'text', `${cli}, cursor moved to the start`)
  }
  const overflow = await shownIn(t, 'antigravity', boxFrame(['> ' + grey('↑ 9 more lines')], 'auto · Gemini Neon · high'))
  assert.notEqual(overflow.composer?.state, 'empty', 'the same grey marks a draft taller than the box')
})

test('a composer that does not have the keys is never read', async t => {
  for (const [cli, frame, why] of [
    ['claude', boxFrame(['❯'], '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'), 'a turn'],
    ['copilot', boxFrame(['❯'], '◉ Working ctrl+c interrupt   ui-check-model'), 'a turn'],
    ['codex', boxFrame(['› ' + dim('Ask Codex to do anything')], '? for shortcuts', [0, 2], [working]), 'a turn above the box'],
    ['codex', boxFrame(['› [Pasted Content 10 chars]'], '', [0, 27], [working]), 'a turn above a box without a footer'],
    ['claude', boxFrame(['❯'], 'Enter to select · Esc to cancel'), 'a menu'],
    ['copilot', boxFrame(['❯'], ' esc again to rewind          Claude Sonnet 5.5'), 'a pending rewind'],
    ['copilot', boxFrame(['❯'], ' Interactive · Manual Approval · Loading… Claude Sonnet 5.5 · Medium'), 'loading'],
    ['claude', redraw + ['Do you want to proceed?', '❯ 1. Yes', '2. No', 'Esc to cancel'].join('\r\n'), 'an approval'],
    ['codex', redraw + ['› 1. gpt-6', '  2. gpt-5', 'enter to select · esc to cancel'].join('\r\n'), 'a menu row that looks like the prompt'],
    ['antigravity', redraw + ['Do you trust the contents of this project?', '> Yes, I trust this folder', 'No, exit'].join('\r\n'), 'a trust screen'],
  ] as const) {
    assert.equal((await shownIn(t, cli, frame)).composer, null, `${cli}: ${why}`)
  }
})

test('the composer reports a paste as each CLI shows it, taller than the rows the activity badge reads', async t => {
  const body = (await shownIn(t, 'claude', boxFrame(['❯\u00a0[Pasted text #1 +10 lines]'], '  paste again to expand', [0, 28]))).composer
  assert.deepEqual(body, { state: 'text', text: '[Pastedtext#1+10lines]', cursorAtEnd: true })
  assert.deepEqual((await shownIn(t, 'codex', boxFrame(['› [Pasted Content 1642 chars]'], '', [0, 29]))).composer,
    { state: 'text', text: '[PastedContent1642chars]', cursorAtEnd: true })
  const rows = Array.from({ length: 22 }, (_, i) => `  row ${i}`)
  for (const [cli, first, footer] of [
    ['copilot', '❯ first', ' Interactive · Manual Approval · @ files/sessions · # issues             Claude Sonnet 5.5 · Medium'],
    ['antigravity', '> ' + grey('↑ 9 more lines'), '                              Gemini Neon · high'],
  ] as const) {
    const screen = await shownIn(t, cli, boxFrame([first, ...rows], footer, [22, 8]))
    const text = (cli === 'copilot' ? 'first' : '') + rows.join('').replace(/\s+/g, '')
    assert.deepEqual(screen.composer, { state: 'text', text, cursorAtEnd: true }, cli)
  }
})

test('the Copilot cursor reaches the end in cells, including combined and wide characters', async t => {
  for (const [text, end] of [['Check cafe\u0301', 12], ['Check café', 12], ['Check 界', 10], ['Check ⚠️', 10],
    ['सभी परीक्षण रिपोर्ट की जाँच करें', 21], ['সব পরীক্ষার রিপোর্ট দেখুন', 17], ['ตรวจสอบรายงานการทดสอบทั้งหมด', 28]] as const) {
    for (const x of [end - 1, end]) {
      const frame = boxFrame(['❯ ' + text], 'Interactive · Manual Approval · @ files · # issues', [0, x])
      const screen = await shownIn(t, 'copilot', frame)
      assert.deepEqual(screen.composer, { state: 'text', text: text.replaceAll(' ', ''), cursorAtEnd: x === end })
    }
  }
})

test('the Copilot terminal starts with an already used Node buffer pool', () => {
  // Force a nonzero offset for the first decoded trie, before the first
  // import. The default pool sometimes masks this by starting a new slab.
  execFileSync(process.execPath, ['--input-type=module', '-e', 'Buffer.poolSize = 1024 * 1024; ' +
    'Buffer.allocUnsafe(65536).fill(0); Buffer.allocUnsafe(65536).fill(0); ' +
    'const { TerminalActivity } = await import(process.argv[1]); ' +
    'new TerminalActivity("copilot", { cols: 80, rows: 24 }, () => {}).dispose()',
  new URL('./terminal-activity.js', import.meta.url).href], { windowsHide: true })
})

test('ConPTY repaints the entire old Copilot divider under a wrapped WSL emoji paste', async t => {
  // Reduced from Copilot 1.0.105 through wsl.exe at 80 × 24. Rows 19 and
  // 21 end with spaces instead of erase-to-end. Row 21 was the top rule.
  const id = '[Copilot CLI Desktop · scheduled · 001122334455]'
  const line = '─'.repeat(80)
  for (const mark of ['✅', '⚠️']) {
    const output = '\x1b[21;1H' + line + '\r\n❯ \r\n' + line + '\x1b[17;1H' + [
      line,
      '❯ ' + id + '\x1b[K',
      '  Check the ✅ row then deploy. Check the ✅ row then deploy. Check the ✅' + ' '.repeat(6),
      '  row then deploy. Check the ✅ row then deploy. Check the ✅ row then\x1b[K',
      '  deploy. Check the ✅ row then deploy. Check the ✅ row then deploy. Check' + ' '.repeat(5),
      '  the ✅ row then deploy.\x1b[K',
    ].join('\r\n').replaceAll('✅', mark) +
      '\x1b[24;1H Interactive · Manual Approval · @ files · # issues\x1b[K\x1b[22;26H\x1b[?25h'
    const screen = await shownIn(t, 'copilot', output, { cols: 80, rows: 24 })
    const frame = screen.copilotInputFrame!
    const message = id + '\n' + ('Check the ' + mark + ' row then deploy. ').repeat(8).trim()
    const matches = (text: string) => pasteLanded(screen.composer, text, {
      requireClipEvidence: true, visibleRows: frame.body, canWrap: frame.canWrap,
    })
    assert.ok(matches(message), mark)
    assert.equal(matches(message.replace(mark, '─')), false)
  }
})

test('WSL paste checks accept the wrapped rows of Copilot 1.0.105 without accepting a changed filename', async t => {
  // Body rows captured at 80 × 24 from the signed-out Linux CLI.
  const id = '[Copilot CLI Desktop · scheduled · 001122334455]'
  const examples: [string, string[]][] = [
    ['Check the file "release notes.md". '.repeat(8).trim(), Array<string>(4).fill('Check the file "release notes.md". Check the file "release notes.md".')],
    ['Check the ✅ row then deploy. '.repeat(8).trim(), [
      'Check the ✅ row then deploy. Check the ✅ row then deploy. Check the ✅',
      'row then deploy. Check the ✅ row then deploy. Check the ✅ row then',
      'deploy. Check the ✅ row then deploy. Check the ✅ row then deploy. Check',
      'the ✅ row then deploy.',
    ]],
    ['Run this:\n\tnpm test', ['Run this:', '    npm test']],
    ['First do this. \n\nThen do that.', ['First do this.', '', 'Then do that.']],
    ['When every item is done, or you are blocked or need the person: end your final answer with a line that says exactly KEEP-GOING: DONE and stop.', [
      'When every item is done, or you are blocked or need the person: end your      ',
      'final answer with a line that says exactly KEEP-GOING: DONE and stop.',
    ]],
  ]
  for (const [text, rows] of examples) {
    const screen = await shownIn(t, 'copilot', '\x1b[?25l' + boxFrame(['❯ ' + id, ...rows.map(row => '  ' + row)],
      'Interactive · Manual Approval · @ files · # issues'), { cols: 80, rows: 24 })
    const frame = screen.copilotInputFrame!
    const matches = (message: string) => pasteLanded(screen.composer, id + '\n' + message, {
      requireClipEvidence: true, visibleRows: frame.body, canWrap: frame.canWrap,
    })
    assert.ok(matches(text), text)
    if (text.includes('release notes')) assert.equal(matches(text.replace('release notes', 'releasenotes')), false)
  }
})

test('after an Enter the old empty box is not trusted, except after a known local command', async t => {
  const [, prompt, footer] = emptyBoxes[5]
  const idle = boxFrame([prompt], footer)
  const type = (screen: TerminalActivity, ...keys: string[]) => { for (const key of keys) for (const char of key.startsWith('\x1b') ? [key] : key) screen.input(char) }
  const settled = async (screen: TerminalActivity) => { await delay(120); for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(10) }
  for (const [keys, state] of [
    [['/usage', '\r'], 'empty'],
    [['/usage', '\r', '\x1b'], 'empty'],
    [['/clear', '\r'], 'empty'],
    [['/new', '\r'], 'empty'],
    [['/cwd /tmp', '\r'], 'empty'],
    [['/new idea', '\r'], undefined],
    [['/cwdx /tmp', '\r'], undefined],
    [['/usagee', '\x7f', '\r'], 'empty'],
    [['explain this', '\r'], undefined],
    [['/review-pr 42', '\r'], undefined],
    [['/resume', '\r'], undefined],
    [['/usage now', '\r'], undefined],
    [['ordinary', '\x1b[D', '\r'], undefined],
    [['/usage', '\x1b[D', '\r'], undefined],
    [['explain this', '\r', '/usage', '\r'], undefined],
    [['/usage', '\r', 'explain this', '\r'], undefined],
  ] as const) {
    const screen = await shownIn(t, 'claude', idle)
    await expectState(screen, 'idle')
    type(screen, ...keys)
    assert.equal(screen.composer, null, `${JSON.stringify(keys)}: nothing drawn since`)
    screen.output(idle)
    await settled(screen)
    assert.equal((screen.composer as Composer | null)?.state, state, JSON.stringify(keys))
    if (state) continue
    screen.output(boxFrame(['❯'], '? for shortcuts · esc to interrupt'))
    await expectState(screen, 'working')
    screen.output(idle)
    await expectState(screen, 'idle')
    assert.deepEqual(screen.composer, { state: 'empty' }, 'the turn was seen, then ended')
  }
})

test('a Copilot prompt after a known local command counts as settled only once its new frame is idle', async t => {
  const idle = boxFrame(['❯'], ' ← open sidebar · Interactive · Manual Approval · / commands')
  for (const [command, state] of [['/new', 'empty'], ['/clear', 'empty'], ['/cwd /tmp', 'empty'], ['explain this', null]] as const) {
    const screen = await shownIn(t, 'copilot', idle)
    await expectState(screen, 'idle')
    assert.equal(screen.settledCopilotPrompt, 'empty')
    for (const char of command + '\r') screen.input(char)
    assert.equal(screen.settledCopilotPrompt, null, command + ': nothing drawn since')
    screen.output(idle)
    await delay(150)
    assert.equal(screen.settledCopilotPrompt, state, command)
    assert.equal(screen.idleCopilotPrompt, null, 'other senders still wait')
    screen.output(boxFrame(['❯'], ' Working · esc to interrupt'))
    await expectState(screen, 'working')
    assert.equal(screen.settledCopilotPrompt, null)
  }
})

test('Copilot without the focus hides its cursor and leaves it outside the prompt box', async t => {
  const idle = ' ← open sidebar · Interactive · Manual Approval · / commands · tab next tab         Copilot Fusion'
  const typing = ' Interactive · Manual Approval · @ files/sessions · # issues            Claude Sonnet 5.5'
  // Clicking in the Git panel takes the focus: the frame ends in the footer and the cursor stays there.
  const unfocused = (body: string[], footer: string) => '\x1b[?25l' + boxFrame(body, footer, [body.length + 1, 40])
  assert.deepEqual((await shownIn(t, 'copilot', unfocused(['❯'], idle))).composer, { state: 'empty' })
  assert.deepEqual((await shownIn(t, 'copilot', unfocused(['❯ restored', '  text'], typing))).composer,
    { state: 'text', text: 'restoredtext', cursorAtEnd: true })
  // A visible cursor still counts, also once it is shown again.
  assert.notEqual((await shownIn(t, 'copilot', boxFrame(['❯'], idle, [2, 40]))).composer?.state, 'empty')
  const back = await shownIn(t, 'copilot', unfocused(['❯ restored'], typing) + '\x1b[?25h' + boxFrame(['❯ restored'], typing, [0, 4]))
  assert.deepEqual(back.composer, { state: 'text', text: 'restored', cursorAtEnd: false })
})

test('a turn whose interrupt hint is split over two rows keeps the composer closed', async t => {
  const progress = 'Inspecting files (1h 02m 03s · esc to interrupt) · 1 background terminal running'
  const size = { cols: 44, rows: 20 }
  const empty = ['› ' + dim('Ask Codex to do anything')], marker = ['› [Pasted Content 1642 chars]']
  const details = ['  └ Reading', '    configuration', '    and tests']
  for (const above of [
    [progress], ['• Working (12s · esc to inter', 'rupt)'], ['• Working (12s · esc', '  to interrupt)'],
    ['• Reviewing grouped changes (2s • esc to', '  interrupt)', ...details],
    ['• Reviewing grouped changes (2s • esc to', '  interrupt)', ...details, '• Queued follow-up inputs', '  ↳ and then', '  ↳ run the tests'],
    ['• Reviewing all of the grouped changes (1m', '  02s • esc…', ...details],
  ]) {
    const lines = (body: string[], footer: string) => redraw + [...above, '─'.repeat(44), ...body, '─'.repeat(44), footer].join('\r\n')
    assert.equal((await shownIn(t, 'codex', lines(empty, '? for shortcuts') + '\x1b[?25l', size)).composer, null, above.join(' | '))
    assert.equal((await shownIn(t, 'codex', lines(marker, '') + '\x1b[?25l', size)).composer, null, `${above.join(' | ')}, pasted`)
  }
  // An answer that ends with how to stop a server is not a turn.
  const answer = boxFrame(['❯'], ' Interactive · Manual Approval · / commands   Claude Sonnet 5.5', [0, 2], ['Press Ctrl+C to stop the server.'])
  assert.deepEqual((await shownIn(t, 'copilot', answer)).composer, { state: 'empty' })
})

test('a hint in a box without the cursor is not a draft', async t => {
  for (const [cli, prompt, footer] of emptyBoxes) {
    assert.equal((await shownIn(t, cli, boxFrame([prompt], footer, [2, 40]))).composer, null, `${cli}: ${footer}`)
  }
})

// Screens captured from Claude Code 2.1.358 through ConPTY.
const claudeModeLine = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const claudeBusyLine = claudeModeLine + ' · esc to interrupt'
const claudeProgressRow = '✻ Simmering… (15s · ↓ 516 tokens)'
/** The rule above Claude's composer with a session's name in it, `width` cells wide. */
const titleRule = (name: string, cols: number, width = name.length) => '─'.repeat(cols - width - 3) + ` ${name} ─`

test('Claude ConPTY rules keep the prompt and footer apart through a turn, with a draft typed during it', async t => {
  for (const cols of [80, 151]) {
    const bar = '─'.repeat(cols)
    for (const top of [bar, titleRule('My named session', cols), titleRule('修复状态', cols, 8), titleRule('Fix 🚀 now', cols, 10)]) {
      for (const [afterTop, afterBottom] of [['', '\r\n'], ['\r\n', ''], ['', ''], ['\r\n', '\r\n']]) {
        const changes: (ScreenActivity | null)[] = []
        const screen = new TerminalActivity('claude', { cols, rows: 24 }, () => { changes.push(screen.activity) })
        t.after(() => screen.dispose())
        const frame = (above: string, draft: string, footer: string) =>
          redraw + above + '\r\n' + top + afterTop + '❯\u00a0' + draft + '\r\n' + bar + afterBottom + footer
        screen.output(frame('', '', claudeModeLine + ' · ← for agents'))
        await expectState(screen, 'idle')
        screen.input('question\r')
        screen.output(frame('', 'question', claudeModeLine))
        await waitForSample(screen)
        assert.equal(screen.diagnostic, 'submitted', 'the echoed prompt cannot answer its own submission')
        screen.output(frame('❯ question\r\n· Simmering…', '', claudeBusyLine))
        await expectState(screen, 'working')
        const draftStart = changes.length
        screen.output(frame('❯ question\r\n' + claudeProgressRow, 'my draft', claudeModeLine))
        await waitForSample(screen)
        assert.equal(screen.activity, 'working', 'typing a draft removes the interrupt hint, not the turn')
        assert.equal(screen.composer, null)
        assert.deepEqual(changes.slice(draftStart), [])
        screen.output(frame('❯ question\r\n● done\r\n✻ Simmered for 16s · done 1:38 PM', 'my draft', claudeModeLine))
        await expectState(screen, 'idle')
      }
    }
  }
})

test('a Claude turn is seen on an alternate screen that got narrower, as when the Git panel opens', async t => {
  for (const clear of ['\x1b[2J', '']) {
    const screen = new TerminalActivity('claude', { cols: 137, rows: 24 }, () => {})
    t.after(() => screen.dispose())
    // ConPTY lets a full rule wrap into the next row and clears the end of every row.
    const frame = (above: string[], footer: string) => {
      const bar = '─'.repeat(cols)
      const rows = Array.from({ length: 24 - 4 }, (_, i) => above[i] ?? '')
      return clear + '\x1b[H' + rows.map(row => row + '\x1b[K\r\n').join('') + bar + '❯\u00a0\x1b[K\r\n' + bar + footer + '\x1b[K\x1b[22;3H'
    }
    let cols = 137
    screen.output('\x1b[?1049h' + frame([], '  ⏸ manual mode on · ? for shortcuts · ← for agents'))
    await expectState(screen, 'idle')
    cols = 81
    screen.resize({ cols, rows: 24 })
    screen.output(frame([], '  ⏸ manual mode on · ? for shortcuts · ← for agents'))
    await expectState(screen, 'idle')
    screen.input('question\r')
    screen.output(frame(['❯ question', '· Hatching…'], '  ⏸ manual mode on · esc to interrupt · ← for agents'))
    await expectState(screen, 'working')
    screen.output(frame(['❯ question', '● done', '✻ Worked for 1s · done 9:51 PM'], '  ⏸ manual mode on · ? for shortcuts'))
    await expectState(screen, 'idle')
    assert.equal(screen.composer?.state, 'empty')
  }
})

test('Claude names a session in a narrow pane without leading dashes, also below a full-width row', async t => {
  const cols = 60
  const bar = '─'.repeat(cols)
  const clipped = ' A rather long session name that cannot fit inside a narr… ─'
  assert.equal(clipped.length, cols)
  for (const top of [clipped, ' ' + 'n'.repeat(cols - 3) + ' ─', titleRule('Short', cols)]) {
    for (const above of ['x'.repeat(cols), 'text\r\n']) {
      for (const seam of ['', '\r\n']) {
        const screen = new TerminalActivity('claude', { cols, rows: 24 }, () => {})
        t.after(() => screen.dispose())
        screen.output(above + top + seam + '❯\u00a0\r\n' + bar + '\r\n  ⏵⏵ bypass permissions on · esc to interrupt')
        await expectState(screen, 'working')
        screen.output(redraw + above + top + seam + '❯\u00a0\r\n' + bar + '\r\n' + claudeModeLine)
        await expectState(screen, 'idle')
      }
    }
  }
})

test('a titled row is only a Claude rule at full width, directly above the prompt of a complete box', async t => {
  const cols = 60
  const bar = '─'.repeat(cols)
  const title = titleRule('name', cols)
  for (const text of [
    '── name ─\r\n❯ x\r\n' + bar + '\r\n' + claudeModeLine,
    title + '\r\n\r\n❯ x\r\n' + bar + '\r\n' + claudeModeLine,
    title + '❯ example\r\ntext\r\n' + claudeModeLine,
    'x'.repeat(cols - 2) + ' ─❯ example\r\nanswer\r\n' + claudeModeLine,
    title + '❯ example\r\n' + bar + '\r\nquoted\r\none\r\ntwo\r\nthree\r\n' + claudeModeLine,
    bar + '❯ example\r\nmore text\r\n? for shortcuts',
  ]) {
    const screen = new TerminalActivity('claude', { cols, rows: 24 }, () => {})
    t.after(() => screen.dispose())
    screen.output(text)
    await delay(150)
    assert.equal(screen.diagnostic, 'unclassified', text)
  }
  // Nothing on the screen tells a complete quoted box at the very bottom from a live one, wrapped or not.
  for (const seam of ['', '\r\n']) {
    const screen = new TerminalActivity('claude', { cols, rows: 24 }, () => {})
    t.after(() => screen.dispose())
    screen.output(bar + seam + '❯ example\r\n' + bar + seam + 'quoted ? for shortcuts\r\nactual response')
    await expectState(screen, 'idle')
  }
})

test('the last first-column marker above the box decides whether Claude is working', () => {
  const classify = (above: string[], footer = claudeModeLine) => classifyScreen('claude', [...above, ...box('❯', footer)])
  for (const row of ['· Gusting…', claudeProgressRow, '* Gusting… (running PostToolUse hook · 1m 4s · ↓ 1.2k tokens · thinking)',
    '✢ Fixing the status tests… (2s)', '✽ Sock-hopping… (running PostToolUse']) {
    assert.equal(classify(['● Ran it', row]), 'working', row)
    assert.equal(classify([row, '  ⎿  Tip: Run /install-slack-app', '     ☐ Next task']), 'working', row)
    // Claude indents whatever it quotes.
    assert.equal(classify(['● It printed:', '  ' + row]), 'idle', row)
    for (const later of ['● done', '❯ next question', '✻ Worked for 15s · done 1:38 PM · 1 shell still running']) {
      assert.equal(classify([row, later]), 'idle', later)
    }
  }
})

// Claude Code 2.1.358 puts the queued prompt and hint above the progress row.
const claudeQueued = '  ⎿  Queued · ctrl+x ctrl+s to send now'
const claudeQueuedNarrow = '  ctrl+x ctrl+s to send now'

test('a queued Claude prompt confirms reduced-motion progress before the timer appears', () => {
  const draft = box('❯ my draft', claudeModeLine)
  const progress = '● Billowing…'
  for (const hint of [claudeQueued, claudeQueuedNarrow]) {
    const queue = ['❯ first', '❯ second', hint]
    assert.equal(classifyScreen('claude', [...queue, progress, ...draft]), 'working')
    assert.equal(classifyScreen('claude', [...queue, '● Billowing… (16s)', ...draft]), 'working')
    assert.equal(classifyScreen('claude', [...queue, '✢ Processing…', ...draft]), 'working')
    // Neither a hint alone nor an older queue turns a later reply into progress.
    for (const above of [
      [hint], ['  ❯ example', hint], ['❯ explain ' + hint], ['❯ second', hint + ' later'],
      [...queue, '● done'], [...queue, '❯ next question'], [...queue, '✻ Worked for 15s'],
    ]) {
      assert.equal(classifyScreen('claude', [...above, progress, ...draft]), null, above.join('\n'))
    }
    for (const later of ['● done', '❯ next question', '✻ Worked for 15s', '∷ Interrupted']) {
      assert.equal(classifyScreen('claude', [...queue, later, ...draft]), 'idle', later)
    }
  }
})

test('Claude ConPTY keeps a queued turn working through a draft and releases the composer after completion', async t => {
  for (const [cols, hint] of [[136, claudeQueued], [40, claudeQueued], [32, claudeQueuedNarrow]] as const) {
    const bar = '─'.repeat(cols)
    const screen = new TerminalActivity('claude', { cols, rows: 35 }, () => {})
    t.after(() => screen.dispose())
    // ConPTY can wrap directly from the padded last line of a queued prompt into its hint.
    const queued = cols === 136 ? '❯ second' : '❯ second\r\n' + '  continued'.padEnd(cols)
    const queue = '❯ first\r\n' + queued.padEnd(cols) + hint.padEnd(cols)
    const draft = bar + '❯\u00a0draft\r\n' + bar + '  ⏵⏵ auto mode on'
    screen.output(redraw + queue + '\r\n● Inferring…\r\n' + draft)
    for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(1)
    assert.ok(screen.currentRows())
    assert.equal(screen.activity, null)
    assert.equal(screen.composer, null)
    await expectState(screen, 'working')
    assert.equal(screen.composer, null)
    screen.output(redraw + '❯ second\r\n● done\r\n✻ Worked for 12s\r\n' + draft)
    await expectState(screen, 'idle')
    assert.partialDeepStrictEqual(screen.composer, { state: 'text', text: 'draft' })
  }
})

test('a Claude turn with reduced motion is never idle once a draft is typed', () => {
  const classify = (above: string[], footer = claudeModeLine) => classifyScreen('claude', [...above, ...box('❯ my draft', footer)])
  for (const row of ["● Beboppin'… (6s · ↓ 13 tokens)", '● Gusting… (running UserPromptSubmit hook · 0s)', '● Gusting… (1m 4s · thinking)']) {
    assert.equal(classify(['❯ question', row]), 'working', row)
    assert.equal(classify([row, '● done']), 'idle', row)
  }
  // Without a time it can also be a reply that ends in an ellipsis.
  for (const row of ['● Gusting…', '● Reading 1 file… (ctrl+o to expand)']) {
    assert.equal(classify(['❯ question', row]), null, row)
    assert.equal(classify(['❯ question', row], claudeBusyLine), 'working', row)
    assert.equal(classify([row, '✻ Worked for 15s · done 1:38 PM']), 'idle', row)
  }
})

test('a clipped Claude interrupt hint is never idle, while a bare mode label is', () => {
  const hint = 'esc to interrupt'
  for (let length = 0; length < hint.length; length++) {
    for (const mode of ['⏵⏵ bypass permissions on', '⏵⏵ accept edits on (shift+tab to cycle)']) {
      const footer = `  ${mode} · ${hint.slice(0, length)}…`
      assert.equal(classifyScreen('claude', box('❯', footer)), null, footer)
      assert.equal(classifyScreen('claude', [claudeProgressRow, ...box('❯', footer)]), 'working', footer)
    }
  }
  // Also cut inside an earlier hint, at the separator, or above a second footer row.
  for (const footer of ['  ⏵⏵ bypass permissions on …', '  ⏵⏵ bypass permissions on ·…', '  ⏵⏵ bypass permissions on · PR #795 ·',
    '  ⏵⏵ bypass permissions on (shift+tab to cycl…', '  ⏵⏵ accept edits on (shift+tab to cycle) …', '  ⏵⏵ bypass permissions on · 1 shell …',
    '  ⏵⏵ bypass permissions on · 1 shell ·…']) {
    assert.equal(classifyScreen('claude', box('❯', footer)), null, footer)
  }
  for (const hint of ['esc to inter…', 'e…', '…']) {
    assert.equal(classifyScreen('claude', [...box('❯', '  ⏵⏵ bypass permissions on · ' + hint), '  Context left until auto-compact: 5%']), null, hint)
  }
  assert.equal(classifyScreen('claude', [...box('❯', '  ⏸ manual mode on'), '  ~/repo · a status line that is cut o…']), 'idle')
  assert.equal(classifyScreen('claude', box('❯', '  ⏵⏵ bypass permissions on · 1 shell · ↓ to ma…')), 'idle')
  for (const footer of ['  ⏸ manual mode on', '  ⏸ manual mode on · PR #786', '  ⏸ plan mode on', '  ⏵⏵ auto mode on', '  ⏵⏵ accept edits on',
    '  ⏵⏵ don\'t ask on', '  ⏵⏵ don’t ask on (shift+tab to cycle)',
    '  ⏵⏵ bypass permissions on', '  ⏵⏵ bypass permissions on · ← for agen…', '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage']) {
    assert.equal(classifyScreen('claude', box('❯', footer)), 'idle', footer)
  }
  assert.equal(classifyScreen('claude', box('❯', '  bypass permissions on the server')), null)
  assert.equal(classifyScreen('claude', box('❯', '  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt · ↓ to manage')), 'working')
})

test('a tall Claude draft or task list leaves the turn readable and the composer closed', async t => {
  const cols = 80
  const bar = '─'.repeat(cols)
  const screen = new TerminalActivity('claude', { cols, rows: 40 }, () => {})
  t.after(() => screen.dispose())
  const lines = Array.from({ length: 18 }, (_, i) => `  line ${i}`)
  screen.output(redraw + bar + '❯\u00a0first\r\n' + lines.join('\r\n') + '\r\n' + bar + '\r\n' + claudeModeLine)
  await expectState(screen, 'idle')
  const tasks = Array.from({ length: 18 }, (_, i) => `     ☐ Task ${i}`)
  screen.output(redraw + '✻ Simmering…\r\n' + tasks.join('\r\n') + '\r\n' + bar + '❯\u00a0my draft\r\n' + bar + '\r\n' + claudeModeLine)
  await expectState(screen, 'working')
  assert.equal(screen.composer, null)
})

test('the Claude composer is closed below a long task list before the first sample', async t => {
  const tasks = Array.from({ length: 8 }, (_, i) => `     ☐ Task ${i}`)
  for (const progress of ['✻ Simmering…', '● Simmering…']) {
    for (const [draft, footer] of [['', '  ⏸ manual mode on'], ['mynote', claudeModeLine], ['mynote', '  ⏵⏵ bypass permissions on']] as const) {
      const screen = new TerminalActivity('claude', { cols: 80, rows: 36 }, () => {})
      t.after(() => screen.dispose())
      screen.output(boxFrame(['❯\u00a0' + draft], footer, [0, 2 + draft.length], [progress, ...tasks]))
      for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(1)
      assert.equal(screen.activity, null, 'not sampled yet')
      assert.equal(screen.composer, null, `${progress} ${footer}`)
    }
  }
})

test('a Claude progress row that ConPTY wraps out of a padded row still means working', async t => {
  const cols = 34
  // The row above the progress row is padded to the last column, so the terminal wraps into the progress row, the rule and
  // the prompt in turn, as Claude 2.1.358 draws them in a narrow pane.
  const frame = (progress: string, footer: string) => redraw + '❯ Run the tests\r\n' + ' '.repeat(cols) + progress.padEnd(cols)
    + '─'.repeat(cols) + '❯\r\n' + '─'.repeat(cols) + '\r\n' + footer + '\x1b[5;3H'
  for (const [progress, expected] of [['✢ Beboppin\'…', 'working'], ['✻ Nesting… (5s · ↓ 93 tokens)', 'working'],
    ['● Nesting… (5s · ↓ 93 tokens)', 'working'], ['✻ Worked for 15s · done 1:38 PM', 'idle']] as const) {
    const screen = new TerminalActivity('claude', { cols, rows: 30 }, () => {})
    t.after(() => screen.dispose())
    screen.output(frame(progress, '  ⏵⏵ bypass permissions on · PR'))
    for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(1)
    assert.equal(screen.composer === null, expected === 'working', 'composer: ' + progress)
    await expectState(screen, expected)
  }
})

test('a Claude progress row means working wherever a narrow pane wraps it', async t => {
  const rows = ['✻ Simmering… (15s · ↓ 1.2k tokens · thinking)', '· Simmering… (running PostToolUse hook · 1m 4s · ↓ 1.2k tokens)',
    "● Beboppin'… (running PostToolUse · 15s · ↓ 1.2k tokens)"]
  const footer = '  ⏵⏵ bypass permissions on'
  // One terminal at a time for each width, so that the sampling timers are not starved.
  await Promise.all(Array.from({ length: 41 }, (_, i) => 26 + i).map(async cols => {
    const rule = '─'.repeat(cols)
    for (const row of rows) {
      // Wrapped by the terminal, below a row padded to the last column, and padded itself above a tip.
      const padded = ' '.repeat(cols) + row.padEnd(Math.ceil(row.length / cols) * cols)
      for (const above of [row + '\r\n', padded, padded + '  ⎿  Tip: ask\r\n']) {
        for (const draft of ['', 'draft']) {
          const screen = new TerminalActivity('claude', { cols, rows: 30 }, () => {})
          t.after(() => screen.dispose())
          screen.output(redraw + '❯ Run\r\n' + above + rule + '❯ ' + draft + '\r\n' + rule + '\r\n' + footer + '\x1b[3A\r\x1b[' + (2 + draft.length) + 'C')
          for (let i = 0; i < 500 && !screen.currentRows(); i++) await delay(1)
          assert.ok(screen.currentRows(), 'the frame is drawn')
          assert.equal(screen.composer, null, 'composer at ' + cols + ': ' + row)
          for (let i = 0; i < 500 && screen.activity === null; i++) await delay(10)
          assert.equal(screen.activity, 'working', cols + ': ' + row)
          screen.dispose()
        }
      }
    }
  }))
  // Claude can also break the row itself.
  assert.equal(classifyScreen('claude', ['✻ Simmering… (running PostToolUse hook', '· 1m 4s · ↓ 1.2k tokens)', ...box('❯ draft', footer)]), 'working')
})

test('a Claude permission menu under a wrapped rule still needs approval', async t => {
  const cols = 90
  const screen = new TerminalActivity('claude', { cols, rows: 36 }, () => {})
  t.after(() => screen.dispose())
  const dashes = '╌'.repeat(cols)
  screen.output('❯ Make a folder\r\n' + '─'.repeat(cols) + ' PowerShell command\r\n Create probe directory\r\n' + dashes + '\r\n mkdir probe\r\n' + dashes
    + '\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. Yes, and always allow access to\r\n      D:\\work\\repo from this\r\n      project\r\n   3. No\r\n'
    + ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel')
  await expectState(screen, 'approval-needed')
})

test('a WSL paste cannot use the previous idle Codex frame during a working repaint', async t => {
  const screen = await shownIn(t, 'codex', boxFrame(['›'], '? for shortcuts'))
  await expectState(screen, 'idle')
  assert.equal(screen.idleScreenVisible, true)
  screen.output(redraw + '• Working (3s • esc to interrupt)')
  assert.equal(screen.idleScreenVisible, false)
  for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(1)
  assert.ok(screen.currentRows())
  assert.equal(screen.idleScreenVisible, false)
})

test('Antigravity closes the composer and ignores approval Enter before the next activity sample', async t => {
  const frame = boxFrame(['> '], 'auto · Gemini Neon · high')
  for (const state of ['working', 'blocked:kind=permission', 'blocked:kind=question']) {
    const osc = '\x1b]7501;state=' + state + '\x07'
    const screen = await shownIn(t, 'antigravity', frame)
    await expectState(screen, 'idle')
    assert.deepEqual(screen.composer, { state: 'empty' })
    screen.output(osc)
    for (let i = 0; i < 100 && !screen.currentRows(); i++) await delay(1)
    assert.ok(screen.currentRows())
    assert.equal(screen.activity, 'idle', 'badge has not refreshed')
    assert.equal(screen.idleScreenVisible, false)
    assert.equal(screen.composer, null)
    screen.input('\r')
    assert.notEqual(screen.diagnostic, 'submitted')
    await expectState(screen, state === 'working' ? 'working' : 'approval-needed')
    screen.output('\x1b]7501;state=done\x07')
    await expectState(screen, 'idle')
    assert.deepEqual(screen.composer, { state: 'empty' })
  }

  const first = await shownIn(t, 'antigravity', frame + '\x1b]7501;state=blocked:kind=question\x07')
  assert.equal(first.activity, null)
  first.input('\r')
  assert.notEqual(first.diagnostic, 'submitted')
})

test('Antigravity 1.6.x footers, models, usageIndicators, file-edit approvals, and OSC 7501 status work', async t => {
  for (const footer of [
    'accept-edits · Gemini Neon · xhigh',
    'Gemini Neon · minimal',
    'Gemini Neon · none',
    'Gemini Neon · xhigh',
    'Gemini Helium · max ▇ 82%(3h)',
    'Gemini Helium · medium resets 3h',
    'Claude Opus 5.5 · high',
    'Orchestrator (Neon)',
    'Orchestrator (Carbon) ▇ 96%(5h)',
  ]) {
    assert.equal(classifyScreen('antigravity', box('> draft', footer)), 'idle', footer)
  }
  assert.equal(classifyScreen('antigravity', [
    'Accept this file edit?',
    '> 1. Yes, accept this change',
    '  2. No, reject this change',
  ]), 'approval-needed')

  assert.equal(parseOsc7501Activity('state=working:app=agy'), 'working')
  assert.equal(parseOsc7501Activity('state=blocked:kind=permission:app=agy'), 'approval-needed')
  assert.equal(parseOsc7501Activity('state=blocked:kind=question'), 'approval-needed')
  assert.equal(parseOsc7501Activity('state=blocked:kind=auth'), 'clear')
  assert.equal(parseOsc7501Activity('state=idle'), 'clear')
  assert.equal(parseOsc7501Activity('state=done:msg=RG9uZQ=='), 'clear')
  assert.equal(parseOsc7501Activity('state=error'), 'clear')
  assert.equal(parseOsc7501Activity('state=clear'), 'clear')
  assert.equal(parseOsc7501Activity('?'), undefined)
  assert.equal(parseOsc7501Activity('state=unknown'), undefined)
  assert.equal(parseOsc7501Activity('state=working:msg=' + 'a'.repeat(4097)), undefined)

  const screen = new TerminalActivity('antigravity', { cols: 80, rows: 24 }, () => {})
  t.after(() => screen.dispose())
  const idleFrame = redraw + [rule, '> ', rule, 'auto · Gemini Neon · high'].join('\r\n')
  screen.output(idleFrame)
  await expectState(screen, 'idle')

  // OSC 7501 upgrades to working and approval-needed even while the composer remains on screen.
  screen.output('\x1b]7501;state=working:app=agy\x1b\\')
  await expectState(screen, 'working')
  screen.output('\x1b]7501;state=blocked:kind=permission:app=agy\x07')
  await expectState(screen, 'approval-needed')
  screen.output('\x1b]7501;state=done\x1b\\')
  await expectState(screen, 'idle')

  // OSC 7501 must never override an active workspace trust screen.
  screen.output(redraw + ['Do you trust the contents of this project?', '> Yes, I trust this folder', 'No, exit'].join('\r\n')
    + '\x1b]7501;state=working\x1b\\')
  await expectState(screen, null)
})
