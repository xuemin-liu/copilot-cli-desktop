import { snapBoundary, visitMaskedSpans, type Rectangle } from './browser-screenshot-mask.js'

/** Pure local image geometry measurement for the assertImage test step. Zero Electron imports. */

export const MAX_IMAGE_MEASURE_PIXELS = 8_000_000
export const MAX_IMAGE_MEASURE_VISITS = 8_000_000

export type RgbColor = [number, number, number]

export interface ImageColorCheck {
  kind: 'color'
  label?: string
  /** CSS pixels relative to the asserted area's top-left corner. */
  x: number
  y: number
  /** Device-pixel neighbourhood half-width (0–20, default 0). */
  radius?: number
  color: RgbColor
  /** Max allowed absolute channel delta (0–255, default 0). */
  tolerance?: number
}

export interface ImageLineCheck {
  kind: 'line'
  label?: string
  orientation: 'horizontal' | 'vertical'
  color: RgbColor
  /** Max allowed per-channel difference for a pixel to match (0–255, default 0). */
  colorTolerance?: number
  /** Expected line centre in CSS pixels along the perpendicular axis (y for horizontal, x for vertical). */
  position: number
  /** Allowed centre offset in CSS pixels (default 1). */
  positionTolerance?: number
  /** Fractional [start, end] range along the parallel axis (0 <= start < end <= 1, default [0, 1]). */
  span?: [number, number]
  /** Minimum fraction of span pixels that must match the line colour ((0, 1], default 0.5). */
  minCoverage?: number
  /** Optional minimum thickness in CSS pixels. */
  minThickness?: number
  /** Optional maximum thickness in CSS pixels. */
  maxThickness?: number
  /** Optional perpendicular search half-width in CSS pixels. */
  searchRadius?: number
}

export type ImageCheck = ImageColorCheck | ImageLineCheck

export interface ImageColorCheckResult {
  kind: 'color'
  label?: string
  passed: boolean
  x: number
  y: number
  radius: number
  expected: RgbColor
  tolerance: number
  measured?: RgbColor
  maxDelta?: number
  samples?: number
  maskedSamples?: number
  reason?: string
}

export interface ImageLineCheckResult {
  kind: 'line'
  label?: string
  passed: boolean
  orientation: 'horizontal' | 'vertical'
  expectedPosition: number
  positionTolerance: number
  found: boolean
  measuredPosition?: number
  thickness?: number
  coverage?: number
  touchesEdge?: boolean
  bestCoverage?: number
  reason?: string
}

export type ImageCheckResult = ImageColorCheckResult | ImageLineCheckResult

export interface ImageMeasureInput {
  bitmap: Buffer
  size: { width: number; height: number }
  /** 0 for RGBA, 2 for BGRA. */
  redIndex: 0 | 2
  /** Requested area in full-viewport CSS pixels. */
  cssArea: Rectangle
  /** Top-left offset of the cropped bitmap in full-viewport physical pixels. */
  cropOffset: { x: number; y: number }
  /** Full-viewport physical-to-CSS pixel scale. */
  scale: { x: number; y: number }
  /** Full-viewport physical image size the crop was cut from, whose dimensions set the crop's
   * boundary snap tolerance. Defaults to the crop's own far edge (cropOffset + size). */
  imageSize?: { width: number; height: number }
  /** Crop-local privacy mask rectangles in physical pixels. */
  masks: readonly Rectangle[]
  checks: readonly ImageCheck[]
}

export interface ImageMeasureOutput {
  passed: boolean
  reason?: string
  image: {
    width: number
    height: number
    cssWidth: number
    cssHeight: number
    scale: { x: number; y: number }
    units: {
      position: 'css-px'
      tolerance: 'css-px'
      thickness: 'css-px'
      searchRadius: 'css-px'
      radius: 'device-px'
      span: 'fraction'
    }
    checks: ImageCheckResult[]
  }
}

const round = (value: number, places: number): number => Math.round(value * 10 ** places) / 10 ** places
/** Snaps with the crop's own (full-image) tolerance only when that lands exactly on the crop's
 * leading or trailing edge, so a check on the edge agrees with where the crop was cut; elsewhere
 * keeps the measurement's narrower legacy tolerance. */
const snapToCrop = (value: number, cropStart: number, cropLength: number, imageDimension: number): number => {
  const wide = snapBoundary(value, imageDimension)
  return wide === cropStart || wide === cropStart + cropLength ? wide : snapBoundary(value, cropStart + cropLength)
}

class VisitBudgetExceeded extends Error {
  constructor() { super('Image measurement pixel budget exceeded.') }
}

