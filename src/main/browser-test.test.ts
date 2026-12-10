import assert from 'node:assert/strict'
import test from 'node:test'
import { reservedTestImages, validateBrowserTestPlan } from './browser-test-plan.js'
import { redactTestEvidence, runBrowserTest, type TestObservation } from './browser-test-runner.js'

const assertion = { action: 'assert', label: 'Result visible', selector: '#result', condition: 'visible' }
const plan = (steps: unknown[] = [assertion], extra = {}) => validateBrowserTestPlan({ description: 'Test the app', expected: 'The result is visible', steps, ...extra })

test('guarded clicks remain optional and a skip records no input delivery', async () => {
  const click = { action: 'click', selector: '#confirmation input', onlyIf: 'unchecked' }
  assert.throws(() => plan([click]), /at least one assertion/)
  for (const invalid of [{ onlyIf: 'hidden' }, { modifiers: ['Alt'] }, { button: 'right' }, { dialog: { accept: true } }, { action: 'doubleClick' }]) {
    assert.throws(() => plan([{ ...click, ...invalid }, assertion]), /Invalid browser test/)
  }
  const report = await runBrowserTest(plan([click, assertion]), 1, {
    active: () => true, progress: () => {},
    execute: async step => step.onlyIf ? { passed: true, skipped: true, reason: 'The optional checkbox is already checked.' } : { passed: true },
  }, new AbortController().signal)
  assert.equal(report.status, 'passed')
  assert.deepEqual(report.steps.map(({ status, outcome, delivery }) => [status, outcome, delivery]),
    [['skipped', 'skipped', 'not-attempted'], ['passed', 'assertion-passed', 'not-attempted']])
  assert.match(report.steps[0]!.reason!, /already checked/)
})

test('canvas comparison uses only a prior in-memory canvas baseline and reserves no PNGs', () => {
  const capture = { action: 'captureCanvas', selector: '#canvas' }
  const compare = { action: 'compareCanvas', selector: '#canvas', baselineStep: 1 }
  assert.equal(reservedTestImages(plan([capture, { ...compare, normalizeSize: true }]).steps), 0)
  assert.throws(() => plan([capture]), /at least one assertion/)
  for (const invalid of [{ baselineStep: 0 }, { baselineStep: 2 }, { normalizeSize: 'yes' }, { baseline: '/tmp/test.png' }, { frame: 'frame' }]) {
    assert.throws(() => plan([capture, { ...compare, ...invalid }]), /Invalid browser test/)
  }
  assert.throws(() => plan([{ action: 'screenshot' }, compare]), /earlier captureCanvas/)
  assert.throws(() => plan([capture, compare, compare, compare, compare]), /at most four canvas/)
})

test('canvas regions are bounded fractions carried by the capture only', () => {
  const relativeRegion = { x: 0.2, y: 0.1, width: 0.8, height: 0.6 }
  const capture = { action: 'captureCanvas', selector: '#canvas', relativeRegion, onUnavailable: 'continue' }
  const compare = { action: 'compareCanvas', selector: '#remounted', baselineStep: 1, onUnavailable: 'continue' }
  const verified = plan([capture, compare])
  assert.deepEqual(verified.steps[0]?.relativeRegion, relativeRegion)
  assert.equal(reservedTestImages(verified.steps), 0)
  for (const invalid of [{ x: -1 }, { width: 0 }, { y: 1 }, { height: Infinity }, { width: 0.81 }, { x: '0.2' }, { name: 'unexpected' }]) {
    assert.throws(() => plan([{ ...capture, relativeRegion: { ...relativeRegion, ...invalid } }, compare]), /Invalid browser test/)
  }
  assert.throws(() => plan([capture, { ...compare, relativeRegion }]), /unsupported field/)
  assert.throws(() => plan([{ ...capture, onUnavailable: false }, compare]), /onUnavailable/)
  assert.throws(() => plan([{ ...assertion, onUnavailable: 'continue' }]), /unsupported field/)
})

