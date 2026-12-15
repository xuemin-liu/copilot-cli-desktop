import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_RECORDED_ACTIONS, RecordingLog, checkPageAction, recordingPrompt, timelineLines, type RecordedAction } from './browser-recording.js'
import { RecordingRegistry, MAX_RECORDINGS_PER_OWNER } from './browser-recordings.js'
import { promptInsertText } from '../renderer/prompt-insert.js'

type Add = Omit<RecordedAction, 'seq' | 'offsetMs'>
const T0 = 1_700_000_000_000
const log = (options = { includeText: false, labels: true }): RecordingLog => new RecordingLog('r100001', options, T0, 'Worklist to study')
const click = (time: number, extra: Partial<Add> = {}): Add => ({ type: 'click', time, pageId: 1, frame: 'main', button: 'left', detail: 1,
  target: { tag: 'tr', role: 'row', selector: 'table#worklist > tbody > tr:nth-of-type(3)', row: 3, rows: 120 }, ...extra })
const types = (recording: RecordingLog): string[] => recording.actions().map(action => action.type)

test('actions from different pages and frames come out in time order, numbered after sorting', () => {
  const recording = log()
  recording.add(click(T0 + 300, { pageId: 2 }))
  recording.add(click(T0 + 100))
  recording.add({ type: 'key', time: T0 + 200, pageId: 1, frame: 'frame 1', code: 'KeyW', modifiers: ['Control'] })
  const actions = recording.actions()
  assert.deepEqual(actions.map(action => action.time), [T0 + 100, T0 + 200, T0 + 300])
  assert.deepEqual(actions.map(action => action.seq), [1, 2, 3])
  assert.deepEqual(actions.map(action => action.offsetMs), [100, 200, 300])
})

test('a double click replaces the two clicks Chromium reported for it, however slow the double-click setting is', () => {
  const recording = log()
  recording.add(click(T0 + 100))                       // select the row: a separate single click
  recording.add(click(T0 + 2000, { detail: 1 }))
  recording.add(click(T0 + 2850, { detail: 2 }))        // 850 ms later: a slow Windows double-click setting
  recording.add({ ...click(T0 + 2851), type: 'dblclick', detail: 2 })
  assert.deepEqual(types(recording), ['click', 'dblclick'])
  assert.equal(recording.actions()[0]!.time, T0 + 100)
})

test('a click on another element is not merged into a double click', () => {
  const recording = log()
  recording.add(click(T0 + 100, { target: { tag: 'button', selector: '#open' } }))
  recording.add(click(T0 + 200, { detail: 2 }))
  recording.add({ ...click(T0 + 201), type: 'dblclick', detail: 2 })
  assert.deepEqual(types(recording), ['click', 'dblclick'])
})

test('a page opened by a double click is ordered after it, even when stamped a little earlier', () => {
  const recording = log()
  recording.add({ type: 'page-open', time: T0 + 990, pageId: 2, opener: 1, kind: 'tab' })
  recording.add({ ...click(T0 + 1000), type: 'dblclick', detail: 2 })
  recording.add({ type: 'navigate', time: T0 + 995, pageId: 2, url: 'https://pacs.example/study/123456?x=1' })
  const actions = recording.actions()
  assert.deepEqual(actions.map(action => action.type), ['dblclick', 'page-open', 'navigate'])
  assert.equal(actions[2]!.url, 'https://pacs.example/study/[id]?…')
})

test('later input on the opener never moves an opening, and nothing on a page precedes its opening', () => {
  const recording = log()
  recording.add(click(T0 + 1100))
  recording.add({ type: 'page-open', time: T0 + 1101, pageId: 2, opener: 1, kind: 'tab' })
  recording.add({ type: 'navigate', time: T0 + 1150, pageId: 2, url: 'https://pacs.example/viewer' })
  recording.add(click(T0 + 1175, { pageId: 2, target: { tag: 'button', selector: '#a' } }))
  recording.add(click(T0 + 1280, { target: { tag: 'button', selector: '#b' } }))
  assert.deepEqual(recording.actions().map(action => [action.type, action.pageId]),
    [['click', 1], ['page-open', 2], ['navigate', 2], ['click', 2], ['click', 1]])
})

