import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { classifyScreen, TerminalActivity } from './terminal-activity.js'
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
  screen.output(redraw + ready)
  assert.equal(screen.activity, null)
  const next = new TerminalActivity('codex', { cols: 80, rows: 24 }, () => assert.fail('late update'))
  next.output(ready)
  next.dispose()
  await delay(150)
  assert.equal(screen.activity, null)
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