test('an opted-in unavailable canvas observation keeps the run failed while later steps execute', async () => {
  const capture = { action: 'captureCanvas', selector: '#canvas', onUnavailable: 'continue' }
  const compare = { action: 'compareCanvas', selector: '#canvas', baselineStep: 1 }
  const click = { action: 'click', selector: '#mpr' }
  const unavailable = (code: string): TestObservation => ({ passed: false, canvasUnavailable: true, reason: code,
    data: { canvas: { state: 'unavailable', code } } })
  const run = async (compareOptions = {}) => {
    const checkpoint: number[] = []
    const report = await runBrowserTest(plan([capture, click, { ...compare, ...compareOptions }, assertion]), 1, {
      active: () => true, progress: () => {}, checkpoint: (report, current) => { if (!current) checkpoint.push(report.steps.length) },
      execute: async step => step.action === 'captureCanvas' ? unavailable('covered-canvas') : step.action === 'compareCanvas'
        ? unavailable('missing-baseline') : step.action === 'click' ? { passed: true, delivery: 'delivered' } : { passed: true },
    }, new AbortController().signal)
    return { report, checkpoint }
  }
  const strictCompare = await run()
  assert.equal(strictCompare.report.steps[3]?.status, 'skipped')
  const { report, checkpoint } = await run({ onUnavailable: 'continue' })
  assert.equal(report.completed, true)
  assert.equal(report.status, 'failed')
  assert.deepEqual(checkpoint, [1, 2, 3, 4])
  assert.deepEqual(report.steps.map(({ status, delivery, continued }) => [status, delivery, continued]),
    [['failed', 'not-attempted', true], ['passed', 'delivered', undefined], ['failed', 'not-attempted', true], ['passed', 'not-attempted', undefined]])
})

test('mismatch, interruption, uncertain delivery, and thrown failures cannot opt into canvas continuation', async () => {
  const capture = { action: 'captureCanvas', selector: '#canvas' }
  const compare = { action: 'compareCanvas', selector: '#canvas', baselineStep: 1, onUnavailable: 'continue' }
  for (const execute of [
    (): TestObservation => ({ passed: false, data: { canvas: { state: 'mismatch' } } }),
    (): TestObservation => ({ passed: false, data: { canvas: { state: 'unavailable', code: 'canvas-replaced' } } }),
    (): TestObservation => ({ passed: false, canvasUnavailable: true, delivery: 'uncertain' }),
    (): TestObservation => { throw new Error('Read failed') },
  ]) {
    const report = await runBrowserTest(plan([capture, compare, assertion]), 1, { active: () => true, progress: () => {},
      execute: async step => step.action === 'captureCanvas' ? { passed: true } : execute(),
    }, new AbortController().signal)
    assert.equal(report.status, 'failed')
    assert.equal(report.steps[1]?.continued, undefined)
    assert.equal(report.steps[2]?.status, 'skipped')
  }
})

test('console errors stop unavailable canvas checks and cancellation after continuation takes precedence', async () => {
  const capture = { action: 'captureCanvas', selector: '#canvas', onUnavailable: 'continue' }
  const unavailable: TestObservation = { passed: false, canvasUnavailable: true, reason: 'covered' }
  const hitError = await runBrowserTest(plan([capture, assertion]), 1, {
    active: () => true, progress: () => {}, execute: async () => unavailable,
    console: { mark: () => 0, slice: () => ({ entries: [], total: 0, truncated: false, complete: true }),
      takeErrors: () => ({ errors: [{ message: 'fixture error', source: 'fixture', line: 1, count: 1 }], more: 0 }) },
  }, new AbortController().signal)
  assert.match(hitError.steps[0]?.reason ?? '', /Console error/)
  assert.equal(hitError.steps[1]?.status, 'skipped')
  const cancelled = new AbortController()
  const aborted = await runBrowserTest(plan([capture, assertion]), 1, {
    active: () => true, progress: () => {},
    execute: async step => { if (step.action === 'captureCanvas') return unavailable; cancelled.abort(); return { passed: true } },
  }, cancelled.signal)
  assert.equal(aborted.status, 'cancelled')
  assert.equal(aborted.steps[0]?.continued, true)
  const timedOut = await runBrowserTest(plan([capture, assertion], { timeoutMs: 100 }), 1, {
    active: () => true, progress: () => {}, execute: (step, signal) => step.action === 'captureCanvas' ? Promise.resolve(unavailable)
      : new Promise(resolve => signal.addEventListener('abort', () => resolve({ passed: false }), { once: true })),
  }, new AbortController().signal)
  assert.equal(timedOut.status, 'failed')
  assert.equal(timedOut.steps[0]?.continued, true)
  assert.match(timedOut.steps[1]?.reason ?? '', /timed out/)
})

