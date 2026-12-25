import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolWindows, type ToolWindowLike } from './tool-windows.js'
import { fitToolWindow, readToolWindowBounds } from './tool-window-placement.js'

test('tool window placement accepts normal bounds and keeps them reachable after a display change', () => {
  const secondDisplay = { x: -1920, y: 0, width: 1920, height: 1040 }
  const saved = { x: -1570, y: 130, width: 820, height: 600 }
  assert.deepEqual(readToolWindowBounds(saved), saved)
  assert.deepEqual(fitToolWindow(saved, secondDisplay), saved)
  const primary = { x: 0, y: 35, width: 1280, height: 720 }
  assert.deepEqual(fitToolWindow(saved, primary), { x: 0, y: 130, width: 820, height: 600 })
  assert.deepEqual(fitToolWindow({ x: 3200, y: 750, width: 1600, height: 900 }, primary), primary)
  assert.equal(readToolWindowBounds({ ...saved, width: '820' }), null)
  assert.equal(readToolWindowBounds({ ...saved, x: Infinity }), null)
  assert.equal(readToolWindowBounds({ ...saved, height: 0 }), null)
})
import { GIT_HANDOFF_LIMITS, validGitHandoff, type GitHandoff } from './tool-tabs.js'
import { amendLostBy, gitHandoffOf, gitPanelStateKeys, withoutMergingAmends } from '../renderer/components/GitPanel.js'
import type { DiffCommentBucket } from '../renderer/diff-comments.js'
import type { GitRepoSummary } from './git-types.js'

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

const HEAD = 'a'.repeat(40)
const comment = { side: 'new' as const, line: 3, quote: '+x', redacted: false, index: 2, text: 'why?' }
const handoff = (extra: Partial<GitHandoff> = {}): GitHandoff => ({ messages: {}, untouched: {}, amend: null, comments: [], ...extra })

