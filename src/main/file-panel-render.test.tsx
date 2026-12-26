import assert from 'node:assert/strict'
import test from 'node:test'
import type { FileViewResult } from './file-view.js'
import { runFileTabRead, watchWslPreview, type FileTabReadDeps } from '../renderer/components/FilePanel.js'

const textResult = (revision: string, text = 'hello\n'): FileViewResult => ({
  status: 'ok',
  kind: 'text',
  path: '/repo/notes.txt',
  name: 'notes.txt',
  size: text.length,
  mtimeMs: 1_700_000_000_000,
  revision,
  openable: true,
  text,
  language: null,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function createHarness() {
  const request = { current: 0 }
  const retryRead = { current: undefined as ReturnType<typeof setTimeout> | undefined }
  const lastReadLocation = { current: null as string | null }
  const shown = { current: null as string | null }
  const applied: Array<Exclude<FileViewResult, { status: 'busy' | 'unchanged' }>> = []
  let failure: string | null = null
  const deps = (
    fileRead: FileTabReadDeps['fileRead'],
    options: { fileLocation?: string; force?: boolean } = {},
  ): FileTabReadDeps => ({
    fileLocation: options.fileLocation ?? '["/repo","notes.txt"]',
    force: options.force ?? false,
    request,
    retryRead,
    lastReadLocation,
    shown,
    fileRead,
    onResult: result => { applied.push(result) },
    setFailure: message => { failure = message },
  })
  return {
    request,
    retryRead,
    lastReadLocation,
    shown,
    applied,
    get failure(): string | null { return failure },
    deps,
  }
}

test('WSL previews pause when hidden, refresh on return and stop when no longer active', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const page = Object.assign(new EventTarget(), { hidden: true })
  let reads = 0
  const stop = watchWslPreview(page, () => { reads++ })
  t.mock.timers.tick(2_000)
  assert.equal(reads, 0)
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  assert.equal(reads, 1)
  t.mock.timers.tick(2_000)
  assert.equal(reads, 2)
  stop()
  page.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(2_000)
  assert.equal(reads, 2)
})

test('WSL ticks do not supersede a slow read, a manual Reload or its pending email retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness()
  const reading = { current: false }
  const first = deferred<FileViewResult>()
  const manual = deferred<FileViewResult>()
  const tick = () => runFileTabRead({ ...h.deps(async () => textResult('poll')), reading, poll: true })
  const background = runFileTabRead({ ...h.deps(() => first.promise), reading, poll: true })
  await tick()
  assert.equal(h.request.current, 1)
  const reload = runFileTabRead({ ...h.deps((known, forced) => {
    assert.equal(known, null)
    return forced ? manual.promise : Promise.resolve(textResult('fresh'))
  }, { force: true }), reading })
  first.resolve(textResult('old'))
  await background
  await tick()
  assert.equal(h.request.current, 2)
  manual.resolve({ status: 'busy' })
  await reload
  await tick()
  assert.equal(h.request.current, 2)
  t.mock.timers.tick(250)
  await Promise.resolve()
  assert.deepEqual(h.applied, [textResult('fresh')])
  await runFileTabRead({ ...h.deps(async known => {
    assert.equal(known, 'fresh')
    return { status: 'missing' }
  }), reading, poll: true })
  assert.equal(h.shown.current, null)
  assert.deepEqual(h.applied.at(-1), { status: 'missing' })
})

test('an email parser retry stops while the WSL window is hidden', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness()
  let visible = true
  await runFileTabRead({ ...h.deps(async () => ({ status: 'busy' })), poll: true, wslVisible: () => visible })
  assert.match(h.failure!, /Waiting/)
  visible = false
  t.mock.timers.tick(250)
  assert.equal(h.retryRead.current, undefined)
  assert.equal(h.request.current, 1)
})

test('an unchanged read clears a prior transient read failure without replacing displayed content', async () => {
  const h = createHarness()
  const knownSeen: Array<string | null> = []

  await runFileTabRead(h.deps(async known => {
    knownSeen.push(known)
    return textResult('rev-1')
  }))
  assert.deepEqual([...knownSeen], [null])
  assert.equal(h.failure, null)
  assert.equal(h.shown.current, 'rev-1')
  assert.equal(h.applied.length, 1)

  await runFileTabRead(h.deps(async known => {
    knownSeen.push(known)
    throw new Error('WSL read timed out')
  }))
  assert.deepEqual([...knownSeen], [null, 'rev-1'])
  assert.equal(h.failure, 'WSL read timed out')
  assert.equal(h.shown.current, 'rev-1')
  assert.equal(h.applied.length, 1)

  await runFileTabRead(h.deps(async known => {
    knownSeen.push(known)
    return { status: 'unchanged' }
  }))
  assert.deepEqual([...knownSeen], [null, 'rev-1', 'rev-1'])
  assert.equal(h.failure, null)
  assert.equal(h.shown.current, 'rev-1')
  assert.equal(h.applied.length, 1)
})

