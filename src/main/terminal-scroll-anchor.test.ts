import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import headless from '@xterm/headless'
import type { Terminal } from '@xterm/xterm'
import { REPRINT_LIMIT_MS, REPRINT_QUIET_MS, findScrollAnchor, installScrollAnchor, scrollAnchor } from '../renderer/terminal-scroll-anchor.js'

// The browser build scrolls through a scroll bar that headless xterm does not have: scripts/terminal-scroll-check.mjs
// checks the same behavior in the real app.
const CLEAR = '\x1b[2J\x1b[3J\x1b[H'
const line = (index: number): string => `line ${index} ${'some output to read '.repeat(2)}`
const lines = (count: number, from = 0): string => Array.from({ length: count }, (_, index) => line(from + index)).join('\r\n')

function manualFrames() {
  const pending = new Map<number, () => void>()
  let id = 0
  let time = 0
  return {
    environment: {
      requestFrame: (callback: () => void) => { pending.set(++id, callback); return id },
      cancelFrame: (frame: number) => { pending.delete(frame) },
      now: () => time,
    },
    advance() {
      time += 16
      for (const [frame, callback] of [...pending]) if (pending.delete(frame)) callback()
    },
    pending,
  }
}

function setup(t: TestContext, options: { cols?: number; rows?: number; scrollback?: number; frameMs?: number; clock?: ReturnType<typeof manualFrames> } = {}) {
  const term = new headless.Terminal({ cols: options.cols ?? 100, rows: options.rows ?? 30, scrollback: options.scrollback ?? 1000, allowProposedApi: true })
  const target = new EventTarget()
  const frames = new Map<number, ReturnType<typeof setTimeout>>()
  let frame = 0
  const anchor = installScrollAnchor(term as unknown as Terminal, {
    target,
    requestFrame: callback => { const id = ++frame; frames.set(id, setTimeout(() => { frames.delete(id); callback() }, options.frameMs ?? 5)); return id },
    cancelFrame: id => { clearTimeout(frames.get(id)); frames.delete(id) },
    ...options.clock?.environment,
  })
  t.after(() => { anchor.dispose(); for (const timer of frames.values()) clearTimeout(timer); term.dispose() })
  const write = (data: string): Promise<void> => new Promise(done => term.write(data, done))
  const text = (row: number): string => term.buffer.active.getLine(row)?.translateToString(true) ?? ''
  return {
    term, target, anchor, write,
    first: () => text(term.buffer.active.viewportY),
    view: () => ({ top: term.buffer.active.viewportY, base: term.buffer.active.baseY }),
    settle: () => delay(REPRINT_QUIET_MS + 80),
    press: (key: string, extra: object = {}) => target.dispatchEvent(Object.assign(new Event('keydown'), { key, ctrlKey: false, metaKey: false, ...extra })),
    wheel: (ctrlKey = false) => target.dispatchEvent(Object.assign(new Event('wheel'), { ctrlKey })),
  }
}

for (const [name, cols, rows] of [['narrower', 60, 30], ['wider', 140, 30], ['shorter', 100, 15], ['taller', 100, 45]] as const) {
  test(`a view in the middle keeps its line when the terminal gets ${name}, without and with a reprint`, async t => {
    const { term, write, first, settle, view } = setup(t)
    await write(lines(400))
    term.scrollToLine(180)
    term.resize(cols, rows)
    assert.match(first(), /^line 180 /)
    await write(CLEAR)
    assert.equal(view().top, 0, 'the history is gone for a moment')
    await write(lines(400))
    await settle()
    assert.match(first(), /^line 180 /)
  })
}

const blocks = (count: number) => Array.from({ length: count }, (_, i) => `block ${i} `.padEnd(20, 'x')).join('')
const wrapped = blocks(5) + '\r\ntail'.repeat(11)
const padded = 'A'.repeat(20) + 'B'.repeat(19) + '界' + 'C'.repeat(18) + 'D'.repeat(20) + 'E'.repeat(20) + '\r\ntail'.repeat(11)
const prompt = blocks(15) + '\r\nbelow\x1b[1A'

