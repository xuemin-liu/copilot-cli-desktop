import assert from 'node:assert/strict'
import test from 'node:test'
import { GitNotesReads } from './git-notes-reads.js'
import { GIT_SUBSCRIPTION_MISSING, type GitProjectView } from './git-types.js'

const FOLDER = '/repo'

function fixture() {
  const state = { id: 'repo-1', opened: [] as number[], closed: [] as number[], open: async () => {} }
  const reads = new GitNotesReads({
    openReads: async (_profile, subscriber) => {
      state.opened.push(subscriber)
      await state.open()
      return { repos: [{ id: state.id, folder: FOLDER }] } as GitProjectView
    },
    closeReads: (_profile, subscriber) => { state.closed.push(subscriber) },
  })
  return { state, reads }
}

test('requests in one workspace share a reader that no window can own, until the last one ends', async () => {
  const { state, reads } = fixture()
  const first = reads.hold('one')
  const second = reads.hold('one')
  const other = reads.hold('two')
  assert.deepEqual(await first.read(FOLDER, async (subscriber, repo) => [subscriber, repo]), [-1, 'repo-1'])
  await second.read(FOLDER, async () => undefined)
  assert.deepEqual(state.opened, [-1, -2])
  first.release()
  first.release()
  assert.deepEqual(state.closed, [])
  await assert.rejects(first.read(FOLDER, async () => undefined), /has ended/)
  second.release()
  other.release()
  assert.deepEqual(state.closed, [-1, -2])
  reads.hold('one').release()
  assert.deepEqual(state.opened, [-1, -2, -3], 'a later request starts afresh')
})

test('a reader finds its repository again by folder after a lost connection, once', async () => {
  const { state, reads } = fixture()
  const reader = reads.hold('one')
  await reader.read(FOLDER, async () => undefined)
  state.id = 'repo-9'
  const seen: string[] = []
  const work = async (_subscriber: number, repo: string) => {
    seen.push(repo)
    if (repo === 'repo-1') throw new Error('Error in the worker: ' + GIT_SUBSCRIPTION_MISSING)
    return repo
  }
  assert.equal(await reader.read(FOLDER, work), 'repo-9')
  assert.deepEqual(seen, ['repo-1', 'repo-9'])
  assert.equal(state.opened.length, 2)
  await assert.rejects(reader.read('/elsewhere', work), /no longer available/)
  assert.equal(state.opened.length, 3, 'one more look, then it gives up')
  let calls = 0
  await assert.rejects(reader.read(FOLDER, async () => { calls++; throw new Error('The diff is too large') }), /too large/)
  assert.equal(calls, 1, 'other failures are not repeated')
  reader.release()
})

test('a failed start is tried again by the read that needs it', async () => {
  const { state, reads } = fixture()
  state.open = async () => { throw new Error('WSL disconnected. Reopen the tab to reconnect.') }
  const reader = reads.hold('one')
  await assert.rejects(reader.read(FOLDER, async () => undefined), /disconnected/)
  state.open = async () => {}
  assert.equal(await reader.read(FOLDER, async (_subscriber, repo) => repo), 'repo-1')
  reader.release()
})

test('a request that ends while its connection starts leaves nothing open', async () => {
  const { state, reads } = fixture()
  let started!: () => void
  state.open = () => new Promise<void>(resolve => { started = resolve })
  const reader = reads.hold('one')
  const reading = assert.rejects(reader.read(FOLDER, async () => assert.fail('must not read')), /has ended/)
  reader.release()
  started()
  await reading
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(state.opened, [-1], 'it is never opened again')
  assert.deepEqual(state.closed, [-1, -1], 'closed again once the late open has finished')
})
