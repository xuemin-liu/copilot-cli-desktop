import assert from 'node:assert/strict'
import test from 'node:test'
import { isNewTabKey, isReopenKey, tabShortcutOwner } from '../renderer/tab-shortcuts.js'

/** An element that sits inside the given ancestors, for a helper that only asks `closest`. */
const inside = (...selectors: string[]): { closest(selector: string): unknown } => ({ closest: selector => selectors.includes(selector) ? {} : null })

test('Ctrl/Cmd+W and +T belong to the tools when pressed anywhere inside them, text fields included', () => {
  assert.equal(tabShortcutOwner(inside('.workspace-tools')), 'tools')
  assert.equal(tabShortcutOwner(inside('.workspace-tools', '.tool-terminal-panel')), 'terminal', 'a tool terminal keeps the key for its shell')
})

test('everything outside the tools, and a target that is not an element, belongs to the session', () => {
  assert.equal(tabShortcutOwner(inside()), 'session')
  assert.equal(tabShortcutOwner(inside('.tool-terminal-panel')), 'session')
  for (const target of [null, undefined, {}, 'body']) assert.equal(tabShortcutOwner(target), 'session')
})

for (const platform of ['win32', 'linux', 'darwin']) test('reopen keeps tab shortcuts separate on ' + platform, () => {
  const mac = platform === 'darwin'
  const key = { key: 'T', ctrlKey: !mac, metaKey: mac, shiftKey: true, altKey: false,
    target: null, repeat: false, defaultPrevented: false, isComposing: false }
  assert.ok(isReopenKey(key, undefined, mac))
  assert.ok(!isNewTabKey(key))
  assert.ok(isNewTabKey({ ...key, shiftKey: false }))
  assert.ok(!isReopenKey(key, 'off', mac))
  assert.ok(!isReopenKey(key, 'j', mac))
  assert.ok(isReopenKey({ ...key, key: 'j' }, 'j', mac))
  for (const patch of [{ shiftKey: false }, { altKey: true }, { ctrlKey: mac, metaKey: !mac }, { ctrlKey: true, metaKey: true },
    { key: 'Tab' }, { repeat: true }, { defaultPrevented: true }, { isComposing: true }]) {
    assert.ok(!isReopenKey({ ...key, ...patch }, 't', mac))
  }
  for (const target of [inside('.workspace-tools'), inside('.workspace-tools', '.tool-terminal-panel'), inside('.xterm')]) {
    assert.ok(!isReopenKey({ ...key, target: target as unknown as Element }, 't', mac))
  }
})