for (const [name, output, top, sizes, expected, text] of [
  ['same width', wrapped, 3, [[20, 4]], 1, 'block 3 '],
  ['wider', wrapped, 3, [[40, 4]], 0, 'block 3 '],
  ['wide glyph after padding', padded, 4, [[40, 4]], 1, 'EEEE'],
  ['first surviving prompt row', prompt, 1, [[20, 4]], 0, 'block 1 '],
  ['first surviving prompt row on widening', prompt, 1, [[40, 4]], 0, 'block 1 '],
  ['later prompt row on widening', prompt, 5, [[40, 4]], 4, 'block 5 '],
  ['two resizes before a frame', prompt, 5, [[20, 5], [40, 3]], 3, 'block 5 '],
] as const) {
  test(`shortening a full buffer keeps the visible part of a wrapped line (${name})`, async t => {
    const clock = manualFrames()
    const { term, write, view, first } = setup(t, { cols: 20, rows: 6, scrollback: 10, clock })
    await write(output)
    term.scrollToLine(top)
    assert.ok(first().includes(text))
    for (const [cols, rows] of sizes) term.resize(cols, rows)
    assert.equal(view().top, expected)
    clock.advance()
    assert.equal(view().top, expected)
    assert.ok(first().includes(text))
    assert.equal(term.markers.length, 0)
  })
}

for (const mode of ['normal', 'windowsMode', 'older ConPTY', 'winpty'] as const) {
  for (const [top, cols] of [[1, 20], [5, 20], [1, 15], [5, 15]] as const) {
    test(`shortening a full buffer clamps only lost rows (${mode}, ${cols} columns, row ${top})`, async t => {
      const clock = manualFrames()
      const { term, write, view, first } = setup(t, { cols: 20, rows: 6, scrollback: 10, clock })
      if (mode === 'windowsMode') term.options.windowsMode = true
      if (mode === 'older ConPTY') term.options.windowsPty = { backend: 'conpty', buildNumber: 19045 }
      if (mode === 'winpty') term.options.windowsPty = { backend: 'winpty', buildNumber: 22621 }
      await write(Array.from({ length: 16 }, (_, i) => `row ${i}`).join('\r\n'))
      term.scrollToLine(top)
      assert.equal(first(), `row ${top}`)
      term.resize(cols, 3)
      assert.equal(view().top, Math.max(0, top - 3))
      clock.advance()
      assert.equal(first(), `row ${Math.max(3, top)}`)
      assert.equal(term.markers.length, 0)
    })
  }
}

const wideLog = (count: number, width: number): string =>
  Array.from({ length: count }, (_, i) => line(i).padEnd(width, 'x')).join('\r\n')

for (const count of [600, 800]) {
  test(`narrowing ${count} lines keeps the top row through a clear before the next frame`, async t => {
    const clock = manualFrames()
    const { term, first, write } = setup(t, { cols: 120, clock })
    const log = wideLog(count, 85)
    await write(log)
    term.scrollToLine(count / 2)
    const expected = line(count / 2)
    // The first resize has not yet been painted. Scrolling in the browser can lag the buffer resize.
    term.resize(110, 30)
    const scroll = term.scrollToLine.bind(term)
    term.scrollToLine = () => {}
    term.resize(70, 30)
    term.scrollToLine = scroll
    await write(CLEAR + log)
    clock.advance()
    assert.ok(first().startsWith(expected), first())
  })
}

const border = '-'.repeat(110)
for (const tail of [['status'], [border], [border, 'status']]) {
  test(`narrowing keeps the same line above a prompt followed by ${tail.map(row => row.length).join(' and ')} cells`, async t => {
    const clock = manualFrames()
    const { term, first, write } = setup(t, { cols: 120, scrollback: 600, clock })
    await write([wideLog(700, 110), '> prompt', ...tail].join('\r\n') + `\x1b[${tail.length}A`)
    term.scrollToLine(term.buffer.active.length - (700 - 599) - 1 - tail.length)
    assert.ok(first().startsWith(line(599)))
    term.resize(50, 30)
    assert.ok(first().startsWith(line(599)), first())
    clock.advance()
    assert.ok(first().startsWith(line(599)))
    assert.equal(term.markers.length, 0)
  })
}

const longPrompt = Array.from({ length: 60 }, (_, i) => `block ${i} `.padEnd(120, 'x')).join('')

for (const count of [5, 530]) {
  test(`narrowing keeps the physical row within an unbroken prompt after ${count} lines`, async t => {
    const clock = manualFrames()
    const { term, first, write } = setup(t, { cols: 120, scrollback: 600, clock })
    await write(wideLog(count, 110) + '\r\n' + longPrompt)
    term.scrollToLine(count + 20)
    term.resize(50, 38)
    clock.advance()
    assert.match(first(), /^block 20 /)
  })
}

