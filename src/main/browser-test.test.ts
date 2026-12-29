import assert from 'node:assert/strict'
import test from 'node:test'
import { canRunInBackground, reservedTestImages, validateBrowserTestPlan, type BrowserTestStep, type TestDelivery, type TestStop } from './browser-test-plan.js'
import { assertionStep, discoverAfterInspectionStatus, inspectionStatus, redactTestEvidence, runBrowserTest, type TestObservation } from './browser-test-runner.js'

const assertion = { action: 'assert', label: 'Result visible', selector: '#result', condition: 'visible' }
const plan = (steps: unknown[] = [assertion], extra = {}) => validateBrowserTestPlan({ description: 'Test the app', expected: 'The result is visible', steps, ...extra })

test('background eligibility covers the whole plan including reload and alternative conditions', () => {
  const click = { action: 'click', selector: '#submit' }
  assert.equal(canRunInBackground(plan([click, assertion])), true)
  for (const extra of [{ point: { x: 1, y: 2 } }, { modifiers: ['Shift'] }, { discoverAfter: true }, { dialog: { accept: true } }]) {
    assert.equal(canRunInBackground(plan([{ ...click, ...extra }, assertion])), false)
  }
  const canvas = { condition: 'canvasPainted', selector: 'canvas' }
  for (const step of [{ action: 'reload', all: [canvas] }, { action: 'waitFor', any: [canvas, { condition: 'visible', selector: '#ready' }] },
    { action: 'screenshot' }, { action: 'assert', ...canvas }]) {
    assert.equal(canRunInBackground(plan([click, step, assertion])), false)
  }
})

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

