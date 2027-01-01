import assert from 'node:assert/strict'
import test from 'node:test'
import type { KeyboardEvent } from 'react'
import { handleComposerKeyDown } from '../renderer/composer-shortcuts.js'

type Key = KeyboardEvent<HTMLTextAreaElement>

function press(modifiers: Partial<Key> = {}, diff = false, readOnly = false) {
  const actions: string[] = []
  const input = {
    value: 'abcd', selectionStart: 1, selectionEnd: 3, maxLength: 4, readOnly,
    ownerDocument: { execCommand: () => false },
    setRangeText(text: string, start: number, end: number, mode: string) {
      assert.equal(mode, 'end')
      this.value = this.value.slice(0, start) + text + this.value.slice(end)
    },
  }
  const event = {
    key: 'Enter', nativeEvent: {}, currentTarget: input,
    preventDefault: () => actions.push('prevent'),
    stopPropagation: () => actions.push('stop'),
    ...modifiers,
  } as Key
  handleComposerKeyDown(event, {
    onEdit: text => actions.push(text),
    onEnter: () => actions.push('send'),
    ...(diff ? { onConfirm: () => actions.push('save'), onCancel: () => actions.push('cancel') } : {}),
  })
  return actions
}

test('chat and diff use their own confirm and Escape actions', () => {
  assert.deepEqual(press(), ['stop', 'prevent', 'send'])
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    assert.deepEqual(press(modifier), ['stop', 'prevent', 'send'])
    assert.deepEqual(press(modifier, true), ['stop', 'prevent', 'save'])
  }
  assert.deepEqual(press({ key: 'Escape' }), [])
  assert.deepEqual(press({ key: 'Escape' }, true), ['stop', 'prevent', 'cancel'])
})

test('composer leaves IME and handled keys alone and suppresses repeated or ambiguous sends', () => {
  for (const key of [{ nativeEvent: { isComposing: true } as globalThis.KeyboardEvent }, { keyCode: 229 },
    { defaultPrevented: true }, { key: 'a' }]) assert.deepEqual(press(key), [])
  for (const key of [{ repeat: true }, { ctrlKey: true, altKey: true }, { metaKey: true, shiftKey: true }]) {
    assert.deepEqual(press(key), ['stop', 'prevent'])
  }
})

test('Shift+Enter uses native editing and the Alt+Enter fallback updates the controlled draft at the limit', () => {
  assert.deepEqual(press({ shiftKey: true }), ['stop'])
  assert.deepEqual(press({ altKey: true }), ['stop', 'prevent', 'a\nd'])
  for (const key of [{}, { shiftKey: true }, { altKey: true }, { key: 'Escape' }]) {
    assert.deepEqual(press(key, true, true), ['stop', 'prevent'])
  }
})
