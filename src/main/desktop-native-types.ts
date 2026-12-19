import type { DesktopRect } from './desktop-control-rules.js'

/** A visible top-level window, in z-order (front first), as the native layer reports it. Bounds are physical pixels. */
export interface DesktopNativeWindow {
  id: string
  pid: number
  /** Exact Windows FILETIME for the process represented by pid, including hosted apps. */
  processCreated: string | null
  title: string
  className: string
  bounds: DesktopRect
  minimized: boolean
  /** Input passes through it (layered and transparent), as for the app's own on-screen banner. */
  clickThrough: boolean
  toolWindow: boolean
  owner: string | null
  /** A desktop program's full path; null for a packaged app or when it could not be read. */
  programPath: string | null
  /** A packaged app's AppUserModelID, read from the process behind ApplicationFrameHost. */
  aumid: string | null
  elevated: boolean | null
  /**
   * True only when the window is known to hide everything behind its frame: it is not layered, not click-through,
   * not drawn straight to the compositor (which may blend with what is behind) and has no window region (a shaped
   * window). Missing or false means "may show what is behind it", which is how every unknown case is treated.
   */
  opaque?: boolean | undefined
}

/** The focused control: its process, whether it is a password field, and its UI Automation runtime id. */
export interface DesktopNativeFocus { pid: number | null; password: boolean | null; id: string | null }

export type DesktopNativeRequest =
  | { op: 'windows' }
  | { op: 'foreground' }
  | { op: 'focus'; id: string }
  | { op: 'cursor' }
  | { op: 'move'; x: number; y: number }
  | { op: 'click'; x: number; y: number; button: 'left' | 'right' | 'middle'; count: number }
  | { op: 'drag'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { op: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { op: 'key'; vks: number[] }
  | { op: 'type'; text: string }
  | { op: 'focused' }
  | { op: 'desktop' }
