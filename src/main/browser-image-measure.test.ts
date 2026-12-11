import assert from 'node:assert/strict'
import test from 'node:test'
import { measureImageGeometry, MAX_IMAGE_MEASURE_VISITS, type ImageCheck } from './browser-image-measure.js'
import { cropAndMask, maskAndCrop, maskScreenshotBitmap, type Rectangle } from './browser-screenshot-mask.js'

function makeBitmap(width: number, height: number, redIndex: 0 | 2, bg: [number, number, number] = [0, 0, 0]): Buffer {
  const buf = Buffer.alloc(width * height * 4)
  const blueIndex = redIndex === 0 ? 2 : 0
  for (let i = 0; i < width * height; i++) {
    const off = i * 4
    buf[off + redIndex] = bg[0]
    buf[off + 1] = bg[1]
    buf[off + blueIndex] = bg[2]
    buf[off + 3] = 255
  }
  return buf
}

function setPixel(buf: Buffer, width: number, x: number, y: number, redIndex: 0 | 2, rgb: [number, number, number]): void {
  const blueIndex = redIndex === 0 ? 2 : 0
  const off = (y * width + x) * 4
  buf[off + redIndex] = rgb[0]
  buf[off + 1] = rgb[1]
  buf[off + blueIndex] = rgb[2]
  buf[off + 3] = 255
}

function fillRect(buf: Buffer, width: number, x: number, y: number, w: number, h: number, redIndex: 0 | 2, rgb: [number, number, number]): void {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) setPixel(buf, width, col, row, redIndex, rgb)
  }
}

test('guide angle and spacing use CSS pixel centers at fractional and unequal scales', () => {
  for (const redIndex of [0, 2] as const) {
    const cssArea = { x: 10.8, y: 8.2, width: 80, height: 70 }
    const scale = { x: 1.25, y: 1.5 }, cropOffset = { x: 13, y: 12 }
    const width = 101, height = 106
    const bitmap = makeBitmap(width, height, redIndex)
    const color = [12, 223, 54] as [number, number, number]
    const other = [211, 41, 23] as [number, number, number]
    for (let row = 0; row < height; row++) {
      const y = (cropOffset.y + row + 0.5) / scale.y - cssArea.y
      for (let col = 0; col < width; col++) {
        const x = (cropOffset.x + col + 0.5) / scale.x - cssArea.x
        if (Math.abs(y - 0.5 * x - 10) < 1 || Math.abs(y - 0.5 * x - 38) < 1) setPixel(bitmap, width, col, row, redIndex, color)
        if (Math.abs(x - 60) < 0.75 || Math.abs(y - 63) < 0.75) setPixel(bitmap, width, col, row, redIndex, other)
      }
    }
    const first = { x: 10, y: 12, width: 24, height: 18 }
    const second = { ...first, y: 40 }
    const angle = { kind: 'lineAngle', color, region: first, angle: Math.atan(0.5) * 180 / Math.PI, angleTolerance: 0.6 } as const
    const pair: ImageCheck = {
      kind: 'lineSpacing', color, regions: [first, second], spacing: 28 / Math.hypot(1, 0.5), spacingTolerance: 0.4, parallelTolerance: 0.6,
    }
    const result = measureImageGeometry({
      bitmap, size: { width, height }, redIndex, cssArea, cropOffset, scale, masks: [],
      checks: [
        angle, pair, { ...angle, angle: 45 }, { ...pair, spacing: 31 },
        { ...pair, regions: [first, first] },
        { ...angle, color: other, region: { x: 56, y: 30, width: 8, height: 19 }, angle: 90 },
        { ...angle, color: other, region: { x: 18, y: 60, width: 22, height: 6 }, angle: 179.8 },
        { ...angle, region: { ...first, x: 76 } },
      ],
    })
    assert.deepEqual(result.image.checks.map(check => check.passed), [true, true, false, false, false, true, true, false], JSON.stringify(result))
    const [angleResult, distance, , , duplicate, , wrapped, outOfBounds] = result.image.checks
    assert.equal(angleResult?.kind, 'lineAngle')
    assert.ok(Math.abs(angleResult.measuredAngle! - 26.565) < 0.6)
    assert.equal(distance?.kind, 'lineSpacing')
    assert.ok(Math.abs(distance.measuredSpacing! - 25.044) < 0.4)
    assert.match(duplicate?.reason ?? '', /distinct line bands/)
    assert.equal(wrapped?.kind, 'lineAngle')
    assert.equal(wrapped.angleDelta, 0.2)
    assert.match(outOfBounds?.reason ?? '', /out of bounds/)
    assert.equal(result.image.units.angle, 'degrees')
    assert.equal(result.image.units.spacing, 'css-px')
  }
})

test('guide fitting fails on masked endpoints, ambiguous lines, clipped bands and nonparallel pairs', () => {
  const width = 70, height = 60, redIndex = 2
  const bitmap = makeBitmap(width, height, redIndex)
  const color: [number, number, number] = [33, 222, 80]
  fillRect(bitmap, width, 0, 10, 44, 1, redIndex, color)
  fillRect(bitmap, width, 0, 13, 44, 1, redIndex, color)
  fillRect(bitmap, width, 0, 27, 44, 8, redIndex, color)
  fillRect(bitmap, width, 54, 4, 2, 29, redIndex, color)
  const line: ImageCheck = {
    kind: 'lineAngle', color, region: { x: 2, y: 8, width: 40, height: 4 }, angle: 0, angleTolerance: 1, minCoverage: 0.75,
  }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: [{ x: 2, y: 10, width: 8, height: 1 }, { x: 32, y: 10, width: 10, height: 1 }],
    checks: [
      line, { ...line, minCoverage: 0.5 }, { ...line, region: { ...line.region, height: 8 } },
      { ...line, region: { x: 2, y: 29, width: 40, height: 3 } },
      { ...line, region: { ...line.region, x: 10, width: 6 } },
      { kind: 'lineSpacing', color, regions: [{ ...line.region, x: 12, width: 18 }, { x: 51, y: 7, width: 8, height: 20 }],
        spacing: 25, spacingTolerance: 2, parallelTolerance: 2 },
    ],
  })
  const [masked, enough, ambiguous, clipped, short, nonparallel] = result.image.checks
  assert.match(masked?.reason ?? '', /coverage/)
  assert.equal(enough?.passed, true)
  assert.match(ambiguous?.reason ?? '', /ambiguous/)
  assert.match(clipped?.reason ?? '', /clipped/)
  assert.match(short?.reason ?? '', /support/)
  assert.match(nonparallel?.reason ?? '', /differ in angle/)
})

