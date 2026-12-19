import assert from 'node:assert/strict'
import test from 'node:test'
import { DaemonStateStore } from './daemon-state.js'
import type { DaemonState } from './runtime-state.js'

function heldWrite(status: 'starting' | 'restarting' = 'starting') {
  const initial: DaemonState = {
    version: 1, pid: 123, controlPort: 12345, token: 'fixture', workspace: 'workspace',
    status, processId: null, startedAt: new Date().toISOString(), error: null, warning: null,
  }
  let entered!: () => void
  let release!: () => void
  let reject!: (error: Error) => void
  const pending = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>((resolve, fail) => {
    release = resolve
    reject = fail
  })
  const writes: DaemonState[] = []
  const store = new DaemonStateStore(initial, async snapshot => {
    writes.push(snapshot)
    if (snapshot.status === 'running') {
      entered()
      await gate
    }
  })
  return { store, initial, writes, pending, release, reject }
}

for (const status of ['starting', 'restarting'] as const) {
  test(`${status} stays visible until the running state and PID have been saved`, async () => {
    const { store, initial, writes, pending, release } = heldWrite(status)
    const published = store.publishRunning(456, () => true)
    await pending
    assert.equal(store.current, initial)
    assert.equal(store.current.status, status)
    assert.equal(store.current.processId, null)
    release()
    assert.equal(await published, true)
    assert.deepEqual(store.current, { ...initial, status: 'running', processId: 456 })
    assert.deepEqual(writes, [store.current])
  })
}

for (const status of ['crashed', 'stopping'] as const) {
  test(`a newer ${status} state takes precedence over a pending running write`, async () => {
    const { store, writes, pending, release } = heldWrite()
    const published = store.publishRunning(456, () => true)
    await pending
    const superseding = store.update({ status, processId: null, error: status === 'crashed' ? 'unexpected exit' : null })
    const latest = store.current
    assert.equal(latest.status, status)
    assert.equal(latest.processId, null)
    // Give a writer that skipped the queue a chance to run before we release it.
    await Promise.resolve()
    assert.equal(writes.length, 1)
    release()
    assert.equal(await published, false)
    await superseding
    assert.equal(store.current, latest)
    assert.deepEqual(writes.map(state => state.status), ['running', status])
  })
}

test('a stop request cancels publication even before its queued state update', async () => {
  const { store, initial, pending, release } = heldWrite()
  let stopping = false
  const published = store.publishRunning(456, () => !stopping)
  await pending
  stopping = true
  release()
  assert.equal(await published, false)
  assert.equal(store.current, initial)
})

test('a failed running write keeps the PID private and allows the crash to be saved', async () => {
  const { store, initial, pending, reject, writes } = heldWrite()
  const published = store.publishRunning(456, () => true)
  await pending
  reject(new Error('disk full'))
  await assert.rejects(published, /disk full/)
  assert.equal(store.current, initial)
  await store.update({ status: 'crashed', processId: null, error: 'disk full' })
  assert.deepEqual(writes.map(state => state.status), ['running', 'crashed'])
  assert.equal(store.current.error, 'disk full')
})

test('a late write failure leaves the newer exit reason intact and its save queued', async () => {
  const { store, pending, reject, writes } = heldWrite('restarting')
  const published = store.publishRunning(456, () => true)
  await pending
  const exit = store.update({ status: 'crashed', processId: null, error: 'unexpected exit' })
  reject(new Error('disk full'))
  await assert.rejects(published, /disk full/)
  await exit
  assert.equal(store.current.error, 'unexpected exit')
  assert.equal(store.current.processId, null)
  assert.equal(writes.at(-1), store.current)
})