/** Measures local colour and line checks directly on a masked in-memory bitmap. */
export function measureImageGeometry(input: ImageMeasureInput): ImageMeasureOutput {
  const { bitmap, size, redIndex, cssArea, cropOffset, scale, masks, checks } = input
  const { width, height } = size
  const imageSize = input.imageSize ?? { width: cropOffset.x + width, height: cropOffset.y + height }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width * height > MAX_IMAGE_MEASURE_PIXELS || bitmap.length !== width * height * 4
    || (input.imageSize !== undefined && (!Number.isInteger(imageSize.width) || !Number.isInteger(imageSize.height)
      || imageSize.width < cropOffset.x + width || imageSize.height < cropOffset.y + height))
    || !Number.isFinite(scale.x) || !Number.isFinite(scale.y) || scale.x <= 0 || scale.y <= 0
    || !Number.isFinite(cssArea.width) || !Number.isFinite(cssArea.height) || cssArea.width <= 0 || cssArea.height <= 0) {
    throw new Error('Image bitmap or geometry is invalid.')
  }
  const blueIndex = redIndex === 0 ? 2 : 0
  const mask = new Uint8Array(width * height)
  visitMaskedSpans(size, masks, (y, left, right) => {
    mask.fill(1, y * width + left, y * width + right)
  })
  let visits = 0
  const spend = (count: number): void => {
    visits += count
    if (visits > MAX_IMAGE_MEASURE_VISITS) throw new VisitBudgetExceeded()
  }

  const results: ImageCheckResult[] = []
  let budgetExhausted = false

  for (const check of checks) {
    if (budgetExhausted) {
      if (check.kind === 'color') {
        results.push({
          kind: 'color', ...(check.label ? { label: check.label } : {}), passed: false,
          x: check.x, y: check.y, radius: check.radius ?? 0, expected: check.color, tolerance: check.tolerance ?? 0,
          reason: 'Image measurement pixel budget exceeded.',
        })
      } else {
        results.push({
          kind: 'line', ...(check.label ? { label: check.label } : {}), passed: false,
          orientation: check.orientation, expectedPosition: check.position, positionTolerance: check.positionTolerance ?? 1,
          found: false, reason: 'Image measurement pixel budget exceeded.',
        })
      }
      continue
    }

    try {
      if (check.kind === 'color') {
        const radius = check.radius ?? 0
        const tolerance = check.tolerance ?? 0
        const base = {
          kind: 'color' as const, ...(check.label ? { label: check.label } : {}),
          x: check.x, y: check.y, radius, expected: check.color, tolerance,
        }
        if (check.x < 0 || check.x >= cssArea.width || check.y < 0 || check.y >= cssArea.height) {
          results.push({ ...base, passed: false, reason: 'point is out of bounds' })
          continue
        }
        const scaledX = (cssArea.x + check.x) * scale.x
        const scaledY = (cssArea.y + check.y) * scale.y
        const snappedPx = Math.floor(snapToCrop(scaledX, cropOffset.x, width, imageSize.width)) - cropOffset.x
        const snappedPy = Math.floor(snapToCrop(scaledY, cropOffset.y, height, imageSize.height)) - cropOffset.y
        // Strict CSS bounds check above guarantees check.x < cssArea.width and check.y < cssArea.height;
        // if float addition or boundary snapping lands on the exclusive outer device edge, clamp to the last pixel.
        const px = snappedPx === width ? width - 1 : snappedPx
        const py = snappedPy === height ? height - 1 : snappedPy
        if (px < 0 || px >= width || py < 0 || py >= height) {
          results.push({ ...base, passed: false, reason: 'point is out of bounds' })
          continue
        }
        spend(1)
        if (mask[py * width + px] === 1) {
          results.push({ ...base, passed: false, reason: 'point is masked' })
          continue
        }
        let sumR = 0, sumG = 0, sumB = 0, samples = 0, maskedSamples = 0
        const minX = Math.max(0, px - radius), maxX = Math.min(width - 1, px + radius)
        const minY = Math.max(0, py - radius), maxY = Math.min(height - 1, py + radius)
        const area = (maxX - minX + 1) * (maxY - minY + 1)
        if (area > 1) spend(area - 1)
        for (let ny = minY; ny <= maxY; ny++) {
          const rowBase = ny * width
          for (let nx = minX; nx <= maxX; nx++) {
            const idx = rowBase + nx
            if (mask[idx] === 1) { maskedSamples++; continue }
            const offset = idx * 4
            sumR += bitmap[offset + redIndex]!
            sumG += bitmap[offset + 1]!
            sumB += bitmap[offset + blueIndex]!
            samples++
          }
        }
        const measured: RgbColor = [Math.round(sumR / samples), Math.round(sumG / samples), Math.round(sumB / samples)]
        const maxDelta = Math.max(
          Math.abs(measured[0] - check.color[0]),
          Math.abs(measured[1] - check.color[1]),
          Math.abs(measured[2] - check.color[2]),
        )
        const passed = maxDelta <= tolerance
        results.push({
          ...base, passed, measured, maxDelta, samples, maskedSamples,
          ...(passed ? {} : { reason: `color at (${check.x}, ${check.y}) was rgb(${measured.join(', ')}), maxDelta ${maxDelta} > tolerance ${tolerance}` }),
        })
      } else {
        const horizontal = check.orientation === 'horizontal'
        const colorTol = check.colorTolerance ?? 0
        const posTol = check.positionTolerance ?? 1
        const [spanStartFrac, spanEndFrac] = check.span ?? [0, 1]
        const minCoverage = check.minCoverage ?? 0.5
        const searchRadius = check.searchRadius ?? Math.max(posTol + (check.maxThickness ?? 4) + 4, 10)
        const base = {
          kind: 'line' as const, ...(check.label ? { label: check.label } : {}),
          orientation: check.orientation, expectedPosition: check.position, positionTolerance: posTol,
        }
        const cssOriginPerp = horizontal ? cssArea.y : cssArea.x
        const cssLenPerp = horizontal ? cssArea.height : cssArea.width
        const cropOffsetPerp = horizontal ? cropOffset.y : cropOffset.x
        const scalePerp = horizontal ? scale.y : scale.x
        const cropLenPerp = horizontal ? height : width
        const imageLenPerp = horizontal ? imageSize.height : imageSize.width

        const cssOriginPar = horizontal ? cssArea.x : cssArea.y
        const cssLenPar = horizontal ? cssArea.width : cssArea.height
        const cropOffsetPar = horizontal ? cropOffset.x : cropOffset.y
        const scalePar = horizontal ? scale.x : scale.y
        const cropLenPar = horizontal ? width : height

        if (check.position < 0 || check.position > cssLenPerp) {
          results.push({ ...base, passed: false, found: false, reason: 'position is out of bounds' })
          continue
        }
        const spanStartPx = Math.max(0, Math.floor(snapBoundary((cssOriginPar + spanStartFrac * cssLenPar) * scalePar, cropLenPar + cropOffsetPar)) - cropOffsetPar)
        const spanEndPx = Math.min(cropLenPar, Math.ceil(snapBoundary((cssOriginPar + spanEndFrac * cssLenPar) * scalePar, cropLenPar + cropOffsetPar)) - cropOffsetPar)
        const spanCount = spanEndPx - spanStartPx
        if (spanCount <= 0) {
          results.push({ ...base, passed: false, found: false, reason: 'span is empty' })
          continue
        }
        const rawBandStart = Math.floor(snapToCrop((cssOriginPerp + check.position - searchRadius) * scalePerp, cropOffsetPerp, cropLenPerp, imageLenPerp)) - cropOffsetPerp
        const bandStart = Math.max(0, rawBandStart === cropLenPerp && check.position - searchRadius <= cssLenPerp ? cropLenPerp - 1 : rawBandStart)
        const bandEnd = Math.min(cropLenPerp - 1, Math.floor(snapToCrop((cssOriginPerp + check.position + searchRadius) * scalePerp, cropOffsetPerp, cropLenPerp, imageLenPerp)) - cropOffsetPerp)
        if (bandEnd < bandStart) {
          results.push({ ...base, passed: false, found: false, reason: 'search band is empty' })
          continue
        }

        const [tr, tg, tb] = check.color
        const coverageCache = new Map<number, number>()
        const lineCoverage = (p: number): number => {
          const cached = coverageCache.get(p)
          if (cached !== undefined) return cached
          spend(spanCount)
          let matched = 0
          if (horizontal) {
            const rowBase = p * width
            for (let q = spanStartPx; q < spanEndPx; q++) {
              const idx = rowBase + q
              if (mask[idx] === 1) continue
              const offset = idx * 4
              if (Math.abs(bitmap[offset + redIndex]! - tr) <= colorTol
                && Math.abs(bitmap[offset + 1]! - tg) <= colorTol
                && Math.abs(bitmap[offset + blueIndex]! - tb) <= colorTol) matched++
            }
          } else {
            for (let q = spanStartPx; q < spanEndPx; q++) {
              const idx = q * width + p
              if (mask[idx] === 1) continue
              const offset = idx * 4
              if (Math.abs(bitmap[offset + redIndex]! - tr) <= colorTol
                && Math.abs(bitmap[offset + 1]! - tg) <= colorTol
                && Math.abs(bitmap[offset + blueIndex]! - tb) <= colorTol) matched++
            }
          }
          const ratio = matched / spanCount
          coverageCache.set(p, ratio)
          return ratio
        }

        const runs: { first: number; last: number }[] = []
        let bestSingleCoverage = 0
        let runStart = -1
        for (let p = bandStart; p <= bandEnd; p++) {
          const cov = lineCoverage(p)
          if (cov > bestSingleCoverage) bestSingleCoverage = cov
          if (cov >= minCoverage) {
            if (runStart === -1) runStart = p
          } else if (runStart !== -1) {
            runs.push({ first: runStart, last: p - 1 })
            runStart = -1
          }
        }
        if (runStart !== -1) runs.push({ first: runStart, last: bandEnd })

        // Expand any qualifying run touching an interior search-band edge so a narrow
        // searchRadius never truncates the line's measured thickness or centre.
        for (const run of runs) {
          if (run.first === bandStart) {
            while (run.first > 0 && lineCoverage(run.first - 1) >= minCoverage) run.first--
          }
          if (run.last === bandEnd) {
            while (run.last < cropLenPerp - 1 && lineCoverage(run.last + 1) >= minCoverage) run.last++
          }
        }

        if (!runs.length) {
          results.push({
            ...base, passed: false, found: false, bestCoverage: round(bestSingleCoverage, 4),
            reason: `no matching ${check.orientation} line found near ${check.position} CSS px (best coverage ${round(bestSingleCoverage, 4)} < ${minCoverage})`,
          })
          continue
        }

        const candidates = runs.map(run => {
          let sumCov = 0
          for (let p = run.first; p <= run.last; p++) sumCov += coverageCache.get(p)!
          const measuredPosition = ((run.first + run.last + 1) / 2 + cropOffsetPerp) / scalePerp - cssOriginPerp
          const thickness = (run.last - run.first + 1) / scalePerp
          const coverage = sumCov / (run.last - run.first + 1)
          const touchesEdge = run.first === 0 || run.last === cropLenPerp - 1
          return { ...run, measuredPosition, thickness, coverage, touchesEdge, delta: Math.abs(measuredPosition - check.position) }
        })
        candidates.sort((a, b) => a.delta - b.delta || b.coverage - a.coverage || a.first - b.first)
        const best = candidates[0]!
        const posEps = 16 * Number.EPSILON * Math.max(1, Math.abs(cssOriginPerp) + Math.abs(check.position), Math.abs(best.measuredPosition))
        const thickEps = 16 * Number.EPSILON * Math.max(1, best.thickness)
        const failures: string[] = []
        if (best.delta > posTol + posEps) failures.push(`position ${round(best.measuredPosition, 2)} differed from ${check.position} by ${round(best.delta, 2)} > ${posTol} CSS px`)
        if (check.minThickness !== undefined && best.thickness + thickEps < check.minThickness) failures.push(`thickness ${round(best.thickness, 2)} < minThickness ${check.minThickness} CSS px`)
        if (check.maxThickness !== undefined && best.thickness - thickEps > check.maxThickness) failures.push(`thickness ${round(best.thickness, 2)} > maxThickness ${check.maxThickness} CSS px`)
        const passed = failures.length === 0
        results.push({
          ...base, passed, found: true,
          measuredPosition: round(best.measuredPosition, 4),
          thickness: round(best.thickness, 4),
          coverage: round(best.coverage, 4),
          ...(best.touchesEdge ? { touchesEdge: true } : {}),
          ...(passed ? {} : { reason: failures.join('; ') }),
        })
      }
    } catch (error) {
      if (error instanceof VisitBudgetExceeded) {
        budgetExhausted = true
        if (check.kind === 'color') {
          results.push({
            kind: 'color', ...(check.label ? { label: check.label } : {}), passed: false,
            x: check.x, y: check.y, radius: check.radius ?? 0, expected: check.color, tolerance: check.tolerance ?? 0,
            reason: error.message,
          })
        } else {
          results.push({
            kind: 'line', ...(check.label ? { label: check.label } : {}), passed: false,
            orientation: check.orientation, expectedPosition: check.position, positionTolerance: check.positionTolerance ?? 1,
            found: false, reason: error.message,
          })
        }
      } else {
        throw error
      }
    }
  }

  const passed = results.every(r => r.passed)
  const failed = results.find(r => !r.passed)
  return {
    passed,
    ...(passed ? {} : { reason: failed?.reason ?? 'Image geometry assertion failed.' }),
    image: {
      width, height,
      cssWidth: round(cssArea.width, 2),
      cssHeight: round(cssArea.height, 2),
      scale: { x: round(scale.x, 4), y: round(scale.y, 4) },
      units: {
        position: 'css-px',
        tolerance: 'css-px',
        thickness: 'css-px',
        searchRadius: 'css-px',
        radius: 'device-px',
        span: 'fraction',
      },
      checks: results,
    },
  }
}