test('a page stamped open just before the input that opened it follows that input, then its own actions', () => {
  const recording = log()
  recording.add(click(T0 + 1000, { detail: 1 }))
  recording.add(click(T0 + 1100, { detail: 2 }))
  recording.add({ type: 'page-open', time: T0 + 1100, pageId: 2, opener: 1, kind: 'tab' })
  recording.add({ ...click(T0 + 1102), type: 'dblclick', detail: 2 })
  recording.add({ type: 'navigate', time: T0 + 1101, pageId: 2, url: 'https://pacs.example/viewer' })
  recording.add(click(T0 + 1104, { pageId: 2, target: { tag: 'button', selector: '#a' } }))
  assert.deepEqual(recording.actions().map(action => [action.type, action.pageId]),
    [['dblclick', 1], ['page-open', 2], ['navigate', 2], ['click', 2]])
})

test('an opening stamped in the same millisecond as its trigger, and arriving first, still follows it', () => {
  const recording = log()
  recording.add({ type: 'page-open', time: T0 + 500, pageId: 2, opener: 1, kind: 'tab' })
  recording.add(click(T0 + 500))
  recording.add({ type: 'navigate', time: T0 + 500, pageId: 2, url: 'https://pacs.example/viewer' })
  assert.deepEqual(recording.actions().map(action => [action.type, action.pageId]), [['click', 1], ['page-open', 2], ['navigate', 2]])
})

test('a nested popup follows its parent page opening and the input that opened it', () => {
  const recording = log()
  // Page 2 opens (stamped before its trigger), and a click on it at once opens page 3, also stamped early.
  recording.add({ type: 'page-open', time: T0 + 999, pageId: 2, opener: 1, kind: 'tab' })
  recording.add({ type: 'page-open', time: T0 + 1000, pageId: 3, opener: 2, kind: 'window' })
  recording.add(click(T0 + 1000, { pageId: 2, target: { tag: 'button', selector: '#open' } }))
  recording.add({ ...click(T0 + 1001), type: 'dblclick', detail: 2 })
  recording.add({ type: 'navigate', time: T0 + 1001, pageId: 3, url: 'https://pacs.example/3d' })
  assert.deepEqual(recording.actions().map(action => [action.type, action.pageId]),
    [['dblclick', 1], ['page-open', 2], ['click', 2], ['page-open', 3], ['navigate', 3]])
})

test('the pasted block keeps whole lines within the paste limit and always ends with the JSON command', () => {
  const recording = log()
  for (let id = 1; id <= 12; id++) recording.addPage({ id, opener: null, kind: 'tab', url: `https://pacs.example/${'route/'.repeat(300)}${id}` })
  for (let index = 0; index < 400; index++) recording.add(click(T0 + index * 10, { target: { tag: 'button', selector: `#${'b'.repeat(250)}${index}`, label: 'Open' } }))
  const prompt = recordingPrompt(recording.export(T0 + 5000), true)
  assert.ok(prompt.length <= 11_500, `${prompt.length}`)
  assert.equal(promptInsertText(prompt, true), prompt, 'nothing is cut when pasted')
  const lines = prompt.split('\n')
  assert.equal(lines.at(-1), 'Full JSON: run COPILOT_DESKTOP_BROWSER_HELPER with recording r100001. Read COPILOT_DESKTOP_BROWSER_GUIDE before replay.')
  assert.match(lines.at(-2)!, /^… 4 more starting pages, \d+ more actions$/)
  assert.ok(lines.every(line => line.length <= 300))
  assert.ok(lines.some(line => line.startsWith('#1 ')), 'the first action is shown')
})

test('page addresses at the start of a recording are listed in its prompt', () => {
  const recording = log()
  recording.addPage({ id: 1, opener: null, kind: 'tab', url: 'https://pacs.example/worklist' })
  recording.add(click(T0 + 100))
  assert.ok(recordingPrompt(recording.export(T0 + 200), true).includes('\npage 1 was at https://pacs.example/worklist when the recording reached it\n#1 '))
})

