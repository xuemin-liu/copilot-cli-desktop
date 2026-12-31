import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { MenuItemConstructorOptions } from 'electron'
import { menuPosition, parseItemMenu, showItemMenu, type ItemMenuEntry } from './native-item-menu.js'

const ENTRIES: ItemMenuEntry[] = [{ id: 'copy', label: 'Copy', enabled: true }, { separator: true }, { id: 'close', label: 'Close', enabled: false }]

class FakeWindow extends EventEmitter {
  destroyed = false
  isDestroyed(): boolean { return this.destroyed }
}

type PopupOptions = { window: FakeWindow; x?: number; y?: number; callback: () => void }

function fakeMenus() {
  const shown: { template: MenuItemConstructorOptions[]; options: PopupOptions; closed: number }[] = []
  const build = (template: MenuItemConstructorOptions[]) => {
    const entry = { template, options: undefined as unknown as PopupOptions, closed: 0 }
    return {
      popup(options: PopupOptions) {
        // Electron 45 throws the same for a fraction.
        for (const value of [options.x, options.y]) if (value !== undefined && !Number.isInteger(value)) throw new TypeError('x, y and positioningItem must be integers')
        entry.options = options
        shown.push(entry)
      },
      closePopup() { entry.closed++; entry.options.callback() },
    }
  }
  const click = (index: number, item: number): void => { (shown[index]!.template[item]!.click as () => void)() }
  return { shown, build, click }
}

test('a choice is answered whether the click comes before or after the menu reports that it closed', async () => {
  const window = new FakeWindow()
  const menus = fakeMenus()
  const first = showItemMenu(ENTRIES, window, null, menus.build)
  assert.deepEqual(menus.shown[0]!.template.map(({ click: _click, ...item }) => item),
    [{ label: 'Copy', enabled: true }, { type: 'separator' }, { label: 'Close', enabled: false }])
  assert.equal('x' in menus.shown[0]!.options, false, 'without a position the menu opens at the pointer')
  menus.click(0, 0)
  menus.shown[0]!.options.callback()
  assert.equal(await first, 'copy')

  const second = showItemMenu(ENTRIES, window, null, menus.build)
  menus.shown[1]!.options.callback()
  await new Promise(resolve => setTimeout(resolve, 20))
  menus.click(1, 0)
  assert.equal(await second, 'copy')
  assert.equal(window.listenerCount('closed'), 0)
})

test('a menu always answers: dismissed, replaced, or its window closed', async () => {
  const window = new FakeWindow()
  const menus = fakeMenus()
  const dismissed = showItemMenu(ENTRIES, window, null, menus.build)
  menus.shown[0]!.options.callback()
  assert.equal(await dismissed, null)

  const replaced = showItemMenu(ENTRIES, window, null, menus.build)
  const next = showItemMenu(ENTRIES, window, null, menus.build)
  assert.equal(await replaced, null)
  assert.equal(menus.shown[1]!.closed, 1)
  menus.click(2, 0)
  assert.equal(await next, 'copy', 'closing the first menu does not end the second')

  const orphaned = showItemMenu(ENTRIES, window, null, menus.build)
  window.destroyed = true
  window.emit('closed')
  assert.equal(await orphaned, null)
  assert.equal(await showItemMenu(ENTRIES, window, null, menus.build), null)
  assert.equal(menus.shown.length, 4, 'no menu opens on a closed window')
  assert.equal(window.listenerCount('closed'), 0)
})

test('a keyboard position becomes whole window coordinates at any zoom', async () => {
  assert.equal(menuPosition(null, 1.1), null)
  assert.equal(menuPosition(undefined, 1), null)
  const at = menuPosition({ x: 10.5, y: 20.25 }, 1.1)
  assert.deepEqual(at, { x: 12, y: 22 })
  const window = new FakeWindow()
  const menus = fakeMenus()
  const shown = showItemMenu(ENTRIES, window, at, menus.build)
  assert.equal(menus.shown[0]!.options.x, 12)
  menus.click(0, 0)
  assert.equal(await shown, 'copy')
  for (const bad of [{ x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: 1 }, { x: '1', y: 1 }, { x: 1e9, y: 1 }]) assert.throws(() => menuPosition(bad, 1), /Invalid menu position/)
  await assert.rejects(showItemMenu(ENTRIES, window, { x: 0.5, y: 1 }, menus.build), /integers/)
  assert.equal(window.listenerCount('closed'), 0)
})

test('only plain labelled items are accepted', () => {
  assert.deepEqual(parseItemMenu([{ id: 'a', label: 'A', enabled: true, role: 'quit', submenu: [], accelerator: 'Ctrl+Q' }, { separator: true, role: 'quit' }]),
    [{ id: 'a', label: 'A', enabled: true }, { separator: true }])
  const item = { id: 'a', label: 'A', enabled: true }
  for (const bad of [null, 'menu', [], [null], [item, item], [{ ...item, id: '' }], [{ ...item, label: 'x'.repeat(101) }], [{ ...item, enabled: 1 }],
    Array.from({ length: 31 }, (_, index) => ({ ...item, id: String(index) }))]) assert.throws(() => parseItemMenu(bad), /Invalid menu/)
})
