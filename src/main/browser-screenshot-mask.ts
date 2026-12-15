interface Size { width: number; height: number }
export interface Rectangle { x: number; y: number; width: number; height: number }
export interface ScreenshotMaskGeometry { viewport: Size; rectangles: Rectangle[] }
export interface ScreenshotLayout extends ScreenshotMaskGeometry { scrollX: number; scrollY: number; truncated: boolean }
type CropRounding = 'outward' | 'snapped-outward' | 'interior' | 'stable-interior'

/** Snaps a physical-pixel boundary to the nearest integer when floating-point roundoff left it a
 * few ULPs away, so `floor`/`ceil` do not gain or lose a whole pixel. Shared by the assertImage
 * crop and its measurement so both sides agree on where the region ends. */
export const snapBoundary = (value: number, dimension: number): number => {
  const integer = Math.round(value)
  return Math.abs(value - integer) <= 16 * Number.EPSILON * Math.max(1, dimension, Math.abs(value)) ? integer : value
}

/** CDP may reorder object keys; compare layout values instead of JSON text. */
export function sameScreenshotLayout(before: ScreenshotLayout, after: ScreenshotLayout): boolean {
  return before.viewport.width === after.viewport.width && before.viewport.height === after.viewport.height
    && before.scrollX === after.scrollX && before.scrollY === after.scrollY && before.truncated === after.truncated
    && before.rectangles.length === after.rectangles.length && before.rectangles.every((rect, index) => {
      const other = after.rectangles[index]!
      return rect.x === other.x && rect.y === other.y && rect.width === other.width && rect.height === other.height
    })
}

/** The physical-pixel rectangle for a CSS-pixel viewport region, clipped to the image. Presentation
 * checks round inwards and inset one display pixel to exclude the compositor's blended edge.
 * 'snapped-outward' rounds outwards after snapping near-integer boundaries, so float roundoff
 * (100 * 1.1 = 110.00000000000001) does not add a row or column outside the region. */
export function screenshotCrop(size: Size, viewport: Size, region: Rectangle, rounding: CropRounding = 'outward'): Rectangle | null {
  if (![size.width, size.height, viewport.width, viewport.height, region.x, region.y, region.width, region.height].every(Number.isFinite)
    || size.width < 1 || size.height < 1 || viewport.width <= 0 || viewport.height <= 0 || region.width <= 0 || region.height <= 0) return null
  const scaleX = size.width / viewport.width
  const scaleY = size.height / viewport.height
  const interior = rounding === 'interior' || rounding === 'stable-interior'
  const roundStart = interior ? Math.ceil : Math.floor
  const roundEnd = interior ? Math.floor : Math.ceil
  const inset = interior ? 1 : 0
  // The one-pixel inset still keeps a whole pixel inside the region when a boundary is
  // corrected by a few ULPs. Leave outward mask geometry and legacy crops unchanged.
  const boundary = (value: number, dimension: number): number => {
    if (rounding === 'snapped-outward') return snapBoundary(value, dimension)
    const integer = Math.round(value)
    return rounding === 'stable-interior' && Math.abs(value - integer) <= 4 * Number.EPSILON * dimension ? integer : value
  }
  const left = Math.max(0, roundStart(boundary(region.x * scaleX, size.width)) + inset)
  const top = Math.max(0, roundStart(boundary(region.y * scaleY, size.height)) + inset)
  let right = Math.min(size.width, roundEnd(boundary((region.x + region.width) * scaleX, size.width)) - inset)
  let bottom = Math.min(size.height, roundEnd(boundary((region.y + region.height) * scaleY, size.height)) - inset)
  if (rounding === 'stable-interior') {
    // Starting on the next integer can consume one full pixel, plus the two inset pixels.
    // Use the guaranteed interior length so movement within a display pixel does not change size.
    const width = Math.floor(region.width * scaleX) - 3, height = Math.floor(region.height * scaleY) - 3
    if (right - left < width || bottom - top < height) return null
    right = left + width; bottom = top + height
  }
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}