test('a cached file can lose copy eligibility without replacing the document', async () => {
  const h = createHarness()
  await runFileTabRead(h.deps(async () => ({ ...textResult('rev-1'), copyable: true })))
  const changes: boolean[] = []
  await runFileTabRead({
    ...h.deps(async () => ({ status: 'unchanged', copyable: false })),
    onCopyableChange: value => changes.push(value),
  })
  assert.deepEqual(changes, [false])
  assert.equal(h.applied.length, 1)
  assert.equal(h.shown.current, 'rev-1')
})

test('a stale unchanged response after a newer failed read does not clear the newer error', async () => {
  const h = createHarness()
  await runFileTabRead(h.deps(async () => textResult('rev-1')))

  const first = deferred<FileViewResult>()
  const second = deferred<FileViewResult>()
  const p1 = runFileTabRead(h.deps(() => first.promise))
  const p2 = runFileTabRead(h.deps(() => second.promise))

  second.reject(new Error('newer read failed'))
  await p2
  assert.equal(h.failure, 'newer read failed')

  first.resolve({ status: 'unchanged' })
  await p1
  assert.equal(h.failure, 'newer read failed')
})

test('a stale rejection after a newer successful read does not overwrite the newer success', async () => {
  const h = createHarness()
  const first = deferred<FileViewResult>()
  const second = deferred<FileViewResult>()
  const p1 = runFileTabRead(h.deps(() => first.promise))
  const p2 = runFileTabRead(h.deps(() => second.promise))

  second.resolve(textResult('rev-2', 'fresh\n'))
  await p2
  assert.equal(h.failure, null)
  assert.equal(h.shown.current, 'rev-2')

  first.reject(new Error('stale failure'))
  await p1
  assert.equal(h.failure, null)
  assert.equal(h.shown.current, 'rev-2')
})

test('busy retries keep an active failure until the retry resolves unchanged or ok', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const h = createHarness()
  await runFileTabRead(h.deps(async () => textResult('rev-1')))
  await runFileTabRead(h.deps(async () => { throw new Error('transient timeout') }))
  assert.equal(h.failure, 'transient timeout')

  const calls: Array<string | null> = []
  let attempt = 0
  await runFileTabRead(h.deps(async known => {
    calls.push(known)
    attempt++
    return attempt === 1 ? { status: 'busy' } : { status: 'unchanged' }
  }))
  assert.deepEqual([...calls], ['rev-1'])
  assert.equal(h.failure, 'transient timeout', 'busy does not clear failure before retry succeeds')

  t.mock.timers.tick(250)
  await new Promise<void>(resolve => queueMicrotask(resolve))
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.deepEqual([...calls], ['rev-1', 'rev-1'])
  assert.equal(h.failure, null)
})

test('force reload hitting busy preserves known=null on retry and clears failure when ok resolves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const h = createHarness()
  await runFileTabRead(h.deps(async () => textResult('rev-1')))
  await runFileTabRead(h.deps(async () => { throw new Error('read failed') }))
  assert.equal(h.failure, 'read failed')

  const calls: Array<string | null> = []
  let attempt = 0
  await runFileTabRead(h.deps(async (known, reload) => {
    assert.equal(reload, attempt === 0, 'only the first read may wake WSL')
    calls.push(known)
    attempt++
    return attempt === 1 ? { status: 'busy' } : textResult('rev-1', 'reloaded\n')
  }, { force: true }))
  assert.deepEqual([...calls], [null])
  assert.equal(h.failure, 'read failed')

  t.mock.timers.tick(250)
  await new Promise<void>(resolve => queueMicrotask(resolve))
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.deepEqual([...calls], [null, null])
  assert.equal(h.failure, null)
  assert.equal(h.applied.length, 2)
})

test('superseding a pending busy retry prevents any stray fileRead when the timer fires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const h = createHarness()
  let busyCalls = 0
  await runFileTabRead(h.deps(async () => {
    busyCalls++
    return { status: 'busy' }
  }))
  assert.equal(busyCalls, 1)

  // Case 1: tab hide/unmount increments request.current without running another load.
  h.request.current++
  t.mock.timers.tick(250)
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.equal(busyCalls, 1)

  // Case 2: a newer read starts before the pending busy retry fires.
  await runFileTabRead(h.deps(async () => {
    busyCalls++
    return { status: 'busy' }
  }))
  assert.equal(busyCalls, 2)
  await runFileTabRead(h.deps(async () => textResult('rev-3')))
  t.mock.timers.tick(250)
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.equal(busyCalls, 2)
  assert.equal(h.shown.current, 'rev-3')
})

test('changing fileLocation passes known=null instead of the prior file revision', async () => {
  const h = createHarness()
  const calls: Array<string | null> = []
  await runFileTabRead(h.deps(async known => {
    calls.push(known)
    return textResult('rev-a')
  }, { fileLocation: '["/repo","a.txt"]' }))
  await runFileTabRead(h.deps(async known => {
    calls.push(known)
    return textResult('rev-b')
  }, { fileLocation: '["/repo","b.txt"]' }))
  assert.deepEqual(calls, [null, null])
  assert.equal(h.shown.current, 'rev-b')
})