test('run report and evidence redact URL-encoded, form-encoded, and JSON-escaped supplied inputs', async () => {
  const secret = 'p@ss word!"x'
  const value = plan([{ action: 'fill', label: 'Fill secret', selector: '#secret', value: secret }, assertion])
  const encodedUrl = `https://example.test/api?raw=${encodeURIComponent(secret)}&${new URLSearchParams([['form', secret]]).toString()}`
  const jsonLog = JSON.stringify({ entered: secret })

  const evidence = redactTestEvidence(value, {
    network: [{ url: encodedUrl }],
    console: [{ message: jsonLog }],
  })
  const evidenceJson = JSON.stringify(evidence)
  assert.ok(!evidenceJson.includes('p%40ss'))
  assert.ok(!evidenceJson.includes('word!'))
  assert.equal(evidence.redacted, true)

  const report = await runBrowserTest(value, 12, {
    active: () => true,
    progress: () => {},
    execute: async step => ({
      passed: step.action !== 'assert',
      detail: `fetched ${encodedUrl}`,
      ...(step.action === 'assert' ? { reason: `console logged ${jsonLog}` } : {}),
    }),
  }, new AbortController().signal)
  const reportJson = JSON.stringify(report)
  assert.ok(!reportJson.includes('p%40ss'))
  assert.ok(!reportJson.includes('word!'))
  assert.ok(reportJson.includes('[redacted]'))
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
  for (const step of [{ action: 'hover', selector: '#a' }, { action: 'scroll', pixels: 1 }, { action: 'screenshot' },
    { action: 'waitFor', selector: '#a', condition: 'visible' }, { action: 'assert', selector: '#a', condition: 'visible' }]) {
    assert.ok(plan([step, assertion]), `${step.action} alone is valid`)
    assert.throws(() => plan([{ ...step, dialog: { accept: true } }, assertion]), /unsupported field/, step.action)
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

const popupAssert = { action: 'assert', any: [{ condition: 'popupOpened', expected: 'https://app.example/viewer*' }, { selector: '#warning', condition: 'visible' }] }
const launch = { action: 'click', selector: '#launch' }

test('any and popupOpened have closed shapes and popupOpened stands alone or in any', () => {
  const verified = plan([launch, popupAssert])
  assert.equal(verified.steps[1]?.any?.length, 2)
  assert.ok(plan([launch, { action: 'waitFor', condition: 'popupOpened', since: 1 }, assertion]))
  assert.ok(plan([launch, { action: 'assert', condition: 'popupOpened' }]))
  const invalid: unknown[] = [
    { ...popupAssert, all: [assertion] }, { ...popupAssert, selector: '#x' }, { action: 'assert', any: [] },
    { action: 'assert', any: Array.from({ length: 11 }, () => ({ selector: '#a', condition: 'visible' })) },
    { action: 'assert', any: [{ selector: '#a', condition: 'visualStable' }] },
    { action: 'assert', all: [{ condition: 'popupOpened' }] },
    { action: 'assert', condition: 'popupOpened', selector: '#a' },
    { action: 'assert', condition: 'popupOpened', since: 2 },
    { action: 'assert', condition: 'popupOpened', since: 0 },
    { action: 'assert', condition: 'popupOpened', expected: 'https://app.example/viewer?study=1' },
    { action: 'assert', condition: 'popupOpened', expected: 'https://app.example/viewer#top' },
    { action: 'assert', condition: 'popupOpened', expected: 'file:///etc/passwd' },
    { action: 'assert', selector: '#a', condition: 'visible', since: 1 },
  ]
  for (const step of invalid) assert.throws(() => plan([launch, step]), /Invalid browser test/, JSON.stringify(step))
  assert.throws(() => plan([launch, { action: 'reload', all: [{ condition: 'popupOpened' }] }, assertion]), /popupOpened is a waitFor or assert condition/)
  assert.throws(() => plan([launch, { action: 'measure', name: 'popup', from: { step: 1 }, to: { condition: 'popupOpened' } }, assertion]), /measure end/)
  assert.throws(() => plan([launch, { action: 'waitFor', any: [{ selector: '#a', condition: 'stable', stableMs: 1000 }], timeoutMs: 500 }, assertion]), /stable window/)
})

test('inspect reads one target and is an observation, never an assertion', async () => {
  const inspect = { action: 'inspect', selector: '#toolbar button', text: 'MPR', frame: 'frame-1' }
  assert.throws(() => plan([inspect]), /at least one assertion/)
  assert.throws(() => plan([{ action: 'inspect' }, assertion]), /exactly one selector or targetRef/)
  assert.throws(() => plan([{ ...inspect, point: { x: 1, y: 1 } }, assertion]), /unsupported field/)
  const report = await runBrowserTest(plan([inspect, assertion]), 1, { active: () => true, progress: () => {},
    execute: async step => step.action === 'inspect' ? { passed: true, data: { element: { count: 1 } } } : { passed: true } }, new AbortController().signal)
  assert.deepEqual([report.steps[0]!.outcome, report.steps[0]!.delivery], ['observed', 'not-attempted'])
})

test('a stopped run reports the recorded reason, a derived one, or unknown, never a guess', async () => {
  const stopAfterFirst = async (stopReason?: () => TestStop) => {
    let active = true
    return runBrowserTest(plan([{ action: 'waitFor', selector: '#a', condition: 'visible' }, assertion]), 3, { active: () => active, progress: () => {},
      ...(stopReason ? { stopReason } : {}), execute: async () => { active = false; return { passed: false } } }, new AbortController().signal)
  }
  const left = await stopAfterFirst(() => ({ reason: 'left-origin', origin: 'https://other.example' }))
  assert.equal(left.status, 'cancelled')
  assert.deepEqual(left.stop, { reason: 'left-origin', origin: 'https://other.example' })
  assert.match(left.steps[0]!.reason!, /navigated to https:\/\/other\.example/)
  const unknown = await stopAfterFirst()
  assert.deepEqual(unknown.stop, { reason: 'unknown' })
  assert.doesNotMatch(unknown.steps[0]!.reason!, /stopped in the browser/)
  const expired = await runBrowserTest(plan([assertion], { timeoutMs: 100 }), 3, { active: () => true, progress: () => {},
    execute: async () => ({ passed: false }) }, new AbortController().signal)
  assert.deepEqual([expired.status, expired.stop?.reason], ['failed', 'timed-out'])
})

test('an action acknowledged before a stop stays delivered; one stopped before its mark is cancelled', async () => {
  const run = (delivery: TestDelivery) => {
    const cancelled = new AbortController()
    return runBrowserTest(plan([launch, assertion]), 1, { active: () => true, progress: () => {}, stopReason: () => ({ reason: 'page-selected', pageId: 9 }),
      execute: async () => { cancelled.abort(); throw Object.assign(new Error('Stopped'), { delivery }) } }, cancelled.signal)
  }
  const delivered = await run('delivered')
  assert.equal(delivered.status, 'cancelled')
  assert.deepEqual([delivered.steps[0]!.status, delivered.steps[0]!.outcome, delivered.steps[0]!.delivery], ['passed', 'delivered', 'delivered'])
  assert.match(delivered.steps[0]!.reason!, /page 9 was selected/)
  assert.equal(delivered.steps[1]!.status, 'skipped')
  const partial = await run('partial')
  assert.deepEqual([partial.steps[0]!.status, partial.steps[0]!.outcome, partial.steps[0]!.delivery], ['failed', 'cancelled', 'partial'])
})

test('a selected popup is judged on its own record, and passes only as the plan\'s last step with an assertion', async () => {
  const popupStop: TestStop = { reason: 'popup-selected', pageId: 12, openerId: 1 }
  const handoff = async (steps: unknown[], branch: TestObservation | null, extra: { latched?: boolean } = {}) => {
    const cancelled = new AbortController(); const judged: number[] = []
    const report = await runBrowserTest(plan(steps), 1, { active: () => true, progress: () => {}, stopReason: () => popupStop,
      ...(extra.latched ? { console: { mark: () => 0, slice: () => ({ entries: [], total: 0, truncated: false, complete: true }),
        takeErrors: () => ({ errors: [{ level: 'error', message: 'boom', source: 'javascript', line: 1, timestamp: 0 } as never], more: 0 }) } } : {}),
      popupBranch: async (_step, stepNumber) => { judged.push(stepNumber); return branch },
      execute: async step => { if (step.action === 'click') { cancelled.abort(); return { passed: true, delivery: 'delivered' } } return { passed: true } } }, cancelled.signal)
    return { report, judged }
  }
  const matched: TestObservation = { passed: true, data: { matched: { index: 0, condition: 'popupOpened' }, popup: { pageId: 12, openerId: 1, origin: 'https://app.example' } } }
  const terminal = await handoff([launch, popupAssert], matched)
  assert.equal(terminal.report.status, 'passed')
  assert.deepEqual(terminal.judged, [2])
  assert.deepEqual(terminal.report.continuation, { pageId: 12, openerId: 1, matchedStep: 2 })
  assert.deepEqual(terminal.report.stop, popupStop)
  assert.deepEqual(terminal.report.steps.map(step => [step.status, step.outcome]), [['passed', 'delivered'], ['passed', 'assertion-passed']])
  const more = await handoff([launch, popupAssert, assertion], matched)
  assert.equal(more.report.status, 'cancelled')
  assert.equal(more.report.continuation?.matchedStep, 2)
  assert.match(more.report.steps[2]!.reason!, /continue the test in page 12/)
  const wrong = await handoff([launch, popupAssert], { passed: false, reason: 'A popup opened since step 1 started, but none of its committed addresses matches the expected one.' })
  assert.equal(wrong.report.status, 'failed')
  assert.equal(wrong.report.steps[1]!.outcome, 'assertion-failed')
  assert.equal(wrong.report.continuation, undefined)
  const notPopup = await handoff([launch, popupAssert], null)
  assert.equal(notPopup.report.status, 'cancelled')
  assert.equal(notPopup.report.steps[1]!.status, 'skipped')
  const plainNext = await handoff([launch, assertion], matched)
  assert.deepEqual(plainNext.judged, [])
  assert.equal(plainNext.report.status, 'cancelled')
  const consoleError = await handoff([launch, popupAssert], matched, { latched: true })
  assert.deepEqual(consoleError.judged, [])
  assert.equal(consoleError.report.status, 'failed')
  assert.match(consoleError.report.steps[0]!.reason!, /Console error/)
})

test('a popup selected while its own wait runs is judged instead of cancelling the wait', async () => {
  const cancelled = new AbortController(); let polls = 0
  const report = await runBrowserTest(plan([launch, { ...popupAssert, action: 'waitFor' }, assertion]), 1, { active: () => true, progress: () => {},
    stopReason: () => ({ reason: 'popup-selected', pageId: 12, openerId: 1 }),
    popupBranch: async () => ({ passed: true, data: { matched: { index: 0, condition: 'popupOpened' } } }),
    execute: async step => { if (step.action === 'waitFor' && ++polls === 2) cancelled.abort(); return step.action === 'click' ? { passed: true, delivery: 'delivered' } : { passed: false } } }, cancelled.signal)
  assert.deepEqual(report.steps.map(step => step.status), ['passed', 'passed', 'skipped'])
  assert.equal(report.steps[1]!.outcome, 'observed')
  assert.equal(report.status, 'cancelled')
  assert.equal(report.continuation?.matchedStep, 2)
})

test('a wait whose check outlives the step deadline fails the step, not the run', async () => {
  const report = await runBrowserTest(plan([{ action: 'waitFor', selector: '#a', condition: 'visible', timeoutMs: 150 }, assertion]), 1, { active: () => true, progress: () => {},
    execute: (step, signal) => step.action === 'waitFor' ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Test stopped.')))) : Promise.resolve({ passed: true }) },
  new AbortController().signal)
  assert.equal(report.status, 'failed')
  assert.equal(report.stop, undefined)
  assert.match(report.steps[0]!.reason!, /could not be checked before the step timeout/)
})

test('only transport errors after acknowledgment are inspection results', () => {
  assert.equal(inspectionStatus(new Error('Browser inspection timed out. Content may not be loaded.'), false), 'timed-out')
  assert.equal(inspectionStatus(new Error('Control or snapshot is stale or unavailable. Read the frame again.'), false), 'stale')
  assert.equal(inspectionStatus(new Error('Target was replaced during the action. Inspect the page again.'), false), 'stale')
  assert.equal(inspectionStatus(new Error('Control or snapshot is stale or unavailable. Read the frame again.'), true), 'page-navigated')
  for (const message of ['The step was expected to open a page dialog, but none opened within 1.5 seconds.', 'The drop event reached an element outside the drop target.',
    'Console error during this step: boom', 'Browser input acknowledgement timed out.',
    'Modifier release could not be confirmed; input delivery is uncertain.', 'Test stopped.']) assert.equal(inspectionStatus(new Error(message), true), null, message)
  assert.equal(inspectionStatus(Object.assign(new Error('Browser inspection timed out. Content may not be loaded.'), { contract: true }), false), null)
})

test('a popup handoff keeps the running step\'s deadline and the plan\'s, and never passes an unverified dialog', async () => {
  const popupStop: TestStop = { reason: 'popup-selected', pageId: 12, openerId: 1 }
  const deadlines: number[] = []
  const run = async (steps: unknown[], extra = {}, execute?: (step: BrowserTestStep, cancelled: AbortController) => Promise<TestObservation>) => {
    const cancelled = new AbortController(); const started = Date.now()
    const report = await runBrowserTest(plan(steps, extra), 1, { active: () => true, progress: () => {}, stopReason: () => popupStop,
      popupBranch: async (_step, _number, deadline) => { deadlines.push(deadline - started); while (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10)); return { passed: false, reason: 'No popup opened.' } },
      execute: execute ? step => execute(step, cancelled) : async step => {
        if (step.action === 'click') { cancelled.abort(); throw Object.assign(new Error('Stopped'), step.dialog ? { delivery: 'delivered', unverified: 'the page dialog the step expects was not verified' } : { delivery: 'delivered' }) }
        return { passed: true }
      } }, cancelled.signal)
    return report
  }
  // The plan deadline caps a new step's own timeout, and an expiry while waiting is a timeout.
  const capped = await run([launch, { ...popupAssert, timeoutMs: 5000 }], { timeoutMs: 300 })
  assert.ok(deadlines[0]! <= 2_000, String(deadlines[0])) // Its own timeout would give 5,000.
  assert.equal(capped.status, 'failed')
  assert.deepEqual(capped.stop, { reason: 'timed-out' })
  assert.match(capped.steps[1]!.reason!, /timed out/)
  // A wait already running keeps the deadline it started with.
  deadlines.length = 0; let polls = 0
  await run([launch, { ...popupAssert, action: 'waitFor', timeoutMs: 400 }, assertion], {}, async (step, cancelled) => {
    if (step.action === 'click') return { passed: true, delivery: 'delivered' }
    if (++polls === 1) await new Promise(resolve => setTimeout(resolve, 250))
    cancelled.abort(); return { passed: false }
  })
  assert.ok(deadlines[0]! <= 600, String(deadlines[0])) // A new 400 ms after the first 250 would give 650.
  // A click that expects a dialog, stopped before the dialog was seen, is delivered but not verified: no handoff, no pass.
  deadlines.length = 0
  const dialog = await run([{ ...launch, dialog: { accept: true } }, popupAssert])
  assert.deepEqual(deadlines, [])
  assert.equal(dialog.status, 'cancelled')
  assert.deepEqual([dialog.steps[0]!.status, dialog.steps[0]!.delivery], ['failed', 'delivered'])
  assert.match(dialog.steps[0]!.reason!, /dialog the step expects was not verified/)
  // A click whose dialog was seen before the popup stopped the run is verified: it stays passed and hands off.
  deadlines.length = 0
  const seen = await run([{ ...launch, dialog: { accept: true } }, popupAssert], {}, async (step, cancelled) => {
    if (step.action === 'click') { cancelled.abort(); return { passed: true, delivery: 'delivered', detail: 'confirm dialog was accepted.' } }
    return { passed: true }
  })
  assert.deepEqual([seen.steps[0]!.status, seen.steps[0]!.delivery], ['passed', 'delivered'])
  assert.equal(deadlines.length, 1, 'the popup step is judged on the popup')
})

test('an unexpected dialog during a popup wait fails that step instead of handing off', async () => {
  let dialog: string | null = null, branches = 0, polls = 0
  const cancelled = new AbortController()
  const report = await runBrowserTest(plan([launch, { ...popupAssert, action: 'waitFor' }, assertion]), 1, { active: () => true, progress: () => {},
    stopReason: () => ({ reason: 'popup-selected', pageId: 12, openerId: 1 }), unexpectedDialog: () => dialog,
    popupBranch: async () => { branches++; return { passed: true } },
    execute: async step => {
      if (step.action === 'click') return { passed: true, delivery: 'delivered' }
      if (++polls === 2) { dialog = 'The page opened a alert dialog (“Late”) that no step expected, so it was dismissed.'; cancelled.abort() }
      return { passed: false }
    } }, cancelled.signal)
  assert.equal(report.status, 'failed')
  assert.equal(branches, 0)
  assert.equal(report.continuation, undefined)
  assert.match(report.steps[1]!.reason!, /no step expected/)
})

test('a console error logged while the popup is validated fails the popup step', async () => {
  let errors = false
  const cancelled = new AbortController()
  const report = await runBrowserTest(plan([launch, popupAssert]), 1, { active: () => true, progress: () => {},
    stopReason: () => ({ reason: 'popup-selected', pageId: 12, openerId: 1 }),
    console: { mark: () => 0, slice: () => ({ entries: [], total: 0, truncated: false, complete: true }),
      takeErrors: () => errors ? { errors: [{ level: 'error', message: 'late boom', source: 'javascript', line: 1, timestamp: 0 } as never], more: 0 } : { errors: [], more: 0 } } as never,
    popupBranch: async () => { errors = true; return { passed: true, data: { popup: { pageId: 12, openerId: 1, origin: 'https://app.example' } } } },
    execute: async step => { if (step.action === 'click') { cancelled.abort(); return { passed: true, delivery: 'delivered' } } return { passed: true } } }, cancelled.signal)
  assert.equal(report.status, 'failed')
  assert.equal(report.continuation, undefined)
  assert.match(report.steps[1]!.reason!, /late boom/)
})

test('discoverAfter is validated only on the 11 mutating actions and must be boolean', () => {
  const mutating: unknown[] = [
    { action: 'navigate', url: 'https://app.example/next', discoverAfter: true },
    { action: 'click', selector: '#a', discoverAfter: true },
    { action: 'doubleClick', selector: '#a', discoverAfter: true },
    { action: 'hover', selector: '#a', discoverAfter: true },
    { action: 'drag', selector: '#a', path: [{ x: 1, y: 1 }, { x: 10, y: 10 }], discoverAfter: true },
    { action: 'dragTo', selector: '#a', dropSelector: '#b', discoverAfter: true },
    { action: 'fill', selector: '#a', value: 'hi', discoverAfter: true },
    { action: 'select', selector: '#a', value: 'v', discoverAfter: true },
    { action: 'press', selector: '#a', key: 'Enter', discoverAfter: true },
    { action: 'scroll', pixels: 100, discoverAfter: true },
    { action: 'wheel', selector: '#a', deltaY: 50, discoverAfter: false },
  ]
  for (const step of mutating) {
    assert.ok(validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [step, assertion] }))
  }
  assert.throws(() => validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [{ action: 'click', selector: '#a', discoverAfter: 'yes' }, assertion] }), /discoverAfter must be true or false/)
  for (const rejected of [
    { action: 'assert', selector: '#a', condition: 'visible', discoverAfter: true },
    { action: 'waitFor', selector: '#a', condition: 'visible', discoverAfter: true },
    { action: 'discover', discoverAfter: true },
    { action: 'inspect', selector: '#a', discoverAfter: true },
    { action: 'reload', discoverAfter: true },
    { action: 'screenshot', discoverAfter: true },
    { action: 'assertImage', checks: [{ kind: 'color', x: 1, y: 1, color: [0, 0, 0] }], discoverAfter: true },
    { action: 'metrics', discoverAfter: true },
    { action: 'capture', name: 'x', selector: '#a', attribute: 'data-v', discoverAfter: true },
  ]) {
    assert.throws(() => validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [rejected, assertion] }), /unsupported field/)
  }
})

