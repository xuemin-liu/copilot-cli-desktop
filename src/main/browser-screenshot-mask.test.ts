import assert from 'node:assert/strict'
import test from 'node:test'
import { maskAndCrop, maskScreenshotBitmap, sameScreenshotLayout, screenshotCrop } from './browser-screenshot-mask.js'

test('screenshot pixel masks cover scaled and clipped CSS bounds even when the compositor returned unmasked pixels', () => {
  const size = { width: 8, height: 8 }
  const bitmap = Buffer.alloc(8 * 8 * 4, 255)
  maskScreenshotBitmap(bitmap, size, { viewport: { width: 4, height: 4 }, rectangles: [
    { x: 1.25, y: 1.25, width: 0.5, height: 0.5 }, { x: -2, y: 3, width: 3, height: 2 },
  ] })
  const pixel = (x: number, y: number): number[] => [...bitmap.subarray((y * 8 + x) * 4, (y * 8 + x + 1) * 4)]
  for (const [x, y] of [[1, 1], [4, 4], [0, 7], [2, 7]] as const) assert.deepEqual(pixel(x, y), [17, 17, 17, 255])
  assert.deepEqual(pixel(7, 0), [255, 255, 255, 255])
})

test('invalid screenshot dimensions and mask bounds fail closed', () => {
  const size = { width: 4, height: 4 }
  const bitmap = Buffer.alloc(64)
  for (const geometry of [
    { viewport: { width: 0, height: 4 }, rectangles: [] },
    { viewport: size, rectangles: [{ x: NaN, y: 0, width: 1, height: 1 }] },
    { viewport: size, rectangles: [{ x: 0, y: 0, width: -1, height: 1 }] },
  ]) assert.throws(() => maskScreenshotBitmap(bitmap, size, geometry), /no image was exported/)
  assert.throws(() => maskScreenshotBitmap(Buffer.alloc(63), size, { viewport: size, rectangles: [] }), /no image was exported/)
})

test('layout checks ignore CDP key ordering but reject scrolling, resizing, moved or newly protected elements', () => {
  const before = { viewport: { width: 4, height: 4 }, rectangles: [{ x: 1, y: 1, width: 2, height: 2 }], scrollX: 0, scrollY: 0, truncated: false }
  const reordered = { rectangles: [{ height: 2, width: 2, y: 1, x: 1 }], truncated: false, scrollY: 0, scrollX: 0, viewport: { height: 4, width: 4 } }
  assert.equal(sameScreenshotLayout(before, reordered), true)
  for (const changed of [{ ...before, scrollY: 10 }, { ...before, viewport: { width: 5, height: 4 } },
    { ...before, rectangles: [{ x: 2, y: 1, width: 2, height: 2 }] }, { ...before, rectangles: [...before.rectangles, ...before.rectangles] }]) {
    assert.equal(sameScreenshotLayout(before, changed), false)
  }
})

test('a CSS-pixel crop rounds outwards to physical pixels and is clipped to the image', () => {
  const size = { width: 1250, height: 875 }; const viewport = { width: 1000, height: 700 }
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100, y: 50, width: 200, height: 100 }), { x: 125, y: 62, width: 250, height: 126 })
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100, y: 50, width: 200, height: 100 }, 'interior'), { x: 126, y: 64, width: 248, height: 122 })
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100, y: 50, width: 200, height: 100 }, 'stable-interior'), { x: 126, y: 64, width: 247, height: 122 })
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100.4, y: 50.8, width: 200, height: 100 }, 'stable-interior'), { x: 127, y: 65, width: 247, height: 122 })
  assert.deepEqual(screenshotCrop(size, viewport, { x: 900, y: 650, width: 400, height: 400 }), { x: 1125, y: 812, width: 125, height: 63 }, 'clipped at the edge')
  assert.deepEqual(screenshotCrop(size, viewport, { x: -50, y: -50, width: 100, height: 100 }), { x: 0, y: 0, width: 63, height: 63 }, 'partly above and left of the viewport')
  for (const region of [{ x: 1000, y: 0, width: 10, height: 10 }, { x: 0, y: 700, width: 10, height: 10 }, { x: -20, y: 0, width: 10, height: 10 },
    { x: 0, y: 0, width: 0, height: 10 }, { x: Number.NaN, y: 0, width: 10, height: 10 }]) assert.equal(screenshotCrop(size, viewport, region), null, JSON.stringify(region))
  assert.equal(screenshotCrop(size, { width: 0, height: 700 }, { x: 0, y: 0, width: 10, height: 10 }), null)
})

