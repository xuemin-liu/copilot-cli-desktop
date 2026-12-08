import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { WindowsDesktopNative, type DesktopNativeWorker } from './desktop-native.js'

/** A worker that answers every request it is sent, and can be told to refuse the next send the way postMessage does. */
class FakeWorker extends EventEmitter {
  refuseNext = false
  terminated = 0
  sent: unknown[] = []
  postMessage(message: unknown): void {
    if (this.refuseNext) { this.refuseNext = false; throw new DOMException('could not be cloned', 'DataCloneError') }
    this.sent.push(message)
    const { id } = message as { id: number }
    queueMicrotask(() => this.emit('message', { id, ok: true, value: { x: 1, y: 2 } }))
  }
  unref(): void {}
  async terminate(): Promise<number> { this.terminated++; this.emit('exit', 1); return 1 }
}

test('a request that cannot be sent fails at once and leaves the worker running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const workers: FakeWorker[] = []
  const native = new WindowsDesktopNative(() => { const worker = new FakeWorker(); workers.push(worker); return worker as unknown as DesktopNativeWorker })
  assert.deepEqual(await native.cursor(), { x: 1, y: 2 })
  workers[0]!.refuseNext = true
  await assert.rejects(native.cursor(), (error: Error) => error.name === 'DataCloneError')
  // Before the fix, the timer armed for the failed send would end the healthy worker here.
  t.mock.timers.tick(10_000)
  assert.equal(workers[0]!.terminated, 0, 'the worker was not ended for a send that never reached it')
  assert.deepEqual(await native.cursor(), { x: 1, y: 2 })
  assert.equal(workers.length, 1, 'the same worker answered the next request')
  await native.dispose()
})