test('drag plans accept bounded CSS-pixel paths and reject malformed input', () => {
  const drag = { action: 'drag', selector: '#canvas', path: [{ x: 1.5, y: 20 }, { x: 240, y: 90 }], durationMs: 500 }
  assert.deepEqual(plan([drag, assertion]).steps[0]?.path, drag.path)
  assert.equal(plan([{ ...drag, inputSelector: '#viewer svg' }, assertion]).steps[0]?.inputSelector, '#viewer svg')
  for (const inputSelector of ['', 1, 'x'.repeat(513)]) assert.throws(() => plan([{ ...drag, inputSelector }, assertion]))
  assert.throws(() => plan([{ action: 'click', selector: '#canvas', inputSelector: '#viewer' }, assertion]))
  for (const path of [undefined, [], [{ x: 1, y: 1 }], Array.from({ length: 101 }, () => ({ x: 1, y: 1 })),
    [{ x: -1, y: 0 }, { x: 1, y: 1 }], [{ x: NaN, y: 0 }, { x: 1, y: 1 }], [{ x: Infinity, y: 0 }, { x: 1, y: 1 }],
    [{ x: '1', y: 0 }, { x: 1, y: 1 }], [{ x: 20000, y: 0 }, { x: 1, y: 1 }],
    [{ x: 1, y: 0, script: 'alert(1)' }, { x: 1, y: 1 }]]) assert.throws(() => plan([{ ...drag, path }, assertion]))
  for (const durationMs of [0, 99, 5001, 100.5, '500', NaN]) assert.throws(() => plan([{ ...drag, durationMs }, assertion]))
  assert.throws(() => plan([{ ...drag, selector: undefined }, assertion]))
  assert.equal(plan([{ ...drag, button: 'right' }, assertion]).steps[0]?.button, 'right')
})

test('references, coordinate pointers, modifiers and combined public-state assertions have closed bounded shapes', () => {
  const ref = `${'a'.repeat(32)}-t1`
  for (const action of ['click', 'doubleClick', 'hover']) {
    assert.ok(plan([{ action, targetRef: ref, inputRef: `${'a'.repeat(32)}-t2`, point: { x: 20.5, y: 10 }, modifiers: ['Shift'] }, assertion]))
    for (const extra of [{ point: { x: -1, y: 0 } }, { modifiers: ['Shift', 'Shift'] }, { modifiers: ['F5'] }, { point: { x: 0, y: 0, script: 'x' } }, { selector: '#also' }]) {
      assert.throws(() => plan([{ action, targetRef: ref, ...extra }, assertion]))
    }
  }
  assert.ok(plan([{ action: 'reload', all: [{ selector: '#ready', condition: 'attribute', attribute: 'data-test-ready', expected: 'true' },
    { selector: '#busy', condition: 'hidden' }, { selector: '#angle', condition: 'numericValue', expected: 12.5, tolerance: 0.01 }] }, assertion]))
  for (const extra of [{ all: [] }, { all: [{ selector: '#a', condition: 'attribute', attribute: 'value', expected: 'secret' }] },
    { all: [{ selector: '#a', condition: 'numericValue', expected: 1, tolerance: -1 }] }, { all: [assertion] }]) assert.throws(() => plan([{ action: 'reload', ...extra }, assertion]))
  assert.throws(() => plan([{ ...assertion, all: [{ selector: '#ready', condition: 'visible' }] }]))
})

