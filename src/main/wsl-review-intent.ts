import { createHash } from 'node:crypto'
import type { WslHostPrompt } from './wsl-protocol.js'

/** Match a whole submission across the relay without sending the Linux log or prompt to Windows. */
export function reviewDigest(text: string): string | undefined {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!/^\/review-meeting(?:\s|$)/i.test(normalized)) return
  return createHash('sha256').update(normalized).digest('hex')
}

/** One per running Copilot PTY. Only the owning terminal's submit path can arm it.
 * The Linux log alone cannot authorize starting Windows programs. */
export class WslReviewIntent {
  private pending: { digest: string; expires: number; used: boolean } | undefined

  submit(text: string | null, now = Date.now()): void {
    const digest = text && reviewDigest(text)
    this.pending = digest ? { digest, expires: now + 5 * 60_000, used: false } : undefined
  }

  /** Consume before the first await. WslMeeting owns retries of the identical pending request. */
  take(prompt: WslHostPrompt): (() => boolean) | undefined {
    const intent = this.pending
    if (!intent || intent.used) return
    intent.used = true
    if (prompt.intent !== 'review-meeting' || intent.digest !== prompt.reviewDigest || Date.now() >= intent.expires) return
    // Freshness limits the first match. A slow checkout or patch consent can outlast that window.
    return () => this.pending === intent
  }
}