test('snapped-outward crops snap near-integer boundaries before rounding outwards', () => {
  // DPR 1.1: (90 + 10) * 1.1 === 110.00000000000001, so a plain ceil gains row/column 110.
  const dpr11 = { width: 1100, height: 770 }; const viewport = { width: 1000, height: 700 }
  assert.equal((90 + 10) * (770 / 700), 110.00000000000001)
  assert.deepEqual(screenshotCrop(dpr11, viewport, { x: 0, y: 90, width: 50, height: 10 }, 'snapped-outward'), { x: 0, y: 99, width: 55, height: 11 })
  assert.deepEqual(screenshotCrop(dpr11, viewport, { x: 0, y: 90, width: 50, height: 10 }), { x: 0, y: 99, width: 56, height: 12 }, 'outward is unchanged')
  assert.deepEqual(screenshotCrop(dpr11, viewport, { x: 90, y: 0, width: 10, height: 50 }, 'snapped-outward'), { x: 99, y: 0, width: 11, height: 55 })
  assert.deepEqual(screenshotCrop(dpr11, viewport, { x: 90, y: 0, width: 10, height: 50 }), { x: 99, y: 0, width: 12, height: 56 })
  // DPR 1.15: 100 * (805 / 700) === 114.99999999999999, so a plain floor gains row/column 114.
  const dpr115 = { width: 1150, height: 805 }
  assert.equal(100 * (805 / 700), 114.99999999999999)
  assert.deepEqual(screenshotCrop(dpr115, viewport, { x: 0, y: 100, width: 20, height: 20 }, 'snapped-outward'), { x: 0, y: 115, width: 23, height: 23 })
  assert.deepEqual(screenshotCrop(dpr115, viewport, { x: 0, y: 100, width: 20, height: 20 }), { x: 0, y: 114, width: 23, height: 24 }, 'outward is unchanged')
  assert.deepEqual(screenshotCrop({ width: 1150, height: 1150 }, { width: 1000, height: 1000 }, { x: 100, y: 0, width: 20, height: 20 }, 'snapped-outward'),
    { x: 115, y: 0, width: 23, height: 23 })
  // Boundaries that are genuinely fractional still round outwards.
  const size = { width: 1250, height: 875 }
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100, y: 50, width: 200, height: 100 }, 'snapped-outward'), { x: 125, y: 62, width: 250, height: 126 })
  assert.deepEqual(screenshotCrop(size, viewport, { x: 100.3, y: 50.3, width: 200, height: 100 }, 'snapped-outward'), { x: 125, y: 62, width: 251, height: 126 })
})

test('masks are painted on the whole viewport before the crop, so they stay over their elements', () => {
  // A 20×10 white image of a 10×5 CSS viewport (scale 2), with one masked field at CSS (4,1) 2×2.
  const size = { width: 20, height: 10 }
  const geometry = { viewport: { width: 10, height: 5 }, rectangles: [{ x: 4, y: 1, width: 2, height: 2 }] }
  const cut = maskAndCrop(Buffer.alloc(20 * 10 * 4, 255), size, geometry, { x: 3, y: 0, width: 5, height: 5 })!
  assert.deepEqual([cut.size, cut.pixels], [{ width: 10, height: 10 }, { x: 6, y: 0, width: 10, height: 10 }])
  const at = (x: number, y: number): number[] => [...cut.bitmap.subarray((y * cut.size.width + x) * 4, (y * cut.size.width + x) * 4 + 4)]
  assert.deepEqual(at(3, 4), [17, 17, 17, 255], 'the field (image x 8–11) sits at crop x 2–5')
  assert.deepEqual(at(0, 0), [255, 255, 255, 255])
  assert.deepEqual(at(9, 9), [255, 255, 255, 255])
  assert.equal(cut.bitmap.length, 10 * 10 * 4)
  assert.equal(maskAndCrop(Buffer.alloc(20 * 10 * 4, 255), size, geometry, { x: 50, y: 0, width: 5, height: 5 }), null)
  const whole = maskAndCrop(Buffer.alloc(20 * 10 * 4, 255), size, geometry)!
  assert.deepEqual([whole.size, whole.pixels], [size, null])
})

test('a regional crop keeps its width across a fractional-scale pixel boundary', () => {
  const size = { width: 1250, height: 875 }, viewport = { width: 1000, height: 700 }
  const region = { x: 55.20000000000001, y: 50, width: 222.39999999999998, height: 100 }
  for (const shift of [-1 / 64, 0, 1 / 64]) {
    const x = region.x + shift
    const pixels = screenshotCrop(size, viewport, { ...region, x }, 'stable-interior')!
    assert.equal(pixels.width, 275)
    assert.ok(pixels.x > x * 1.25 && pixels.x + pixels.width < (x + region.width) * 1.25)
  }
})
