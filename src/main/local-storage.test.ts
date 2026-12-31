import assert from 'node:assert/strict'
import { appendFile, link, lstat, mkdir, mkdtemp, open, opendir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { createLocalStorageMeasure, type LocalStorageResult } from './local-storage.js'
import { appendBoundedLog } from './log-retention.js'
import { realPathNative } from './real-path.js'

const filesystem = { info: (path: string) => lstat(path, { bigint: true }), open, opendir, realpath: realPathNative }

async function profile(t: TestContext): Promise<{ userData: string; outside: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'desktop-local-storage-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const userData = join(folder, 'profile')
  const outside = join(folder, 'outside')
  await Promise.all([mkdir(userData), mkdir(outside)])
  return { userData, outside }
}

async function writeSized(path: string, bytes: number): Promise<void> {
  await writeFile(path, Buffer.alloc(bytes))
}

function measured(result: LocalStorageResult) {
  assert.equal(result.status, 'measured')
  assert.ok(Number.isFinite(result.measuredAt))
  return result
}

test('measures only the disjoint Desktop stores and counts a cross-store hard link once', async t => {
  const { userData, outside } = await profile(t)
  await mkdir(join(userData, 'checkpoints', 'shadow'), { recursive: true })
  await mkdir(join(userData, 'logs', 'sessions', 'launch'), { recursive: true })
  const object = join(userData, 'checkpoints', 'shadow', 'object')
  await Promise.all([
    writeSized(object, 61),
    writeSized(join(userData, 'desktop.json'), 203),
    writeSized(join(userData, 'logs', 'app.log.1'), 23),
    writeSized(join(userData, 'logs', 'sessions', 'launch', 'tab.log'), 38),
    writeSized(join(userData, 'usage.sqlite'), 989),
    writeSized(join(outside, 'history'), 451),
  ])
  await link(object, join(userData, 'logs', 'shared'))
  const result = measured(await createLocalStorageMeasure(() => userData)())
  assert.deepEqual(result.categories, {
    checkpoints: { status: 'complete', bytes: 61 },
    sessionMetadata: { status: 'complete', bytes: 203 },
    logs: { status: 'complete', bytes: 61 },
  })
  assert.equal(result.totalBytes, 325)
  assert.equal((await lstat(object)).nlink, 2)
})

test('missing stores are zero while wrong types, linked roots and denied reads are identified', async t => {
  const { userData, outside } = await profile(t)
  const empty = measured(await createLocalStorageMeasure(() => userData)())
  assert.deepEqual(Object.values(empty.categories), Array.from({ length: 3 }, () => ({ status: 'complete', bytes: 0 })))
  assert.equal(empty.totalBytes, 0)

  await symlink(outside, join(userData, 'checkpoints'), 'junction')
  await mkdir(join(userData, 'desktop.json'))
  await mkdir(join(userData, 'logs'))
  const entry = join(userData, 'logs', 'unreadable.log')
  await writeSized(entry, 113)
  await writeSized(join(userData, 'logs', 'app.log'), 19)
  const files = {
    ...filesystem,
    info: async (path: string) => {
      if (basename(path) === 'unreadable.log') throw Object.assign(new Error('Denied'), { code: 'EACCES' })
      return filesystem.info(path)
    },
  }
  const result = measured(await createLocalStorageMeasure(() => userData, { files })())
  assert.deepEqual(result.categories, {
    checkpoints: { status: 'unavailable', bytes: null },
    sessionMetadata: { status: 'unavailable', bytes: null },
    logs: { status: 'partial', bytes: 19 },
  })
  assert.equal(result.totalBytes, 19)
  const linked = join(outside, 'alias')
  await symlink(userData, linked, 'junction')
  const redirected = measured(await createLocalStorageMeasure(() => linked)())
  assert.ok(Object.values(redirected.categories).every(size => size.status === 'unavailable'))
  assert.equal(redirected.totalBytes, null)
})

test('skips a nested junction and retains known bytes when a listed log disappears', async t => {
  const { userData, outside } = await profile(t)
  const logs = join(userData, 'logs')
  await mkdir(logs)
  await writeSized(join(outside, 'outside.log'), 200)
  await symlink(outside, join(logs, 'redirect'), 'junction')
  await writeSized(join(logs, 'app.log'), 20)
  const replaced = join(logs, 'rotated')
  await writeSized(replaced, 50)
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async (path) => {
        if (basename(path) === 'rotated') await rm(replaced)
        return filesystem.info(path)
      },
    },
  })
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'partial', bytes: 20 })
  await rm(join(logs, 'redirect'), { recursive: true })
  await writeSized(replaced, 50)
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'partial', bytes: 20 })
})

