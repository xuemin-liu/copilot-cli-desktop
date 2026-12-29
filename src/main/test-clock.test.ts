import assert from 'node:assert/strict'
import test from 'node:test'
import { passTime, resetTestClock } from './fixtures/test-clock.js'

test('passTime moves the clock on without waiting, and a reset goes back to the real time', async () => {
  const started = performance.now(), before = Date.now()
  await passTime(60_000)
  const real = performance.now() - started
  assert.ok(real < 30_000, `waited ${real} ms`)
  const moved = Date.now() - before
  assert.ok(moved >= 59_900, `the clock moved ${moved} ms`)
  assert.ok(Math.abs(new Date().getTime() - Date.now()) < 1_000, 'new Date() shows the same time')
  assert.ok(Math.abs(Date.parse(Date()) - Date.now()) < 5_000, 'so does Date() without new')
  resetTestClock()
  assert.ok(Date.now() - before < 30_000)
})

test('a timer that is due first runs before the clock moves, even when the process stalls', async () => {
  const before = Date.now()
  let soon = 0, late = false
  setTimeout(() => { const end = performance.now() + 600; while (performance.now() < end); }, 10)
  setTimeout(() => { soon = Date.now() }, 300)
  const timer = setTimeout(() => { late = true }, 30_000)
  await passTime(60_000)
  clearTimeout(timer)
  assert.ok(soon > 0 && soon - before < 30_000, 'the short timer saw the time before the move')
  assert.equal(late, false, 'a later timer stays on real time')
  resetTestClock()
})

test('given dates and date checks work as before', () => {
  assert.equal(new Date(5).getTime(), 5)
  assert.equal(new Date('2026-01-02T03:04:05.000Z').toISOString(), '2026-01-02T03:04:05.000Z')
  assert.equal(new Date(2026, 0, 2).getMonth(), 0)
  assert.equal(Date.parse('1970-01-01T00:00:01Z'), 1_000)
  assert.ok(new Date() instanceof Date)
  assert.ok(structuredClone(new Date(7)) instanceof Date)
})

test('a mocked Date works on top of a moved clock, and passTime refuses to run under it', async t => {
  await passTime(60_000)
  const moved = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: moved })
  t.mock.timers.tick(5_000)
  assert.equal(Date.now(), moved + 5_000)
  await assert.rejects(passTime(60_000), /Another mock has replaced Date/)
  t.mock.timers.reset()
  assert.ok(Date.now() >= moved && Date.now() - moved < 30_000, 'the moved clock is back')
  resetTestClock()
})