for (const paint of [false, true]) {
  test(`narrowing then widening a long prompt keeps the physical row ${paint ? 'across frames' : 'in one frame'}`, async t => {
    const clock = manualFrames()
    const { term, first, write } = setup(t, { cols: 120, scrollback: 600, clock })
    await write(wideLog(5, 110) + '\r\n' + longPrompt)
    term.scrollToLine(25)
    term.resize(50, 30)
    if (paint) clock.advance()
    assert.match(first(), /^block 20 /)
    term.resize(120, 30)
    clock.advance()
    assert.match(first(), /^block 20 /)
  })
}

for (const wider of [false, true]) {
  test(`narrowing keeps a clipped continuation${wider ? ' after widening in the same frame' : ''}`, async t => {
    const clock = manualFrames()
    const { term, first, write, view } = setup(t, { cols: 100, scrollback: 281, clock })
    const log = Array.from({ length: 320 }, (_, i) => line(i).padEnd(100, 'x') + line(i).padEnd(70, 'y'))
    await write(log.join('\r\n'))
    term.scrollToLine(term.buffer.active.length - (320 - 257) * 2 + 1)
    assert.ok(first().startsWith(line(257)))
    // The cell offset still matters when a temporary width fits the entire line on one row.
    if (wider) term.resize(180, 30)
    term.resize(40, 30)
    clock.advance()
    assert.ok(term.buffer.active.getLine(0)?.isWrapped)
    assert.equal(view().top, 1)
    assert.match(first(), /line 257 /)
  })
}

test('narrowing a repeated log holds the same occurrence, then respects a scroll gesture', async t => {
  const clock = manualFrames()
  const { term, write, view, wheel } = setup(t, { cols: 120, clock })
  await write(Array(800).fill('x'.repeat(85)).join('\r\n'))
  term.scrollToLine(400)
  term.resize(70, 30)
  // 399 two-row copies and the single unreflowed cursor line still follow the reader.
  assert.equal(view().top, term.buffer.active.length - 400 * 2 + 1)
  wheel()
  term.scrollToLine(12)
  clock.advance()
  assert.equal(view().top, 12)
})

test('narrowing clamps a lost line to the oldest retained row', async t => {
  const clock = manualFrames()
  const { term, write, view } = setup(t, { cols: 120, clock })
  await write(wideLog(800, 85))
  term.scrollToLine(170)
  term.resize(70, 30)
  clock.advance()
  assert.equal(view().top, 0)
})

test('narrowing never places a pending normal marker on the alternate screen', async t => {
  const clock = manualFrames()
  const { term, write, view, first } = setup(t, { cols: 120, clock })
  await write(wideLog(800, 85))
  term.scrollToLine(400)
  term.resize(70, 30)
  await write('\x1b[?1049h')
  term.resize(60, 30)
  assert.equal(view().top, 0)
  await write('\x1b[?1049l')
  clock.advance()
  assert.ok(first().startsWith(line(400)), first())
})

test('narrowing over a wide glyph skips the empty cell left at each wrap', async t => {
  const clock = manualFrames()
  const { term, write, first } = setup(t, { cols: 91, clock })
  await write('漢'.repeat(45) + '字'.repeat(80) + '\r\n' + lines(100))
  term.scrollToLine(1)
  term.resize(31, 30)
  clock.advance()
  assert.ok(first().startsWith('字'), first())
})

test('narrowing keeps a place deep inside a line larger than the remaining history', async t => {
  const clock = manualFrames()
  const { term, first, write } = setup(t, { cols: 100, scrollback: 150, clock })
  const long = Array.from({ length: 72 }, (_, i) => `block ${i} `.padEnd(100, 'u')).join('')
  await write([lines(5), long, ...Array<string>(32).fill('tail')].join('\r\n'))
  term.scrollToLine(35)
  assert.match(first(), /^block 30 /)
  term.resize(40, 30)
  clock.advance()
  assert.match(first(), /^block 30 /)
})

test('narrowing accounts for the cursor moving while wrapping rows below a prompt', async t => {
  const clock = manualFrames()
  const { term, first, write } = setup(t, { cols: 103, scrollback: 260, clock })
  const rule = '-'.repeat(103)
  await write([wideLog(182, 82), '> prompt', rule, rule, rule].join('\r\n') + '\x1b[3A')
  term.scrollToLine(108)
  term.resize(45, 30)
  clock.advance()
  assert.match(first(), /^line 108 /)
})