test('does not report bytes from a directory replaced during enumeration', async t => {
  const { userData, outside } = await profile(t)
  const nested = join(userData, 'checkpoints', 'shadow')
  await mkdir(nested, { recursive: true })
  await writeSized(join(nested, 'inside'), 19)
  await writeSized(join(outside, 'external'), 90)
  let swapped = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      opendir: async (path) => {
        if (!swapped && basename(await realPathNative(path)) === 'shadow') {
          swapped = true
          await rename(nested, join(userData, 'moved'))
          await symlink(outside, nested, 'junction')
        }
        return opendir(path)
      },
    },
  })
  const result = measured(await measure())
  assert.ok(swapped)
  assert.deepEqual(result.categories.checkpoints, { status: 'unavailable', bytes: null })
  assert.equal(result.totalBytes, 0)
})

test('keeps verified sibling bytes when a nested directory vanishes during pruning', async t => {
  const { userData } = await profile(t)
  const kept = join(userData, 'checkpoints', 'kept')
  const pruned = join(userData, 'checkpoints', 'pruned')
  await Promise.all([mkdir(kept, { recursive: true }), mkdir(pruned, { recursive: true })])
  await Promise.all([writeSized(join(kept, 'object'), 101), writeSized(join(pruned, 'object'), 17)])
  let removed = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      opendir: async (path) => {
        if (!removed && basename(await realPathNative(path)) === 'pruned') {
          removed = true
          await rm(pruned, { recursive: true })
        }
        return opendir(path)
      },
    },
  })
  const result = measured(await measure())
  assert.ok(removed)
  assert.deepEqual(result.categories.checkpoints, { status: 'partial', bytes: 101 })
})

test('recognizes a singly linked log observed twice when it moves between listed paths', async t => {
  const { userData } = await profile(t)
  const logs = join(userData, 'logs')
  await mkdir(logs)
  await Promise.all([writeSized(join(logs, 'app.log'), 50), writeSized(join(logs, 'app.log.1'), 50)])
  let moved = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async (path) => {
        const info = await filesystem.info(path)
        const name = basename(path)
        if (!moved && (name === 'app.log' || name === 'app.log.1')) {
          moved = true
          // Move the first observed inode onto the other listed name, regardless of directory enumeration order.
          await rename(join(logs, name), join(logs, name === 'app.log' ? 'app.log.1' : 'app.log'))
          await writeSized(join(logs, name), 1)
        }
        return info
      },
    },
  })
  const result = measured(await measure())
  assert.ok(moved)
  assert.deepEqual(result.categories.logs, { status: 'partial', bytes: 50 })
})

test('reports a partial result when log rotation creates a name after enumeration starts', async t => {
  const { userData } = await profile(t)
  const logs = join(userData, 'logs')
  const log = join(logs, 'app.log')
  await mkdir(logs)
  await writeSized(log, 50)
  const directoryTimes = await filesystem.info(logs)
  let rotated = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async (path) => {
        if (!rotated && basename(path) === 'app.log') {
          rotated = true
          await appendBoundedLog(log, 'x', 50)
        }
        const info = await filesystem.info(path)
        if (basename(path) === 'logs') {
          // Simulate rotation within one filesystem timestamp tick.
          info.mtimeNs = directoryTimes.mtimeNs
          info.ctimeNs = directoryTimes.ctimeNs
        }
        return info
      },
    },
  })
  const result = measured(await measure())
  assert.ok(rotated)
  assert.equal(result.categories.logs.status, 'partial')
  assert.equal((await lstat(`${log}.1`)).size, 50)
  assert.equal((await lstat(log)).size, 1)
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'complete', bytes: 51 })
})

