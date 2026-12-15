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
  | { kind: 'lineSpacing'; expectedSpacing: number; spacingTolerance: number; parallelTolerance: number; measuredSpacing?: number; angleDelta?: number; spacingRange?: [number, number] }
)

interface GuideMeasurement { angle: number; coverage: number; thickness: number; supportLength: number }
interface Point { x: number; y: number }
interface FittedGuide {
  center: Point
  direction: Point
  start: number
  end: number
  band: [number, number]
  measurement: GuideMeasurement
}

class LineSamples {
  count = 0
  private meanX = 0
  private meanY = 0
  private xx = 0
  private yy = 0
  private xy = 0

  add(x: number, y: number): void {
    this.count++
    const dx = x - this.meanX, dy = y - this.meanY
    this.meanX += dx / this.count
    this.meanY += dy / this.count
    this.xx += dx * (x - this.meanX)
    this.yy += dy * (y - this.meanY)
    this.xy += dx * (y - this.meanY)
  }

  fit(origin: Point) {
    if (this.count < 2) return null
    if (Math.hypot(this.xx - this.yy, 2 * this.xy) <= Number.EPSILON * (this.xx + this.yy)) return null
    const radians = Math.atan2(2 * this.xy, this.xx - this.yy) / 2
    return {
      center: { x: origin.x + this.meanX, y: origin.y + this.meanY },
      direction: { x: Math.cos(radians), y: Math.sin(radians) },
      radians,
    }
  }
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000
const roundoff = (...values: number[]): number => 16 * Number.EPSILON * Math.max(1, ...values.map(Math.abs))
const wrapAngle = (angle: number): number => {
  const wrapped = angle % 180
  return wrapped < 0 ? wrapped + 180 : wrapped || 0
}
const angleDifference = (a: number, b: number): number => {
  const delta = Math.abs(a - b)
  return Math.min(delta, 180 - delta)
}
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
  const requestedRight = region.x + region.width
  const requestedBottom = region.y + region.height
  if (region.x < 0 || region.y < 0
    || requestedRight - cssArea.width > roundoff(requestedRight, cssArea.width)
    || requestedBottom - cssArea.height > roundoff(requestedBottom, cssArea.height)) return 'search region is out of bounds'
  const right = Math.min(requestedRight, cssArea.width)
  const bottom = Math.min(requestedBottom, cssArea.height)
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
  const candidates = new LineSamples()
  for (let row = topPx; row < bottomPx; row++) {
    const dy = y.center(row) - region.y
    for (let col = leftPx; col < rightPx; col++) {
      if (isMatch(row * size.width + col)) candidates.add(x.center(col) - region.x, dy)
    }
  }
  if (candidates.count < 2) return 'insufficient matching pixels'
  const initial = candidates.fit(region)
  if (!initial) return 'matching pixels have no unique line orientation'

  const alongX = Math.abs(initial.direction.x) >= Math.abs(initial.direction.y)
  const along = alongX ? x : y
  const across = alongX ? y : x
  const alongStart = alongX ? leftPx : topPx
  const alongEnd = alongX ? rightPx : bottomPx
  const acrossStart = alongX ? topPx : leftPx
  const acrossEnd = alongX ? bottomPx : rightPx
  const acrossStride = alongX ? size.width : 1
  if (acrossEnd - acrossStart < 3) return 'matching band is clipped by the search region'

  // Keep one start and signed length per cross-section. Only bands with two
  // observable edges contribute a center to the fitted line.
  spend(pixels)
  const bands = new Int32Array((alongEnd - alongStart) * 2)
  const verified = new LineSamples()
  let clipped = false
  for (let major = alongStart; major < alongEnd; major++) {
    const base = alongX ? major : major * size.width
    let first = -1, last = -1
    for (let minor = acrossStart; minor < acrossEnd; minor++) {
      if (isMatch(base + minor * acrossStride)) {
        if (last >= 0 && minor !== last + 1) return 'multiple matching bands make the line ambiguous'
        if (first < 0) first = minor
        last = minor
      }
    }
    if (first < 0) continue
    const edge = first === acrossStart || last === acrossEnd - 1
    const complete = !edge && !mask[base + (first - 1) * acrossStride] && !mask[base + (last + 1) * acrossStride]
    const index = (major - alongStart) * 2
    bands[index] = first
    bands[index + 1] = (last - first + 1) * (complete ? 1 : -1)
    if (edge) clipped = true
    if (!complete) continue
    const middle = (across.center(first) + across.center(last)) / 2
    const coordinate = along.center(major)
    verified.add((alongX ? coordinate : middle) - region.x, (alongX ? middle : coordinate) - region.y)
  }