test('paused time drops actions and is not counted; gaps are kept even while paused', () => {
  const recording = log()
  recording.add(click(T0 + 100))
  recording.pause(T0 + 1000)
  assert.equal(recording.add(click(T0 + 1500)), false)
  recording.add({ type: 'gap', time: T0 + 1600, pageId: 1, reason: 'debugger disconnected' })
  recording.resume(T0 + 3000)
  recording.add(click(T0 + 3500, { detail: 1, target: { tag: 'button', selector: '#b' } }))
  assert.deepEqual(types(recording), ['click', 'gap', 'click'])
  assert.equal(recording.actions()[2]!.offsetMs, 1500)
  assert.equal(recording.elapsed(T0 + 4000), 2000)
})

test('what the pages flush at stop is kept when stamped before it, and nothing after', () => {
  const recording = log()
  recording.stop(T0 + 5000)
  assert.equal(recording.add({ type: 'type', time: T0 + 4200, pageId: 1, chars: 4, target: { tag: 'input', role: 'textbox' } }), true)
  assert.equal(recording.add(click(T0 + 5001)), false)
  assert.equal(recording.status, 'stopped')
})

test('a right-button drag that ends in a context menu is one action, and menus are classified', () => {
  const recording = log()
  recording.nativeMenuOpened(1, T0 + 3010)
  recording.add({ type: 'drag', time: T0 + 1000, durationMs: 600, pageId: 1, frame: 'main', button: 'right', path: [[0.2, 0.2], [0.4, 0.5]], pathSpace: 'element', target: { tag: 'canvas', canvas: true } })
  recording.add({ type: 'contextmenu', time: T0 + 1650, pageId: 1, frame: 'main', target: { tag: 'canvas', canvas: true } }, 'cancelled')
  recording.add({ type: 'contextmenu', time: T0 + 3000, pageId: 1, frame: 'main', target: { tag: 'canvas', canvas: true } }, 'pending')
  recording.add({ type: 'contextmenu', time: T0 + 6000, pageId: 1, frame: 'main', target: { tag: 'div' } }, 'pending')
  const actions = recording.actions()
  assert.deepEqual(actions.map(action => action.type), ['drag', 'contextmenu', 'contextmenu'])
  assert.equal(actions[0]!.endedWithContextMenu, true)
  assert.equal(actions[0]!.menu, 'app')
  assert.equal(actions[1]!.menu, 'native')
  assert.equal(actions[2]!.menu, 'unknown')
  assert.ok(!('contextMenu' in actions[1]!))
})

test('the recording stops keeping actions at its limit and says so', () => {
  const recording = log()
  for (let index = 0; index < MAX_RECORDED_ACTIONS + 5; index++) recording.add({ type: 'key', time: T0 + index, pageId: 1, code: 'KeyA' })
  assert.equal(recording.truncated, true)
  const actions = recording.actions()
  assert.equal(actions.length, MAX_RECORDED_ACTIONS + 1)
  assert.equal(actions.at(-1)!.type, 'unsupported')
})

test('page actions are checked: unknown types, bad fields and long text are dropped or bounded, strings filtered again', () => {
  const redact = (text: string): string => text.replace(/secret/g, '[redacted]')
  assert.equal(checkPageAction({ type: 'navigate', time: 1 }, redact), null)
  assert.equal(checkPageAction({ type: 'click' }, redact), null)
  assert.equal(checkPageAction(null, redact), null)
  const action = checkPageAction({ type: 'click', time: 5.4, button: 'evil', modifiers: ['Control', 'Bogus', 'Control'], detail: 2,
    target: { tag: 'button', role: 'button', label: 'Open secret study', selector: 'x'.repeat(2000), extra: 'dropped' },
    point: { x: 10, y: 20, vx: 0.5, vy: 9, rx: 0.123456 }, path: [[0.1, 0.2], ['a', 1]], menu: 'native', code: 'Key A' }, redact)!
  assert.equal(action.time, 5)
  assert.equal(action.button, undefined)
  assert.deepEqual(action.modifiers, ['Control'])
  assert.equal(action.target!.label, 'Open [redacted] study')
  assert.equal(action.target!.selector!.length, 300)
  assert.ok(!('extra' in action.target!))
  assert.deepEqual(action.point, { x: 10, y: 20, vx: 0.5, vy: 2, rx: 0.123456 })
  assert.deepEqual(action.path, [[0.1, 0.2]])
  assert.equal(action.menu, undefined)
  assert.equal(action.code, undefined)
  // A malformed target is dropped rather than kept half-checked.
  assert.equal(checkPageAction({ type: 'click', time: 1, target: { tag: '<script>' } }, redact)!.target, undefined)
})