test('detects a replacement even when directory names and timestamps stay the same', async t => {
  const { userData } = await profile(t)
  const logs = join(userData, 'logs')
  const log = join(logs, 'app.log')
  await mkdir(logs)
  await writeSized(log, 50)
  const directoryTimes = await filesystem.info(logs)
  let replaced = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async (path) => {
        const info = await filesystem.info(path)
        if (basename(path) === 'logs') {
          info.mtimeNs = directoryTimes.mtimeNs
          info.ctimeNs = directoryTimes.ctimeNs
        } else if (!replaced && basename(path) === 'app.log') {
          replaced = true
          await rename(log, join(userData, 'old-log'))
          await writeSized(log, 1)
        }
        return info
      },
    },
  })
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'partial', bytes: 50 })
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'complete', bytes: 1 })
})

const pruneCases = {
  // Keep the pruned file outside the measured store so its inode cannot be reused by the new object.
  'removes an object from': async (folder: string, userData: string) => rename(join(folder, 'object'), join(userData, 'pruned-object')),
  'recreates': async (folder: string, userData: string) => {
    await rename(folder, join(userData, 'old-checkpoints'))
    await mkdir(folder)
  },
}

for (const [description, prune] of Object.entries(pruneCases)) {
  test(`keeps measured bytes but reports incomplete when pruning ${description} an already measured directory`, async t => {
    const { userData } = await profile(t)
    const checkpoints = join(userData, 'checkpoints')
    for (const name of ['first', 'second']) {
      await mkdir(join(checkpoints, name), { recursive: true })
      await writeSized(join(checkpoints, name, 'object'), 50)
    }
    let visited: string | undefined
    let changed = false
    const measure = createLocalStorageMeasure(() => userData, {
      files: {
        ...filesystem,
        info: async (path) => {
          const name = basename(path)
          if (!changed && (name === 'first' || name === 'second')) {
            if (visited && visited !== name) {
              changed = true
              await prune(join(checkpoints, visited), userData)
              await writeSized(join(checkpoints, name, 'new-object'), 30)
            }
            visited = name
          }
          return filesystem.info(path)
        },
      },
    })
    assert.deepEqual(measured(await measure()).categories.checkpoints, { status: 'partial', bytes: 130 })
    assert.ok(changed)
    assert.deepEqual(measured(await measure()).categories.checkpoints, { status: 'complete', bytes: 80 })
  })
}

test('marks sizes incomplete when session logs grow in place during measurement', async t => {
  const { userData } = await profile(t)
  const logs = join(userData, 'logs')
  await mkdir(logs)
  await Promise.all([writeSized(join(logs, 'one.log'), 50), writeSized(join(logs, 'two.log'), 50)])
  let visited: string | undefined
  let changed = false
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async (path) => {
        const name = basename(path)
        if (!changed && (name === 'one.log' || name === 'two.log')) {
          if (visited && visited !== name) {
            changed = true
            await appendFile(join(logs, visited), Buffer.alloc(20))
            await appendFile(join(logs, name), Buffer.alloc(30))
          }
          visited = name
        }
        return filesystem.info(path)
      },
    },
  })
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'partial', bytes: 130 })
  assert.deepEqual(measured(await measure()).categories.logs, { status: 'complete', bytes: 150 })
})

test('streams a wide store and identifies entry and depth limits', async t => {
  const { userData } = await profile(t)
  const checkpoints = join(userData, 'checkpoints')
  await mkdir(join(checkpoints, 'shadow', 'objects'), { recursive: true })
  await writeSized(join(checkpoints, 'shadow', 'objects', 'pack'), 11)
  for (let offset = 0; offset < 2_048; offset += 32) {
    await Promise.all(Array.from({ length: 32 }, (_, index) => writeSized(join(checkpoints, String(offset + index)), 1)))
  }
  const full = measured(await createLocalStorageMeasure(() => userData)())
  assert.deepEqual(full.categories.checkpoints, { status: 'complete', bytes: 2_059 })
  const budgeted = measured(await createLocalStorageMeasure(() => userData, { maxEntries: 32 })())
  assert.equal(budgeted.categories.checkpoints.status, 'partial')
  assert.ok(budgeted.totalBytes! < 2_059)
  const depthLimited = measured(await createLocalStorageMeasure(() => userData, { maxDepth: 1 })())
  assert.deepEqual(depthLimited.categories.checkpoints, { status: 'partial', bytes: 2_048 })
})

