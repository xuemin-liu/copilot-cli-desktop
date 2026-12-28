import assert from 'node:assert/strict'
import test from 'node:test'
import { formatMeetingSeatTimeout, meetingSeatOverride, meetingSeatTimeoutMs } from './meeting-settings.js'

test('meeting seat overrides preserve millisecond precision and fall back to the saved minutes', () => {
  assert.equal(meetingSeatOverride(undefined), null)
  assert.equal(meetingSeatTimeoutMs(6, null), 360_000)
  for (const raw of ['', ' ', '999.9', '3600001', 'invalid', 'Infinity', 'NaN', '-60000']) {
    const override = meetingSeatOverride(raw)
    assert.equal(override, 'invalid')
    assert.equal(meetingSeatTimeoutMs(7, override), 420_000)
  }
  for (const raw of ['1000', ' 1500.5 ', '8e3', '150000', '3600000']) {
    const override = meetingSeatOverride(raw)
    assert.equal(override, Number(raw))
    assert.equal(meetingSeatTimeoutMs(4, override), Number(raw))
  }
})

test('meeting timeout messages describe the actual limit without rounding', () => {
  assert.equal(formatMeetingSeatTimeout(1_000), '1 second')
  assert.equal(formatMeetingSeatTimeout(1_500.5), '1500.5 ms')
  assert.equal(formatMeetingSeatTimeout(60_000), '1 minute')
  assert.equal(formatMeetingSeatTimeout(150_000), '150 seconds')
  assert.equal(formatMeetingSeatTimeout(240_000), '4 minutes')
})
