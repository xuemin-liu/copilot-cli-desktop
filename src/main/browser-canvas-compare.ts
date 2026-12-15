import { compareBitmaps, ignorePixels, type PixelRectangle } from './browser-image-compare.js'
import type { Rectangle } from './browser-screenshot-mask.js'

export const MAX_CANVAS_PIXELS = 2_000_000
export const MAX_CANVAS_VIEWPORT_PIXELS = 8_000_000
const MIN_COMPARED_SHARE = 0.8

export interface CanvasCapture {
  bitmap: Buffer
  size: { width: number; height: number }
  css: { width: number; height: number }
  contentCss?: { width: number; height: number }
  relativeRegion?: Rectangle
}

export interface CanvasCover {
  source: 'hit-stack' | 'pointer-transparent' | 'generated-box'
  protected?: true
  tag?: string
  pseudo?: 'before' | 'after' | 'backdrop'
  bounds?: Rectangle
  point?: { x: number; y: number }
}

export function canvasCoverEvidence(cover: CanvasCover, area: Rectangle | undefined, phase: 'before' | 'after') {
  const { source, protected: concealed, bounds, point, tag, pseudo } = cover
  if (concealed) return { source, phase, protected: true }
  const bounded = (values: number[]): boolean => values.every(value => Number.isFinite(value) && Math.abs(value) <= 10_000_000)
  const measured = bounds && bounded([bounds.x, bounds.y, bounds.width, bounds.height]) && bounds.width >= 0 && bounds.height >= 0
  const evidence = { source, phase, ...(tag ? { tag } : {}), ...(pseudo ? { pseudo } : {}),
    ...(point && bounded([point.x, point.y]) ? { samplePoint: { x: point.x, y: point.y } } : {}) }
  if (!measured || !area) return evidence
  const x = Math.max(area.x, bounds.x), y = Math.max(area.y, bounds.y)
  const width = Math.max(0, Math.min(area.x + area.width, bounds.x + bounds.width) - x)
  const height = Math.max(0, Math.min(area.y + area.height, bounds.y + bounds.height) - y)
  return { ...evidence, bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, ...(width && height ? { overlap: { x, y, width, height } } : {}),
    boxOverlapRatio: Number((width * height / (area.width * area.height)).toFixed(4)) }
}

export function uniformCanvas(bitmap: Buffer, mask?: Uint8Array): boolean {
  let first: number | undefined
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    if (mask?.[offset / 4] === 2) continue
    const value = bitmap.readUInt32LE(offset)
    if (first === undefined) first = value
    else if (value !== first) return false
  }
  return true
}

/** Sample the captured presentation on the reference pixel grid without a platform-dependent resize filter. */
function onGrid(capture: CanvasCapture, size: CanvasCapture['size']): Buffer {
  if (capture.size.width === size.width && capture.size.height === size.height) return capture.bitmap
  const bitmap = Buffer.allocUnsafe(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) {
    const row = Math.floor((y + 0.5) * capture.size.height / size.height) * capture.size.width
    for (let x = 0; x < size.width; x++) {
      const from = (row + Math.floor((x + 0.5) * capture.size.width / size.width)) * 4
      bitmap.writeUInt32LE(capture.bitmap.readUInt32LE(from), (y * size.width + x) * 4)
    }
  }
  return bitmap
}

export function compareCanvasPresentation(actual: CanvasCapture, baseline: CanvasCapture, options: {
  normalizeSize?: boolean
  ignore?: readonly PixelRectangle[]
  imageTolerance?: { channel?: number; maxDiffRatio?: number }
}) {
  const within = (actualValue: number, reference: number, fraction: number): boolean =>
    actualValue >= reference * (1 - fraction) && actualValue <= reference * (1 + fraction)
  const actualBox = actual.contentCss ?? actual.css, baselineBox = baseline.contentCss ?? baseline.css
  const fits = options.normalizeSize
    ? within(actualBox.width, baselineBox.width, 0.05) && within(actualBox.height, baselineBox.height, 0.05)
      && within(actualBox.width / actualBox.height, baselineBox.width / baselineBox.height, 0.02)
      && within(actual.size.width, baseline.size.width, 0.05) && within(actual.size.height, baseline.size.height, 0.05)
    : actual.size.width === baseline.size.width && actual.size.height === baseline.size.height
      && Math.abs(actualBox.width - baselineBox.width) < 0.5 && Math.abs(actualBox.height - baselineBox.height) < 0.5
  if (!fits) return { state: 'unavailable' as const, code: 'size-changed' }
  const size = baseline.size
  const ignores = ignorePixels(options.ignore ?? [], size, { x: size.width / baseline.css.width, y: size.height / baseline.css.height })
  const bitmap = onGrid(actual, size)
  const result = compareBitmaps(bitmap, baseline.bitmap, size, options.imageTolerance?.channel ?? 0, ignores)
  if (result.comparedPixels / (size.width * size.height) < MIN_COMPARED_SHARE) return { state: 'unavailable' as const, code: 'insufficient-coverage' }
  if (uniformCanvas(baseline.bitmap, result.mask)) return { state: 'unavailable' as const, code: 'uniform-baseline' }
  const uniform = uniformCanvas(bitmap, result.mask)
  const state = !uniform && result.diffRatio <= (options.imageTolerance?.maxDiffRatio ?? 0) ? 'match' as const : 'mismatch' as const
  return { state, uniform, comparedPixels: result.comparedPixels, ignoredPixels: result.ignoredPixels, differentPixels: result.differentPixels,
    diffRatio: Math.round(result.diffRatio * 1e6) / 1e6, baselineSize: size, actualSize: actual.size }
}
