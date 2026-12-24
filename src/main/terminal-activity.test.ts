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
