import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { MeetingWrites } from './meeting-writes.js'

test('a failed path retries once per deadline with capped backoff, independent of other paths and meetings', async () => {
  let now = 0
  let fail = true
  const notices: string[] = []
  const saved: string[] = []
  const writes = new MeetingWrites(async (_, path, text) => {
    saved.push(text)
    if (fail && path === resolve('post.md')) throw new Error('private path')
  }, id => notices.push(id), () => now)
  writes.write('A', 'post.md', 'material')
  writes.write('A', 'meeting.json', 'state')
  writes.write('B', 'meeting.json', 'other')
  await Promise.all(writes.values())
  assert.equal(writes.blocked('B'), null)
  assert.match(writes.blocked('A')!, /retry/)
  assert.doesNotMatch(writes.blocked('A')!, /private path|material/)
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    now += delay - 1
    writes.retryDue(() => true)
    assert.equal(writes.get('A'), undefined)
    now++
    const count = saved.length
    writes.retryDue(() => true)
    writes.retryDue(() => true)
    await writes.get('A')
    assert.equal(saved.length, count + 1)
    assert.equal(saved.at(-1), 'material')
  }
  fail = false
  now += 30000
  writes.retryDue(() => true)
  await writes.get('A')
  assert.equal(writes.blocked('A'), null)
  assert.deepEqual(notices, ['A'])
  assert.equal(writes.needsRetry, false)
})

test('a newer snapshot supersedes a queued retry and a recovered meeting releases its write state', async () => {
  let now = 0
  const attempts: string[] = []
  const writes = new MeetingWrites(async (_, __, text) => {
    attempts.push(text)
    if (!now) throw new Error('full')
  }, () => {}, () => now)
  writes.write('A', './meeting.json', 'old')
  await writes.get('A')
  now = 1000
  writes.retryDue(() => true)
  writes.write('A', resolve('meeting.json'), 'new')
  await writes.get('A')
  assert.deepEqual(attempts, ['old', 'new'])
  assert.equal(writes.blocked('A'), null)
  assert.equal([...writes.values()].length, 0)
})

for (const closeAt of [32_000, 62_000]) test('a failed close gets its own retries after an outage lasting ' + closeAt + ' ms', async () => {
  let now = 0
  let writable = false
  let persisted = 'waiting'
  const attempts: string[] = []
  const writes = new MeetingWrites(async (_, __, text) => {
    attempts.push(text)
    if (!writable) throw new Error('disk full')
    persisted = text
  }, () => {}, () => now)
  writes.write('A', 'meeting.json', 'active')
  await writes.get('A')
  for (const due of [1000, 3000, 7000, 15000, 31000, 61000]) {
    if (due >= closeAt) break
    now = due
    writes.retryDue(() => true)
    await writes.get('A')
  }
  now = closeAt
  writes.write('A', 'meeting.json', 'closed')
  await writes.get('A')
  assert.equal(persisted, 'waiting')
  writable = true
  now += 1000
  writes.retryDue(() => false)
  await writes.get('A')
  assert.deepEqual(attempts.slice(-2), ['closed', 'closed'])
  assert.equal(persisted, 'closed')
  assert.equal(writes.needsRetry, false)
})

test('an abandoned meeting gets a retry for its last snapshot without retaining failed material indefinitely', async () => {
  let now = 0
  let attempts = 0
  const writes = new MeetingWrites(async () => { attempts++; throw new Error() }, () => {}, () => now)
  writes.write('A', 'meeting.json', 'final')
  await writes.get('A')
  now = 1000
  writes.retryDue(() => false)
  await writes.get('A')
  assert.equal(attempts, 2)
  now = 60000
  writes.retryDue(() => false)
  assert.equal(writes.needsRetry, false)
})
