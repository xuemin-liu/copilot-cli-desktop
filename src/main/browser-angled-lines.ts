import type { ImageMeasureInput, RgbColor } from './browser-image-measure.js'
import type { Rectangle } from './browser-screenshot-mask.js'

interface GuideCheck {
  label?: string
  color: RgbColor
  colorTolerance?: number
  minCoverage?: number
  maxThickness?: number
}

export type AngledLineCheck =
  | GuideCheck & { kind: 'lineAngle'; region: Rectangle; angle: number; angleTolerance: number }
  | GuideCheck & { kind: 'lineSpacing'; regions: [Rectangle, Rectangle]; spacing: number; spacingTolerance: number; parallelTolerance: number }

export type AngledLineResult = { passed: boolean; label?: string; reason?: string; guides?: GuideMeasurement[] } & (
  | { kind: 'lineAngle'; expectedAngle: number; angleTolerance: number; measuredAngle?: number; angleDelta?: number }
  | { kind: 'lineSpacing'; expectedSpacing: number; spacingTolerance: number; parallelTolerance: number; measuredSpacing?: number; angleDelta?: number }
)

interface GuideMeasurement { angle: number; coverage: number; thickness: number; supportLength: number }
interface Point { x: number; y: number }
interface FittedGuide {
  center: Point
  direction: Point
  start: number
  end: number
  measurement: GuideMeasurement
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000
const wrapAngle = (angle: number): number => (angle + 180) % 180
const angleDifference = (a: number, b: number): number => Math.abs(wrapAngle(a - b + 90) - 90)
const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y

export function failedAngledLine(check: AngledLineCheck, reason: string): AngledLineResult {
  const base = { ...(check.label ? { label: check.label } : {}), passed: false, reason }
  return check.kind === 'lineAngle'
    ? { ...base, kind: check.kind, expectedAngle: check.angle, angleTolerance: check.angleTolerance }
    : { ...base, kind: check.kind, expectedSpacing: check.spacing, spacingTolerance: check.spacingTolerance, parallelTolerance: check.parallelTolerance }
}

/** Half-open pixel-center membership inside the requested CSS rectangle, including fractional crops. */
function guideAxis(origin: number, offset: number, scale: number, size: number) {
  const center = (pixel: number): number => (pixel + offset + 0.5) / scale - origin
  const lowerBound = (value: number): number => {
    const index = Math.max(0, Math.min(size, Math.ceil((origin + value) * scale - offset - 0.5)))
    // Use the same center calculation at both bounds when the inverse lands on a rounded pixel center.
    if (index > 0 && center(index - 1) >= value) return index - 1
    if (index < size && center(index) < value) return index + 1
    return index
  }
  return { center, lowerBound }
}

function chordAxis(center: number, direction: number, min: number, max: number): [number, number] {
  if (Math.abs(direction) < Number.EPSILON) return [-Infinity, Infinity]
  const first = (min - center) / direction
  const last = (max - center) / direction
  return [Math.min(first, last), Math.max(first, last)]
}

function fitGuide(
  region: Rectangle, check: GuideCheck, input: ImageMeasureInput, mask: Uint8Array, spend: (count: number) => void,
): FittedGuide | string {
  const { cssArea, cropOffset, scale, size, bitmap, redIndex } = input
  const right = region.x + region.width
  const bottom = region.y + region.height
  if (region.x < 0 || region.y < 0 || right > cssArea.width || bottom > cssArea.height) return 'search region is out of bounds'
  const x = guideAxis(cssArea.x, cropOffset.x, scale.x, size.width)
  const y = guideAxis(cssArea.y, cropOffset.y, scale.y, size.height)
  const leftPx = x.lowerBound(region.x), rightPx = x.lowerBound(right)
  const topPx = y.lowerBound(region.y), bottomPx = y.lowerBound(bottom)
  if (rightPx <= leftPx || bottomPx <= topPx) return 'search region contains no pixel centers'

  const [red, green, blue] = check.color
  const tolerance = check.colorTolerance ?? 0
  const isMatch = (index: number): boolean => {
    if (mask[index]) return false
    const offset = index * 4
    return Math.abs(bitmap[offset + redIndex]! - red) <= tolerance
      && Math.abs(bitmap[offset + 1]! - green) <= tolerance
      && Math.abs(bitmap[offset + 2 - redIndex]! - blue) <= tolerance
  }

  const pixels = (rightPx - leftPx) * (bottomPx - topPx)
  spend(pixels)
  let count = 0, sumX = 0, sumY = 0, sumXX = 0, sumYY = 0, sumXY = 0
  for (let row = topPx; row < bottomPx; row++) {
    const dy = y.center(row) - region.y
    for (let col = leftPx; col < rightPx; col++) {
      if (!isMatch(row * size.width + col)) continue
      const dx = x.center(col) - region.x
      count++
      sumX += dx
      sumY += dy
      sumXX += dx * dx
      sumYY += dy * dy
      sumXY += dx * dy
    }
  }
  if (count < 2) return 'insufficient matching pixels'
  const xx = sumXX - sumX * sumX / count
  const yy = sumYY - sumY * sumY / count
  const xy = sumXY - sumX * sumY / count
  if (Math.hypot(xx - yy, 2 * xy) <= Number.EPSILON * (xx + yy)) return 'matching pixels have no unique line orientation'
  const radians = Math.atan2(2 * xy, xx - yy) / 2
  const center = { x: region.x + sumX / count, y: region.y + sumY / count }
  const direction = { x: Math.cos(radians), y: Math.sin(radians) }
  const [minX, maxX] = chordAxis(center.x, direction.x, region.x, right)
  const [minY, maxY] = chordAxis(center.y, direction.y, region.y, bottom)
  const from = Math.max(minX, minY), to = Math.min(maxX, maxY)

  const alongX = Math.abs(direction.x) >= Math.abs(direction.y)
  const along = alongX ? x : y
  const across = alongX ? y : x
  const alongStart = alongX ? leftPx : topPx
  const alongEnd = alongX ? rightPx : bottomPx
  const acrossStart = alongX ? topPx : leftPx
  const acrossEnd = alongX ? bottomPx : rightPx
  const alongCenter = alongX ? center.x : center.y
  const alongDirection = alongX ? direction.x : direction.y
  let total = 0, supported = 0, supportStart = Infinity, supportEnd = -Infinity
  let low = Infinity, high = -Infinity
  spend(pixels)
  for (let major = alongStart; major < alongEnd; major++) {
    const coordinate = along.center(major)
    const t = (coordinate - alongCenter) / alongDirection
    const onChord = t >= from && t <= to
    if (onChord) total++
    let first = -1, last = -1
    let clearBefore = false, clearAfter = false
    for (let minor = acrossStart; minor < acrossEnd; minor++) {
      const index = alongX ? minor * size.width + major : major * size.width + minor
      if (isMatch(index)) {
        if (last >= 0 && minor !== last + 1) return 'multiple matching bands make the line ambiguous'
        if (first < 0) first = minor
        last = minor
      } else if (!mask[index]) {
        if (first < 0) clearBefore = true
        else clearAfter = true
      }
    }
    if (first < 0) continue
    if (first === acrossStart || last === acrossEnd - 1) return 'matching band is clipped by the search region'
    for (const edge of [first, last]) {
      const cross = across.center(edge)
      const normal = alongX
        ? direction.x * (cross - center.y) - direction.y * (coordinate - center.x)
        : direction.x * (coordinate - center.y) - direction.y * (cross - center.x)
      low = Math.min(low, normal)
      high = Math.max(high, normal)
    }
    if (!onChord || !clearBefore || !clearAfter) continue
    supported++
    supportStart = Math.min(supportStart, t)
    supportEnd = Math.max(supportEnd, t)
  }

  const coverage = total ? supported / total : 0
  const minCoverage = check.minCoverage ?? 0.6
  if (coverage < minCoverage) return `insufficient line coverage (${round(coverage)} < ${minCoverage})`
  const supportLength = supported / ((alongX ? scale.x : scale.y) * Math.abs(alongDirection))
  const thickness = high - low + Math.abs(direction.y) / scale.x + Math.abs(direction.x) / scale.y
  const maxThickness = check.maxThickness ?? 4
  if (thickness > maxThickness) return `matching band thickness ${round(thickness)} exceeds ${maxThickness} CSS px`
  if (Math.min(to - from, supportLength) < Math.max(8, 2 * thickness)) return 'insufficient straight-line support'
  return {
    center, direction, start: supportStart, end: supportEnd,
    measurement: { angle: wrapAngle(radians * 180 / Math.PI), coverage, thickness, supportLength },
  }
}

export function measureAngledLine(
  check: AngledLineCheck, input: ImageMeasureInput, mask: Uint8Array, spend: (count: number) => void,
): AngledLineResult {
  const first = fitGuide(check.kind === 'lineAngle' ? check.region : check.regions[0], check, input, mask, spend)
  if (typeof first === 'string') return failedAngledLine(check, first)
  const summarize = ({ measurement: m }: FittedGuide): GuideMeasurement => ({
    angle: wrapAngle(round(m.angle)), coverage: round(m.coverage), thickness: round(m.thickness), supportLength: round(m.supportLength),
  })
  const label = check.label ? { label: check.label } : {}
  if (check.kind === 'lineAngle') {
    const delta = angleDifference(first.measurement.angle, check.angle)
    const passed = delta <= check.angleTolerance
    return {
      ...label, kind: check.kind, passed, expectedAngle: check.angle, angleTolerance: check.angleTolerance,
      measuredAngle: wrapAngle(round(first.measurement.angle)), angleDelta: round(delta), guides: [summarize(first)],
      ...(passed ? {} : { reason: `line angle differed by ${round(delta)} degrees (tolerance ${check.angleTolerance})` }),
    }
  }

  const second = fitGuide(check.regions[1], check, input, mask, spend)
  if (typeof second === 'string') return { ...failedAngledLine(check, `second guide: ${second}`), guides: [summarize(first)] }
  const delta = angleDifference(first.measurement.angle, second.measurement.angle)
  const base = {
    ...label, kind: check.kind, expectedSpacing: check.spacing, spacingTolerance: check.spacingTolerance,
    parallelTolerance: check.parallelTolerance, angleDelta: round(delta), guides: [summarize(first), summarize(second)],
  }
  if (delta > check.parallelTolerance) return { ...base, passed: false, reason: `guides differ in angle by ${round(delta)} degrees (tolerance ${check.parallelTolerance})` }

  const sign = dot(first.direction, second.direction) < 0 ? -1 : 1
  const axis = { x: first.direction.x + sign * second.direction.x, y: first.direction.y + sign * second.direction.y }
  const axisLength = Math.hypot(axis.x, axis.y)
  axis.x /= axisLength
  axis.y /= axisLength
  const normal = { x: -axis.y, y: axis.x }
  const offsetAt = (guide: FittedGuide, position: number): number => dot(guide.center, normal)
    + (position - dot(guide.center, axis)) * dot(guide.direction, normal) / dot(guide.direction, axis)
  const separation = (position: number): number => offsetAt(second, position) - offsetAt(first, position)
  const midpoint = (dot(first.center, axis) + dot(second.center, axis)) / 2
  const spacing = Math.abs(separation(midpoint))

  const extent = (guide: FittedGuide): [number, number] => {
    const center = dot(guide.center, axis), projection = dot(guide.direction, axis)
    const start = center + guide.start * projection, end = center + guide.end * projection
    return [Math.min(start, end), Math.max(start, end)]
  }
  const [start1, end1] = extent(first), [start2, end2] = extent(second)
  const sharedStart = Math.max(start1, start2), sharedEnd = Math.min(end1, end2)
  const halfWidths = (first.measurement.thickness / Math.abs(dot(first.direction, axis))
    + second.measurement.thickness / Math.abs(dot(second.direction, axis))) / 2
  const overlaps = sharedStart <= sharedEnd
    && (separation(sharedStart) * separation(sharedEnd) <= 0
      || Math.min(Math.abs(separation(sharedStart)), Math.abs(separation(sharedEnd))) <= halfWidths)
  if (spacing <= halfWidths || overlaps) return { ...base, passed: false, reason: 'guides do not form two distinct line bands' }
  const passed = Math.abs(spacing - check.spacing) <= check.spacingTolerance
  return {
    ...base, passed, measuredSpacing: round(spacing),
    ...(passed ? {} : { reason: `guide spacing ${round(spacing)} differed from ${check.spacing} by more than ${check.spacingTolerance} CSS px` }),
  }
}
