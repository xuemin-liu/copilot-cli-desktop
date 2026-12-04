import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolWindows, type ToolWindowLike } from './tool-windows.js'
import { GIT_DRAFT_LIMITS, validGitDrafts } from './tool-tabs.js'

let nextId = 100
class FakeWindow implements ToolWindowLike {
  readonly webContents = { id: nextId++ }
  destroyed = false
  minimized = false
  visible = true
  focused = 0
  private readonly listeners = new Map<string, Array<(event?: { preventDefault(): void }) => void>>()
  isDestroyed(): boolean { return this.destroyed }
  isMinimized(): boolean { return this.minimized }
  isVisible(): boolean { return this.visible }
  restore(): void { this.minimized = false }
  show(): void { this.visible = true }
  focus(): void { this.focused++ }
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): this
  on(event: 'closed', listener: () => void): this
  on(event: string, listener: (event: { preventDefault(): void }) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener as (event?: { preventDefault(): void }) => void])
    return this
  }
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    for (const listener of this.listeners.get('closed') ?? []) listener()
  }
  /** What the frame's close button does: `close`, then `closed` unless prevented. */
  close(): boolean {
    let prevented = false
    for (const listener of this.listeners.get('close') ?? []) listener({ preventDefault: () => { prevented = true } })
    if (!prevented) this.destroy()
    return !prevented
  }
}

function setup(options: { beforeClose?: (kind: string) => boolean | Promise<boolean>; shuttingDown?: () => boolean; create?: () => FakeWindow } = {}) {
  const docked: Array<[string, string, unknown]> = []
  const windows: FakeWindow[] = []
  const registry = new ToolWindows<FakeWindow>({
    create: () => { const window = options.create?.() ?? new FakeWindow(); windows.push(window); return window },
    docked: (profileId, tabId, failure) => { docked.push([profileId, tabId, failure]) },
    ...(options.beforeClose ? { beforeClose: (entry: { kind: string }) => options.beforeClose!(entry.kind) } : {}),
    shuttingDown: options.shuttingDown ?? (() => false),
  })
  return { registry, docked, windows }
}
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

test('one window per tab: opening it again brings the same window forward', () => {
  const { registry, windows } = setup()
  const first = registry.open('p', { id: 't1', kind: 'git' })
  first.minimized = true
  assert.equal(registry.open('p', { id: 't1', kind: 'git' }), first)
  assert.equal(windows.length, 1)
  assert.equal(first.minimized, false)
  assert.ok(first.focused > 0)
  assert.equal(registry.window('t1'), first)
  assert.equal(registry.forSender(first.webContents)?.tabId, 't1')
  assert.equal(registry.forSender({ id: -1 }), undefined)
})

test('a frame close docks the tab; a close by the registry docks nothing', async () => {
  const { registry, docked } = setup({ beforeClose: () => true })
  const framed = registry.open('p', { id: 'framed', kind: 'local' })
  assert.equal(framed.close(), false, 'the close waits for the check')
  await settle()
  assert.equal(framed.isDestroyed(), true)
  assert.deepEqual(docked, [['p', 'framed', undefined]])
  const returned = registry.open('p', { id: 'returned', kind: 'file' })
  registry.close('returned')
  assert.equal(returned.isDestroyed(), true)
  assert.equal(docked.length, 1, 'returning or closing the tab has already moved it')
  assert.equal(registry.window('returned'), null)
})

test('a frame close the check refuses keeps the window and the tab where they are', async () => {
  let allow = false
  const { registry, docked } = setup({ beforeClose: () => allow })
  const window = registry.open('p', { id: 'git', kind: 'git' })
  window.close(); await settle()
  assert.equal(window.isDestroyed(), false)
  assert.deepEqual(docked, [])
  allow = true
  window.close(); await settle()
  assert.equal(window.isDestroyed(), true)
  assert.deepEqual(docked, [['p', 'git', undefined]])
})

test('while the app quits, windows close at once and no tab is docked', () => {
  let quitting = false
  const { registry, docked } = setup({ beforeClose: () => false, shuttingDown: () => quitting })
  const window = registry.open('p', { id: 't', kind: 'git' })
  quitting = true
  assert.equal(window.close(), true, 'nothing holds the quit')
  assert.deepEqual(docked, [])
})

test('a crashed or failed window docks its tab, with the failure when it could not load', () => {
  const { registry, docked } = setup()
  const crashed = registry.open('p', { id: 'crashed', kind: 'local' })
  crashed.destroy()
  registry.open('p', { id: 'failed', kind: 'file' })
  const failure = new Error('load failed')
  registry.fail('failed', failure)
  assert.deepEqual(docked, [['p', 'crashed', undefined], ['p', 'failed', failure]])
  assert.deepEqual(registry.list(), [])
})

test('a window that cannot be made registers nothing', () => {
  const { registry } = setup({ create: () => { throw new Error('no window') } })
  assert.throws(() => registry.open('p', { id: 't', kind: 'git' }), /no window/)
  assert.equal(registry.window('t'), null)
})

test('closing a workspace closes only its windows', () => {
  const { registry, docked } = setup()
  const a = registry.open('a', { id: 'a1', kind: 'git' }), b = registry.open('b', { id: 'b1', kind: 'git' })
  registry.closeAll('a')
  assert.equal(a.isDestroyed(), true)
  assert.equal(b.isDestroyed(), false)
  registry.closeAll()
  assert.equal(b.isDestroyed(), true)
  assert.deepEqual(docked, [])
})

test('Git drafts are kept whole, by repository, or refused whole', () => {
  assert.deepEqual({ ...validGitDrafts({ '': 'first', 'packages/app': 'second' }) }, { '': 'first', 'packages/app': 'second' })
  const longest = 'x'.repeat(GIT_DRAFT_LIMITS.valueLength)
  assert.equal(validGitDrafts({ repo: longest })?.repo, longest, 'the longest commit message the panel accepts is kept')
  assert.equal(validGitDrafts({ repo: longest + 'x' }), null)
  assert.equal(validGitDrafts(Object.fromEntries(Array.from({ length: GIT_DRAFT_LIMITS.keys + 1 }, (_, i) => [`r${i}`, '']))), null)
  assert.equal(validGitDrafts({ ['k'.repeat(GIT_DRAFT_LIMITS.keyLength + 1)]: '' }), null)
  assert.equal(validGitDrafts({ repo: 1 }), null)
  assert.equal(validGitDrafts(['a']), null)
  assert.equal(validGitDrafts(null), null)
  const odd = validGitDrafts(JSON.parse('{"__proto__":"draft"}'))
  assert.equal(odd?.['__proto__'], 'draft', 'a key is only a key')
  assert.equal(Object.getPrototypeOf(odd), null)
})
