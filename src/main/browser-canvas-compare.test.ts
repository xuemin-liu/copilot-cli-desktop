import assert from 'node:assert/strict'
import test from 'node:test'
import { compareCanvasPresentation, type CanvasCapture } from './browser-canvas-compare.js'

function capture(width = 100, height = 80, value = (x: number): number => x < width / 2 ? 20 : 200): CanvasCapture {
  const bitmap = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4
    bitmap.fill(value(x), offset, offset + 3)
    bitmap[offset + 3] = 255
  }
  return { bitmap, size: { width, height }, css: { width, height } }
}

test('compares canvas presentation with a bounded optional normalization', () => {
  const baseline = capture()
  assert.equal(compareCanvasPresentation(capture(), baseline, {}).state, 'match')
  assert.deepEqual(compareCanvasPresentation(capture(104, 84), baseline, {}), { state: 'unavailable', code: 'size-changed' })
  assert.equal(compareCanvasPresentation(capture(104, 84), baseline, { normalizeSize: true }).state, 'match')
  assert.equal(compareCanvasPresentation(capture(104, 80), baseline, { normalizeSize: true }).state, 'unavailable')
  assert.equal(compareCanvasPresentation(capture(140, 112), baseline, { normalizeSize: true }).state, 'unavailable')
  assert.equal(compareCanvasPresentation(capture(100, 80, () => 0), baseline, {}).state, 'mismatch')
  assert.equal(compareCanvasPresentation(capture(100, 80, x => x < 50 ? 200 : 20), baseline, {}).state, 'mismatch')
  assert.deepEqual(compareCanvasPresentation(baseline, baseline, { ignore: [{ x: 0, y: 0, width: 21, height: 80 }] }),
    { state: 'unavailable', code: 'insufficient-coverage' })
})

test('a narrow crop cannot hide a resize of its full canvas', () => {
  const before = { ...capture(4, 80), contentCss: { width: 100, height: 80 } }
  const after = { ...before, css: { width: 4.4, height: 80 }, contentCss: { width: 110, height: 80 } }
  assert.deepEqual(compareCanvasPresentation(after, before, {}), { state: 'unavailable', code: 'size-changed' })
  assert.deepEqual(compareCanvasPresentation(after, before, { normalizeSize: true }), { state: 'unavailable', code: 'size-changed' })
})