test('only clicks accept a viewport point, with a target and an optional input surface', () => {
  const click = { action: 'click', selector: '#viewer', viewportPoint: { x: 0.75, y: 0.192 } }
  assert.deepEqual(plan([click, assertion]).steps[0]?.viewportPoint, click.viewportPoint)
  assert.ok(plan([{ ...click, action: 'doubleClick', inputRef: `${'a'.repeat(32)}-t1` }, assertion]))
  assert.ok(plan([{ ...click, button: 'right', inputSelector: '#overlay' }, assertion]))
  for (const x of [-0.001, 1, NaN, Infinity, '0.5', undefined]) {
    assert.throws(() => plan([{ ...click, viewportPoint: { x, y: 0 } }, assertion]), /viewportPoint/)
  }
  assert.throws(() => plan([{ ...click, viewportPoint: { ...click.viewportPoint, z: 0 } }, assertion]), /unsupported field/)
  assert.throws(() => plan([{ ...click, point: { x: 1, y: 2 } }, assertion]), /one point or viewportPoint/)
  assert.throws(() => plan([{ ...click, selector: undefined }, assertion]), /selector or targetRef/)
  for (const action of ['hover', 'drag', 'dragTo', 'wheel', 'assert']) {
    assert.throws(() => plan([{ ...click, action }, assertion]), /unsupported field/)
  }
})

test('element-relative points accept a checked overlay and reject conflicting or invalid modes', () => {
  const relativePoint = { x: 0, y: 0.75 }
  const click = { action: 'click', selector: '#viewer', inputSelector: '#surface', relativePoint }
  assert.deepEqual(plan([click, assertion]).steps[0]?.relativePoint, relativePoint)
  assert.ok(plan([{ ...click, action: 'doubleClick', inputSelector: undefined, inputRef: `${'a'.repeat(32)}-t1` }, assertion]))
  for (const point of [{ x: -0.1, y: 0 }, { x: 0, y: 1 }, { x: NaN, y: 0 }, { x: 0, y: Infinity }, { x: '0', y: 0 }, { x: 0 }]) {
    assert.throws(() => plan([{ ...click, relativePoint: point }, assertion]), /relativePoint needs finite x and y/)
  }
  assert.throws(() => plan([{ ...click, relativePoint: { ...relativePoint, z: 1 } }, assertion]), /unsupported field/)
  const pixelPoint = { x: 0, y: 0 }
  assert.throws(() => plan([{ ...click, point: pixelPoint }, assertion]), /relativePoint cannot be combined/)
  assert.throws(() => plan([{ ...click, viewportPoint: pixelPoint }, assertion]), /relativePoint cannot be combined/)
  assert.throws(() => plan([{ ...click, action: 'hover' }, assertion]), /unsupported field/)
})

test('stable takes a target, a bounded window and tolerance, and must fit the step timeout; attribute accepts any data-* name', () => {
  const stable = { action: 'waitFor', label: 'Toolbar settled', selector: '#tool', condition: 'stable' }
  assert.ok(plan([stable, assertion]))
  assert.ok(plan([{ ...stable, stableMs: 300, tolerance: 1 }, assertion]))
  assert.ok(plan([{ action: 'assert', label: 'Settled', all: [{ selector: '#tool', condition: 'stable', stableMs: 200 }, { selector: '#chip', condition: 'attribute', attribute: 'data-grp', expected: 'g' }] }]))
  for (const extra of [{ stableMs: 50 }, { stableMs: 6000 }, { stableMs: 250.5 }, { tolerance: 51 }, { tolerance: -1 }, { expected: 'x' }, { selector: undefined }, { stableMs: 2000, timeoutMs: 1000 }]) {
    assert.throws(() => plan([{ ...stable, ...extra }, assertion]), /Invalid browser test/, JSON.stringify(extra))
  }
  assert.throws(() => plan([{ ...assertion, condition: 'stable', stableMs: 5000 }]), /shorter than the step timeout/)
  assert.throws(() => plan([{ ...assertion, condition: 'visible', stableMs: 300 }]), /stableMs requires/)
  assert.throws(() => plan([{ action: 'assert', label: 'Too long', timeoutMs: 1000, all: [{ selector: '#a', condition: 'stable', stableMs: 1000 }] }]), /shorter than the step timeout/)
  for (const attribute of ['data-grp', 'data-test-ready', 'data-1', 'aria-pressed']) assert.ok(plan([{ ...assertion, condition: 'attribute', attribute, expected: 'x' }]), attribute)
  for (const attribute of ['data-', 'data-Grp', 'data-a_b', 'value', 'onclick', `data-${'a'.repeat(65)}`]) assert.throws(() => plan([{ ...assertion, condition: 'attribute', attribute, expected: 'x' }]), /Invalid browser test/, attribute)
})

