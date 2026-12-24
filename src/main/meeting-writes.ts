import { resolve } from 'node:path'

type Write = (id: string, path: string, text: string) => Promise<void>
interface Failure { text: string; due: number; delay: number; since: number }

/** Each meeting has one ordered stream of writes. Retain failed material only in memory.
 * Retrying behind a newer snapshot could roll it back, so retry only idle streams. */
export class MeetingWrites {
  private readonly pending = new Map<string, Promise<void>>()
  private readonly failures = new Map<string, Map<string, Failure>>()

  constructor(private readonly persist: Write, private readonly failed: (id: string) => void, private readonly now = Date.now) {}

  get(id: string): Promise<void> | undefined { return this.pending.get(id) }
  values(): IterableIterator<Promise<void>> { return this.pending.values() }
  hasFailure(id: string): boolean { return this.failures.has(id) }
  get needsRetry(): boolean { return this.failures.size > 0 }

  blocked(id: string): string | null {
    if (this.hasFailure(id)) return 'A meeting file could not be saved. Check disk space and write access. Desktop will retry automatically.'
    return this.pending.has(id) ? 'Waiting for meeting files to be saved.' : null
  }

  private enqueue(id: string, run: () => Promise<void>): Promise<void> {
    const next = (this.pending.get(id) ?? Promise.resolve()).then(run).finally(() => {
      if (this.pending.get(id) === next) this.pending.delete(id)
    })
    this.pending.set(id, next)
    return next
  }

  write(id: string, path: string, text: string): void {
    const target = resolve(path)
    this.enqueue(id, () => this.attempt(id, target, text))
  }

  private async attempt(id: string, target: string, text: string, retry?: Failure): Promise<void> {
    try {
      await this.persist(id, target, text)
    } catch {
      const files = this.failures.get(id) ?? new Map<string, Failure>()
      // A new snapshot (especially the final close) gets its own backoff and expiry.
      const firstFailure = !files.has(target)
      const delay = retry ? Math.min(30_000, retry.delay * 2) : 1_000
      const now = this.now()
      files.set(target, { text, due: now + delay, delay, since: retry?.since ?? now })
      this.failures.set(id, files)
      if (firstFailure) this.failed(id)
      return
    }
    const files = this.failures.get(id)
    files?.delete(target)
    if (files?.size === 0) this.failures.delete(id)
  }

  /** Called once per pump, including meetings without a ready Copilot tab. A later normal write
   * always goes after this batch. Stop the batch as soon as a newer write is queued. */
  retryDue(needed: (id: string) => boolean): void {
    const now = this.now()
    for (const [id, files] of this.failures) {
      if (this.pending.has(id)) continue
      if (!needed(id)) {
        // Give a final snapshot a chance to land even when closing removed the last queued item.
        for (const [path, failure] of files) if (now - failure.since >= 60_000) files.delete(path)
        if (!files.size) { this.failures.delete(id); continue }
      }
      if (![...files.values()].some(file => file.due <= now)) continue
      const batch = this.enqueue(id, async () => {
        for (const [path, file] of files) {
          if (this.pending.get(id) !== batch) break
          if (file.due <= now) await this.attempt(id, path, file.text, file)
        }
      })
    }
  }
}