test('narrowing after a cursor move clamps a pending prompt row when it no longer fits', async t => {
  const clock = manualFrames()
  const { term, write, first, view } = setup(t, { cols: 120, scrollback: 600, clock })
  await write(lines(470) + '\r\n' + longPrompt)
  term.scrollToLine(495)
  assert.match(first(), /^block 25 /)
  term.resize(120, 55)
  await write('\x1b[H')
  term.resize(60, 15)
  clock.advance()
  assert.equal(view().top, 475)
  assert.match(first(), /^block 5 /)
})

for (const mode of ['windowsMode', 'legacy ConPTY'] as const) {
  test(`narrowing respects disabled reflow with ${mode}`, async t => {
    const clock = manualFrames()
    const { term, write, first, view } = setup(t, { cols: 120, scrollback: 600, clock })
    if (mode === 'windowsMode') term.options.windowsMode = true
    else term.options.windowsPty = { backend: 'conpty', buildNumber: 19045 }
    await write(wideLog(50, 360) + '\r\n' + wideLog(600, 110))
    term.scrollToLine(300)
    assert.match(first(), /^line 270 /)
    term.resize(40, 30)
    clock.advance()
    assert.equal(view().top, 300)
    assert.match(first(), /^line 270 /)
  })
}

test('a view at the end stays at the end', async t => {
  const { term, write, view } = setup(t)
  await write(lines(400))
  term.resize(60, 20)
  await write(CLEAR + lines(400))
  assert.equal(view().top, view().base)
  await write('\r\n' + lines(40))
  assert.equal(view().top, view().base)
})

test('a view that starts inside a wrapped line keeps its place when the line fits again', async t => {
  const { term, write, first, view } = setup(t)
  const long = (index: number) => `long ${index} ${'x'.repeat(140)}`
  await write(Array.from({ length: 200 }, (_, index) => long(index)).join('\r\n'))
  term.scrollToLine(201)
  assert.match(first(), /^x+$/)
  term.resize(170, 30)
  await delay(20)
  assert.match(first(), /^long 100 /)
  assert.notEqual(view().top, view().base)
})

test('a clear that arrives before the frame after a resize still finds the place', async t => {
  const { term, write, first, settle } = setup(t, { frameMs: 200 })
  await write(lines(400))
  term.scrollToLine(180)
  const scroll = term.scrollToLine.bind(term)
  term.scrollToLine = () => {} // As in the browser, where the first try can miss.
  term.resize(60, 30)
  scroll(20)
  term.scrollToLine = scroll
  await write(CLEAR + lines(400))
  await settle()
  await delay(200)
  assert.match(first(), /^line 180 /)
})

test('text wrapped by the CLI itself is found at another width', async t => {
  const { term, write, first, settle } = setup(t)
  const words = Array.from({ length: 4000 }, (_, index) => `word${index}`)
  const wrap = (width: number) => {
    const rows = ['│ ']
    for (const word of words) {
      if (rows.at(-1)!.length + word.length + 1 > width) rows.push('│ ')
      rows[rows.length - 1] += word + ' '
    }
    return [...rows, '─'.repeat(width)].join('\r\n')
  }
  await write(wrap(100))
  term.scrollToLine(150)
  const word = /word\d+/.exec(first())![0]
  term.resize(70, 30)
  await write(CLEAR + wrap(70))
  await settle()
  assert.ok(first().split(' ').includes(word), `${word} is in the first row: ${first()}`)
})

const toolRow = (index: number) => ['Called tool({"wait":45})', '  {"done": false}', '  +1 line', ''][index % 4]!