test('network failure simulation is explicit, bounded and cannot supply scripts, credentials, headers or response bodies', () => {
  const rule = { urlPattern: 'http://localhost:3000/api/*', method: 'POST', failure: 'http', status: 503, maxRequests: 1, durationMs: 1000 }
  assert.ok(plan([assertion], { allowNetworkFailures: true, networkFailures: [rule] }))
  assert.throws(() => plan([assertion], { networkFailures: [rule] }))
  for (const extra of [{ maxRequests: 0 }, { maxRequests: 21 }, { durationMs: 60001 }, { durationMs: undefined }, { status: 200 }, { method: '*' },
    { urlPattern: 'http://user:secret@localhost/api/*' }, { urlPattern: 'http://*/api' }, { urlPattern: 'http://localhost/api?token=x' },
    { headers: {} }, { body: 'response' }, { script: 'fetch()' }]) assert.throws(() => plan([assertion], { allowNetworkFailures: true, networkFailures: [{ ...rule, ...extra }] }))
})

test('delivery, failed semantic assertions, uncertain actions and live recovery checkpoints stay distinct', async () => {
  const value = plan([{ action: 'drag', selector: '#canvas', path: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }, { ...assertion, timeoutMs: 100 }])
  const checkpoints: unknown[] = []
  const report = await runBrowserTest(value, 1, { active: () => true, progress: () => {}, checkpoint: (report, current) => checkpoints.push(structuredClone({ report, current })),
    execute: async step => ({ passed: step.action === 'drag', delivery: step.action === 'drag' ? 'delivered' : 'not-attempted' }) }, new AbortController().signal)
  assert.equal(report.status, 'failed'); assert.equal(report.steps[0]?.outcome, 'delivered'); assert.equal(report.steps[1]?.outcome, 'assertion-failed')
  assert.ok(report.runId); assert.ok(checkpoints.length >= 4)
  const uncertain = await runBrowserTest(plan([{ action: 'click', selector: '#save' }, assertion]), 1, { active: () => true, progress: () => {}, execute: async () => {
    throw Object.assign(new Error('Disconnected after sending input.'), { delivery: 'uncertain' })
  } }, new AbortController().signal)
  assert.equal(uncertain.steps[0]?.outcome, 'uncertain'); assert.equal(uncertain.steps[1]?.outcome, 'skipped')
})

test('test plans require real assertions and bounded fixed operations', () => {
  assert.equal(plan().steps.length, 1)
  for (const steps of [[], [{ action: 'click', label: 'click', selector: '#button' }], [{ ...assertion, action: 'evaluate', script: 'process.exit()' }],
    [{ ...assertion, frame: 12 }], [{ ...assertion, condition: 'script' }], [{ ...assertion, timeoutMs: 61000 }],
    [{ action: 'navigate', label: 'open', url: 'file:///C:/private' }, assertion],
    [{ action: 'navigate', label: 'open', url: 'https://user:secret@example.com/' }, assertion],
    [{ action: 'fill', label: 'input', selector: '#field', value: 'x', script: 'alert(1)' }, assertion],
    [{ action: 'press', label: 'key', selector: '#field', key: 'F12' }, assertion], Array.from({ length: 51 }, () => assertion)]) assert.throws(() => plan(steps))
  assert.throws(() => plan([assertion], { timeoutMs: 300001 }))
  assert.throws(() => plan([assertion], { code: 'fetch()' }))
  assert.equal(plan([{ ...assertion, condition: 'value', expected: '' }]).steps[0]?.expected, '')
})

test('test plans derive display labels when generated plans omit them', () => {
  const value = plan([
    { action: 'fill', selector: '#search', value: 'fire tv bulb' },
    { action: 'assert', selector: 'body', condition: 'text', expected: 'fire tv bulb' },
  ])
  assert.deepEqual(value.steps.map(step => step.label), ['fill step 1', 'assert step 2'])
})