/** Physical-pixel mask rectangles in full-viewport coordinates, padded by one pixel around
 * each edge to cover fractional CSS bounds and clipped to the image. */
export function maskPixelRects(size: Size, geometry: ScreenshotMaskGeometry): Rectangle[] {
  if (!Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width < 1 || size.height < 1
    || size.width * size.height > 16_000_000
    || !Number.isFinite(geometry.viewport?.width) || !Number.isFinite(geometry.viewport?.height)
    || geometry.viewport.width <= 0 || geometry.viewport.height <= 0 || !Array.isArray(geometry.rectangles)
    || geometry.rectangles.some(rect => !rect || [rect.x, rect.y, rect.width, rect.height].some(value => !Number.isFinite(value))
      || rect.width < 0 || rect.height < 0)) {
    throw new Error('Screenshot mask geometry is unavailable; no image was exported.')
  }
  const scaleX = size.width / geometry.viewport.width
  const scaleY = size.height / geometry.viewport.height
  const rects: Rectangle[] = []
  for (const rect of geometry.rectangles) {
    // Round outwards and add a pixel around edges to cover fractional CSS bounds.
    const left = Math.max(0, Math.floor(rect.x * scaleX) - 1)
    const top = Math.max(0, Math.floor(rect.y * scaleY) - 1)
    const right = Math.min(size.width, Math.ceil((rect.x + rect.width) * scaleX) + 1)
    const bottom = Math.min(size.height, Math.ceil((rect.y + rect.height) * scaleY) + 1)
    if (right > left && bottom > top) rects.push({ x: left, y: top, width: right - left, height: bottom - top })
  }
  return rects
}

/** Visits masked horizontal pixel spans [left, right) on row y in bounded time, even when many
 * rectangles overlap. Overlapping sets whose aggregate area exceeds the image use a scanline
 * difference sweep so each pixel is visited at most once. */
export function visitMaskedSpans(size: Size, rects: readonly Rectangle[], onSpan: (y: number, left: number, right: number) => void): void {
  if (!(size.width >= 1 && size.height >= 1) || !Number.isInteger(size.width) || !Number.isInteger(size.height) || !rects.length) return
  const clipped: { left: number; top: number; right: number; bottom: number }[] = []
  let totalArea = 0
  for (const rect of rects) {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) continue
    const left = Math.max(0, Math.floor(rect.x))
    const top = Math.max(0, Math.floor(rect.y))
    const right = Math.min(size.width, Math.ceil(rect.x + rect.width))
    const bottom = Math.min(size.height, Math.ceil(rect.y + rect.height))
    if (!(right > left && bottom > top)) continue
    clipped.push({ left, top, right, bottom })
    totalArea += (right - left) * (bottom - top)
  }
  if (!clipped.length) return
  if (totalArea <= size.width * size.height) {
    for (const r of clipped) for (let y = r.top; y < r.bottom; y++) onSpan(y, r.left, r.right)
    return
  }
  const n = clipped.length
  const head = new Int32Array(size.height).fill(-1)
  const next = new Int32Array(n * 4)
  const ex = new Int32Array(n * 4)
  const ed = new Int8Array(n * 4)
  let count = 0
  const push = (y: number, x: number, delta: 1 | -1): void => {
    ex[count] = x; ed[count] = delta; next[count] = head[y]!; head[y] = count++
  }
  for (const r of clipped) {
    push(r.top, r.left, 1)
    push(r.top, r.right, -1)
    if (r.bottom < size.height) {
      push(r.bottom, r.left, -1)
      push(r.bottom, r.right, 1)
    }
  }
  const colDiff = new Int32Array(size.width + 1)
  for (let y = 0; y < size.height; y++) {
    for (let i = head[y]!; i !== -1; i = next[i]!) {
      const x = ex[i]!
      colDiff[x] = colDiff[x]! + ed[i]!
    }
    let active = 0
    let start = -1
    for (let x = 0; x < size.width; x++) {
      active += colDiff[x]!
      if (active > 0) { if (start === -1) start = x }
      else if (start !== -1) { onSpan(y, start, x); start = -1 }
    }
    if (start !== -1) onSpan(y, start, size.width)
  }
}

