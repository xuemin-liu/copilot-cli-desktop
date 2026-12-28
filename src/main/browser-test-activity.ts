/** The session is supplied by the request's bridge, never by the page or the test plan. */
export interface TestSession {
  id: string
  title(): string | undefined
}

export function browserTestLabel(title?: string): string {
  const name = title?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80)
  return name ? `Agent test running · ${name}` : 'Agent test running'
}

/** One reader admits one run at a time. Its page can stop being live well before report cleanup finishes. */
export class BrowserTestActivity {
  private run: { pageId: number; session: TestSession | undefined; active(): boolean; end(): void } | null = null

  constructor(private readonly changed: () => void) {}

  start(pageId: number, signal: AbortSignal, active: () => boolean, session?: TestSession): () => void {
    if (signal.aborted) return () => {}
    // The response can close normally after another run has started on the very same page.
    const end = (): void => {
      if (this.run?.end !== end) return
      signal.removeEventListener('abort', end)
      this.run = null
      this.changed()
    }
    this.run = { pageId, session, active, end }
    signal.addEventListener('abort', end, { once: true })
    this.changed()
    return end
  }

  clear(pageId?: number): void {
    if (pageId === undefined || this.run?.pageId === pageId) this.run?.end()
  }

  get current(): { pageId: number; session: TestSession | undefined } | null {
    const run = this.run
    if (!run) return null
    // A revoked cursor must stay revoked, even if the user switches straight back to this page.
    if (!run.active()) { run.end(); return null }
    return { pageId: run.pageId, session: run.session }
  }
}