test('45 and 135 degree guides may leave a search rectangle through any edge', () => {
  const width = 200, height = 200, color: [number, number, number] = [22, 180, 82]
  const input = { size: { width, height }, redIndex: 0 as const, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [] }
  for (const [angle, slope] of [[45, 1], [135, -1]] as const) {
    const bitmap = makeBitmap(width, height, 0)
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        if (Math.abs(row - 100 - slope * (col - 100)) <= 1) setPixel(bitmap, width, col, row, 0, color)
      }
    }
    const regions = [
      { x: 60, y: 60, width: 80, height: 80 },
      { x: 85, y: 60, width: 30, height: 80 },
      { x: 60, y: 85, width: 80, height: 30 },
      { x: 84, y: 89, width: 31, height: 40 },
    ]
    const report = measureImageGeometry({ ...input, bitmap, checks: regions.map(region => ({
      kind: 'lineAngle', region, angle, angleTolerance: 1, color,
    })) })
    assert.equal(report.passed, true, JSON.stringify(report))
  }

  const bitmap = makeBitmap(width, height, 0)
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      if (Math.abs(row - col + 10) <= 1 || Math.abs(row - col - 14) <= 1) setPixel(bitmap, width, col, row, 0, color)
    }
  }
  const pair = measureImageGeometry({ ...input, bitmap, checks: [{
    kind: 'lineSpacing', color, spacing: 24 / Math.SQRT2, spacingTolerance: 15, parallelTolerance: 1,
    regions: [{ x: 65, y: 57, width: 20, height: 17 }, { x: 110, y: 123, width: 20, height: 23 }],
  }] })
  assert.equal(pair.passed, true, JSON.stringify(pair))
  const [disjoint] = pair.image.checks
  assert.equal(disjoint?.kind, 'lineSpacing')
  assert.ok(Math.abs(disjoint.measuredSpacing! - 24 / Math.SQRT2) < 0.5)
})

test('an exposed stroke center cannot verify thickness when adjacent pixels are masked', () => {
  const width = 64, height = 72, color: [number, number, number] = [20, 224, 63]
  const bitmap = makeBitmap(width, height, 0)
  const masks: Rectangle[] = []
  for (const offset of [8, 36]) {
    for (let x = 0; x < width; x += 2) {
      const y = offset + x / 2
      fillRect(bitmap, width, x, y, 2, 8, 0, color)
      masks.push({ x, y, width: 2, height: 3 }, { x, y: y + 5, width: 2, height: 3 })
    }
  }
  const region = { x: 8, y: 9, width: 28, height: 26 }
  const input = { bitmap, size: { width, height }, redIndex: 0 as const, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 } }
  const checks: ImageCheck[] = [
    { kind: 'lineAngle', color, region, angle: 26.565, angleTolerance: 1 },
    { kind: 'lineSpacing', color, regions: [region, { ...region, y: 37 }], spacing: 28 / Math.hypot(1, 0.5), spacingTolerance: 0.5, parallelTolerance: 1 },
  ]
  const unmasked = measureImageGeometry({ ...input, checks, masks: [] })
  const masked = measureImageGeometry({ ...input, checks, masks })
  for (const check of unmasked.image.checks) assert.match(check.reason ?? '', /thickness/)
  for (const check of masked.image.checks) assert.match(check.reason ?? '', /coverage/)
})

test('spacing fits use the fully visible portion of a partially masked guide', () => {
  const width = 48, height = 32, color: [number, number, number] = [22, 180, 82]
  const bitmap = makeBitmap(width, height, 0)
  fillRect(bitmap, width, 0, 10, width, 3, 0, color)
  fillRect(bitmap, width, 0, 22, width, 3, 0, color)
  const region = { x: 2, y: 7, width: 40, height: 9 }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [{ x: 28, y: 10, width: 14, height: 1 }],
    checks: [{ kind: 'lineSpacing', color, regions: [region, { ...region, y: 19 }],
      spacing: 12, spacingTolerance: 0.01, parallelTolerance: 0.01 }],
  })
  assert.equal(result.passed, true, JSON.stringify(result))
  const [pair] = result.image.checks
  assert.equal(pair?.kind, 'lineSpacing')
  assert.equal(pair.measuredSpacing, 12)
  assert.equal(pair.guides?.[0]?.coverage, 0.65)
})

test('distant samples of the same shallow diagonal are ambiguous for spacing', () => {
  const width = 800, height = 160, color: [number, number, number] = [22, 180, 82]
  const bitmap = makeBitmap(width, height, 0)
  for (let x = 0; x < width; x++) {
    const lineY = 0.1 * (x + 0.5) + 50
    for (let y = Math.floor(lineY) - 1; y <= Math.ceil(lineY); y++) {
      if (Math.abs(y + 0.5 - lineY) <= 0.8) setPixel(bitmap, width, x, y, 0, color)
    }
  }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [{
      kind: 'lineSpacing', color, spacing: 6, spacingTolerance: 0.05, parallelTolerance: 1,
      regions: [{ x: 20, y: 49, width: 12, height: 12 }, { x: 720, y: 119, width: 12, height: 12 }],
    }],
  })
  assert.equal(result.passed, false)
  assert.match(result.reason ?? '', /disjoint support is consistent with a single line band/)
})

