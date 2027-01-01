/** Only a single verified in-place text edit crosses the worker/renderer boundary. */
export interface PendingEdit {
  sessionId: string
  requestId: string
  revision: string
  root: string
  file: string
  before: string
  after: string
}

const MAX_TEXT = 64 * 1024

function plain(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value)
}

export function safeEditPath(value: unknown): value is string {
  return plain(value, 4096) && !!value && !/[\t\r\n]/.test(value)
}

export function editText(value: unknown): value is string {
  return plain(value, MAX_TEXT) && !/\r(?!\n)/.test(value)
    && Buffer.byteLength(value) <= MAX_TEXT && value.split('\n', 2002).length <= (value.endsWith('\n') ? 2001 : 2000)
}

/** A worker result must be a plain, bounded projection under this exact Linux root. */
export function validPendingEdit(value: unknown, sessionId: string, root: string): value is PendingEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 7) return false
  const edit = value as PendingEdit
  return edit.sessionId === sessionId && edit.root === root && safeEditPath(root) && root.startsWith('/')
    && typeof edit.requestId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(edit.requestId)
    && typeof edit.revision === 'string' && /^[\da-f]{64}$/.test(edit.revision)
    && safeEditPath(edit.file) && edit.file.startsWith(root.endsWith('/') ? root : root + '/')
    && !edit.file.slice(1).split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))
    && editText(edit.before) && editText(edit.after) && edit.before !== edit.after
}
