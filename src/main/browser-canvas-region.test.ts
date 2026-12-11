import assert from 'node:assert/strict'
import test from 'node:test'
import { validateBrowserTestPlan } from './browser-test-plan.js'
import { canvasRegionMessage, PAGE_NOT_PAINTING, regionCanvasPoint, regionPathOutside, sameRegionBounds, type ResolvedRegion } from './browser-canvas-region.js'

const assertion = { action: 'assert', selector: '#angle', condition: 'attribute', attribute: 'data-angle', expected: '0' }
const plan = (steps: unknown[]) => validateBrowserTestPlan({ description: 'Canvas regions', expected: 'It rotates', steps })
const drag = { action: 'drag', selector: '#editor', canvasRegion: 'rotate-handle', path: [{ x: 4, y: 4 }, { x: -60, y: 30 }] }

test('canvasRegion names a region on a canvas target and takes no other point source', () => {
  for (const step of [
    { action: 'click', selector: '#editor', canvasRegion: 'rotate-handle' },
    { action: 'click', targetRef: `${'a'.repeat(32)}-t1`, canvasRegion: 'move_point', relativePoint: { x: 0.25, y: 0.75 } },
    { action: 'doubleClick', selector: '#editor', canvasRegion: 'a', modifiers: ['Shift'] },
    { action: 'hover', selector: '#editor', canvasRegion: 'guide', relativePoint: { x: 0.1, y: 0.9 } },
    { action: 'wheel', selector: '#editor', canvasRegion: 'guide', deltaY: 120, repeat: 2, relativePoint: { x: 0.5, y: 0.5 } },
    { action: 'inspect', selector: '#editor', canvasRegion: 'rotate-handle' },
    drag,
    { ...drag, regionBounds: { x: 10.5, y: 20, width: 8, height: 8 } },
    { ...drag, regionBounds: { x: 10.5, y: 20, width: 8, height: 8, tolerance: 2 } },
  ]) assert.ok(plan([step, assertion]), JSON.stringify(step))
  for (const step of [
    { action: 'click', selector: '#editor', canvasRegion: '' },
    { action: 'click', selector: '#editor', canvasRegion: 'has space' },
    { action: 'click', selector: '#editor', canvasRegion: 'x'.repeat(65) },
    { action: 'click', selector: '#editor', canvasRegion: 3 },
    { action: 'click', canvasRegion: 'a' },
    { action: 'click', selector: '#editor', canvasRegion: 'a', point: { x: 1, y: 1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', viewportPoint: { x: 0.1, y: 0.1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', inputSelector: '#overlay', relativePoint: { x: 0.1, y: 0.1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', text: 'Editor' },
    { action: 'click', selector: '#editor', canvasRegion: 'a', frame: 'child' },
    { action: 'click', selector: '#editor', canvasRegion: 'a', onlyIf: 'visible' },
    { action: 'inspect', selector: '#editor', canvasRegion: 'a', frame: 'child' },
    { action: 'inspect', selector: '#editor', canvasRegion: 'a', regionBounds: { x: 0, y: 0, width: 1, height: 1 } },
    { action: 'fill', selector: '#editor', canvasRegion: 'a', value: 'x' },
    { action: 'dragTo', selector: '#editor', canvasRegion: 'a', dropSelector: '#b' },
    { action: 'press', selector: '#editor', canvasRegion: 'a', key: 'Enter' },
    { action: 'click', selector: '#editor', regionBounds: { x: 0, y: 0, width: 1, height: 1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', regionBounds: { x: 0, y: 0, width: 0, height: 1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', regionBounds: { x: 0, y: 0, width: 1, height: 1, tolerance: 51 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', regionBounds: { x: 0, y: 0, width: 1, height: 1, extra: 1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', regionBounds: { x: Infinity, y: 0, width: 1, height: 1 } },
    { action: 'click', selector: '#editor', canvasRegion: 'a', tolerance: 1 },
    { ...drag, path: [{ x: -1, y: 4 }, { x: 10, y: 10 }] },
    { ...drag, path: [{ x: 4, y: 4 }, { x: -20000, y: 10 }] },
    { ...drag, path: [{ x: 4, y: 4 }, { x: Number.NaN, y: 10 }] },
  ]) assert.throws(() => plan([step, assertion]), /Invalid browser test/, JSON.stringify(step))
})

test('relativePoint on hover and wheel, and signed drag points, stay limited to canvas regions', () => {
  assert.throws(() => plan([{ action: 'hover', selector: '#a', relativePoint: { x: 0.5, y: 0.5 } }, assertion]), /Invalid browser test/)
  assert.throws(() => plan([{ action: 'wheel', selector: '#a', deltaY: 1, relativePoint: { x: 0.5, y: 0.5 } }, assertion]), /Invalid browser test/)
  assert.throws(() => plan([{ action: 'drag', selector: '#a', path: [{ x: 4, y: 4 }, { x: -10, y: 4 }] }, assertion]), /Invalid browser test/)
})

const region: ResolvedRegion = { name: 'rotate-handle', bounds: { x: 140, y: 60, width: 10, height: 20 }, content: { x: 100, y: 50, width: 200, height: 100 } }

test('region points are offsets from the canvas content box, fixed from the resolved region', () => {
  assert.deepEqual(regionCanvasPoint(region, {}), { x: 45, y: 20 })
  assert.deepEqual(regionCanvasPoint(region, { relativePoint: { x: 0, y: 0.5 } }), { x: 40, y: 20 })
  assert.deepEqual(regionCanvasPoint(region, { relativePoint: { x: 0.5, y: 0.5 } }, { x: 2, y: 3 }), { x: 42, y: 13 })
  assert.deepEqual(regionCanvasPoint(region, {}, { x: -30, y: 50 }), { x: 10, y: 60 })
})

test('a region drag starts inside the region and never leaves the canvas content box', () => {
  assert.equal(regionPathOutside(region, [{ x: 0, y: 0 }, { x: -40, y: -10 }, { x: 150, y: 80 }]), null)
  assert.equal(regionPathOutside(region, [{ x: 10, y: 0 }, { x: 0, y: 0 }]), 0)
  assert.equal(regionPathOutside(region, [{ x: 5, y: 5 }, { x: -41, y: 0 }]), 1)
  assert.equal(regionPathOutside(region, [{ x: 5, y: 5 }, { x: 0, y: 0 }, { x: 0, y: 90 }]), 2)
  assert.equal(regionPathOutside(region, [{ x: 5, y: 5 }, { x: 160, y: 0 }]), 1)
})

test('bounds compare within a tolerance on every edge', () => {
  assert.ok(sameRegionBounds(region.bounds, { x: 140.4, y: 59.6, width: 10.5, height: 19.5 }))
  assert.ok(!sameRegionBounds(region.bounds, { x: 140.6, y: 60, width: 10, height: 20 }))
  assert.ok(sameRegionBounds(region.bounds, { x: 142, y: 60, width: 10, height: 20 }, 2))
})

test('failure messages are harness text and name only the plan region', () => {
  assert.equal(canvasRegionMessage('page-not-painting', 'a'), PAGE_NOT_PAINTING)
  assert.match(canvasRegionMessage('stale-geometry', 'rotate-handle'), /"rotate-handle".*Inspect the canvas region again/)
  assert.match(canvasRegionMessage('clipped-region', 'a'), /canvas's rounded edge.*choose an inset region/)
  assert.match(canvasRegionMessage('invalid-regions', undefined, 'Region names must be unique.'), /invalid: Region names must be unique\. No region/)
  assert.match(canvasRegionMessage('missing-region', 'grip'), /no region named "grip"/)
  for (const code of ['no-regions', 'region-too-small', 'covered-region', 'region-path-outside', 'unsupported-canvas', 'unsupported-canvas-fit', 'canvas-replaced',
    'hidden-canvas', 'ambiguous-canvas', 'top-layer-unavailable']) assert.ok(canvasRegionMessage(code, 'a').length > 10, code)
})