/** NativeImage's platform bitmap format is preserved. Equal RGB components and
 * opaque alpha work with both BGRA and RGBA. Never trust compositor mask timing. */
export function maskScreenshotBitmap(bitmap: Buffer, size: Size, geometry: ScreenshotMaskGeometry): Buffer {
  const rects = maskPixelRects(size, geometry)
  if (bitmap.length !== size.width * size.height * 4) {
    throw new Error('Screenshot mask geometry is unavailable; no image was exported.')
  }
  const opaque = Buffer.from([17, 17, 17, 255])
  visitMaskedSpans(size, rects, (y, left, right) => {
    bitmap.fill(opaque, (y * size.width + left) * 4, (y * size.width + right) * 4)
  })
  return bitmap
}

/** Masks the whole viewport bitmap, then cuts out the region. Masks use full-viewport geometry,
 * so they must be painted before the crop: cutting first would shift every mask. Null when the
 * region is not on screen. */
export function maskAndCrop(bitmap: Buffer, size: Size, geometry: ScreenshotMaskGeometry, region?: Rectangle, rounding: CropRounding = 'outward'): { bitmap: Buffer; size: Size; pixels: Rectangle | null } | null {
  const masked = maskScreenshotBitmap(bitmap, size, geometry)
  if (!region) return { bitmap: masked, size, pixels: null }
  const pixels = screenshotCrop(size, geometry.viewport, region, rounding)
  if (!pixels) return null
  const out = Buffer.alloc(pixels.width * pixels.height * 4)
  for (let row = 0; row < pixels.height; row++) {
    const start = ((pixels.y + row) * size.width + pixels.x) * 4
    masked.copy(out, row * pixels.width * 4, start, start + pixels.width * 4)
  }
  return { bitmap: out, size: { width: pixels.width, height: pixels.height }, pixels }
}

/** Crops the bitmap and paints full-viewport mask geometry translated into crop-local pixels,
 * returning both the masked bitmap and its crop-local mask rectangles. Bit-for-bit identical
 * to maskAndCrop while avoiding writes outside the crop. */
export function cropAndMask(bitmap: Buffer, size: Size, geometry: ScreenshotMaskGeometry, region?: Rectangle, rounding: CropRounding = 'outward'): { bitmap: Buffer; size: Size; pixels: Rectangle; masks: Rectangle[] } | null {
  const fullMasks = maskPixelRects(size, geometry)
  if (bitmap.length !== size.width * size.height * 4) {
    throw new Error('Screenshot mask geometry is unavailable; no image was exported.')
  }
  const pixels = region ? screenshotCrop(size, geometry.viewport, region, rounding) : { x: 0, y: 0, width: size.width, height: size.height }
  if (!pixels) return null
  const outSize: Size = { width: pixels.width, height: pixels.height }
  let out: Buffer
  if (region) {
    out = Buffer.alloc(pixels.width * pixels.height * 4)
    for (let row = 0; row < pixels.height; row++) {
      const start = ((pixels.y + row) * size.width + pixels.x) * 4
      bitmap.copy(out, row * pixels.width * 4, start, start + pixels.width * 4)
    }
  } else {
    out = bitmap
  }
  const masks: Rectangle[] = []
  for (const rect of fullMasks) {
    const left = Math.max(0, rect.x - pixels.x)
    const top = Math.max(0, rect.y - pixels.y)
    const right = Math.min(pixels.width, rect.x + rect.width - pixels.x)
    const bottom = Math.min(pixels.height, rect.y + rect.height - pixels.y)
    if (right > left && bottom > top) masks.push({ x: left, y: top, width: right - left, height: bottom - top })
  }
  const opaque = Buffer.from([17, 17, 17, 255])
  visitMaskedSpans(outSize, masks, (y, left, right) => {
    out.fill(opaque, (y * outSize.width + left) * 4, (y * outSize.width + right) * 4)
  })
  return { bitmap: out, size: outSize, pixels, masks }
}
