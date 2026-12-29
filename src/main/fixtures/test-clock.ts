/**
 * The clock of the main lifecycle tests. The app waits for quiet by comparing times: two seconds without a key, or 1.5 seconds
 * without terminal output. A test that only has to get past such a wait moves this clock forward instead of sleeping.
 *
 * Timers, files and other processes keep the computer's time, so after a move a file that a test writes looks older to the app
 * than it is. Where the app compares a file's time with its own clock, set it from `new Date()` (see `writeSessionName`).
 */
const RealDate = Date
const TIMERS_MS = 350
const AFTER_MS = 50
let ahead = 0

const now = (): number => RealDate.now() + ahead
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// Installed once and never swapped, because the app keeps references to `Date.now`.
globalThis.Date = new Proxy(RealDate, {
  apply: () => new RealDate(now()).toString(),
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now()]) as Date,
  get: (target, key) => key === 'now' ? now : Reflect.get(target, key) as unknown,
})

/** Back to the computer's time. Every lifecycle test starts and ends with it. */
export function resetTestClock(): void { ahead = 0 }

/**
 * Lets `ms` pass for everything that compares times, in about 400 ms at most. App timers of up to 350 ms that are already
 * running, such as the delayed Enter after a paste, fire before the clock moves, even when the process stalls: Node runs timers
 * in the order they are due.
 *
 * Only for a wait that is followed by something the test does itself. Use `pause` to check that nothing happens by itself, as a
 * later timer does not fire here, and never call this while something with a deadline is under way, such as a `waitFor`.
 */
export async function passTime(ms: number): Promise<void> {
  if (Date.now !== now) throw new Error('Another mock has replaced Date, so passTime cannot move the clock')
  if (ms <= TIMERS_MS + AFTER_MS) return sleep(ms)
  await sleep(TIMERS_MS)
  ahead += ms - TIMERS_MS - AFTER_MS
  await sleep(AFTER_MS)
}
