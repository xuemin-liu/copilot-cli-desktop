import assert from 'node:assert/strict'
import test from 'node:test'
import { ModelCatalogCache } from './model-catalog-cache.js'

const models = [{ id: 'one', label: 'One' }]

test('catalog TTL starts at resolution and expired catalogs disappear during refresh', async () => {
  let now = 0
  const cache = new ModelCatalogCache(() => now)
  const read = (reload = false) => cache.get('codex', '', reload, async () => models)
  const first = read()
  now = 400_000
  assert.equal(read(), first)
  await first
  now += 299_999
  assert.equal(read(), first)
  const manual = read(true)
  assert.notEqual(manual, first)
  assert.equal(cache.known('codex', ''), models)
  now++
  assert.equal(cache.known('codex', ''), undefined)
  assert.equal(read(), manual)
  await manual
  now += 300_000
  const next = read()
  assert.notEqual(next, manual)
  assert.equal(cache.known('codex', ''), undefined)
  assert.equal(read(), next)
  await next
  assert.equal(cache.known('codex', ''), models)
})

test('provider changes isolate catalogs and failures retry without evicting newer loads', async () => {
  const cache = new ModelCatalogCache()
  const read = (key: string) => cache.get('copilot', key, false, async () => models)
  await read('a')
  assert.equal(cache.known('copilot', 'b'), undefined)
  const failed = cache.get('copilot', 'b', false, async () => { throw new Error('offline') })
  const current = read('c')
  assert.deepEqual(await failed, [])
  await current
  assert.equal(read('c'), current)
  await cache.get('copilot', 'c', true, async () => [])
  assert.equal(cache.known('copilot', 'c'), undefined)
  assert.equal(await read('c'), models)
})