test('distant guide spacing must meet its tolerance after extrapolation uncertainty', () => {
  const width = 800, height = 260, color: [number, number, number] = [22, 180, 82]
  const bitmap = makeBitmap(width, height, 0)
  for (let x = 0; x < width; x++) {
    for (const intercept of [40, 140]) {
      const lineY = 0.1 * (x + 0.5) + intercept
      for (let y = Math.floor(lineY) - 1; y <= Math.ceil(lineY); y++) {
        if (Math.abs(y + 0.5 - lineY) <= 0.8) setPixel(bitmap, width, x, y, 0, color)
      }
    }
  }
  const first = { x: 20, y: 36, width: 40, height: 14 }
  const distant = { ...first, x: 400, y: 174 }
  const check: ImageCheck = { kind: 'lineSpacing', color, regions: [first, distant], spacing: 98.9, spacingTolerance: 0.5, parallelTolerance: 1 }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [check, { ...check, spacingTolerance: 30 },
      { ...check, regions: [first, { ...first, y: 136 }], spacing: 100 / Math.hypot(1, 0.1) }],
  })
  const [tight, loose, aligned] = result.image.checks
  assert.equal(tight?.kind, 'lineSpacing')
  assert.equal(tight.passed, false)
  assert.match(tight.reason ?? '', /spacing extrapolation range/)
  assert.ok(tight.spacingRange![0] < check.spacing - check.spacingTolerance)
  assert.ok(tight.spacingRange![1] > check.spacing + check.spacingTolerance)
  assert.equal(loose?.passed, true)
  assert.equal(aligned?.passed, true)
})

test('short, distant guide samples cannot establish precise spacing', () => {
  const width = 400, height = 220, color: [number, number, number] = [22, 180, 82]
  const bitmap = makeBitmap(width, height, 0)
  for (let x = 0; x < width; x++) {
    for (const intercept of [50, 145]) {
      const lineY = 0.1 * (x + 0.5) + intercept
      for (let y = Math.floor(lineY) - 1; y <= Math.ceil(lineY); y++) {
        if (Math.abs(y + 0.5 - lineY) <= 0.8) setPixel(bitmap, width, x, y, 0, color)
      }
    }
  }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [{
      kind: 'lineSpacing', color, spacing: 91.8893, spacingTolerance: 0.05, parallelTolerance: 1,
      regions: [{ x: 20, y: 49, width: 12, height: 12 }, { x: 320, y: 174, width: 12, height: 12 }],
    }],
  })
  const [check] = result.image.checks
  assert.equal(check?.kind, 'lineSpacing')
  assert.equal(check.passed, false)
  assert.match(check.reason ?? '', /spacing extrapolation range/)
  assert.ok(Math.abs(check.measuredSpacing! - 91.8893) < 0.05)
  assert.ok(check.spacingRange![1] >= 95 / Math.hypot(1, 0.1))
})

test('spacing uses the shared span when one guide is measured much farther along the line', () => {
  const width = 850, height = 250, color: [number, number, number] = [22, 180, 82]
  const bitmap = makeBitmap(width, height, 0)
  for (let x = 0; x < width; x++) {
    for (const intercept of [50, 145]) {
      const lineY = 0.1 * (x + 0.5) + intercept
      for (let y = Math.floor(lineY) - 1; y <= Math.ceil(lineY); y++) {
        if (Math.abs(y + 0.5 - lineY) <= 0.8) setPixel(bitmap, width, x, y, 0, color)
      }
    }
  }
  const check: ImageCheck = {
    kind: 'lineSpacing', color, spacing: 92.83, spacingTolerance: 0.1, parallelTolerance: 1,
    regions: [{ x: 20, y: 49, width: 12, height: 12 }, { x: 18, y: 140, width: 800, height: 95 }],
  }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [check, { ...check, spacing: 95 / Math.hypot(1, 0.1), spacingTolerance: 0.5 }],
  })
  const [wrong, correct] = result.image.checks
  assert.equal(wrong?.kind, 'lineSpacing')
  assert.equal(wrong.passed, false)
  assert.equal(wrong.spacingRange, undefined)
  assert.equal(correct?.passed, true, JSON.stringify(result))
})

test('guide search excludes color in outward-rounded crop padding', () => {
  const size = { width: 25, height: 13 }, color: [number, number, number] = [31, 210, 52]
  const bitmap = makeBitmap(size.width, size.height, 0)
  // The CSS search ends at full y=20.2. The last outward-rounded row centers at y=20.4.
  fillRect(bitmap, size.width, 0, 12, size.width, 1, 0, color)
  const result = measureImageGeometry({
    bitmap, size, redIndex: 0, cssArea: { x: 0, y: 10.8, width: 20, height: 9.4 },
    cropOffset: { x: 0, y: 13 }, scale: { x: 1.25, y: 1.25 }, masks: [],
    checks: [{ kind: 'lineAngle', color, region: { x: 0, y: 0, width: 20, height: 9.4 }, angle: 0, angleTolerance: 1 }],
  })
  assert.match(result.reason ?? '', /insufficient matching pixels/)
})

test('fractional guide search can end flush with the asserted area', () => {
  const size = { width: 21, height: 20 }, color: [number, number, number] = [31, 210, 52]
  const bitmap = makeBitmap(size.width, size.height, 0)
  fillRect(bitmap, size.width, 0, 10, size.width, 1, 0, color)
  const check: ImageCheck = {
    kind: 'lineAngle', color, region: { x: 0.3, y: 5, width: 20.1, height: 10 }, angle: 0, angleTolerance: 0,
  }
  const result = measureImageGeometry({
    bitmap, size, redIndex: 0, cssArea: { x: 0, y: 0, width: 20.4, height: 20 },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [check, { ...check, region: { ...check.region, width: 20.100001 } }],
  })
  assert.equal(result.image.checks[0]?.passed, true, JSON.stringify(result))
  assert.match(result.image.checks[1]?.reason ?? '', /out of bounds/)
})

test('floating-point projection preserves an exact spacing check for vertical guides', () => {
  const width = 200, height = 200, color: [number, number, number] = [31, 210, 52]
  const bitmap = makeBitmap(width, height, 0)
  for (const x of [10, 30]) fillRect(bitmap, width, x, 20, 1, 100, 0, color)
  const check: ImageCheck = {
    kind: 'lineSpacing', color, regions: [{ x: 6, y: 20, width: 10, height: 100 }, { x: 26, y: 80, width: 10, height: 20 }],
    spacing: 20, spacingTolerance: 0, parallelTolerance: 0,
  }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [check, { ...check, spacing: 20.00000001 }],
  })
  assert.equal(result.image.checks[0]?.passed, true, JSON.stringify(result))
  assert.equal(result.image.checks[1]?.passed, false)
})

