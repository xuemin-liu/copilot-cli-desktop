import type { DesktopNativeWindow } from './desktop-native-types.js'
import { intersectRect, sameRect, screenRectToFrame, subtractRects, type DesktopFrameGeometry, type DesktopRect } from './desktop-control-rules.js'

type Instance = Pick<DesktopNativeWindow, 'id' | 'pid' | 'processCreated'>
export type WindowPosition = Instance & Pick<DesktopNativeWindow, 'bounds' | 'owner'> & { opaque: boolean }

export function sameInstance(a: Instance | undefined, b: Instance): boolean {
  return !!a && !!a.processCreated && a.id === b.id && a.pid === b.pid && a.processCreated === b.processCreated
}

/** A grant to the program does not make a second document a popup of the first.
 * Walk up from the candidate, never down from a common (possibly hidden) owner. */
export function belongsToWindow(candidate: DesktopNativeWindow, target: DesktopNativeWindow,
  windows: readonly DesktopNativeWindow[], eligible: (window: DesktopNativeWindow) => boolean): boolean {
  if (!target.processCreated || target.minimized || target.clickThrough || !eligible(target)) return false
  if (candidate.id === target.id) return sameInstance(candidate, target)
  // A packaged frame's HWND belongs to the frame host, but the reported PID identifies its hosted app.
  if (target.aumid) return false
  let current: DesktopNativeWindow | undefined = candidate
  const seen = new Set<string>()
  while (current && current.owner && seen.size < 32 && !seen.has(current.id)) {
    if (current.pid !== target.pid || current.processCreated !== target.processCreated ||
        current.minimized || current.clickThrough || !eligible(current)) return false
    if (current.owner === target.id) return true
    seen.add(current.id)
    const parent: string = current.owner
    current = windows.find(window => window.id === parent)
  }
  return false
}

/** An async display capture can race a focus change. Ignore the desktop behind
 * the target, but discard a crop if the stack over it changed during capture. */
export function sameWindowStack(before: WindowPosition[], after: WindowPosition[], id: string, bounds: DesktopRect): boolean {
  const stack = (layout: WindowPosition[]): WindowPosition[] => {
    const index = layout.findIndex(window => window.id === id)
    return layout.slice(0, index + 1).filter(window => intersectRect(window.bounds, bounds))
  }
  const first = stack(before)
  const second = stack(after)
  return first.length > 0 && first.length === second.length && first.every((entry, i) => {
    const other = second[i]!
    // Even an unidentifiable covering window can stay in place: its area is masked.
    return entry.id === other.id && entry.pid === other.pid && entry.processCreated === other.processCreated &&
      entry.owner === other.owner && sameRect(entry.bounds, other.bounds)
  })
}

/** Count the union of masks in the returned PNG, including outward rounding on scaled displays. */
export function windowCoverage(frame: DesktopFrameGeometry, blank: DesktopRect[]) {
  const area = frame.width * frame.height
  const visible = subtractRects({ x: 0, y: 0, width: frame.width, height: frame.height },
    blank.map(rect => screenRectToFrame(frame, rect))).reduce((sum, rect) => sum + rect.width * rect.height, 0)
  return {
    coverage: visible === area ? 'clear' : visible === 0 ? 'full' : 'partial',
    maskedPixels: area - visible,
    ...(visible < area ? { hint: 'Part of this window is hidden. Focus its window id, verify it came to the front, then take a fresh screenshot.' } : {}),
  }
}
