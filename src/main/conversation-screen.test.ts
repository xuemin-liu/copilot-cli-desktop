import assert from 'node:assert/strict'
import test from 'node:test'
import { conversationScreen } from '../renderer/conversation-screen.js'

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
