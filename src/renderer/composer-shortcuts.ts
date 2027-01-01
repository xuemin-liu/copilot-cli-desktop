import type { KeyboardEvent } from 'react'
import { isMac } from './platform.js'

export const confirmKey = isMac ? 'Cmd+Enter' : 'Ctrl+Enter'

export function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, {
  onEdit, onEnter, onConfirm = onEnter, onCancel,
}: {
  onEdit(text: string): void
  onEnter(): void
  onConfirm?(): void
  onCancel?(): void
}): void {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
  if (event.key !== 'Enter' && !(event.key === 'Escape' && onCancel)) return
  event.stopPropagation()
  const input = event.currentTarget
  const confirm = event.ctrlKey || event.metaKey
  const blocked = input.readOnly || input.disabled || event.repeat
  // Native Shift+Enter preserves Chromium's selection, length limit and undo history.
  if (event.key === 'Enter' && event.shiftKey && !event.altKey && !confirm && !blocked) return
  event.preventDefault()
  if (blocked) return
  if (event.key === 'Escape') { onCancel?.(); return }
  if (event.altKey || event.shiftKey) {
    if (confirm) return
    const { selectionStart, selectionEnd, maxLength } = input
    if (maxLength >= 0 && input.value.length - (selectionEnd - selectionStart) >= maxLength) return
    // Chromium's editing command preserves undo and fires the same input event as typing.
    if (!input.ownerDocument.execCommand('insertText', false, '\n')) {
      input.setRangeText('\n', selectionStart, selectionEnd, 'end')
      onEdit(input.value)
    }
    return
  }
  if (!input.value.trim()) return
  if (confirm) onConfirm()
  else onEnter()
}