  const coverageReason = (coverage: number, minimum: number): string =>
    `insufficient line coverage (${round(coverage)} < ${minimum})${clipped ? ' (matching band is clipped by the search region)' : ''}`
  const minCoverage = check.minCoverage ?? 0.6
  const refined = verified.fit(region)
  if (!refined) return coverageReason(0, minCoverage)
  const { center, direction, radians } = refined
  const [minX, maxX] = chordAxis(center.x, direction.x, region.x, right)
  const [minY, maxY] = chordAxis(center.y, direction.y, region.y, bottom)
  const from = Math.max(minX, minY), to = Math.min(maxX, maxY)
  const alongCenter = alongX ? center.x : center.y
  const alongDirection = alongX ? direction.x : direction.y
  if (Math.abs(alongDirection) < 0.5) return 'matching pixels have no consistent line orientation'
  let total = 0, supported = 0, supportStart = Infinity, supportEnd = -Infinity
  let low = Infinity, high = -Infinity
  for (let major = alongStart; major < alongEnd; major++) {
    const coordinate = along.center(major)
    const t = (coordinate - alongCenter) / alongDirection
    const onChord = t >= from && t <= to
    if (onChord) total++
    const index = (major - alongStart) * 2
    const length = bands[index + 1]!
    if (!length) continue
    const first = bands[index]!, last = first + Math.abs(length) - 1
    // Every visible match bounds thickness, including a partially observed band.
    for (const edge of [first, last]) {
      const cross = across.center(edge)
      const normal = alongX
        ? direction.x * (cross - center.y) - direction.y * (coordinate - center.x)
        : direction.x * (coordinate - center.y) - direction.y * (cross - center.x)
      low = Math.min(low, normal)
      high = Math.max(high, normal)
    }
    if (!onChord || length < 0) continue
    supported++
    supportStart = Math.min(supportStart, t)
    supportEnd = Math.max(supportEnd, t)
  }