test('a Git handoff is kept whole, by repository path, or refused whole', () => {
  const full = handoff({ messages: { '': 'first', 'packages/app': 'second' }, untouched: { '': 'first' }, amend: { repo: '', headOid: HEAD, branch: 'main' },
    comments: [{ repo: 'packages/app', path: 'a.ts', staged: false, diffText: '+x', items: [['k1', comment]], pending: [comment], unanchored: [] }] })
  assert.deepEqual(JSON.parse(JSON.stringify(validGitHandoff(full))), full)
  const longest = 'x'.repeat(GIT_HANDOFF_LIMITS.valueLength)
  assert.equal(validGitHandoff(handoff({ messages: { repo: longest } }))?.messages.repo, longest, 'the longest commit message the panel accepts is kept')
  assert.equal(validGitHandoff(handoff({ messages: { repo: longest + 'x' } })), null)
  assert.equal(validGitHandoff(handoff({ messages: Object.fromEntries(Array.from({ length: GIT_HANDOFF_LIMITS.repos + 1 }, (_, i) => [`r${i}`, ''])) })), null)
  assert.equal(validGitHandoff(handoff({ messages: { ['k'.repeat(GIT_HANDOFF_LIMITS.keyLength + 1)]: '' } })), null)
  assert.equal(validGitHandoff({ ...handoff(), messages: { repo: 1 } }), null)
  assert.equal(validGitHandoff({ ...handoff(), amend: { repo: '', headOid: 'HEAD~1', branch: 'main' } }), null, 'the amend target is a commit id')
  assert.equal(validGitHandoff({ ...handoff(), amend: { repo: '', headOid: HEAD } }), null, 'the amend target names its branch')
  assert.deepEqual(validGitHandoff({ ...handoff(), amend: { repo: '', headOid: HEAD, branch: null } })?.amend, { repo: '', headOid: HEAD, branch: null }, 'or a detached HEAD')
  assert.equal(validGitHandoff({ ...handoff(), comments: [{ ...full.comments[0], items: [['k', { ...comment, side: 'both' }]] }] }), null)
  assert.equal(validGitHandoff({ ...handoff(), comments: [{ ...full.comments[0], diffText: 'd'.repeat(GIT_HANDOFF_LIMITS.diffText + 1) }] }), null)
  // A comment on a deleted line sorts between the lines around it (GitDiffView: `newNext - 0.5`).
  const deleted = { ...comment, side: 'old' as const, quote: '-x', index: 3.5 }
  assert.equal(validGitHandoff({ ...handoff(), comments: [{ ...full.comments[0], items: [['old:3', deleted]], pending: [deleted] }] })?.comments[0]?.items[0]?.[1].index, 3.5,
    'a comment on a deleted line moves with its fractional position')
  for (const index of [Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
    assert.equal(validGitHandoff({ ...handoff(), comments: [{ ...full.comments[0], items: [['k', { ...comment, index }]] }] }), null, `index ${String(index)} is refused`)
  }
  const longLine = { ...comment, quote: '+' + 'y'.repeat(110_000) }
  assert.ok(validGitHandoff({ ...handoff(), comments: [{ ...full.comments[0], items: [['k', longLine]] }] }), 'a short comment on a long diff line moves')
  assert.equal(validGitHandoff({ messages: {} }), null)
  assert.equal(validGitHandoff(['a']), null)
  assert.equal(validGitHandoff(null), null)
  const odd = validGitHandoff({ ...handoff(), messages: JSON.parse('{"__proto__":"draft"}') })
  assert.equal(odd?.messages['__proto__'], 'draft', 'a key is only a key')
  assert.equal(Object.getPrototypeOf(odd?.messages), null)
})

test('a merge drops restored Amend targets and automatic messages but preserves edited drafts', () => {
  const repos = [{ relativePath: 'app', merging: true }] as GitRepoSummary[]
  const saved = handoff({ messages: { app: 'original', lib: 'other' }, untouched: { app: 'original' },
    amend: { repo: 'app', headOid: HEAD, branch: 'main' } })
  assert.deepEqual(withoutMergingAmends(saved, repos), handoff({ messages: { lib: 'other' } }))
  saved.messages.app = 'edited'
  assert.deepEqual(withoutMergingAmends(saved, repos).messages, saved.messages)
})

test('a WSL Git panel keeps comments and late write failures when hiding releases the last subscription', () => {
  const repo = (id: string, relativePath: string) => ({ id, relativePath } as GitRepoSummary)
  const before = gitPanelStateKeys('workspace', [repo('repo-1', 'app')])
  const id = before.key('repo-1')
  const bucket: DiffCommentBucket = { repoId: id, path: 'a.ts', staged: false, diffText: '+x', items: new Map([['k', comment]]), pending: [], unanchored: [] }
  const comments = new Map([['draft', bucket]])
  const handoff = (repos: GitRepoSummary[]) => gitHandoffOf({ repos, messages: {}, untouched: new Map(), amendRepoId: null,
    amendTarget: { current: null }, comments })
  const feedback = new Map([[before.key('repo-1'), 'index locked']])
  const after = gitPanelStateKeys('workspace', [repo('repo-1', 'lib'), repo('repo-2', 'app')])
  assert.equal(after.key('repo-2'), id)
  assert.equal(feedback.get(after.key('repo-2')), 'index locked')
  assert.equal(feedback.get(after.key('repo-1')), undefined, 'a reused id cannot inherit another repository’s error')
  assert.notEqual(gitPanelStateKeys('other', [repo('repo-2', 'app')]).key('repo-2'), id)
  assert.equal(handoff(before.drafts).comments[0]?.repo, 'app')
  assert.deepEqual(handoff(after.drafts).comments, handoff(before.drafts).comments)
  const target = { headOid: HEAD, branch: 'feature' }
  const restored = gitHandoffOf({ repos: after.drafts, messages: { app: 'edited' }, untouched: new Map(),
    amendRepoId: id, amendTarget: { current: target }, comments })
  assert.deepEqual(restored.amend, { repo: 'app', ...target })
  assert.equal(restored.messages.app, 'edited')
  const app = { ...after.drafts[1]!, ...target }
  assert.equal(amendLostBy(app, target), null)
  assert.equal(amendLostBy({ ...app, headOid: 'd'.repeat(40) }, target), 'commit')
  assert.equal(amendLostBy({ ...app, branch: 'other' }, target), 'branch')
})

test('a Git panel hands off its amend target and comments by repository path, not by its own repo ids', () => {
  const repos = [{ id: 'repo-7', relativePath: 'app', headOid: HEAD }, { id: 'repo-8', relativePath: 'lib', headOid: null }] as unknown as GitRepoSummary[]
  const bucket = (repoId: string, diffText: string | null): DiffCommentBucket => ({ repoId, path: 'a.ts', staged: true, diffText, items: new Map([['k', comment]]), pending: [], unanchored: [] })
  // Amend was turned on for commit B; HEAD has since moved to A. The move carries B, so the destination turns Amend off.
  const chosen = 'b'.repeat(40)
  const out = gitHandoffOf({ repos, messages: { app: 'fix' }, untouched: new Map([['app', 'fix']]), amendRepoId: 'repo-7', amendTarget: { current: { headOid: chosen, branch: 'feature' } },
    comments: new Map([['1', bucket('repo-7', 'd'.repeat(GIT_HANDOFF_LIMITS.diffText + 1))], ['2', bucket('repo-gone', '+x')]]) })
  assert.deepEqual(out.amend, { repo: 'app', headOid: chosen, branch: 'feature' }, 'the commit and branch Amend was turned on for, not the current HEAD')
  assert.deepEqual(out.untouched, { app: 'fix' })
  assert.equal(out.comments.length, 1, 'a bucket of a repository no longer listed is not sent')
  assert.equal(out.comments[0]!.repo, 'app')
  assert.equal(out.comments[0]!.diffText, null, 'a diff too large to carry leaves only the comments')
  assert.ok(validGitHandoff(out))
  assert.equal(gitHandoffOf({ repos, messages: {}, untouched: new Map(), amendRepoId: 'repo-8', amendTarget: { current: null }, comments: new Map() }).amend, null, 'no commit, no amend')
})
