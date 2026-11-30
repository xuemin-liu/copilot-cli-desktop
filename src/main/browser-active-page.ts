/** What a session's browser cursor offers to name the page it works on. */
export interface ActivePageCursor {
  active(): number
  validate(): void
}

/**
 * The page a session works on, for a check that runs later outside the session's async context, such as a
 * debugger event's handler: there an async-local cursor is gone, and reading it again would give the page the
 * panel shows instead. Gives null once the cursor is no longer valid, so the check fails closed without throwing.
 */
export function capturedActivePage(cursor: ActivePageCursor | undefined, fallback: () => number): () => number | null {
  return () => {
    try {
      if (!cursor) return fallback()
      cursor.validate()
      return cursor.active()
    } catch {
      return null
    }
  }
}