test('assertImage plan validation, reserved images, assertion counting, and runner outcome', async () => {
  const colorCheck = { kind: 'color', label: 'dot', x: 10, y: 20, radius: 2, color: [255, 0, 128], tolerance: 5 }
  const lineCheck = { kind: 'line', label: 'hline', orientation: 'horizontal', color: [0, 255, 0], colorTolerance: 10, position: 50, positionTolerance: 1.5, span: [0.1, 0.9], minCoverage: 0.7, minThickness: 0.5, maxThickness: 4, searchRadius: 12 }
  const region = { x: 2, y: 3, width: 20, height: 18 }
  const angleCheck = { kind: 'lineAngle', region, angle: 179.5, angleTolerance: 2, color: [0, 255, 0] }
  const spacingCheck = { kind: 'lineSpacing', regions: [region, { ...region, y: 28 }], spacing: 24, spacingTolerance: 0.5, parallelTolerance: 2, color: [0, 255, 0] }
  // Full viewport, selector + text, targetRef, region all validate and satisfy the required-assertion rule.
  for (const step of [
    { action: 'assertImage', checks: [colorCheck, lineCheck, angleCheck, spacingCheck] },
    { action: 'assertImage', selector: '#viewer', text: 'Axial', checks: [colorCheck] },
    { action: 'assertImage', targetRef: '0123456789abcdef0123456789abcdef-t1', checks: [lineCheck] },
    { action: 'assertImage', region: { x: 10, y: 20, width: 100, height: 80 }, checks: [colorCheck] },
  ]) {
    const validated = validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [step] })
    assert.equal(reservedTestImages(validated.steps), 0)
    assert.equal(assertionStep(validated.steps[0]!), true)
  }
  // Cap at 8 assertImage steps per plan; 9th is rejected.
  const eight = Array.from({ length: 8 }, () => ({ action: 'assertImage', checks: [colorCheck] }))
  assert.ok(validateBrowserTestPlan({ description: 'd', expected: 'e', steps: eight }))
  assert.throws(() => validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [...eight, { action: 'assertImage', checks: [colorCheck] }] }), /at most eight assertImage/)
  // Invalid combinations and check fields are rejected.
  for (const bad of [
    { action: 'assertImage', frame: 'F1', checks: [colorCheck] },
    { action: 'assertImage', region: { x: 0, y: 0, width: 10, height: 10 }, selector: '#a', checks: [colorCheck] },
    { action: 'assertImage', text: 'bare', checks: [colorCheck] },
    { action: 'assertImage', checks: [] },
    { action: 'assertImage', checks: Array.from({ length: 21 }, () => colorCheck) },
    { action: 'assertImage', checks: [{ kind: 'box', x: 1, y: 1 }] },
    { action: 'assertImage', checks: [{ kind: 'color', x: 1, y: 1, color: [256, 0, 0] }] },
    { action: 'assertImage', checks: [{ kind: 'color', x: 1, y: 1, radius: 21, color: [0, 0, 0] }] },
    { action: 'assertImage', checks: [{ kind: 'line', orientation: 'diagonal', color: [0, 0, 0], position: 10 }] },
    { action: 'assertImage', checks: [{ kind: 'line', orientation: 'horizontal', color: [0, 0, 0], position: 10, span: [0.5, 0.5] }] },
    { action: 'assertImage', checks: [{ kind: 'line', orientation: 'horizontal', color: [0, 0, 0], position: 10, minCoverage: 0 }] },
    { action: 'assertImage', checks: [{ kind: 'line', orientation: 'horizontal', color: [0, 0, 0], position: 10, minThickness: 5, maxThickness: 2 }] },
    ...[
      { ...angleCheck, angleTolerance: undefined },
      { ...angleCheck, angle: 180 },
      { ...angleCheck, angle: Infinity },
      { ...angleCheck, region: { ...region, width: 0 } },
      { ...angleCheck, region: { ...region, repeat: 2 } },
      { ...angleCheck, maxThickness: 0 },
      { ...spacingCheck, regions: [region] },
      { ...spacingCheck, parallelTolerance: 46 },
      { ...spacingCheck, spacing: 0 },
      { ...spacingCheck, spacingTolerance: -1 },
      { ...spacingCheck, colorTolerance: 2.5 },
      { ...spacingCheck, minCoverage: 0 },
    ].map(check => ({ action: 'assertImage', checks: [check] })),
  ]) {
    assert.throws(() => validateBrowserTestPlan({ description: 'd', expected: 'e', steps: [bad] }), /Invalid browser test/)
  }

  // Runner classifies assertImage as assertion-passed / assertion-failed with delivery not-attempted.
  const passed = await runBrowserTest(plan([{ action: 'assertImage', checks: [colorCheck] }]), 1, {
    active: () => true, progress: () => {},
    execute: async () => ({ passed: true, delivery: 'not-attempted', data: { image: { checks: [] } } }),
  }, new AbortController().signal)
  assert.equal(passed.status, 'passed')
  assert.equal(passed.steps[0]!.outcome, 'assertion-passed')
  assert.equal(passed.steps[0]!.delivery, 'not-attempted')
  assert.deepEqual(passed.screenshots, [])

  const failed = await runBrowserTest(plan([{ action: 'assertImage', checks: [colorCheck] }]), 1, {
    active: () => true, progress: () => {},
    execute: async () => ({ passed: false, delivery: 'not-attempted', reason: 'point is masked' }),
  }, new AbortController().signal)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.steps[0]!.outcome, 'assertion-failed')
  assert.equal(failed.steps[0]!.delivery, 'not-attempted')
})

test('discoverAfterInspectionStatus always maps non-stop failures to a non-null status', () => {
  assert.equal(discoverAfterInspectionStatus(new Error('Browser inspection timed out. Content may not be loaded.'), false), 'timed-out')
  assert.equal(discoverAfterInspectionStatus(new Error('Test operation expired.'), false), 'timed-out')
  assert.equal(discoverAfterInspectionStatus(new Error('Target document changed during follow-up discovery. Read the frame again.'), false), 'stale')
  assert.equal(discoverAfterInspectionStatus(new Error('Execution context was destroyed.'), false), 'stale')
  assert.equal(discoverAfterInspectionStatus(new Error('Anything unexpected'), true), 'page-navigated')
  assert.equal(discoverAfterInspectionStatus(new Error('Some unexpected CDP transport error'), false), 'unavailable')
})