test('fractional searches preserve the exact minimum guide support length', () => {
  const width = 30, height = 30, color: [number, number, number] = [31, 210, 52]
  const bitmap = makeBitmap(width, height, 0)
  for (const y of [10, 20]) fillRect(bitmap, width, 0, y, width, 1, 0, color)
  const region = { x: 0.2, y: 5, width: 8, height: 10 }
  const check: ImageCheck = { kind: 'lineAngle', color, region, angle: 0, angleTolerance: 0, minCoverage: 1 }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: { x: 0, y: 0, width, height },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [check, { ...check, region: { ...region, width: 7.999999 } },
      { kind: 'lineSpacing', color, regions: [region, { ...region, y: 15 }], spacing: 10, spacingTolerance: 0, parallelTolerance: 0, minCoverage: 1 }],
  })
  assert.equal(result.image.checks[0]?.passed, true, JSON.stringify(result))
  assert.match(result.image.checks[1]?.reason ?? '', /insufficient straight-line support/)
  assert.equal(result.image.checks[2]?.passed, true, JSON.stringify(result))
})

test('both guides and their second measurement passes share the image visit budget', () => {
  const width = 1500, height = 1000, color: [number, number, number] = [25, 219, 63]
  const bitmap = makeBitmap(width, height, 0)
  fillRect(bitmap, width, 0, 500, width, 1, 0, color)
  const region = { x: 0, y: 0, width, height }
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0, cssArea: region, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, masks: [],
    checks: [
      { kind: 'lineSpacing', color, regions: [region, region], spacing: 10, spacingTolerance: 1, parallelTolerance: 1 },
      { kind: 'lineAngle', color, region, angle: 0, angleTolerance: 1 },
      { kind: 'color', color, x: 5, y: 500 },
    ],
  })
  const [pair, angle, after] = result.image.checks
  assert.match(pair?.reason ?? '', /distinct line bands/)
  assert.match(angle?.reason ?? '', /pixel budget exceeded/)
  assert.match(after?.reason ?? '', /pixel budget exceeded/)
})

test('color checks work identically for RGBA and BGRA bitmaps, including radius rounding and masked neighbours', () => {
  for (const redIndex of [0, 2] as const) {
    const width = 20, height = 20
    const bitmap = makeBitmap(width, height, redIndex, [10, 20, 30])
    setPixel(bitmap, width, 5, 6, redIndex, [200, 100, 50])
    // Neighbourhood around (10, 10) with radius 1: 9 pixels total; 3 masked, 6 unmasked.
    // Put [100, 50, 20] on 3 pixels and [101, 51, 21] on 3 pixels -> mean [100.5, 50.5, 20.5] -> rounds to [101, 51, 21].
    fillRect(bitmap, width, 9, 9, 3, 1, redIndex, [100, 50, 20])
    fillRect(bitmap, width, 9, 10, 3, 1, redIndex, [101, 51, 21])
    // Masked row y = 11 contains bright green that must be excluded from mean.
    fillRect(bitmap, width, 9, 11, 3, 1, redIndex, [0, 255, 0])
    const masks: Rectangle[] = [{ x: 9, y: 11, width: 3, height: 1 }]

    const result = measureImageGeometry({
      bitmap, size: { width, height }, redIndex,
      cssArea: { x: 0, y: 0, width, height },
      cropOffset: { x: 0, y: 0 },
      scale: { x: 1, y: 1 },
      masks,
      checks: [
        { kind: 'color', label: 'exact', x: 5, y: 6, color: [200, 100, 50] },
        { kind: 'color', label: 'mean', x: 10, y: 10, radius: 1, color: [101, 51, 21], tolerance: 0 },
        { kind: 'color', label: 'masked-centre', x: 10, y: 11, radius: 1, color: [0, 255, 0], tolerance: 255 },
        { kind: 'color', label: 'oob', x: 20, y: 5, color: [10, 20, 30] },
      ],
    })

    assert.equal(result.passed, false)
    const [exact, mean, maskedCentre, oob] = result.image.checks
    assert.equal(exact?.kind, 'color')
    assert.equal(exact?.passed, true)
    if (exact?.kind === 'color') {
      assert.deepEqual(exact.measured, [200, 100, 50])
      assert.equal(exact.maxDelta, 0)
      assert.equal(exact.samples, 1)
      assert.equal(exact.maskedSamples, 0)
    }
    assert.equal(mean?.passed, true)
    if (mean?.kind === 'color') {
      assert.deepEqual(mean.measured, [101, 51, 21])
      assert.equal(mean.maxDelta, 0)
      assert.equal(mean.samples, 6)
      assert.equal(mean.maskedSamples, 3)
    }
    assert.equal(maskedCentre?.passed, false)
    if (maskedCentre?.kind === 'color') {
      assert.equal(maskedCentre.reason, 'point is masked')
      assert.equal(maskedCentre.measured, undefined)
      assert.equal(maskedCentre.maxDelta, undefined)
    }
    assert.equal(oob?.passed, false)
    assert.equal(oob?.reason, 'point is out of bounds')
  }
})

