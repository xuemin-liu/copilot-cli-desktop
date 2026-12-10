import { compareBitmaps, ignorePixels, type PixelRectangle } from './browser-image-compare.js'

export const MAX_CANVAS_PIXELS = 2_000_000
export const MAX_CANVAS_VIEWPORT_PIXELS = 8_000_000
const MIN_COMPARED_SHARE = 0.8

export interface CanvasCapture {
  bitmap: Buffer
  size: { width: number; height: number }
  css: { width: number; height: number }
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
  const fits = options.normalizeSize
    ? within(actual.css.width, baseline.css.width, 0.05) && within(actual.css.height, baseline.css.height, 0.05)
      && within(actual.css.width / actual.css.height, baseline.css.width / baseline.css.height, 0.02)
      && within(actual.size.width, baseline.size.width, 0.05) && within(actual.size.height, baseline.size.height, 0.05)
    : actual.size.width === baseline.size.width && actual.size.height === baseline.size.height
      && Math.abs(actual.css.width - baseline.css.width) < 0.5 && Math.abs(actual.css.height - baseline.css.height) < 0.5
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
