import assert from 'node:assert/strict'
import test from 'node:test'
import { conversationScreen, resizeComposer, resizeHold } from '../renderer/conversation-screen.js'

const rule = '─'.repeat(40)
const output = ['a tool result', '', '  details', '', '']
const ready = {
  copilot: [rule, '❯ draft', '  next line', rule, 'Interactive · Manual Approval · @ files · # issues      ui-check-model'],
  claude: ['── Session name ──', '❯ draft', '  next line', rule, '⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'],
  antigravity: [rule, '> draft', '  next line', rule, 'auto · Gemini 4 Neon · high'],
  codex: ['› draft', '  next line', 'GPT-6.3-Astra medium · ~/repo', '← for agents · ? for shortcuts'],
}
const busy = {
  copilot: [rule, '❯', rule, '◉ Working ctrl+c interrupt   ui-check-model'],
  claude: [rule, '❯', rule, '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'],
  antigravity: [rule, '>', rule, 'esc to cancel     auto · Gemini 4 Neon · high'],
  codex: ['• Working (3s • esc to interrupt)', ...ready.codex],
}

for (const cli of ['copilot', 'claude', 'codex', 'antigravity'] as const) {
  test(cli + ' conversation covers only rows above an identifiable native input, including a multiline draft', () => {
    const screen = [...ready[cli], '', '']
    assert.deepEqual(conversationScreen(cli, [...output, ...screen]), { top: output.length, activity: 'idle' })
    assert.deepEqual(conversationScreen(cli, [...output, ...busy[cli]]), { top: output.length + Number(cli === 'codex'), activity: 'working' })
    for (const dialog of [
      ['Do you trust this folder?'], ['Would you like to run the following command?', '1. Yes', '2. No'],
      ['Which branch?', '❯ 1. Main', '  2. Other'], ['Press Enter to confirm'], ['API Error: try again'],
      ['Permission denied'], ['Waiting for input'], ['Choose an option'], ['←/→ Navigate · Enter submit'],
    ]) {
      assert.equal(conversationScreen(cli, [...output, ...dialog, ...screen]), null, dialog.join(' '))
    }
    assert.equal(conversationScreen(cli, [...screen, 'Esc to close']), null)
    assert.equal(conversationScreen(cli, [...screen.map(row => row.replace('draft', '/resume'))]), null)
    assert.equal(conversationScreen(cli, ['unrecognized progress…']), null)
    assert.equal(conversationScreen(cli, ['1. Yes', '2. No', 'Enter to select']), null)
  })
}

test('Codex boxed composer and alternate chevron are recognized but queued work stays actionable', () => {
  const screen = [rule, '» draft', '  more', rule, '← for agents · ? for shortcuts']
  assert.deepEqual(conversationScreen('codex', [...output, ...screen]), { top: output.length, activity: 'idle' })
  assert.equal(conversationScreen('codex', ['• Working (3s • esc to interrupt)', '↳ prompt', ...screen]), null)
})

test('resize leaves room for a wrapped rule and draft even when the footer is gone', () => {
  const rows = [...Array<string>(20).fill('output'), rule, '──', '❯ draft', '  next line']
  assert.equal(conversationScreen('copilot', rows), null)
  assert.equal(resizeComposer('copilot', rows, 23, 23)?.top, 21)
  const wrapped = [...rows, ...Array<string>(28).fill('more draft')]
  assert.equal(resizeComposer('copilot', wrapped, 51, 36)?.top, 21)
  assert.equal(resizeComposer('copilot', output, 0, 4)?.top, 4)
})

test('resize exposes interactions and distinguishes a partial history reprint from an approval', () => {
  const rows = [...Array<string>(20).fill('output')]
  for (const line of ['API Error: retry', 'Choose an option', 'Permission required']) {
    assert.equal(resizeComposer('copilot', [...rows, line, ...ready.copilot], 22, 21), null)
  }
  for (const line of ['› /resume', '› @file']) {
    assert.equal(resizeComposer('codex', [...rows, line], 20, 20), null)
  }
  assert.equal(resizeComposer('codex', ['Would you like to run this?', '1. Yes', '2. No'], 2, 20), null)
  const old = ['› earlier', 'Error: old failure', '1. Yes, that is possible']
  assert.deepEqual(resizeComposer('codex', old, 2, 20), { top: 20, uncertain: true })
  assert.deepEqual(resizeComposer('codex', [...old, ...rows], 22, 20), { top: 20, uncertain: false })
})

test('resize waits for delayed redraws but cannot hold a missing composer indefinitely', () => {
  assert.equal(resizeHold(1001, 0, null, false), null)
  const late = resizeHold(990, 0, null, false)
  assert.equal(late?.until, 1140)
  assert.equal(resizeHold(1140, 0, late, false), null)
  const hint = resizeHold(1000, 1000, late, true)
  assert.equal(resizeHold(1150, 1100, hint, true), null)
  assert.equal(resizeHold(1060, 1000, hint, false)?.until, 2000)
  let hold = resizeHold(0, 0, null, false)
  for (let now = 100; now < 4000; now += 100) {
    hold = resizeHold(now, now, hold, false)
    assert.ok(hold)
  }
  assert.equal(resizeHold(4000, 4000, hold, false), null)
})