test('fractional cssArea origin at 1.25 scale agrees between color and line checks', () => {
  // Full viewport: 200x200 CSS px at 1.25 scale -> 250x250 physical px.
  // cssArea starts at (10.4, 20.4), width 80, height 60.
  // Outward cropOffset: floor(10.4 * 1.25) = 13, floor(20.4 * 1.25) = 25.
  // Outward end: ceil(90.4 * 1.25) = 113, ceil(80.4 * 1.25) = 101 -> crop size 100 x 76.
  const scale = { x: 1.25, y: 1.25 }
  const cssArea = { x: 10.4, y: 20.4, width: 80, height: 60 }
  const cropOffset = { x: 13, y: 25 }
  const width = 100, height = 76
  const bitmap = makeBitmap(width, height, 2, [20, 20, 20])

  // Paint a 1-device-pixel horizontal green line at crop py = 50 -> full py = 75 -> centre 75.5 / 1.25 = 60.4 -> relative y = 40.0 CSS px!
  fillRect(bitmap, width, 0, 50, width, 1, 2, [0, 240, 0])
  // Paint a 1-device-pixel horizontal magenta line at crop py = 0 (full py = 25) on y=10.4 crop below to test ULP rounding with tolerance 0.
  // Paint a 1-device-pixel vertical red line at crop px = 37 -> full px = 50 -> centre 50.5 / 1.25 = 40.4 -> relative x = 30.0 CSS px!
  fillRect(bitmap, width, 37, 0, 1, height, 2, [240, 0, 0])
  // Intersection at (37, 50) painted blue.
  setPixel(bitmap, width, 37, 50, 2, [0, 0, 250])

  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 2, cssArea, cropOffset, scale, masks: [],
    checks: [
      { kind: 'line', orientation: 'horizontal', color: [0, 240, 0], position: 40, positionTolerance: 0.01, minCoverage: 0.95, minThickness: 0.75, maxThickness: 0.85 },
      { kind: 'line', orientation: 'vertical', color: [240, 0, 0], position: 30, positionTolerance: 0.01, minCoverage: 0.95, minThickness: 0.75, maxThickness: 0.85 },
      { kind: 'color', x: 30, y: 40, color: [0, 0, 250] },
      { kind: 'color', x: 10, y: 40, color: [0, 240, 0] },
      { kind: 'color', x: 30, y: 10, color: [240, 0, 0] },
    ],
  })

  assert.equal(result.passed, true, JSON.stringify(result))
  const [hLine, vLine] = result.image.checks
  if (hLine?.kind === 'line') {
    assert.equal(hLine.measuredPosition, 40)
    assert.equal(hLine.thickness, 0.8)
  }
  if (vLine?.kind === 'line') {
    assert.equal(vLine.measuredPosition, 30)
    assert.equal(vLine.thickness, 0.8)
  }

  // Exact-match fractional crop (y=10.4, scale=1.25, cropOffset.y=13, row 0 -> 13.5/1.25 - 10.4 = 0.40000000000000036)
  // must pass positionTolerance: 0 despite IEEE-754 rounding.
  const exactBitmap = makeBitmap(40, 20, 0, [0, 0, 0])
  fillRect(exactBitmap, 40, 0, 0, 40, 1, 0, [255, 0, 255])
  const exactFrac = measureImageGeometry({
    bitmap: exactBitmap, size: { width: 40, height: 20 }, redIndex: 0,
    cssArea: { x: 0, y: 10.4, width: 32, height: 16 },
    cropOffset: { x: 0, y: 13 },
    scale: { x: 1.25, y: 1.25 },
    masks: [{ x: Number.NaN, y: 0, width: 10, height: 10 }],
    checks: [{ kind: 'line', orientation: 'horizontal', color: [255, 0, 255], position: 0.4, positionTolerance: 0, minThickness: 0.8, maxThickness: 0.8 }],
  })
  assert.equal(exactFrac.passed, true, JSON.stringify(exactFrac))

  // Integer-boundary snapping for color checks: at 1.25x with cssArea.x = 0.1, width = 3.1 (columns 0..3):
  // - interior boundary x = 0.7 has (0.1 + 0.7) * 1.25 = 0.9999999999999999 -> snaps to column 1 (red)
  // - x = 0.69 stays in column 0 (black)
  // - outer crop edge x = 3.0999999999999996 scales to 3.9999999999999996 -> stays in column 3 (green) instead of failing out of bounds.
  const fullBoundary = makeBitmap(10, 10, 0, [0, 0, 0])
  fillRect(fullBoundary, 10, 1, 0, 1, 10, 0, [255, 0, 0])
  fillRect(fullBoundary, 10, 3, 0, 1, 10, 0, [0, 255, 0])
  const fracRegion = { x: 0.1, y: 0, width: 3.1, height: 8 }
  const croppedBoundary = cropAndMask(fullBoundary, { width: 10, height: 10 }, { viewport: { width: 8, height: 8 }, rectangles: [] }, fracRegion, 'snapped-outward')
  assert.ok(croppedBoundary)
  assert.equal(croppedBoundary.size.width, 4)
  const boundaryCheck = measureImageGeometry({
    bitmap: croppedBoundary.bitmap, size: croppedBoundary.size, redIndex: 0,
    cssArea: fracRegion,
    cropOffset: { x: croppedBoundary.pixels.x, y: croppedBoundary.pixels.y },
    scale: { x: 1.25, y: 1.25 }, imageSize: { width: 10, height: 10 },
    masks: croppedBoundary.masks,
    checks: [
      { kind: 'color', label: 'on-boundary', x: 0.7, y: 1, color: [255, 0, 0] },
      { kind: 'color', label: 'before-boundary', x: 0.69, y: 1, color: [0, 0, 0] },
      { kind: 'color', label: 'outer-edge', x: 3.0999999999999996, y: 1, color: [0, 255, 0] },
    ],
  })
  assert.equal(boundaryCheck.passed, true, JSON.stringify(boundaryCheck))

  // Coordinate rounding to the exclusive outer edge BEFORE snapping (10 + 1.9999999999999998 === 12 -> 15 === cropRight):
  // the in-bounds local coordinate must sample the last device pixel, while x: 2 must still fail out of bounds.
  const preSnapFull = makeBitmap(20, 20, 0, [0, 0, 0])
  fillRect(preSnapFull, 20, 14, 0, 1, 20, 0, [0, 180, 255])
  const preSnapRegion = { x: 10, y: 0, width: 2, height: 8 }
  const preSnapCropped = cropAndMask(preSnapFull, { width: 20, height: 20 }, { viewport: { width: 16, height: 16 }, rectangles: [] }, preSnapRegion, 'snapped-outward')
  assert.ok(preSnapCropped)
  assert.deepEqual(preSnapCropped.pixels, { x: 12, y: 0, width: 3, height: 10 })
  const preSnapResult = measureImageGeometry({
    bitmap: preSnapCropped.bitmap, size: preSnapCropped.size, redIndex: 0,
    cssArea: preSnapRegion,
    cropOffset: { x: preSnapCropped.pixels.x, y: preSnapCropped.pixels.y },
    scale: { x: 1.25, y: 1.25 }, imageSize: { width: 20, height: 20 },
    masks: preSnapCropped.masks,
    checks: [
      { kind: 'color', label: 'last-in-bounds', x: 1.9999999999999998, y: 1, color: [0, 180, 255] },
      { kind: 'color', label: 'exact-oob', x: 2, y: 1, color: [0, 180, 255] },
    ],
  })
  assert.equal(preSnapResult.passed, false)
  assert.equal(preSnapResult.image.checks[0]?.passed, true, JSON.stringify(preSnapResult))
  assert.equal(preSnapResult.image.checks[1]?.passed, false)
  assert.equal(preSnapResult.image.checks[1]?.reason, 'point is out of bounds')

  // Line search starting inside the CSS crop whose addition/snapping lands on the exclusive outer device edge
  // (e.g. origin 10, length 2 at 1.25x, position 1.9999999999999998, searchRadius 0) must still scan the last scanline on both axes.
  const lineEdgeFull = makeBitmap(20, 20, 0, [0, 0, 0])
  fillRect(lineEdgeFull, 20, 0, 14, 20, 1, 0, [255, 0, 0])
  fillRect(lineEdgeFull, 20, 14, 0, 1, 20, 0, [0, 255, 0])
  setPixel(lineEdgeFull, 20, 14, 14, 0, [255, 0, 0])
  const lineHRegion = { x: 0, y: 10, width: 8, height: 2 }
  const lineHCrop = cropAndMask(lineEdgeFull, { width: 20, height: 20 }, { viewport: { width: 16, height: 16 }, rectangles: [] }, lineHRegion, 'snapped-outward')
  assert.ok(lineHCrop)
  const lineHEdge = measureImageGeometry({
    bitmap: lineHCrop.bitmap, size: lineHCrop.size, redIndex: 0,
    cssArea: lineHRegion, cropOffset: { x: lineHCrop.pixels.x, y: lineHCrop.pixels.y },
    scale: { x: 1.25, y: 1.25 }, imageSize: { width: 20, height: 20 }, masks: lineHCrop.masks,
    checks: [{ kind: 'line', orientation: 'horizontal', color: [255, 0, 0], position: 1.9999999999999998, searchRadius: 0, positionTolerance: 0.5, minCoverage: 0.9 }],
  })
  assert.equal(lineHEdge.passed, true, JSON.stringify(lineHEdge))

  const lineVRegion = { x: 10, y: 0, width: 2, height: 8 }
  const lineVCrop = cropAndMask(lineEdgeFull, { width: 20, height: 20 }, { viewport: { width: 16, height: 16 }, rectangles: [] }, lineVRegion, 'snapped-outward')
  assert.ok(lineVCrop)
  const lineVEdge = measureImageGeometry({
    bitmap: lineVCrop.bitmap, size: lineVCrop.size, redIndex: 0,
    cssArea: lineVRegion, cropOffset: { x: lineVCrop.pixels.x, y: lineVCrop.pixels.y },
    scale: { x: 1.25, y: 1.25 }, imageSize: { width: 20, height: 20 }, masks: lineVCrop.masks,
    checks: [{ kind: 'line', orientation: 'vertical', color: [0, 255, 0], position: 1.9999999999999998, searchRadius: 0, positionTolerance: 0.5, minCoverage: 0.9 }],
  })
  assert.equal(lineVEdge.passed, true, JSON.stringify(lineVEdge))
})

