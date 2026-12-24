/** What a WSL question returns when it was closed, or its request ended, before the person's answer could count. */
export const WSL_QUESTION_CLOSED = -1

/**
 * Closes a question whose request is gone, so it does not hold up the next one. `alive` is sampled, and only two stale
 * samples in a row abort: a value caught mid-change closes nothing. Pass what ends a request for good. A caller between two
 * retries is not gone.
 */
export function watchQuestion(alive: () => boolean, everyMs = 500): { signal: AbortSignal; stop(): void } {
  const controller = new AbortController()
  let stale = 0
  const timer = setInterval(() => {
    let live = false
    try { live = alive() } catch { /* a request that cannot be checked is not live */ }
    stale = live ? 0 : stale + 1
    if (stale < 2) return
    clearInterval(timer)
    controller.abort()
  }, everyMs)
  return { signal: controller.signal, stop: () => clearInterval(timer) }
}
