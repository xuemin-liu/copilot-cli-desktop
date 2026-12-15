import type { BrowserTestStep } from './browser-test-plan.js'

/** Semantic canvas regions (data-test-regions): diagnostics and the arithmetic between a resolved region and input points. */

export const PAGE_NOT_PAINTING = 'Page is not painting. Show the page and retry the test.'

export type CanvasRegionCode = 'page-not-painting' | 'no-regions' | 'invalid-regions' | 'missing-region' | 'region-too-small' | 'clipped-region'
  | 'covered-region' | 'region-path-outside' | 'unsupported-canvas' | 'unsupported-canvas-fit' | 'canvas-replaced' | 'stale-geometry'
  | 'hidden-canvas' | 'ambiguous-canvas' | 'top-layer-unavailable'

export interface RegionRect { x: number; y: number; width: number; height: number }
/** What resolving a named region reports: its bounds and the canvas content box, both in top-viewport CSS pixels. */
export interface ResolvedRegion { name: string; bounds: RegionRect; content: RegionRect }

const REINSPECT = 'Inspect the canvas region again; the step is never retried automatically.'

/** A failure message for a region code. Only harness text and the plan's own region name appear in it. */
export function canvasRegionMessage(code: string, name: string | undefined, reason?: string): string {
  const region = name ? `canvas region "${name}"` : 'canvas region'
  switch (code) {
    case 'page-not-painting': return PAGE_NOT_PAINTING
    case 'no-regions': return 'The canvas publishes no data-test-regions attribute.'
    case 'invalid-regions': return `The canvas data-test-regions attribute is invalid${reason ? `: ${reason}` : '.'} No region of it is used.`
    case 'missing-region': return `The canvas publishes no region named "${name ?? ''}".`
    case 'region-too-small': return `The ${region} is smaller than one CSS pixel at the canvas's current size.`
    case 'clipped-region': return `Part of the ${region} is clipped by the viewport, an ancestor or the canvas's rounded edge. Bring the region into view or choose an inset region, then inspect it again.`
    case 'covered-region': return `The ${region} is covered at the input point; covers are never bypassed.`
    case 'region-path-outside': return `A point of the step is outside the ${region} (first point) or outside the canvas content box.`
    case 'unsupported-canvas': return 'Canvas regions need exactly one public canvas without transforms, clip paths, masks or zero opacity.'
    case 'unsupported-canvas-fit': return 'The canvas object-fit crops or letterboxes its bitmap, so region fractions would not map onto it.'
    case 'canvas-replaced': return `The canvas was replaced during the step. ${REINSPECT}`
    case 'stale-geometry': return `The ${region} moved, resized or changed since it was resolved. ${REINSPECT}`
    case 'hidden-canvas': return 'No visible canvas matches the target.'
    case 'ambiguous-canvas': return 'More than one visible element matches the canvas target. Refine the selector.'
    case 'top-layer-unavailable': return 'The browser could not resolve the top layer to check clipping. Retry the inspection.'
    default: return `The ${region} is unavailable.`
  }
}

/** Whether two rectangles match within a tolerance on every edge, in CSS pixels. */
export function sameRegionBounds(a: RegionRect, b: RegionRect, tolerance = 0.5): boolean {
  return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance
    && Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance
}

/**
 * The input point for a region step, as an offset from the canvas content box (CSS pixels). `offset` is a drag path point
 * relative to the region's top-left; without it the point is the step's relativePoint within the region, or its center.
 */
export function regionCanvasPoint(region: ResolvedRegion, step: Pick<BrowserTestStep, 'relativePoint'>, offset?: { x: number; y: number } | null): { x: number; y: number } {
  const left = region.bounds.x - region.content.x, top = region.bounds.y - region.content.y
  if (offset) return { x: left + offset.x, y: top + offset.y }
  const fraction = step.relativePoint ?? { x: 0.5, y: 0.5 }
  return { x: left + fraction.x * region.bounds.width, y: top + fraction.y * region.bounds.height }
}

/** A drag starts inside its region and every path point stays inside the canvas content box. Returns the first bad point index. */
export function regionPathOutside(region: ResolvedRegion, path: readonly { x: number; y: number }[]): number | null {
  for (const [index, offset] of path.entries()) {
    if (index === 0 && !(offset.x >= 0 && offset.y >= 0 && offset.x < region.bounds.width && offset.y < region.bounds.height)) return 0
    const point = regionCanvasPoint(region, {}, offset)
    if (!(point.x >= 0 && point.y >= 0 && point.x < region.content.width && point.y < region.content.height)) return index
  }
  return null
}