test('line checks keep masked pixels in denominator and expand thick stripes past narrow searchRadius', () => {
  const width = 100, height = 80
  const bitmap = makeBitmap(width, height, 0, [0, 0, 0])
  // Thick 10-px horizontal yellow stripe from y = 30..39 (centre 35.0, thickness 10).
  fillRect(bitmap, width, 0, 30, width, 10, 0, [255, 255, 0])
  // Mask 60% of the stripe's width (x = 0..59) for a mask-in-denominator check.
  const heavyMask: Rectangle[] = [{ x: 0, y: 28, width: 60, height: 14 }]

  // With heavy mask, only 40% of span matches -> minCoverage 0.5 fails even though unmasked pixels are 100% yellow.
  const maskedResult = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0,
    cssArea: { x: 0, y: 0, width, height }, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: heavyMask,
    checks: [{ kind: 'line', orientation: 'horizontal', color: [255, 255, 0], position: 35, minCoverage: 0.5 }],
  })
  assert.equal(maskedResult.passed, false)
  if (maskedResult.image.checks[0]!.kind === 'line') {
    assert.equal(maskedResult.image.checks[0]!.found, false)
    assert.equal(maskedResult.image.checks[0]!.bestCoverage, 0.4)
  }

  // Without mask, narrow searchRadius = 2 around y = 35 covers 33..37, which touches both band edges
  // and must expand outward to 30..39 -> true thickness 10, failing maxThickness 5!
  const expanded = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0,
    cssArea: { x: 0, y: 0, width, height }, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: [],
    checks: [{ kind: 'line', orientation: 'horizontal', color: [255, 255, 0], position: 35, searchRadius: 2, maxThickness: 5 }],
  })
  assert.equal(expanded.passed, false)
  if (expanded.image.checks[0]!.kind === 'line') {
    assert.equal(expanded.image.checks[0]!.found, true)
    assert.equal(expanded.image.checks[0]!.thickness, 10)
    assert.equal(expanded.image.checks[0]!.measuredPosition, 35)
    assert.match(expanded.image.checks[0]!.reason!, /maxThickness/)
  }

  // Stripe reaching the crop edge sets touchesEdge: true.
  fillRect(bitmap, width, 0, 0, width, 4, 0, [0, 200, 200])
  const edge = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0,
    cssArea: { x: 0, y: 0, width, height }, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: [],
    checks: [{ kind: 'line', orientation: 'horizontal', color: [0, 200, 200], position: 2, positionTolerance: 1 }],
  })
  assert.equal(edge.passed, true)
  if (edge.image.checks[0]!.kind === 'line') {
    assert.equal(edge.image.checks[0]!.touchesEdge, true)
  }
})

