import type { WslHostPrompt } from './wsl-protocol.js'

/** One per Desktop-launched Copilot PTY. Ask off trusts this session to request reviewers,
 * even for history, edited commands and follow-ups. The Linux classifier routes requests,
 * it cannot prove what the person typed. WslMeeting enforces one start per active offset. */
export class WslReviewIntent {
  private generation = 0

  invalidate(): void { this.generation++ }

  capture(intent: WslHostPrompt['intent'], ask: boolean) {
    if (intent !== 'review-meeting' && intent !== 'other' && intent !== 'review-and-fix-local') return
    const generation = this.generation
    return {
      quiet: intent !== 'review-and-fix-local' && !ask,
      current: () => generation === this.generation,
    }
  }
}
