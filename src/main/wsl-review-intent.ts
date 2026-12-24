import type { WslHostPrompt } from './wsl-protocol.js'

/** A later terminal submission or settings edit cancels a pending launch. Once open, the
 * meeting owns its approved roster. Revocation and loss of MCP still block future snapshots. */
export function localReviewGuards(authorized: () => boolean, unchanged: () => boolean, turn?: { current(): boolean }) {
  return { opening: () => authorized() && unchanged() && (!turn || turn.current()), meeting: authorized }
}

/** Bind a pending launch to the current Copilot submission. */
export class WslReviewIntent {
  private generation = 0

  invalidate(): void { this.generation++ }

  capture(intent: WslHostPrompt['intent']) {
    if (intent !== 'review-meeting' && intent !== 'other' && intent !== 'review-and-fix-local') return
    const generation = this.generation
    return {
      current: () => generation === this.generation,
    }
  }
}