test('pixel visit budget fails cleanly when exceeded across checks', () => {
  // 2000 x 1000 = 2,000,000 pixels (< 8M capture cap). Paint a matching line at row 500 so the first
  // 4 full-image scans pass (8M visits) and the 5th scan fails solely because the visit budget is exceeded.
  const width = 2000, height = 1000
  const bitmap = makeBitmap(width, height, 0, [0, 0, 0])
  fillRect(bitmap, width, 0, 500, width, 1, 0, [255, 0, 0])
  const checks: ImageCheck[] = Array.from({ length: 5 }, (_, i) => ({
    kind: 'line' as const, label: `scan-${i}`, orientation: 'horizontal' as const,
    color: [255, 0, 0] as [number, number, number], position: 500.5, positionTolerance: 1, searchRadius: 500,
  }))
  const result = measureImageGeometry({
    bitmap, size: { width, height }, redIndex: 0,
    cssArea: { x: 0, y: 0, width, height }, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: [], checks,
  })
  assert.equal(result.passed, false)
  assert.match(result.reason!, /pixel budget exceeded/)
  assert.equal(result.image.checks.length, 5)
  assert.equal(result.image.checks[0]!.passed, true)
  assert.equal(result.image.checks[4]!.passed, false)
  assert.equal(result.image.checks[4]!.reason, 'Image measurement pixel budget exceeded.')
  assert.ok(MAX_IMAGE_MEASURE_VISITS === 8_000_000)
})

test('overlapping mask stress test stays bounded for both maskScreenshotBitmap and measureImageGeometry', () => {
  const width = 400, height = 300
  const bitmapA = makeBitmap(width, height, 0, [50, 100, 150])
  const bitmapB = Buffer.from(bitmapA)
  // 5,000 overlapping rectangles covering most of the image (aggregate area > 500M pixels).
  const rectangles: Rectangle[] = Array.from({ length: 5000 }, (_, i) => ({
    x: 10 + (i % 5), y: 10 + (i % 7), width: 350, height: 250,
  }))
  const started = Date.now()
  maskScreenshotBitmap(bitmapA, { width, height }, { viewport: { width, height }, rectangles })
  const measured = measureImageGeometry({
    bitmap: bitmapB, size: { width, height }, redIndex: 0,
    cssArea: { x: 0, y: 0, width, height }, cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
    masks: rectangles,
    checks: [
      { kind: 'color', x: 100, y: 100, color: [50, 100, 150] },
      { kind: 'color', x: 2, y: 2, color: [50, 100, 150] },
    ],
  })
  const elapsedMs = Date.now() - started
  assert.ok(elapsedMs < 2000, `overlapping masks took ${elapsedMs} ms`)
  // Masked region in bitmapA is [17, 17, 17, 255]; unmasked pixel (2, 2) is untouched.
  const maskedOff = (100 * width + 100) * 4
  assert.deepEqual([...bitmapA.subarray(maskedOff, maskedOff + 4)], [17, 17, 17, 255])
  const clearOff = (2 * width + 2) * 4
  assert.deepEqual([...bitmapA.subarray(clearOff, clearOff + 4)], [50, 100, 150, 255])
  assert.equal(measured.image.checks[0]!.passed, false)
  assert.equal(measured.image.checks[0]!.reason, 'point is masked')
  assert.equal(measured.image.checks[1]!.passed, true)
})

test('cropAndMask is bit-for-bit identical to maskAndCrop', () => {
  const width = 200, height = 150
  const geometry = {
    viewport: { width: 160, height: 120 },
    rectangles: [{ x: 30, y: 20, width: 40, height: 35 }, { x: 95, y: 70, width: 25, height: 30 }],
  }
  const region = { x: 25.3, y: 18.7, width: 90, height: 80 }
  const srcA = makeBitmap(width, height, 2, [80, 120, 200])
  const srcB = Buffer.from(srcA)
  const expected = maskAndCrop(srcA, { width, height }, geometry, region, 'outward')
  const actual = cropAndMask(srcB, { width, height }, geometry, region, 'outward')
  assert.ok(expected && actual)
  assert.deepEqual(actual.size, expected.size)
  assert.deepEqual(actual.pixels, expected.pixels)
  assert.ok(actual.bitmap.equals(expected.bitmap))
})

/** Crops a full-viewport bitmap the way assertImage does and measures the checks on the result. */
function measureRegion(full: Buffer, size: { width: number; height: number }, viewport: { width: number; height: number }, region: Rectangle,
  checks: ImageCheck[], rounding: 'outward' | 'snapped-outward' = 'snapped-outward', withImageSize = true) {
  const cut = cropAndMask(full, size, { viewport, rectangles: [] }, region, rounding)
  assert.ok(cut)
  return { cut, result: measureImageGeometry({
    bitmap: cut.bitmap, size: cut.size, redIndex: 0, cssArea: region, cropOffset: { x: cut.pixels.x, y: cut.pixels.y },
    scale: { x: size.width / viewport.width, y: size.height / viewport.height }, ...(withImageSize ? { imageSize: size } : {}),
    masks: cut.masks, checks,
  }) }
}

