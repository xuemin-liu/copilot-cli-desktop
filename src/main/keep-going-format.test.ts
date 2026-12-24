import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTimeOfDay } from '../renderer/keep-going-format.js'

test('session prompts apply daylight saving adjustments only on the target day', (t) => {
  const previous = process.env.TZ
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  process.env.TZ = 'America/Chicago'

  const monday = Date.parse('2026-03-09T02:30-05:00')
  assert.equal(nextTimeOfDay('02:30', Date.parse('2026-03-08T12:00:45.678-05:00')), monday)

  const afterGap = Date.parse('2026-03-08T03:30-05:00')
  assert.equal(nextTimeOfDay('02:30', Date.parse('2026-03-07T12:00-06:00')), afterGap)
  assert.equal(nextTimeOfDay('02:30', Date.parse('2026-03-08T03:15-05:00')), afterGap)
  assert.equal(nextTimeOfDay('02:30', afterGap), monday)

  const firstOccurrence = Date.parse('2026-11-01T01:30-05:00')
  assert.equal(nextTimeOfDay('01:30', Date.parse('2026-10-31T12:00-05:00')), firstOccurrence)
  assert.equal(nextTimeOfDay('01:30', firstOccurrence), Date.parse('2026-11-02T01:30-06:00'))
})

test('session prompt times must be valid and strictly in the future', () => {
  const today = new Date(2026, 11, 31, 9, 30).getTime()
  assert.equal(nextTimeOfDay('9:30', today - 1), today)
  assert.equal(nextTimeOfDay('09:30', today), new Date(2027, 0, 1, 9, 30).getTime())
  assert.equal(nextTimeOfDay('24:00', today), null)
  assert.equal(nextTimeOfDay('09:60', today), null)
  assert.equal(nextTimeOfDay('09:3', today), null)
})