test('recorded viewport and element fractions preserve the pointer position at pane boundaries', () => {
  const width = 2400
  const x = 1201
  const action = checkPageAction({
    type: 'click', time: 1, target: { tag: 'div', selector: '#viewer' },
    hitSelector: '#pane-fixture', point: { x, y: 9, vx: x / width, vy: 0.99975, rx: 1499 / 3000, ry: 0.99975 },
  }, value => value.replace('fixture', '[redacted]'))!
  assert.equal(action.target?.selector, '#viewer')
  assert.equal(action.hitSelector, '#pane-[redacted]')
  assert.equal(action.point!.vx * width, x)
  assert.equal(action.point!.vy, 0.99975)
  assert.equal(action.point!.rx! * 3000, 1499)
  assert.equal(action.point!.ry, 0.99975)
  assert.equal(checkPageAction({ type: 'wheel', time: 1, hitSelector: '#pane' }, value => value)?.hitSelector, undefined)
})

test('the timeline leads with the element, and the review can strip labels everywhere', () => {
  const recording = log()
  recording.addPage({ id: 1, opener: null, kind: 'tab' })
  recording.addPage({ id: 2, opener: 1, kind: 'tab' })
  recording.add({ ...click(T0 + 1000), type: 'dblclick', detail: 2 })
  recording.add({ type: 'contextmenu', time: T0 + 2000, pageId: 2, frame: 'main', button: 'right', point: { x: 5, y: 5, vx: 0.1, vy: 0.1, rx: 0.42, ry: 0.17 }, target: { tag: 'canvas', canvas: true, selector: 'div.viewport > canvas' } }, 'cancelled')
  recording.add(click(T0 + 3000, { pageId: 2, target: { tag: 'li', role: 'menuitem', label: 'Open in MPR', selector: '[data-testid="menu-mpr"]', unique: true } }))
  recording.add({ type: 'type', time: T0 + 4000, pageId: 2, frame: 'main', chars: 8, target: { tag: 'input', role: 'textbox', label: 'Search', editable: true } })
  const exported = recording.export(T0 + 5000)
  const lines = timelineLines(exported)
  assert.equal(lines[0], '#1 00:01.0 page 1 · double-click row in row 3 of 120 [table#worklist > tbody > tr:nth-of-type(3)]')
  assert.equal(lines[1], '#2 00:02.0 page 2 (opened from 1) · right-click canvas [div.viewport > canvas] at 42%, 17% of it → app menu')
  assert.equal(lines[2], '#3 00:03.0 page 2 (opened from 1) · click menuitem "Open in MPR" [[data-testid="menu-mpr"]]')
  assert.equal(lines[3], '#4 00:04.0 page 2 (opened from 1) · type into textbox "Search": 8 characters')
  const stripped = recording.export(T0 + 5000, { labels: false })
  assert.ok(!JSON.stringify(stripped).includes('Open in MPR'))
  assert.ok(!timelineLines(stripped, false).join('\n').includes('Open in MPR'))
  assert.equal(stripped.privacy.labels, false)
  const prompt = recordingPrompt(exported, true)
  assert.match(prompt, /^\[Browser recording\] "Worklist to study" r100001: 4 actions over 0:05 across 2 pages\n/)
  assert.match(prompt, /Full JSON: run COPILOT_DESKTOP_BROWSER_HELPER with recording r100001\. Read COPILOT_DESKTOP_BROWSER_GUIDE before replay\.$/)
  assert.ok(!recordingPrompt(stripped, false).includes('Open in MPR'))
})

