import type { RecordingSummary } from './browser-recording.js'

export interface BrowserConsoleEntry {
  id: number
  pageId: number
  timestamp: string
  level: string
  message: string
  source: string
  line: number
  /** Consecutive identical messages are kept once: how many arrived, and the sequence number and time of the last. */
  count?: number
  lastId?: number
  lastTimestamp?: string
}

export interface BrowserNetworkEntry {
  id: string
  pageId: number
  timestamp: string
  method: string
  url: string
  resourceType: string
  status: number | null
  durationMs: number | null
  error: string | null
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string[]>
  redirects: string[]
}

export interface BrowserSitePermission { id: number; origin: string; permission: string; label: string; decision: 'allow' | 'block' }

export type BrowserViewMode = 'page' | 'console' | 'network' | 'devtools' | 'activity'
export type BrowserCaptureSetting = 'record-console' | 'record-network' | 'preserve-console' | 'preserve-network'

export interface BrowserDebugState {
  testing?: import('./browser-test-plan.js').BrowserTestState
  view: BrowserViewMode
  recordingConsole: boolean
  recordingNetwork: boolean
  preserveConsole: boolean
  preserveNetwork: boolean
  activePageId: number
  zoomFactor: number
  /** `window` marks a page that opened in its own popup window instead of a tab; `error` is that page's own error. */
  pages: { id: number; title: string; url: string; window?: boolean; error?: string }[]
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  devtools: boolean
  error: string | null
  /** Set when `error` belongs to a page in its own popup window rather than to the selected page. Only the desktop
   * names that page, from `pages`: titles stay out of CLI metadata. */
  errorPageId?: number
  console: BrowserConsoleEntry[]
  network: BrowserNetworkEntry[]
  sitePermissions: BrowserSitePermission[]
  /** A JavaScript dialog is holding a page (`pageId`, normally the selected one) until the user answers it. */
  dialog?: { type: string; message: string; pageId: number }
  /** Find in page for the selected page; absent when no search is active. */
  find?: { query: string; matches: number; active: number }
  /** Recently visited pages (address only, no query or fragment), newest first, for the address bar suggestions. */
  history: string[]
  /** Workflow recording for the panel's own session; the desktop adds it per panel, and it is never sent to a CLI. */
  recording?: BrowserRecordingState
  /** Local Overrides for the selected page; absent until it has been read. */
  overrides?: BrowserOverridesState
  /** A page's certificate was refused and the user has not answered: the selected page's, otherwise a popup window's.
   * Only the user answers it, so it stays out of CLI metadata. */
  certificateWarning?: BrowserCertificateWarning
  /** The user proceeded past a certificate warning for the selected page's host. */
  certificateBypass?: boolean
}

export interface BrowserCertificateWarning {
  id: number
  pageId: number
  host: string
  error: string
  issuer: string
  subject: string
  fingerprint: string
}

export interface BrowserOverridesState {
  /** Whether Local Overrides is enabled in DevTools. */
  enabled: boolean
  /** The overrides folder DevTools uses, as a local path. */
  folder: string | null
  /** Whether the selected page's DevTools is running, shown or hidden. Overrides apply to a page only while it is. */
  devtools: boolean
  /** Shared by every session's browser, or this session's own. */
  scope: 'shared' | 'session' | 'project'
}

export interface BrowserBounds { x: number; y: number; width: number; height: number }

/** What a browser panel shows about workflow recording. */
export interface BrowserRecordingState {
  /** The panel owner's running recording. */
  active: RecordingSummary | null
  /** Another session is recording in this project's browser. */
  busy: boolean
  /** The owner's newest stopped recording, waiting for review. */
  review: RecordingSummary | null
  /** The owner is a session the recording can be shared with (not a workspace tab with no session in front). */
  canShare: boolean
}