for (const [name, row, prepended] of [
  ['every row repeats', toolRow, 180],
  ['a long run repeats', (index: number) => index >= 120 && index < 240 ? toolRow(index) : line(index), 188],
] as const) {
  const rows = Array.from({ length: 400 }, (_, index) => row(index))
  for (const early of [false, true]) {
    test(`${name}: streaming begins ${early ? 'before' : 'after'} the final frame of a reprint`, async t => {
      const clock = manualFrames()
      const { term, write, view, settle } = setup(t, { clock })
      await write(rows.join('\r\n'))
      term.scrollToLine(180)
      await write(CLEAR)
      for (let from = 0; from < 400; from += 10) {
        await write((from ? '\r\n' : '') + rows.slice(from, from + 10).join('\r\n'))
        if (from < 390) clock.advance()
      }
      assert.equal(clock.pending.size, 1)
      if (early) await write('\r\n' + rows.slice(0, 10).join('\r\n'))
      clock.advance()
      assert.equal(view().top, 180)
      for (let added = early ? 10 : 0; added < 80; added += 10) {
        await write('\r\n' + rows.slice(added, added + 10).join('\r\n'))
        assert.equal(clock.pending.size, 0, 'xterm holds the place after restoration')
        clock.advance()
        assert.equal(view().top, 180, `after ${added + 10} streamed rows`)
      }
      await settle()
      assert.equal(view().top, 180)
    })
  }

  test(`${name}: new output can come before a prompt or after rewrapping`, () => {
    const anchor = scrollAnchor([...rows, 'old prompt'], 180, 30)
    const extra = rows.slice(0, 32)
    for (const prompt of ['old prompt', 'updated status']) {
      assert.equal(findScrollAnchor([...rows, ...extra, prompt], anchor).row, 180)
    }
    const wrapped = rows.flatMap(text => [text.slice(0, 4), text.slice(4)])
    assert.equal(findScrollAnchor([...wrapped, ...extra, 'new prompt'], anchor).row, 360)
    // When everything repeats, prepending a whole period looks exactly like appending it.
    assert.equal(findScrollAnchor([...rows.slice(0, 8), ...rows, 'old prompt'], anchor).row, prepended)
  })
}

// The label tells us which copy is visible but contributes no letters or digits to the match.
const label = (index: number) => '[' + index.toString(2).padStart(11, '0').replaceAll('1', '!').replaceAll('0', '?') + ']'
for (const [width, chunk, extra] of [[120, 10, 0], [120, 50, 32], [120, 1600, 10], [70, 1600, 32]] as const) {
  test(`full scrollback: reprint from ${width} columns in chunks of ${chunk} with ${extra} new rows`, async t => {
    const clock = manualFrames()
    const { term, write, first } = setup(t, { cols: width, clock })
    const rows = Array.from({ length: 1500 + extra }, (_, index) =>
      label(index) + ' ' + (index >= 1100 && index < 1300 ? toolRow(index) : line(index) + ' extra characters for a wrapped line'))
    await write(rows.slice(0, 1500).join('\r\n') + '\r\nold prompt')
    const buffer = term.buffer.active
    assert.equal(buffer.baseY, 1000)
    let top = 0
    while (top < buffer.length && !buffer.getLine(top)?.translateToString(true).startsWith(label(1200))) top += 1
    term.scrollToLine(top)
    assert.ok(first().startsWith(label(1200)))
    term.resize(120, 30)
    clock.advance()
    rows.push('updated prompt')
    // Print the leading rows together. Deliver frames between later chunks as old rows drop off.
    const initial = Math.max(1000, chunk)
    await write(CLEAR + rows.slice(0, initial).join('\r\n'))
    clock.advance()
    for (let from = initial; from < rows.length; from += chunk) {
      await write('\r\n' + rows.slice(from, from + chunk).join('\r\n'))
      clock.advance()
    }
    assert.ok(first().startsWith(label(1200)), `expected ${label(1200)}, saw ${first()}`)
    await write('\r\nmore text')
    assert.equal(clock.pending.size, 0)
    assert.ok(first().startsWith(label(1200)))
  })
}

test('a dropped line ending in the same text as a repeated block does not add a copy', () => {
  const copies = Array.from({ length: 100 }, () => 'copy')
  const anchor = scrollAnchor(['dropped copy', ...copies], 45, 10)
  assert.equal(findScrollAnchor(copies, anchor).row, 44)
  assert.equal(findScrollAnchor(['changed copy', ...copies], anchor).row, 45)
})

test('a tentative match stays on its copy while a full buffer keeps streaming', async t => {
  const clock = manualFrames()
  const { term, write, view, settle } = setup(t, { clock, scrollback: 70 })
  const rows = Array.from({ length: 100 }, (_, index) => index < 10 ? line(index) : 'copy')
  await write(rows.join('\r\n'))
  term.scrollToLine(45)
  // The new start matches, but the text before the first visible key changed.
  rows.shift()
  rows[8] = line(9) + ' changed'.repeat(6)
  rows.push('copy')
  await write(CLEAR + rows.join('\r\n'))
  clock.advance()
  assert.equal(view().top, 45)
  for (let added = 1; added <= 4; added += 1) {
    await write('\r\ncopy')
    clock.advance()
    assert.equal(view().top, 45 - added)
  }
  await settle()
  assert.equal(clock.pending.size, 0)
  assert.equal(view().top, 41)
})