test('the prompt shows at most 60 timeline lines', () => {
  const recording = log()
  for (let index = 0; index < 75; index++) recording.add({ type: 'key', time: T0 + index * 10, pageId: 1, code: 'ArrowDown' })
  const prompt = recordingPrompt(recording.export(T0 + 1000), true).split('\n')
  assert.equal(prompt.length, 1 + 60 + 1 + 1)
  assert.equal(prompt[61], '… 15 more actions')
})

test('the registry keeps recordings per owner, serves only shared ones, and evicts the least recently used', () => {
  const registry = new RecordingRegistry()
  const make = (id: string): RecordingLog => { const recording = new RecordingLog(id, { includeText: false, labels: true }, T0); recording.stop(T0 + 1); return recording }
  registry.add('p', 'alice', make('r100001'))
  registry.add('p', 'bob', make('r100002'))
  assert.equal(registry.pending('p', 'alice')!.id, 'r100001')
  assert.deepEqual(registry.shared('p', 'alice', T0), [])
  assert.throws(() => registry.sharedExport('p', 'alice', 'r100001', T0), /Only recordings the user added/)
  assert.throws(() => registry.get('p', 'alice', 'r100002'), /no longer available/)
  registry.share('p', 'alice', 'r100001', false)
  assert.equal(registry.pending('p', 'alice'), null)
  assert.deepEqual(registry.shared('p', 'alice', T0).map(entry => entry.id), ['r100001'])
  assert.equal(registry.sharedExport('p', 'alice', 'r100001', T0).privacy.labels, false)
  assert.throws(() => registry.sharedExport('p', 'bob', 'r100001', T0))
  for (let index = 0; index < MAX_RECORDINGS_PER_OWNER; index++) registry.add('p', 'alice', make(`r2000${10 + index}`))
  assert.throws(() => registry.get('p', 'alice', 'r100001'))
  registry.dropOwner('p', 'bob')
  assert.throws(() => registry.get('p', 'bob', 'r100002'))
  registry.dropProject('p')
  assert.equal(registry.pending('p', 'alice'), null)
})

test('a review is looked up by id without a use, and only a pending one can be shared', () => {
  const registry = new RecordingRegistry()
  const make = (id: string): RecordingLog => { const recording = new RecordingLog(id, { includeText: false, labels: true }, T0); recording.stop(T0 + 1); return recording }
  for (const id of ['r300001', 'r300002', 'r300003']) registry.add('p', 'alice', make(id))
  // Two reviews wait at once: each is found by its own id, and closing one leaves the other.
  assert.equal(registry.pendingById('p', 'alice', 'r300001')?.id, 'r300001')
  assert.equal(registry.pendingById('p', 'alice', 'r300002')?.id, 'r300002')
  assert.equal(registry.pendingById('p', 'bob', 'r300001'), null, 'another owner does not see it')
  registry.reviewed('p', 'alice', 'r300002')
  assert.equal(registry.pendingById('p', 'alice', 'r300002'), null)
  assert.equal(registry.pendingById('p', 'alice', 'r300001')?.id, 'r300001')
  assert.throws(() => registry.share('p', 'alice', 'r300002', true), /review was closed/, 'a closed review is not shared')
  registry.remove('p', 'alice', 'r300003')
  assert.throws(() => registry.share('p', 'alice', 'r300003', true), /no longer available/, 'a discarded review is not shared')
  registry.share('p', 'alice', 'r300001', false)
  assert.throws(() => registry.share('p', 'alice', 'r300001', true), /review was closed/, 'a shared review keeps its label choice')
  assert.equal(registry.sharedExport('p', 'alice', 'r300001', T0).privacy.labels, false)
  // Looking a review up does not count as a use: the oldest is still evicted first.
  const fresh = new RecordingRegistry()
  for (let index = 0; index < MAX_RECORDINGS_PER_OWNER; index++) fresh.add('p', 'alice', make(`r40000${index}`))
  for (let lookups = 0; lookups < 3; lookups++) assert.ok(fresh.pendingById('p', 'alice', 'r400000'))
  fresh.add('p', 'alice', make('r400099'))
  assert.equal(fresh.pendingById('p', 'alice', 'r400000'), null)
})