test('failed assertions stop writes; report redacts inputs and marks remaining steps skipped', async () => {
  const executed: string[] = []
  const value = plan([{ action: 'fill', label: 'Type private-value', selector: '#field', value: 'private-value' },
    { ...assertion, timeoutMs: 100 }, { action: 'click', label: 'Do not execute', selector: '#write' }])
  const report = await runBrowserTest(value, 12, { active: () => true, progress: () => {}, execute: async step => {
    executed.push(step.action); return { passed: step.action !== 'assert', reason: 'private-value failed' }
  } }, new AbortController().signal)
  assert.equal(report.status, 'failed')
  assert.ok(!executed.includes('click'))
  assert.deepEqual(report.steps.map(step => step.status), ['passed', 'failed', 'skipped'])
  assert.ok(!JSON.stringify(report).includes('private-value'))
})

test('run evidence filters supplied inputs and explicitly reports capture truncation', () => {
  const value = plan([{ action: 'fill', selector: '#private', value: 'private-input-value' }, assertion])
  const evidence = redactTestEvidence(value, { console: [{ message: 'private-input-value' }, { message: 'x'.repeat(100000) }] })
  assert.ok(!JSON.stringify(evidence).includes('private-input-value'))
  assert.equal(evidence.redacted, true)
  assert.equal(evidence.truncated, true)
})

test('cancellation interrupts waits and prevents any subsequent action', async () => {
  const cancelled = new AbortController(); let calls = 0
  const report = await runBrowserTest(plan([{ action: 'waitFor', label: 'Waiting', selector: '#later', condition: 'visible' }, assertion]), 12, {
    active: () => true, progress: () => {}, execute: async () => { calls++; cancelled.abort(); return { passed: false } },
  }, cancelled.signal)
  assert.equal(report.status, 'cancelled'); assert.equal(calls, 1)
})

test('cancellation immediately after confirmed delivery does not erase the completed action', async () => {
  const cancelled = new AbortController()
  const report = await runBrowserTest(plan([{ action: 'click', selector: '#save' }, assertion]), 1, {
    active: () => true, progress: () => {}, execute: async () => { cancelled.abort(); return { passed: true, delivery: 'delivered' } },
  }, cancelled.signal)
  assert.equal(report.status, 'cancelled'); assert.equal(report.steps[0]?.delivery, 'delivered'); assert.equal(report.steps[1]?.outcome, 'skipped')
})

test('page changes and overall deadline fail closed', async () => {
  let active = true; let calls = 0
  const switched = await runBrowserTest(plan([assertion, assertion]), 12, { active: () => active, progress: () => {},
    execute: async () => { calls++; active = false; return { passed: true } } }, new AbortController().signal)
  assert.equal(switched.status, 'cancelled'); assert.equal(calls, 1)
  const expired = await runBrowserTest(plan([assertion, assertion], { timeoutMs: 100 }), 12, { active: () => true,
    progress: () => {}, execute: async () => ({ passed: false }) }, new AbortController().signal)
  assert.equal(expired.status, 'failed'); assert.match(expired.steps[0]!.reason!, /timed out/)
})

test('dialog expectations are accepted only on actions that can trigger a dialog and only in their closed shape', () => {
  const click = { action: 'click', selector: '#delete', dialog: { accept: true, message: 'Delete item' } }
  assert.deepEqual(plan([click, assertion]).steps[0]?.dialog, { accept: true, message: 'Delete item' })
  for (const action of ['doubleClick', 'press', 'fill', 'select']) {
    const extra = action === 'press' ? { key: 'Enter' } : action === 'fill' || action === 'select' ? { value: 'x' } : {}
    assert.ok(plan([{ action, selector: '#a', ...extra, dialog: { accept: false } }, assertion]))
  }
  assert.ok(plan([{ action: 'navigate', url: 'http://localhost:3000/', dialog: { accept: true } }, assertion]))
  for (const dialog of [{}, { accept: 'yes' }, { accept: true, value: 'typed' }, { accept: true, message: '' }, { accept: true, message: 'x'.repeat(501) }, 'accept', null, []]) {
    assert.throws(() => plan([{ ...click, dialog }, assertion]), /Invalid browser test/, JSON.stringify(dialog))
  }
  for (const action of ['hover', 'scroll', 'screenshot', 'waitFor', 'assert']) {
    assert.throws(() => plan([{ action, selector: '#a', pixels: 1, condition: 'visible', dialog: { accept: true } }, assertion]), /Invalid browser test/, action)
  }
})