test('a change above a repeated run still lets its start identify the visible copy', () => {
  const rows = Array.from({ length: 400 }, (_, i) => i >= 120 && i < 240 ? toolRow(i) : line(i))
  const anchor = scrollAnchor(rows, 180, 30)
  rows[60] = 'updated header'
  const found = findScrollAnchor([...rows, ...rows.slice(0, 32)], anchor)
  assert.equal(found.row, 180)
  assert.ok(found.verified)
})

test('a shorter prompt keeps a repeated key with an unchanged unique start', () => {
  const rows = Array.from({ length: 400 }, (_, i) => i >= 120 && i < 240 ? toolRow(i) : line(i))
  const anchor = scrollAnchor([...rows, 'Working on task step 3 of 5 elapsed 42s press Esc to cancel'], 180, 30)
  const found = findScrollAnchor([...rows, '> '], anchor)
  assert.equal(found.row, 180)
  assert.ok(found.verified)
})

for (const top of [0, 40, 630]) {
  test(`streaming after a full reprint holds the reader at ${top} or the oldest text left`, async t => {
    const clock = manualFrames()
    const { term, write, view, first, settle } = setup(t, { clock })
    const rows = Array.from({ length: 1200 }, (_, i) => label(i) + (i >= 700 && i < 1000 ? toolRow(i) : line(i)))
    await write(rows.join('\r\n'))
    term.scrollToLine(top)
    const original = first()
    if (top === 0) rows.push(line(1200)) // The first visible row is already gone by the first scan.
    else rows[top + 169] += ' updated' // The row just before the view changed.
    await write(CLEAR + rows.join('\r\n'))
    clock.advance()
    assert.equal(view().top, top)
    for (let added = 0; added < 120; added += 4) {
      await write('\r\n' + lines(4, 1201 + added))
      clock.advance()
      assert.equal(view().top, Math.max(0, top - added - 4))
    }
    await settle()
    assert.equal(view().top, Math.max(0, top - 120))
    if (top === 630) assert.equal(first(), original)
  })
}

test('after widening, a matching row still on the live screen waits for more output', async t => {
  const clock = manualFrames()
  const { term, write, first } = setup(t, { clock, scrollback: 300, cols: 60 })
  const rows = Array.from({ length: 350 }, (_, index) => line(index) + ' extra characters for a wrapped line')
  await write(rows.join('\r\n'))
  const buffer = term.buffer.active
  let top = 0
  while (top < buffer.length && !buffer.getLine(top)?.translateToString(true).startsWith('line 285 ')) top += 1
  term.scrollToLine(top)
  assert.match(first(), /^line 285 /)
  term.resize(120, 30)
  clock.advance()
  await write(CLEAR + rows.slice(0, 300).join('\r\n'))
  clock.advance()
  await write('\r\n' + rows.slice(300).join('\r\n'))
  clock.advance()
  assert.match(first(), /^line 285 /)
})

for (const [earlier, reader] of [[700, 1150], [200, 1162]] as const) {
  test(`a copy at ${earlier} can look unique until the reader's copy arrives`, async t => {
    const clock = manualFrames()
    const { term, write, first } = setup(t, { cols: 120, clock })
    const rows = Array.from({ length: 1400 }, (_, i) => {
      const copy = i >= 1150 ? i - 1150 : i - earlier
      if (copy >= 0 && copy < 40) return label(i) + 'copy ' + copy + ' run step'.repeat(4)
      return label(i) + (i < 1000 ? 'row' + i : line(i) + 'more output '.repeat(3))
    })
    await write(rows.join('\r\n'))
    // The old buffer starts at 370. A copy at 200 is visible only during the reprint.
    term.scrollToLine(reader - (rows.length - term.buffer.active.length))
    assert.equal(first(), rows[reader])
    await write(CLEAR + rows.slice(0, 1050).join('\r\n'))
    clock.advance()
    for (let from = 1050; from < rows.length; from += 50) {
      await write('\r\n' + rows.slice(from, from + 50).join('\r\n'))
      clock.advance()
    }
    assert.equal(first(), rows[reader])
  })
}

test('a split final line does not shift a full reprint back one period', async t => {
  const clock = manualFrames()
  const { term, write, first } = setup(t, { cols: 120, scrollback: 300, clock })
  const rows = Array.from({ length: 330 }, (_, i) => label(i) + toolRow(i))
  await write(rows.join('\r\n'))
  term.scrollToLine(143)
  await write(CLEAR + rows.slice(0, -1).join('\r\n') + '\r\n')
  clock.advance()
  assert.equal(first(), rows[143])
  await write(rows[329]!)
  clock.advance()
  assert.equal(first(), rows[143])
})