  const coverage = total ? supported / total : 0
  if (coverage < minCoverage) return coverageReason(coverage, minCoverage)
  const supportLength = supported / ((alongX ? scale.x : scale.y) * Math.abs(alongDirection))
  const halfPixel = (Math.abs(direction.y) / scale.x + Math.abs(direction.x) / scale.y) / 2
  const band: [number, number] = [low - halfPixel, high + halfPixel]
  const thickness = band[1] - band[0]
  const maxThickness = check.maxThickness ?? 4
  if (thickness - maxThickness > roundoff(thickness, maxThickness)) return `matching band thickness ${round(thickness)} exceeds ${maxThickness} CSS px`
  const minimumSupport = Math.max(8, 2 * thickness)
  const availableSupport = Math.min(to - from, supportLength)
  if (supported < 2 || minimumSupport - availableSupport > roundoff(from, to, supportLength, minimumSupport)) {
    return 'insufficient straight-line support'
  }
  return {
    center, direction, start: supportStart, end: supportEnd, band,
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
    const passed = delta - check.angleTolerance <= roundoff(first.measurement.angle, check.angle)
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
  if (delta - check.parallelTolerance > roundoff(first.measurement.angle, second.measurement.angle)) {
    return { ...base, passed: false, reason: `guides differ in angle by ${round(delta)} degrees (tolerance ${check.parallelTolerance})` }
  }

  const sign = dot(first.direction, second.direction) < 0 ? -1 : 1
  const axis = { x: first.direction.x + sign * second.direction.x, y: first.direction.y + sign * second.direction.y }
  const axisLength = Math.hypot(axis.x, axis.y)
  axis.x /= axisLength
  axis.y /= axisLength
  const normal = { x: -axis.y, y: axis.x }
  const offsetAt = (guide: FittedGuide, position: number): number => dot(guide.center, normal)
    + (position - dot(guide.center, axis)) * dot(guide.direction, normal) / dot(guide.direction, axis)
  const separation = (position: number): number => offsetAt(second, position) - offsetAt(first, position)
  const extent = (guide: FittedGuide): [number, number] => {
    const center = dot(guide.center, axis), projection = dot(guide.direction, axis)
    const start = center + guide.start * projection, end = center + guide.end * projection
    return [Math.min(start, end), Math.max(start, end)]
  }
  const [start1, end1] = extent(first), [start2, end2] = extent(second)
  const sharedStart = Math.max(start1, start2), sharedEnd = Math.min(end1, end2)
  const sharedSupport = sharedStart <= sharedEnd
  const midpoint = sharedSupport ? (sharedStart + sharedEnd) / 2 : (dot(first.center, axis) + dot(second.center, axis)) / 2
  const spacing = Math.abs(separation(midpoint))
  const halfWidths = (first.measurement.thickness / Math.abs(dot(first.direction, axis))
    + second.measurement.thickness / Math.abs(dot(second.direction, axis))) / 2
  const overlaps = sharedSupport
    && (separation(sharedStart) * separation(sharedEnd) <= 0
      || Math.min(Math.abs(separation(sharedStart)), Math.abs(separation(sharedEnd))) <= halfWidths)
  if (spacing <= halfWidths || overlaps) return { ...base, passed: false, reason: 'guides do not form two distinct line bands' }
  let spacingRange: [number, number] | undefined
  if (!sharedSupport) {
    const possibleOffsets = (guide: FittedGuide, start: number, end: number) => {
      const projection = dot(guide.direction, axis)
      const edge1 = guide.band[0] / projection, edge2 = guide.band[1] / projection
      const low = Math.min(edge1, edge2), high = Math.max(edge1, edge2)
      // A centerline can meet either edge at each end of the measured support.
      // Its uncertainty grows by one projected band width per support length extrapolated.
      const outside = Math.max(start - midpoint, midpoint - end, 0)
      const uncertainty = (high - low) * outside / (end - start)
      const offset = offsetAt(guide, midpoint)
      return { low: offset + low - uncertainty, high: offset + high + uncertainty }
    }
    const band1 = possibleOffsets(first, start1, end1)
    const band2 = possibleOffsets(second, start2, end2)
    if (band1.low <= band2.high && band2.low <= band1.high) {
      return { ...base, passed: false, reason: 'disjoint support is consistent with a single line band' }
    }
    spacingRange = [
      Math.max(band2.low - band1.high, band1.low - band2.high),
      Math.max(band2.high - band1.low, band1.high - band2.low),
    ]
  }
  const difference = Math.abs(spacing - check.spacing)
  const [minSpacing, maxSpacing] = spacingRange ?? [spacing, spacing]
  const spacingRoundoff = roundoff(first.center.x, first.center.y, second.center.x, second.center.y, check.spacing, maxSpacing)
  const withinTolerance = !spacingRange
    || (check.spacing - minSpacing - check.spacingTolerance <= spacingRoundoff
      && maxSpacing - check.spacing - check.spacingTolerance <= spacingRoundoff)
  const passed = difference - check.spacingTolerance <= spacingRoundoff && withinTolerance
  const reason = !withinTolerance && spacingRange
    ? `spacing extrapolation range [${round(minSpacing)}, ${round(maxSpacing)}] falls outside ${check.spacing} ± ${check.spacingTolerance} CSS px`
    : `guide spacing ${round(spacing)} differed from ${check.spacing} by more than ${check.spacingTolerance} CSS px`
  return {
    ...base, passed, measuredSpacing: round(spacing),
    ...(spacingRange ? { spacingRange: [round(minSpacing), round(maxSpacing)] as [number, number] } : {}),
    ...(passed ? {} : { reason }),
  }
}
