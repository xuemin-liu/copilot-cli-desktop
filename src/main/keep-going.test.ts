import assert from 'node:assert/strict'
import test from 'node:test'
import {
  KEEP_GOING_BUDGET, KEEP_GOING_MARKER, KeepGoingLoop, clampBudget, clampDelaySeconds, desktopNonceLine, keepGoingView, markerInFinal, nudgeText,
  type NudgeSettlement,
} from './keep-going.js'

const loop = (over: Partial<ConstructorParameters<typeof KeepGoingLoop>[0]> = {}): KeepGoingLoop => new KeepGoingLoop({
  tabId: 't', sessionId: 's', snapshot: 'x', delaySeconds: 60, budget: 10, message: '', assignment: null, now: 1_000, ...over,
})
const worked: NudgeSettlement = { matched: true, end: 'final', rootTool: true, finalMessage: 'Did item 2.' }

test('the nudge starts with its nonce line, names the marker, and asks for a task report only where one can be filed', () => {
  const plain = nudgeText('abc', false)
  assert.equal(plain.split('\n')[0], desktopNonceLine('keep going', 'abc'))
  assert.match(plain, new RegExp(KEEP_GOING_MARKER))
  assert.doesNotMatch(plain, /task-report/)
  const reporting = nudgeText('abc', true, 'Run the tests first.\u0007')
  assert.match(reporting, /task-report helper \(outcome ready, blocked, needs-input or failed\)/)
  assert.match(reporting, /\nRun the tests first\.\n/)
  assert.ok(!/\u0007/.test(reporting), 'control characters are removed')
  assert.ok(!markerInFinal(plain), 'the nudge itself mentions the marker only inside a sentence')
})

test('the marker counts only as a whole line of the final answer', () => {
  assert.equal(markerInFinal(null), false)
  assert.equal(markerInFinal('All done.\n  KEEP-GOING: DONE  '), true)
  assert.equal(markerInFinal('KEEP-GOING: DONE'), true)
  assert.equal(markerInFinal('I will say KEEP-GOING: DONE when finished.'), false)
  assert.equal(markerInFinal('`KEEP-GOING: DONE`'), false)
})

test('settings are clamped to their limits', () => {
  assert.deepEqual([clampDelaySeconds(5), clampDelaySeconds(90.4), clampDelaySeconds(1e9), clampDelaySeconds('x')], [20, 90, 3_600, 60])
  assert.deepEqual([clampBudget(0), clampBudget(12), clampBudget(500), clampBudget(undefined)], [1, 12, 50, 10])
})

test('the delay starts on idle, once, and a nudge in flight is never doubled', () => {
  const l = loop()
  assert.equal(l.isDue(10_000_000), false, 'nothing is due before the session is seen idle')
  l.idle(2_000)
  l.idle(50_000)
  assert.equal(l.dueAt, 62_000)
  assert.equal(l.isDue(61_999), false)
  assert.equal(l.isDue(62_000), true)
  l.backOff(62_000)
  assert.equal(l.isDue(62_000), false)
  assert.equal(l.isDue(67_000), true)
  l.began('d1')
  l.idle(70_000)
  assert.equal(l.dueAt, null, 'idle while a nudge is in flight does not schedule another')
  assert.equal(l.isDue(1e12), false)
  assert.equal(l.settle(worked, 80_000, false), null)
  assert.equal(l.dueAt, 140_000)
  assert.equal(l.used, 1)
  assert.deepEqual([l.nextRevision(), l.nextRevision()], ['1', '2'], 'every enqueue takes a new revision')
})

