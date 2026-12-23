import assert from 'node:assert/strict'
import test from 'node:test'
import { ConsoleBuffer } from './browser-console-buffer.js'
import { TestConsoleWatch, type ConsoleMessage, type ConsoleSource } from './browser-test-console.js'
import { globMatches, validateBrowserTestPlan, type BrowserTestStep } from './browser-test-plan.js'
import { expandRedactionInputs, inputRedactionVariants, redactInputs, redactTestEvidence, runBrowserTest, testInputs } from './browser-test-runner.js'
import { sanitizedUrl } from './browser-url-sanitize.js'
import { sanitizedText } from './browser-privacy.js'

const assertion = { action: 'assert', label: 'Result visible', selector: '#result', condition: 'visible' }
const plan = (steps: unknown[], extra: Record<string, unknown> = {}) => validateBrowserTestPlan({ description: 'Console run', expected: 'It passes', steps, ...extra })

/** The page the runner drives: what BrowserDebug does with one console-message event. */
function page(recording = () => true) {
  const buffer = new ConsoleBuffer()
  const listeners = new Set<(message: ConsoleMessage) => void>()
  const source: ConsoleSource = {
    mark: () => buffer.mark(), slice: (pageId, after, through, max) => buffer.slice(pageId, after, through, max),
    watch: (_pageId, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const log = (message: string, level = 'info'): void => {
    // As BrowserDebug does: capture-time sanitizing bounds the text before anything else sees it.
    const entry = { level, message: sanitizedText(message), source: 'http://127.0.0.1/app.js', line: 7 }
    for (const listener of listeners) listener(entry)
    if (recording()) buffer.add({ pageId: 1, timestamp: new Date().toISOString(), ...entry }); else buffer.drop(1)
  }
  return { source, log, listeners }
}

test('glob patterns are anchored and literal apart from *', () => {
  assert.ok(globMatches('viewer ready', 'viewer ready')); assert.ok(!globMatches('viewer ready', 'viewer ready!'))
  assert.ok(globMatches('*ready*', 'the viewer is ready now')); assert.ok(globMatches('state: * frames', 'state: 3 frames'))
  assert.ok(!globMatches('a.b', 'axb'), 'a dot is literal'); assert.ok(!globMatches('*[x]*', 'x'), 'brackets are literal')
})

test('the plan validates consoleMessage, level and the console error options', () => {
  const ready = { action: 'waitFor', label: 'Viewer ready', condition: 'consoleMessage', expected: '*viewer ready*' }
  assert.ok(plan([ready, assertion]))
  assert.ok(plan([{ ...ready, level: 'debug' }, assertion]))
  assert.ok(plan([{ action: 'assert', label: 'Ready and shown', all: [{ condition: 'consoleMessage', expected: 'ready', level: 'info' }, { selector: '#a', condition: 'visible' }] }]))
  for (const extra of [{ selector: '#a' }, { frame: 'f1' }, { expected: '' }, { expected: undefined }, { level: 'verbose' }, { level: 'log' }]) {
    assert.throws(() => plan([{ ...ready, ...extra }, assertion]), /Invalid browser test/, JSON.stringify(extra))
  }
  assert.throws(() => plan([{ ...assertion, level: 'error' }]), /level requires/)
  assert.ok(plan([assertion], { failOnConsoleError: true, consoleErrorIgnore: ['*CanvasTextAlign*'] }))
  for (const extra of [{ failOnConsoleError: 'yes' }, { consoleErrorIgnore: ['*x*'] }, { failOnConsoleError: true, consoleErrorIgnore: [] },
    { failOnConsoleError: true, consoleErrorIgnore: Array(21).fill('x') }, { failOnConsoleError: true, consoleErrorIgnore: ['x'.repeat(501)] }, { failOnConsoleError: true, consoleErrorIgnore: [''] }]) {
    assert.throws(() => plan([assertion], extra), /Invalid browser test/, JSON.stringify(extra))
  }
})

test('consoleMessage matches messages since the run started, by level, even when recording is off', async () => {
  let recording = false
  const { source, log, listeners } = page(() => recording)
  log('viewer ready (before the run)')
  const value = plan([{ action: 'waitFor', label: 'Ready', condition: 'consoleMessage', expected: 'viewer ready*' },
    { action: 'assert', label: 'Debug dump', condition: 'consoleMessage', expected: 'state *', level: 'debug', timeoutMs: 300 }])
  const watch = new TestConsoleWatch(value, 1, source)
  let polls = 0
  const report = await runBrowserTest(value, 1, { active: () => true, progress: () => {}, console: watch,
    execute: async (step: BrowserTestStep) => {
      if (++polls === 3) log('viewer ready')
      if (step.label === 'Debug dump') log('state frames=2', 'info')
      return { passed: watch.matched(String(step.expected), step.level) }
    } }, new AbortController().signal)
  assert.equal(report.steps[0]!.status, 'passed', 'the wait passes once the message arrives, not on the one before the run')
  assert.equal(report.steps[1]!.status, 'failed', 'an info message does not satisfy level debug')
  assert.equal(report.steps[0]!.console?.complete, false, 'a step whose messages were not recorded says so')
  watch.dispose(); assert.equal(listeners.size, 0)
  recording = true
})

test('failOnConsoleError fails the step the error arrived in, stops a wait early, and skips the rest', async () => {
  const { source, log } = page()
  const value = plan([{ action: 'click', label: 'Open viewer', selector: '#open' },
    { action: 'waitFor', label: 'Never', selector: '#never', condition: 'visible', timeoutMs: 20000 },
    { action: 'click', label: 'Do not run', selector: '#write' }, assertion], { failOnConsoleError: true, consoleErrorIgnore: ['*CanvasTextAlign*'] })
  const watch = new TestConsoleWatch(value, 1, source)
  const executed: string[] = []
  const started = Date.now()
  const report = await runBrowserTest(value, 1, { active: () => true, progress: () => {}, console: watch,
    execute: async step => {
      executed.push(step.label)
      if (step.label === 'Open viewer') { log('CanvasTextAlign is deprecated', 'error'); log('warning only', 'warning'); return { passed: true, delivery: 'delivered' } }
      if (executed.length === 3) { log('TypeError: frame is undefined', 'error'); log('TypeError: frame is undefined', 'error') }
      return { passed: false }
    } }, new AbortController().signal)
  watch.dispose()
  assert.equal(report.status, 'failed')
  assert.deepEqual(report.steps.map(step => step.status), ['passed', 'failed', 'skipped', 'skipped'], 'ignored errors and warnings pass')
  assert.ok(Date.now() - started < 5000, 'the wait stopped at its next poll, not at its timeout')
  assert.match(report.steps[1]!.reason!, /^Console error during this step: TypeError: frame is undefined$/)
  assert.deepEqual((report.steps[1]!.data!.consoleErrors as { errors: { count: number }[] }).errors.map(error => error.count), [2])
  assert.ok(!executed.includes('Do not run'))
  assert.deepEqual(report.steps[0]!.console?.entries.map(entry => entry.level), ['error', 'warning'])
  assert.equal(report.steps[1]!.console?.entries[0]!.count, 2)
})

test('an action finishes delivering before its console error fails it, and the delivery is kept', async () => {
  const { source, log } = page()
  const value = plan([{ action: 'click', label: 'Save', selector: '#save' }, assertion], { failOnConsoleError: true })
  const watch = new TestConsoleWatch(value, 1, source)
  const report = await runBrowserTest(value, 1, { active: () => true, progress: () => {}, console: watch,
    execute: async () => { log('Uncaught ReferenceError: x is not defined', 'error'); return { passed: true, delivery: 'delivered' } } }, new AbortController().signal)
  watch.dispose()
  assert.deepEqual([report.steps[0]!.status, report.steps[0]!.delivery, report.steps[0]!.outcome], ['failed', 'delivered', 'failed'])
})

test('without failOnConsoleError errors are only reported, and step slices redact inputs and stay bounded', async () => {
  const { source, log } = page()
  const value = plan([{ action: 'fill', label: 'Type', selector: '#field', value: 'private-input-value' }, assertion])
  const watch = new TestConsoleWatch(value, 1, source)
  const report = await runBrowserTest(value, 1, { active: () => true, progress: () => {}, console: watch,
    execute: async step => {
      if (step.action === 'fill') { log('typed private-input-value', 'error'); for (let i = 0; i < 30; i++) log(`noise ${i}`); log('x'.repeat(5000)) }
      return { passed: true }
    } }, new AbortController().signal)
  watch.dispose()
  assert.equal(report.status, 'passed')
  const slice = report.steps[0]!.console!
  assert.ok(!JSON.stringify(report).includes('private-input-value'))
  assert.deepEqual([slice.total, slice.truncated, slice.entries.length, slice.entries[0]!.level], [32, true, 10, 'error'])
  assert.ok(slice.entries.every(entry => entry.message.length <= 500))
  assert.equal(report.steps[1]!.console, undefined, 'a quiet step carries no console field')
})

test('supplied inputs are redacted before console text is cut, at every boundary', async () => {
  const value = 'SYNTHETIC-PRIVATE-INPUT-12345'
  const long = `LONG-${'p'.repeat(600)}-END`
  const leaks = (text: string): string[] => [value.slice(0, 10), long.slice(0, 20), 'pppppppppppppppppppppppppppppp', 'wSYN'].filter(part => text.includes(part))
  for (const failOnConsoleError of [false, true]) {
    const { source, log } = page()
    const steps = [{ action: 'fill', label: 'Type', selector: '#field', value }, { action: 'fill', label: 'Type long', selector: '#other', value: long }, assertion]
    const plan_ = plan(steps, failOnConsoleError ? { failOnConsoleError } : {})
    const watch = new TestConsoleWatch(plan_, 1, source)
    const report = await runBrowserTest(plan_, 1, { active: () => true, progress: () => {}, console: watch,
      execute: async step => {
        if (step.label === 'Type') {
          log('x'.repeat(490) + value, 'error')        // crosses the 500-character cut
          log('w'.repeat(497) + value)                  // would leave only 3 characters, below the tail check
          log(`start ${long}`)                          // longer than the cut
          log('y'.repeat(8180) + value)                 // crosses the capture limit
        }
        return { passed: true }
      } }, new AbortController().signal)
    watch.dispose()
    const evidence = redactTestEvidence(plan_, { console: source.slice(1, 0, Number.MAX_SAFE_INTEGER, 100).entries })
    assert.deepEqual(leaks(JSON.stringify(report)), [], `report (failOnConsoleError: ${failOnConsoleError})`)
    assert.deepEqual(leaks(JSON.stringify(evidence)), [], `evidence (failOnConsoleError: ${failOnConsoleError})`)
    if (failOnConsoleError) {
      assert.equal(report.steps[0]!.status, 'failed')
      assert.match(report.steps[0]!.reason!, /^Console error during this step: x+\[redacted\]$/)
    } else assert.equal(report.status, 'passed')
  }
})

test('run evidence redacts inputs before its size budget can cut one', () => {
  const value = 'SYNTHETIC-PRIVATE-INPUT-12345'
  const plan_ = plan([{ action: 'fill', label: 'Type', selector: '#field', value }, assertion])
  // 65536 characters in all: the key, eight fillers, then a message the budget cuts two characters into the value.
  const evidence = redactTestEvidence(plan_, { console: [...Array(8).fill('f'.repeat(8000)), 'x'.repeat(1527) + value] })
  assert.ok(!JSON.stringify(evidence).includes('xSY'), 'a value cut by the budget must already be redacted')
  assert.equal(evidence.truncated, true)
})

test('redactInputs removes whole values and the start of one left at the end of cut text', () => {
  assert.equal(redactInputs('a SECRET-1 b SECRET-1', ['SECRET-1']), 'a [redacted] b [redacted]')
  assert.equal(redactInputs('cut at SECR', ['SECRET-1']), 'cut at [redacted]')
  assert.equal(redactInputs('ends with SEC', ['SECRET-1']), 'ends with SEC', 'fewer than four characters are kept')
  assert.equal(redactInputs('ab', ['ab']), '[redacted]')
  assert.equal(redactInputs('nothing here', ['SECRET-1']), 'nothing here')
})

test('redactInputs removes URL-encoded, form-encoded, WHATWG query, strict RFC 3986, lowercase-hex, and JSON-escaped forms', () => {
  const secret = 'p@ss word!"x'
  const formEncoded = new URLSearchParams([['q', secret]]).toString()
  assert.equal(redactInputs(`https://example.test/?q=${encodeURIComponent(secret)}`, [secret]), 'https://example.test/?q=[redacted]')
  assert.equal(redactInputs(`https://example.test/?${formEncoded}`, [secret]), 'https://example.test/?q=[redacted]')
  assert.equal(redactInputs(`https://example.test/?q=${new URLSearchParams([['', secret]]).toString().slice(1).replaceAll('+', '%20')}`, [secret]), 'https://example.test/?q=[redacted]')
  assert.equal(redactInputs(sanitizedUrl(`https://example.test/?q=${secret}`), [secret]), 'https://example.test/?q=[redacted]')
  assert.equal(redactInputs(JSON.stringify({ value: secret }), [secret]), '{"value":"[redacted]"}')
  assert.equal(redactInputs('cut at p%40ss%20w', [secret]), 'cut at [redacted]', 'truncated URL-encoded prefix at end')
  assert.equal(redactInputs('cut at p@ss word!\\"', [secret]), 'cut at [redacted]', 'truncated JSON-escaped prefix at end')

  // Tilde surrounded by alphanumerics (form-encoded %7E / %7e)
  assert.equal(redactInputs('q=abc%7Edef&r=abc%7edef', ['abc~def']), 'q=[redacted]&r=[redacted]')

  // Strict RFC 3986 component encoding with *, ~, !, '
  const strict = "p@ss word!*~'x"
  assert.equal(redactInputs('q=p%40ss%20word%21%2A~%27x&r=p%40ss%20word%21%2a~%27x', [strict]), 'q=[redacted]&r=[redacted]')

  // WHATWG special-query literal brackets/percent/pipe/hash/newlines and lowercase hex
  for (const value of ['sec[ret] 42%', 'p@ss [word]!"x', 'a|b "c"', 'a#secret word', 'v\nw z', 'café€']) {
    const href = new URL(`https://example.test/?q=${value}`).href
    assert.equal(redactInputs(href, [value]), 'https://example.test/?q=[redacted]', `WHATWG href for ${JSON.stringify(value)}`)
  }
  assert.equal(redactInputs(sanitizedUrl('https://example.test/?q=sec[ret] 42%'), ['sec[ret] 42%']), 'https://example.test/?q=[redacted]')
  assert.equal(redactInputs('path=a%2fb%3ac', ['a/b:c']), 'path=[redacted]', 'lowercase hex percent-encoding')

  // Lone UTF-16 surrogates do not throw
  assert.doesNotThrow(() => inputRedactionVariants('bad\uD800val'))
  assert.equal(redactInputs('bad\\ud800val', ['bad\uD800val']), '[redacted]')

  // Whitespace-only input redacts space and %20 without masking + in timestamps or URLs
  assert.equal(redactInputs('2026-12-22T00:00:00+00:00%20x', [' ']), '2026-12-22T00:00:00+00:00[redacted]x')
})

test('redactInputs replaces the longest trailing prefix across raw and encoded variants', () => {
  const input = 'abcd xyzabcd!tail'
  assert.equal(redactInputs('cut at abcd xyzabcd', [input]), 'cut at [redacted]')
  assert.equal(redactInputs('cut at abcd+xyzabcd', [input]), 'cut at [redacted]')
})

test('an overlapping encoded input does not leak the remainder of a truncated second input at the capture boundary', () => {
  const name = 'alice smith'
  const email = 'alice+smith@private.example'
  const plan_ = plan([
    { action: 'fill', label: 'Name', selector: '#name', value: name },
    { action: 'fill', label: 'Email', selector: '#email', value: email },
    assertion,
  ])
  const { source, log } = page()
  const mark = source.mark()
  log('x'.repeat(8173) + email)
  const slice = source.slice(1, mark, source.mark(), 100)
  assert.ok(slice.entries[0]!.message.endsWith('alice+smith@private'), 'capture cut inside email')
  const evidence = redactTestEvidence(plan_, { console: slice.entries })
  assert.equal(evidence.console[0].message, `${'x'.repeat(8173)}[redacted]`)
  assert.ok(!JSON.stringify(evidence).includes('@private'))
})

test('CRLF plan inputs redact textarea-normalized LF JSON logs and URL fragment redaction boundaries', () => {
  const multilineCrlf = 'first line\r\nsecond line'
  const hashInput = 'private example#42'
  const compQueryInput = "p@ss'word!"
  const plusEmail = 'alice+tag@example.test'
  const pathNewline = "O'Connor\n[42]"
  const domainUser = 'ACME\\Alice Smith'
  const plan_ = plan([
    { action: 'fill', label: 'Notes', selector: '#notes', value: multilineCrlf },
    { action: 'fill', label: 'Query', selector: '#query', value: hashInput },
    { action: 'fill', label: 'Comp', selector: '#comp', value: compQueryInput },
    { action: 'fill', label: 'Email', selector: '#email', value: plusEmail },
    { action: 'fill', label: 'PathNl', selector: '#pathNl', value: pathNewline },
    { action: 'fill', label: 'Domain', selector: '#domain', value: domainUser },
    assertion,
  ], { failOnConsoleError: true })
  const { source, log } = page()
  const watch = new TestConsoleWatch(plan_, 1, source)
  const mark = watch.mark()
  // Textarea .value returns LF for CRLF input.
  log(JSON.stringify({ q: 'first line\nsecond line' }))
  // Capture-time sanitizedText rewrites `#42` to `#[redacted]`, leaving `private%20example#[redacted]`.
  log(new URL(`https://example.test/?q=${hashInput}`).href, 'error')
  // Browser URL query serialization escapes `'` in an encodeURIComponent value while keeping `!` literal.
  log(new URL(`https://example.test/?q=${encodeURIComponent(compQueryInput)}`).href)
  // Sensitive sibling query parameter triggers searchParams reserialization (`+` -> `+`, `\n` stripped).
  log(new URL(`https://example.test/?q=${plusEmail}&token=other`).href)
  log(new URL(`https://example.test/?q=${pathNewline}&token=other`).href)
  // Serialized URL inside JSON console log doubles the literal backslash in query.
  log(JSON.stringify({ url: new URL(`https://example.test/?q=${domainUser}`).href }))
  // Serialized URL inside JSON console log with a sensitive sibling reserializes both backslashes as `%5C%5C`.
  log(JSON.stringify({ url: new URL(`https://example.test/?q=${domainUser}&token=other`).href }), 'error')
  const stepConsole = watch.slice(mark)
  const latched = watch.takeErrors()
  watch.dispose()
  assert.equal(stepConsole.entries[0]?.message, '{"q":"[redacted]"}')
  assert.equal(stepConsole.entries[1]?.message, 'https://example.test/?q=[redacted]')
  assert.equal(stepConsole.entries[2]?.message, 'https://example.test/?q=[redacted]')
  assert.equal(stepConsole.entries[3]?.message, 'https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.equal(stepConsole.entries[4]?.message, 'https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.equal(stepConsole.entries[5]?.message, '{"url":"https://example.test/?q=[redacted]"}')
  assert.equal(stepConsole.entries[6]?.message, '{"url":"https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.equal(latched.errors[0]?.message, 'https://example.test/?q=[redacted]')
  assert.equal(latched.errors[1]?.message, '{"url":"https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  const evidence = redactTestEvidence(plan_, { console: source.slice(1, mark, source.mark(), 100).entries })
  assert.equal(evidence.console[0].message, '{"q":"[redacted]"}')
  assert.equal(evidence.console[1].message, 'https://example.test/?q=[redacted]')
  assert.equal(evidence.console[2].message, 'https://example.test/?q=[redacted]')
  assert.equal(evidence.console[3].message, 'https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.equal(evidence.console[4].message, 'https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.equal(evidence.console[5].message, '{"url":"https://example.test/?q=[redacted]"}')
  assert.equal(evidence.console[6].message, '{"url":"https://example.test/?q=%5Bredacted%5D&token=[redacted]')
  assert.ok(!JSON.stringify(evidence).includes('private%20example'))
  assert.ok(!JSON.stringify(evidence).includes('first line'))
  assert.ok(!JSON.stringify(evidence).includes('p%40ss'))
  assert.ok(!JSON.stringify(evidence).includes('alice+tag'))
  assert.ok(!JSON.stringify(evidence).includes('O%27Connor'))
  assert.ok(!JSON.stringify(evidence).includes('ACME'))
})

test('input matches overlapping a recognized credential do not split and expose the credential tail', async () => {
  const credential = `Basic ${Buffer.from('user:>dummy-example').toString('base64')}`
  assert.ok(credential.includes('o+Z'), 'fixture overlaps the form-encoded fill value')
  const plan_ = plan([
    { action: 'fill', label: 'Short', selector: '#short', value: 'o Z' },
    assertion,
  ], { failOnConsoleError: true })
  const { source, log } = page()
  const watch = new TestConsoleWatch(plan_, 1, source)
  const mark = watch.mark()
  const report = await runBrowserTest(plan_, 1, {
    active: () => true,
    progress: () => {},
    console: watch,
    async execute(step) {
      if (step.action === 'fill') log(credential, 'error')
      return { passed: true, delivery: 'delivered' }
    },
  }, new AbortController().signal)
  watch.dispose()
  const evidence = redactTestEvidence(plan_, { console: source.slice(1, mark, source.mark(), 100).entries })
  assert.equal(report.status, 'failed')
  assert.equal(report.steps[0]?.reason, 'Console error during this step: [redacted]')
  assert.equal(report.steps[0]?.console?.entries[0]?.message, '[redacted]')
  assert.equal(evidence.console[0].message, '[redacted]')
  assert.ok(!JSON.stringify({ report, evidence }).includes('HVtbXktZXhhbXBsZQ=='))
})

test('redactTestEvidence stays fast with many large mixed-punctuation CRLF inputs and non-matching or shared-prefix 8KB logs', () => {
  const steps = Array.from({ length: 12 }, (_, i) => ({
    action: 'fill',
    label: `Fill ${i}`,
    selector: `#f${i}`,
    value: `Sample ${i} O'Connor @\\ ~*!\r\n${'normal example text '.repeat(340)}`,
  }))
  const plan_ = plan([...steps, assertion])
  for (const [label, makeMessage] of [
    ['non-matching', (i: number) => `${String(i).padStart(2, '0')}${'x'.repeat(8190)}`],
    ['shared-prefix', (i: number) => `${String(i).padStart(2, '0')}${'x'.repeat(1998)}Samp${'x'.repeat(6188)}`],
  ] as const) {
    const { source, log } = page()
    const mark = source.mark()
    for (let i = 0; i < 100; i++) log(makeMessage(i))
    const entries = source.slice(1, mark, source.mark(), 100).entries
    const started = performance.now()
    const evidence = redactTestEvidence(plan_, { console: entries })
    const elapsed = performance.now() - started
    assert.equal(evidence.console.length, 100)
    assert.ok(elapsed < 1000, `redactTestEvidence (${label}) over 12 large CRLF inputs and 100 8KB logs took ${Math.round(elapsed)} ms`)
  }
})

test('testInputs stays raw and expandRedactionInputs does not double-encode', () => {
  const secret = 'p@ss word!"x'
  const plan_ = plan([{ action: 'fill', label: 'Type', selector: '#f', value: secret }, assertion])
  assert.deepEqual(testInputs(plan_), [secret])
  const expanded = expandRedactionInputs(testInputs(plan_))
  assert.ok(!expanded.some(term => term.includes('%2540')), 'must not double-encode %40 into %2540')
  assert.equal(redactInputs(`https://example.test/?q=${encodeURIComponent(secret)}`, expanded), 'https://example.test/?q=[redacted]')
})

test('encoded inputs stay linear under crafted long special-character workloads', () => {
  const inputs = Array.from({ length: 10 }, (_, i) => '€! "'.repeat(1024) + String.fromCharCode(67 + i).repeat(4096))
  const expanded = expandRedactionInputs(inputs)
  const messages = Array(50).fill('€! "'.repeat(1024))
  const started = performance.now()
  for (const message of messages) redactInputs(message, expanded)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 3000, `10 crafted encoded inputs (${expanded.length} variants) over 50 messages took ${Math.round(elapsed)} ms`)
})

test('TestConsoleWatch redacts encoded inputs in live console messages and errors', () => {
  const secret = 'p@ss word!"x'
  const { source, log } = page()
  const plan_ = plan([{ action: 'fill', label: 'Type', selector: '#f', value: secret }, assertion], { failOnConsoleError: true })
  const watch = new TestConsoleWatch(plan_, 1, source)
  try {
    const start = watch.mark()
    log(`Request failed: https://example.test/?${new URLSearchParams([['q', secret]]).toString()} payload=${JSON.stringify({ v: secret })}`, 'error')
    const slice = watch.slice(start)
    const errors = watch.takeErrors()
    for (const serialized of [JSON.stringify(slice), JSON.stringify(errors)]) {
      assert.ok(!serialized.includes('p%40ss'), 'URL/form-encoded secret must be redacted')
      assert.ok(!serialized.includes('word!\\"x'), 'JSON-escaped secret must be redacted')
      assert.ok(serialized.includes('[redacted]'))
    }
  } finally { watch.dispose() }
})

test('the trailing-prefix check is linear: a page cannot stall the main process with crafted text', () => {
  // A long shared run that differs only at the end: the worst case for a prefix-by-prefix search.
  const inputs = Array.from({ length: 10 }, (_, i) => 'A'.repeat(4096) + String.fromCharCode(67 + i).repeat(4096))
  const messages = Array(100).fill('A'.repeat(8192))
  const started = performance.now()
  for (const message of messages) redactInputs(message, inputs)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1500, `10 crafted inputs over 100 messages took ${Math.round(elapsed)} ms`)
  const evidence = redactTestEvidence(plan([{ action: 'fill', label: 'Type', selector: '#f', value: inputs[0]! }, assertion]), { console: messages.slice(0, 7) })
  assert.equal(evidence.console[0], `${'A'.repeat(4096)}[redacted]`, 'the longest prefix of the value at the end is still redacted')
})

test('the linear check finds the same prefix as a direct search', () => {
  const direct = (text: string, input: string): string => {
    for (let length = Math.min(input.length - 1, text.length); length >= Math.min(4, input.length); length--) {
      if (text.endsWith(input.slice(0, length))) return `${text.slice(0, text.length - length)}[redacted]`
    }
    return text
  }
  let seed = 7
  const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  for (let i = 0; i < 3000; i++) {
    const alphabet = 'ab'.slice(0, 1 + random(2)) + (random(3) ? '' : 'c')
    const word = (length: number): string => Array.from({ length }, () => alphabet[random(alphabet.length)]).join('')
    const input = word(1 + random(12)); const text = word(random(20))
    // Inputs never contain the separator, and whole occurrences are replaced first.
    const expected = direct(text.split(input).join('[redacted]'), input)
    assert.equal(redactInputs(text, [input]), expected, JSON.stringify({ input, text }))
  }
})

test('timed console patterns keep counting and timing after their history fills', () => {
  const { source, log } = page()
  const timed = plan([{ action: 'click', selector: '#a' }, { action: 'measure', name: 'cine', rateOf: { consoleMessage: 'frame *' }, windowMs: 1000 },
    { action: 'measure', name: 'render', from: { consoleMessage: 'requested' }, to: { condition: 'consoleMessage', expected: 'frame *' } }, assertion])
  const watch = new TestConsoleWatch(timed, 1, source)
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    log('requested')
    for (let index = 0; index < 7000; index++) { now++; log(`frame ${index}`) }
    // Saturation before a window: the window still counts what arrives in it.
    const before = watch.matchCount('frame *')
    assert.equal(before, 7000, 'every match is counted, beyond the kept history')
    for (let index = 0; index < 10; index++) { now++; log(`frame late ${index}`) }
    assert.equal(watch.matchCount('frame *') - before, 10, 'a window after saturation counts its own messages')
    assert.equal(watch.firstArrival('requested'), 1_000_000, 'the first arrival is always kept')
    // Saturation before a later measurement: an end after a recent start is still found.
    const later = now + 1
    now += 5; log('frame after')
    assert.deepEqual(watch.firstArrivalSince('frame *', undefined, later), { time: now, complete: true })
    // An end whose first match fell out of the history is reported as unknown, not as a later match.
    assert.deepEqual(watch.firstArrivalSince('frame *', undefined, 1_000_001), { complete: false })
    assert.deepEqual(watch.firstArrivalSince('frame *', undefined, now + 1), { complete: true }, 'nothing yet, and nothing lost')
  } finally { Date.now = realNow; watch.dispose() }
})

test('console patterns named only under any are watched like single and all conditions', () => {
  const { source, log } = page()
  const value = plan([{ action: 'assert', label: 'Ready or warned', any: [{ condition: 'consoleMessage', expected: 'viewer ready*' }, { selector: '#warning', condition: 'visible' }] }])
  const watch = new TestConsoleWatch(value, 1, source)
  assert.equal(watch.matched('viewer ready*'), false)
  log('viewer ready r2')
  assert.equal(watch.matched('viewer ready*'), true)
  watch.dispose()
})
