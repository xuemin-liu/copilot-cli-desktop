export interface ToolWindowBounds { x: number; y: number; width: number; height: number }

export function readToolWindowBounds(input: unknown): ToolWindowBounds | null {
  if (!input || typeof input !== 'object') return null
  const { x, y, width, height } = input as ToolWindowBounds
  if (![x, y, width, height].every(Number.isSafeInteger) || Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000
    || width < 420 || height < 300 || width > 32_768 || height > 32_768) return null
  return { x, y, width, height }
}

export function fitToolWindow(bounds: ToolWindowBounds, area: ToolWindowBounds): ToolWindowBounds {
  const width = Math.max(420, Math.min(bounds.width, area.width))
  const height = Math.max(300, Math.min(bounds.height, area.height))
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
  return { x, y, width, height }
}