test('starts lazily, shares active calls, times out promptly and prevents overlapping retries', async t => {
  t.after(() => t.mock.timers.reset())
  const { userData } = await profile(t)
  const info = await filesystem.info(userData)
  const reads: string[] = []
  let scans = 0
  let release!: (value: typeof info) => void
  const pending = new Promise<typeof info>(resolve => { release = resolve })
  const measure = createLocalStorageMeasure(() => { scans++; return userData }, {
    timeoutMs: 50,
    files: {
      ...filesystem,
      info: path => {
        reads.push(basename(path))
        return reads.length === 1 ? pending : filesystem.info(path)
      },
    },
  })

  // Advance only the stalled scan's deadline. The real filesystem retry may take more than 50 ms.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const byNextTurn = (scan: Promise<LocalStorageResult>) => Promise.race([scan, setImmediate()])
  assert.equal(scans, 0)
  const first = measure()
  assert.equal(measure(), first)
  assert.deepEqual(await byNextTurn(measure(1)), { status: 'busy' })
  await setImmediate()
  assert.equal(scans, 1)
  assert.deepEqual(reads, [basename(userData)])

  t.mock.timers.tick(49)
  assert.equal(await byNextTurn(first), undefined)
  assert.equal(measure(), first)
  t.mock.timers.tick(1)
  const atDeadline = await byNextTurn(first)
  assert.ok(atDeadline, 'expected the stalled scan to time out at 50 ms')
  const result = measured(atDeadline)
  const timedOut = { status: 'timed-out', bytes: null }
  const original = { checkpoints: timedOut, sessionMetadata: timedOut, logs: timedOut }
  assert.deepEqual(result.categories, original)
  assert.equal(result.totalBytes, null)
  assert.deepEqual(await byNextTurn(measure()), { status: 'busy' })
  release(info)
  await setImmediate()
  assert.equal(scans, 1)
  assert.deepEqual(reads, [basename(userData)])

  const retry = measured(await measure(1))
  assert.equal(scans, 2)
  const retryReads = reads.slice(1)
  for (const name of ['checkpoints', 'desktop.json', 'logs']) {
    assert.ok(retryReads.includes(name), `retry did not check ${name}`)
  }
  const empty = { status: 'complete', bytes: 0 }
  assert.deepEqual(retry.categories, { checkpoints: empty, sessionMetadata: empty, logs: empty })
  assert.equal(retry.totalBytes, 0)
  assert.deepEqual(result.categories, original)
  assert.equal(result.totalBytes, null)
})

for (const change of ['growth', 'replacement', 'deletion', 'directory', 'denied', 'changed root']) {
  test(`rechecks desktop.json before reporting its size: ${change}`, async t => {
    const { userData, outside } = await profile(t)
    const metadata = join(userData, 'desktop.json')
    await writeSized(metadata, 7)
    let reads = 0
    const measure = createLocalStorageMeasure(() => userData, {
      files: {
        ...filesystem,
        info: async path => {
          if (basename(path) === 'desktop.json' && ++reads === 2) {
            switch (change) {
              case 'growth': await appendFile(metadata, 'more'); break
              case 'replacement':
                await rename(metadata, join(outside, 'original'))
                await writeSized(metadata, 7)
                break
              case 'deletion': await rm(metadata); break
              case 'directory': await rm(metadata); await mkdir(metadata); break
              case 'denied': throw Object.assign(new Error('denied'), { code: 'EACCES' })
              case 'changed root':
                await rename(userData, join(outside, 'original'))
                await mkdir(userData)
                break
            }
          }
          return filesystem.info(path)
        },
      },
    })
    const result = measured(await measure())
    assert.deepEqual(result.categories.sessionMetadata, change === 'changed root'
      ? { status: 'unavailable', bytes: null } : { status: 'partial', bytes: 7 })
  })
}