test('a comparison is an assertion whose capture and diff are kept whether it passes or fails', async () => {
  const baseline = process.platform === 'win32' ? 'C:/tests/cell.png' : '/tmp/cell.png'
  const compare = { action: 'compareScreenshot', selector: '#cell', baseline, baselineImage: 'AAAA' }
  const images = [{ step: 0, redacted: false, kind: 'capture' as const, imageBase64: 'Y2FwdHVyZQ==' }, { step: 0, redacted: false, kind: 'diff' as const, imageBase64: 'ZGlmZg==' }]
  const run = (passed: boolean) => runBrowserTest(plan([compare, { action: 'click', selector: '#next' }]), 1, { active: () => true, progress: () => {},
    execute: async step => step.action === 'compareScreenshot' ? { passed, reason: 'Pixels differ.', data: { comparison: { differentPixels: 5 } }, screenshots: images } : { passed: true, delivery: 'delivered' } },
  new AbortController().signal)
  const failed = await run(false)
  assert.equal(failed.status, 'failed'); assert.equal(failed.steps[0]?.outcome, 'assertion-failed'); assert.equal(failed.steps[0]?.reason, 'Pixels differ.')
  assert.equal(failed.steps[1]?.status, 'skipped')
  assert.deepEqual(failed.screenshots.map(image => [image.step, image.kind]), [[1, 'capture'], [1, 'diff']])
  const passed = await run(true)
  assert.equal(passed.status, 'passed'); assert.equal(passed.steps[0]?.outcome, 'assertion-passed'); assert.equal(passed.steps[0]?.delivery, 'not-attempted')
  assert.deepEqual(passed.screenshots.map(image => [image.step, image.kind]), [[1, 'capture'], [1, 'diff']])
})

test('measure and metrics results are gathered in the report, and count as assertions only with a limit', async () => {
  const steps = [{ action: 'click', selector: '#open' }, { action: 'measure', name: 'first image', from: { step: 1 }, to: { selector: '#v', condition: 'visible' } },
    { action: 'measure', name: 'limited', from: { step: 1 }, to: { selector: '#v', condition: 'visible' }, maxMs: 10 }]
  const report = await runBrowserTest(plan(steps), 1, { active: () => true, progress: () => {}, execute: async step => step.action === 'click' ? { passed: true, delivery: 'delivered' }
    : step.maxMs ? { passed: false, reason: 'limited took 40 ms; the limit is 10 ms.', data: { measurement: { name: 'limited', ms: 40, atLeastMs: 30 } } }
    : { passed: true, data: { measurement: { name: 'first image', ms: 40, atLeastMs: 30 } } } }, new AbortController().signal)
  assert.equal(report.status, 'failed')
  assert.deepEqual(report.steps.map(step => step.outcome), ['delivered', 'observed', 'assertion-failed'])
  assert.deepEqual(report.measurements, [{ step: 2, name: 'first image', ms: 40, atLeastMs: 30 }, { step: 3, name: 'limited', ms: 40, atLeastMs: 30 }])
  const metricsReport = await runBrowserTest(plan([{ action: 'metrics' }, { action: 'metrics', since: 1, maxHeapGrowthMb: 5 }]), 1, { active: () => true, progress: () => {},
    execute: async () => ({ passed: true, data: { metrics: { jsHeapUsedMb: 10, nodes: 100 } } }) }, new AbortController().signal)
  assert.deepEqual(metricsReport.steps.map(step => step.outcome), ['observed', 'assertion-passed'])
  assert.deepEqual(metricsReport.measurements?.map(item => [item.step, item.kind]), [[1, 'metrics'], [2, 'metrics']])
})