test('assertImage crops snap like the measurement, so roundoff never reads a row or column outside the region (#471)', () => {
  const red: [number, number, number] = [255, 0, 0], blue: [number, number, number] = [0, 0, 255]
  // DPR 1.1: (90 + 10) * 1.1 === 110.00000000000001. Row/column 109 is the region's last; 110 is outside it.
  const size = { width: 1100, height: 770 }, viewport = { width: 1000, height: 700 }
  const rows = makeBitmap(size.width, size.height, 0)
  fillRect(rows, size.width, 0, 109, size.width, 1, 0, blue)
  fillRect(rows, size.width, 0, 110, size.width, 1, 0, red)
  const rowRegion = { x: 0, y: 90, width: 50, height: 10 }
  const rowChecks: ImageCheck[] = [
    { kind: 'color', label: 'last-row', x: 1, y: 9.999999999999998, color: blue },
    { kind: 'line', label: 'outside-row', orientation: 'horizontal', color: red, position: 10, searchRadius: 1 },
    { kind: 'line', label: 'last-row-line', orientation: 'horizontal', color: blue, position: 9.5, searchRadius: 1 },
  ]
  const legacyRows = measureRegion(rows, size, viewport, rowRegion, rowChecks, 'outward', false)
  assert.equal(legacyRows.cut.size.height, 12, 'the plain outward crop gains row 110')
  assert.equal(legacyRows.result.image.checks[1]?.passed, true, 'which a line check could then find')
  const snappedRows = measureRegion(rows, size, viewport, rowRegion, rowChecks)
  assert.deepEqual(snappedRows.cut.pixels, { x: 0, y: 99, width: 55, height: 11 })
  const [lastRow, outsideRow, lastRowLine] = snappedRows.result.image.checks
  assert.equal(lastRow?.passed, true, JSON.stringify(lastRow))
  assert.equal(outsideRow?.passed, false)
  assert.equal(outsideRow?.kind === 'line' && outsideRow.found, false)
  assert.equal(lastRowLine?.passed, true, JSON.stringify(lastRowLine))

  const columns = makeBitmap(size.width, size.height, 0)
  fillRect(columns, size.width, 109, 0, 1, size.height, 0, blue)
  fillRect(columns, size.width, 110, 0, 1, size.height, 0, red)
  const columnRegion = { x: 90, y: 0, width: 10, height: 50 }
  const snappedColumns = measureRegion(columns, size, viewport, columnRegion, [
    { kind: 'color', label: 'last-column', x: 9.999999999999998, y: 1, color: blue },
    { kind: 'line', label: 'outside-column', orientation: 'vertical', color: red, position: 10, searchRadius: 1 },
  ])
  assert.deepEqual(snappedColumns.cut.pixels, { x: 99, y: 0, width: 11, height: 55 })
  assert.equal(snappedColumns.result.image.checks[0]?.passed, true, JSON.stringify(snappedColumns.result.image.checks[0]))
  assert.equal(snappedColumns.result.image.checks[1]?.passed, false)

  // DPR 1.15: 100 * (805 / 700) === 114.99999999999999. Row 115 is the region's first; 114 is outside it.
  const leadSize = { width: 1150, height: 805 }
  const lead = makeBitmap(leadSize.width, leadSize.height, 0)
  fillRect(lead, leadSize.width, 0, 114, leadSize.width, 1, 0, red)
  fillRect(lead, leadSize.width, 0, 115, leadSize.width, 1, 0, blue)
  const leading = measureRegion(lead, leadSize, viewport, { x: 0, y: 100, width: 20, height: 20 }, [
    { kind: 'color', label: 'first-row', x: 1, y: 0, color: blue },
    { kind: 'line', label: 'outside-row', orientation: 'horizontal', color: red, position: 0, searchRadius: 1 },
  ])
  assert.equal(leading.cut.pixels.y, 115)
  assert.equal(leading.result.image.checks[0]?.passed, true, JSON.stringify(leading.result.image.checks[0]))
  assert.equal(leading.result.image.checks[1]?.passed, false)
})

test('imageSize gives crop-edge checks the crop\'s own snap tolerance and leaves interior checks alone (#471)', () => {
  const blue: [number, number, number] = [0, 0, 255], red: [number, number, number] = [255, 0, 0]
  // A top edge 16ε·500 below row 99 in a 2000-row image: the crop (tolerance 16ε·2000) snaps it to 99,
  // which the crop's own far edge (110) as dimension would not.
  const size = { width: 1000, height: 2000 }, viewport = { width: 1000, height: 2000 }
  const top = 99 - 16 * Number.EPSILON * 500
  assert.ok(top < 99)
  const full = makeBitmap(size.width, size.height, 0)
  fillRect(full, size.width, 0, 99, size.width, 1, 0, blue)
  const region = { x: 0, y: top, width: 10, height: 11 }
  const checks: ImageCheck[] = [
    { kind: 'color', label: 'first-row', x: 1, y: 0, color: blue },
    { kind: 'line', label: 'first-row-line', orientation: 'horizontal', color: blue, position: 0, searchRadius: 0 },
  ]
  const aligned = measureRegion(full, size, viewport, region, checks)
  assert.deepEqual(aligned.cut.pixels, { x: 0, y: 99, width: 10, height: 11 })
  assert.equal(aligned.result.passed, true, JSON.stringify(aligned.result))
  const legacy = measureRegion(full, size, viewport, region, checks, 'snapped-outward', false)
  assert.equal(legacy.result.image.checks[0]?.reason, 'point is out of bounds')
  assert.equal(legacy.result.image.checks[1]?.reason, 'search band is empty')

  // Interior points and spans keep the legacy tolerance even with a much larger image.
  const crop = makeBitmap(10, 10, 0)
  fillRect(crop, 10, 1, 0, 1, 10, 0, red)
  setPixel(crop, 10, 0, 0, 0, blue)
  const interior = measureImageGeometry({
    bitmap: crop, size: { width: 10, height: 10 }, redIndex: 0, cssArea: { x: 0, y: 0, width: 10, height: 10 },
    cropOffset: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, imageSize: { width: 1000, height: 700 }, masks: [],
    checks: [
      { kind: 'color', label: 'interior-point', x: 1 - 1e-13, y: 1, color: [0, 0, 0] },
      { kind: 'line', label: 'edge-span', orientation: 'horizontal', color: blue, position: 0.5, span: [0, 1e-14] },
    ],
  })
  assert.equal(interior.passed, true, JSON.stringify(interior))
})

test('an invalid imageSize is rejected', () => {
  const base = { bitmap: makeBitmap(4, 4, 0), size: { width: 4, height: 4 }, redIndex: 0 as const, cssArea: { x: 2, y: 2, width: 4, height: 4 },
    cropOffset: { x: 2, y: 2 }, scale: { x: 1, y: 1 }, masks: [], checks: [] }
  for (const imageSize of [{ width: Number.NaN, height: 10 }, { width: 10, height: 5 }, { width: 10.5, height: 10 }]) {
    assert.throws(() => measureImageGeometry({ ...base, imageSize }), /Image bitmap or geometry is invalid/, JSON.stringify(imageSize))
  }
  assert.equal(measureImageGeometry({ ...base, imageSize: { width: 6, height: 6 } }).passed, true)
})