test('rechecks missing stores before reporting zero bytes', async t => {
  const { userData } = await profile(t)
  const created = new Set<string>()
  const measure = createLocalStorageMeasure(() => userData, {
    files: {
      ...filesystem,
      info: async path => {
        const name = basename(path)
        if (['checkpoints', 'desktop.json', 'logs'].includes(name) && !created.has(name)) {
          created.add(name)
          if (name === 'desktop.json') await writeSized(path, 3)
          else await mkdir(path)
          throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        }
        return filesystem.info(path)
      },
    },
  })
  const result = measured(await measure())
  for (const size of Object.values(result.categories)) assert.deepEqual(size, { status: 'partial', bytes: 0 })
  assert.equal(measured(await measure()).totalBytes, 3)
})

test('a stalled metadata recheck respects the scan deadline', async t => {
  const { userData } = await profile(t)
  await writeSized(join(userData, 'desktop.json'), 7)
  let reads = 0
  let release!: () => void
  const stalled = new Promise<void>(resolve => { release = resolve })
  const measure = createLocalStorageMeasure(() => userData, {
    timeoutMs: 1000,
    files: {
      ...filesystem,
      info: async path => {
        const info = await filesystem.info(path)
        if (basename(path) === 'desktop.json' && ++reads === 2) await stalled
        return info
      },
    },
  })
  const result = measured(await measure())
  release()
  assert.equal(reads, 2)
  assert.deepEqual(result.categories.sessionMetadata, { status: 'timed-out', bytes: null })
})

for (const rollback of [false, true]) {
  test(rollback ? 'forgets hard links from a discarded checkpoint scan'
    : 'flags both stores when a hard link grows between category scans', async t => {
    const { userData } = await profile(t)
    await mkdir(join(userData, 'checkpoints'))
    await mkdir(join(userData, 'logs'))
    const object = join(userData, 'checkpoints', 'object')
    await writeSized(object, 1)
    await link(object, join(userData, 'logs', 'alias'))
    let counted = false
    let changed = false
    const measure = createLocalStorageMeasure(() => userData, {
      files: {
        ...filesystem,
        info: async path => {
          if (basename(path) === 'object') counted = true
          if (rollback && counted && basename(path) === 'checkpoints' && !changed) {
            counted = false
            throw new Error('checkpoint directory unavailable')
          }
          if (!changed && basename(path) === 'logs') {
            changed = true
            await appendFile(object, 'bcdef')
          }
          return filesystem.info(path)
        },
      },
    })
    const first = measured(await measure())
    assert.deepEqual(first.categories.checkpoints, rollback
      ? { status: 'unavailable', bytes: null } : { status: 'partial', bytes: 1 })
    assert.deepEqual(first.categories.logs, rollback
      ? { status: 'complete', bytes: 6 } : { status: 'partial', bytes: 0 })
    assert.equal(first.totalBytes, rollback ? 6 : 1)
    const retry = measured(await measure())
    assert.deepEqual(retry.categories.checkpoints, { status: 'complete', bytes: 6 })
    assert.deepEqual(retry.categories.logs, { status: 'complete', bytes: 0 })
    assert.equal(retry.totalBytes, 6)
  })
}

for (const change of ['unlink', 'log recheck', 'metadata recheck']) {
  test(`invalidates the original hard-link owner on a later change: ${change}`, async t => {
    const { userData } = await profile(t)
    await mkdir(join(userData, 'checkpoints'))
    await mkdir(join(userData, 'logs'))
    const original = join(userData, 'checkpoints', 'object')
    const metadata = change === 'metadata recheck'
    const alias = join(userData, metadata ? 'desktop.json' : 'logs/alias')
    await writeSized(original, 1)
    await link(original, alias)
    let reads = 0
    const measure = createLocalStorageMeasure(() => userData, {
      files: {
        ...filesystem,
        info: async path => {
          if (basename(path) === basename(alias)) {
            reads++
            if (change === 'unlink' && reads === 1) await rm(original)
            if (change !== 'unlink' && reads === 2) await appendFile(alias, 'more')
          }
          return filesystem.info(path)
        },
      },
    })
    const result = measured(await measure())
    assert.deepEqual(result.categories.checkpoints, { status: 'partial', bytes: 1 })
    assert.deepEqual(metadata ? result.categories.sessionMetadata : result.categories.logs, { status: 'partial', bytes: 0 })
    assert.equal(result.totalBytes, 1)
  })
}