test('a shorter periodic history can still be waiting for its last row', () => {
  const rows = Array.from({ length: 399 }, (_, i) => toolRow(i))
  const found = findScrollAnchor(rows.slice(0, -1), scrollAnchor(rows, 180, 30))
  assert.equal(found.row, 180)
  assert.equal(found.verified, false)
})

test('a new leading blank row can be the last row of a partial period', () => {
  const rows = Array.from({ length: 333 }, (_, i) => toolRow(i))
  const found = findScrollAnchor(rows.slice(3), scrollAnchor(rows.slice(0, 330), 143, 30))
  assert.equal(found.row, 140)
})

test('an apparent trim can start in another copy of the block at the front', () => {
  const block = Array.from({ length: 40 }, (_, i) => line(i))
  const middle = Array.from({ length: 100 }, (_, i) => line(i + 100))
  const old = [...block.slice(12), ...middle, ...block]
  const anchor = scrollAnchor(old, 140, 20)
  // The first two rows here also occur just before the reader. They were gone from the old first copy.
  const partial = [...block.slice(10), ...middle, ...block.slice(0, -2)]
  assert.equal(findScrollAnchor(partial, anchor).verified, false)
  // The first key repeats, but the whole prefix, including the text between the copies, is unique.
  const final = findScrollAnchor(old, anchor, true)
  assert.equal(final.row, 140)
  assert.ok(final.verified)
})

test('a short match around the reader alone cannot identify a repeated run', () => {
  const block = Array.from({ length: 40 }, (_, i) => line(i))
  const middle = Array.from({ length: 100 }, (_, i) => line(i + 100))
  const anchor = scrollAnchor([...middle, ...block], 112, 20)
  const earlier = findScrollAnchor(['earlier output', ...block], anchor)
  assert.equal(earlier.row, 13)
  assert.equal(earlier.verified, false)
})

test('a periodic prefix cannot displace a reader as whole periods scroll off', async t => {
  const clock = manualFrames()
  const { term, write, first, settle } = setup(t, { cols: 80, scrollback: 300, clock })
  const rows = Array.from({ length: 350 }, (_, i) => label(i) + toolRow(i))
  await write(rows.slice(0, 330).join('\r\n'))
  term.scrollToLine(143)
  term.resize(120, 30)
  clock.advance()
  assert.equal(first(), rows[143])
  // One new row arrives before the first scan. Three more bring back the exact prefix.
  await write(CLEAR + rows.slice(0, 331).join('\r\n'))
  clock.advance()
  assert.equal(first(), rows[143])
  for (let from = 331; from < rows.length; from += 3) {
    await write('\r\n' + rows.slice(from, from + 3).join('\r\n'))
    clock.advance()
    assert.equal(first(), rows[143])
  }
  await settle()
  assert.equal(first(), rows[143])
})

test('a periodic run in a full buffer still waits for a distinct prompt', async t => {
  const clock = manualFrames()
  const { term, write, first } = setup(t, { cols: 120, scrollback: 300, clock })
  const rows = Array.from({ length: 350 }, (_, i) => label(i) + toolRow(i))
  await write(rows.join('\r\n') + '\r\ninitial prompt same length')
  term.scrollToLine(260 - 21)
  assert.equal(first(), rows[260])
  await write(CLEAR + rows.join('\r\n'))
  clock.advance()
  await write('\r\nupdated prompt same length')
  clock.advance()
  assert.equal(first(), rows[260])
})

test('several clears in a row keep the first place, also with a resize during the reprint', async t => {
  const { term, write, first, settle } = setup(t)
  await write(lines(400))
  term.scrollToLine(180)
  for (const cols of [90, 80, 70]) {
    term.resize(cols, 30)
    await write(CLEAR + lines(60))
  }
  term.resize(65, 28)
  await write(CLEAR + lines(400))
  await settle()
  assert.match(first(), /^line 180 /)
})

test('CSI 2 J and CSI 3 J in separate chunks keep a view that reaches into the last screen', async t => {
  const { term, write, view, settle } = setup(t)
  await write(lines(400))
  term.scrollToLine(365)
  await write('\x1b[2J')
  await write('\x1b[3J\x1b[H')
  await write(lines(400))
  await settle()
  assert.deepEqual(view(), { top: 365, base: 370 })
})