test('abort is read before a model error, then the marker, then no progress, then the budget', () => {
  const aborted = loop(); aborted.began('d')
  assert.equal(aborted.settle({ ...worked, end: 'abort' }, 0, false), 'interrupted')
  assert.equal(aborted.used, 0, 'an interrupted nudge is not counted')

  const failed = loop(); failed.began('d')
  assert.equal(failed.settle({ ...worked, end: 'error', finalMessage: KEEP_GOING_MARKER }, 0, false), 'model-error')

  const lost = loop(); lost.began('d')
  assert.equal(lost.settle({ ...worked, matched: false }, 0, false), 'lost')

  const done = loop(); done.began('d')
  assert.equal(done.settle({ ...worked, rootTool: false, finalMessage: `Finished.\n${KEEP_GOING_MARKER}` }, 0, false), 'marker')
  assert.equal(keepGoingView(done).stopLabel, 'The agent said its list is done.')

  const idle = loop()
  idle.began('a'); assert.equal(idle.settle({ ...worked, rootTool: false }, 0, false), null)
  idle.began('b'); assert.equal(idle.settle({ ...worked, rootTool: true }, 0, false), null, 'a tool resets the count')
  idle.began('c'); assert.equal(idle.settle({ ...worked, rootTool: false }, 0, false), null)
  idle.began('d'); assert.equal(idle.settle({ ...worked, rootTool: false }, 0, false), 'no-progress')

  const short = loop({ budget: 2 })
  short.began('a'); short.settle(worked, 0, false)
  short.began('b'); assert.equal(short.settle(worked, 0, false), 'budget')
  assert.equal(short.isDue(1e12), false)
})

test('the first stop wins; turning off mid-turn still counts the settled nudge', () => {
  const l = loop()
  l.began('d')
  assert.equal(l.stop('off'), 'off')
  assert.equal(l.inFlight, 'd', 'the turn owner stays until the interaction settles')
  assert.equal(l.settle({ ...worked, finalMessage: KEEP_GOING_MARKER }, 0, true), 'off')
  assert.equal(l.used, 1)
  assert.equal(l.reportPending, false)
  assert.equal(keepGoingView(l).needsAttention, false, 'a stop the person caused needs no attention')
  assert.equal(l.stop('paused'), 'off')
  assert.equal(l.stopSeq, 1)
})

test('a task report stops the loop only for its assignment, after enable, with a stopping outcome', () => {
  const l = loop({ assignment: { taskId: 'task', assignmentId: 'a1' }, now: 5_000 })
  assert.equal(l.reported('a2', 'ready', 6_000), false, 'another assignment')
  assert.equal(l.reported('a1', 'ready', 4_999), false, 'a report from before enable')
  assert.equal(l.reported('a1', 'working', 6_000), false, 'working never stops it')
  assert.equal(l.active, true)
  assert.equal(l.reported('a1', 'failed', 6_000), true)
  assert.equal(l.stopped, 'reported')
  assert.equal(keepGoingView(l).signals, 'report-and-marker')
  assert.equal(loop().reported('a1', 'ready', 1e12), false, 'a loop with no assignment ignores reports')
})

test('the marker without a report in a reporting session says the report is pending, until it arrives', () => {
  const l = loop({ assignment: { taskId: 'task', assignmentId: 'a1' } })
  l.began('d')
  l.settle({ ...worked, finalMessage: KEEP_GOING_MARKER }, 0, true)
  assert.equal(keepGoingView(l).stopLabel, 'The agent said its list is done; its task report is pending.')
  l.reported('a1', 'ready', 2_000)
  assert.equal(keepGoingView(l).stopLabel, 'The agent said its list is done.')
  assert.equal(l.stopped, 'marker')
})

test('Allow more lifts only a budget stop, by a step, up to the ceiling', () => {
  const l = loop({ budget: 45 })
  for (let n = 0; n < 45; n++) { l.began(String(n)); l.settle(worked, 0, false) }
  assert.equal(l.stopped, 'budget')
  assert.equal(l.allowMore(), true)
  assert.deepEqual([l.stopped, l.budget], [null, KEEP_GOING_BUDGET.ceiling])
  assert.equal(l.allowMore(), false, 'at the ceiling')
  const other = loop(); other.stop('marker')
  assert.equal(other.allowMore(), false, 'any other stop is final')
})

test('a run whose process ended cannot be renewed with Allow more', () => {
  const loop = new KeepGoingLoop({ tabId: 't', sessionId: 's', snapshot: 'x', delaySeconds: 60, budget: 10, message: '', assignment: null, now: 0 })
  loop.stop('budget')
  assert.equal(keepGoingView(loop).canAllowMore, true)
  loop.renewable = false
  assert.equal(keepGoingView(loop).canAllowMore, false)
  assert.equal(loop.allowMore(), false)
  assert.equal(loop.stopped, 'budget')
})