test('blank and symbol rows at the top of the view, and other scripts, keep the place', async t => {
  const { term, write, view, settle } = setup(t)
  const rows = Array.from({ length: 400 }, (_, index) => index % 5 === 0 ? '' : index % 5 === 1 ? '}' : `第${index}行 вывод ${index}`)
  await write(rows.join('\r\n'))
  term.scrollToLine(180)
  await write(CLEAR + rows.join('\r\n'))
  await settle()
  assert.equal(view().top, 180)
})

test('when the CLI drops old messages, the view stays on its text or goes to the oldest line left', async t => {
  for (const [top, expected] of [[250, /^line 250 /], [20, /^Earlier messages/]] as const) {
    const { term, write, first, settle } = setup(t)
    await write(lines(400))
    term.scrollToLine(top)
    await write(CLEAR + 'Earlier messages are available\r\n' + lines(200, 200))
    await settle()
    assert.match(first(), expected)
  }
})

test('after a real clear the view follows new output, also when a key is pressed at the empty prompt', async t => {
  for (const key of [false, true]) {
    const { term, write, view, press, settle } = setup(t)
    await write(lines(400))
    term.scrollToLine(180)
    await write(CLEAR + '$ ')
    if (key) press('l')
    else await delay(REPRINT_LIMIT_MS + 50)
    await write('\r\n' + lines(100))
    await settle()
    assert.equal(view().top, view().base, key ? 'after a key' : 'after the wait')
    assert.ok(view().base > 0)
  }
})

test('the alternate screen is left alone', async t => {
  const { term, write, first } = setup(t)
  await write(lines(400))
  term.scrollToLine(180)
  await write('\x1b[?1049h' + CLEAR + 'full screen')
  term.resize(80, 25)
  await delay(20)
  assert.equal(term.buffer.active.type, 'alternate')
  assert.equal(first(), 'full screen')
})

test('the person\'s own scroll, scroll bar or key wins over a reprint; a zoom or a modifier does not count', async t => {
  const scrollBar = Object.assign(new Event('pointerdown'), {})
  for (const [name, act, kept] of [
    ['wheel', (s: ReturnType<typeof setup>) => s.wheel(), false],
    ['key', (s: ReturnType<typeof setup>) => s.press('PageUp'), false],
    ['ctrl wheel', (s: ReturnType<typeof setup>) => s.wheel(true), true],
    ['ctrl =', (s: ReturnType<typeof setup>) => s.press('=', { ctrlKey: true }), true],
    ['shift', (s: ReturnType<typeof setup>) => s.press('Shift'), true],
    ['press on the text', (s: ReturnType<typeof setup>) => s.target.dispatchEvent(scrollBar), true],
  ] as const) {
    const s = setup(t, { frameMs: 100 })
    await s.write(lines(400))
    s.term.scrollToLine(180)
    await s.write(CLEAR + lines(100))
    act(s)
    s.term.scrollToLine(40)
    await s.write('\r\n' + lines(300, 100))
    await s.settle()
    assert.equal(s.view().top, kept ? 180 : 40, name)
  }
})

test('a view brought to the end during a reprint stays there', async t => {
  const { term, write, view, settle } = setup(t, { frameMs: 100 })
  await write(lines(400))
  term.scrollToLine(180)
  await write(CLEAR + lines(100))
  term.scrollToBottom()
  await write('\r\n' + lines(300, 100))
  await settle()
  assert.equal(view().top, view().base)
})

test('disposing gives the terminal its own resize back and stops moving the view', async t => {
  const { term, write, view, anchor, settle } = setup(t)
  const wrapped = term.resize
  anchor.dispose()
  assert.notEqual(term.resize, wrapped)
  await write(lines(400))
  term.scrollToLine(180)
  await write(CLEAR + lines(400))
  await settle()
  assert.equal(view().top, 0, 'plain xterm: this is the behavior the module changes')
})

test('the nearest copy to the old distance from the end is chosen', () => {
  const rows = Array.from({ length: 90 }, (_, index) => ['alpha', 'beta', 'gamma'][index % 3]!)
  const anchor = scrollAnchor(rows, 45, 10)
  assert.equal(findScrollAnchor(rows, anchor).row, 45)
  assert.equal(findScrollAnchor(['new', ...rows], anchor).row, 46)
  assert.equal(findScrollAnchor(['something', 'else'], anchor).row, null)
})
