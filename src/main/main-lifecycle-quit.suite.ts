import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configure } from './main-lifecycle.helpers.suite.js'

test('repeated quit requests wait for the usage backup even with no running sessions', async () => {
  await fixture(async (harness) => {
    let finish!: () => void
    let entered!: () => void
    const stopping = new Promise<void>((resolve) => { entered = resolve })
    const pending = new Promise<void>((resolve) => { finish = resolve })
    harness.configureUsageStop(async () => { entered(); await pending })
    assert.equal(harness.beginQuit(), true)
    await stopping
    assert.equal(harness.beginQuit(), true)
    finish()
    await harness.waitForQuit()
    assert.equal(harness.beginQuit(), false)
  })
})

test('quitting stops the Git helper last, after the sessions, the config write and everything else that can use git', async () => {
  await fixture(async (harness) => {
    const calls: string[] = []
    let saveConfig!: () => void
    harness.configureBlockedConfig(new Promise<void>((resolve) => { saveConfig = () => { calls.push('config'); resolve() } }))
    harness.configureUsageStop(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); calls.push('usage') })
    harness.configureGitHelperStop(async () => { calls.push('git') })
    assert.equal(harness.beginQuit(), true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [])
    saveConfig()
    await harness.waitForQuit()
    assert.deepEqual(calls, ['config', 'usage', 'git'])
    assert.equal(harness.beginQuit(), false)
  })
})

test('repeated quits drain an active Git panel recovery once even without running sessions', async () => fixture(async harness => {
  let finish!: () => void, calls = 0
  const draining = new Promise<void>(resolve => { finish = resolve })
  harness.configureGitPanelStop(() => { calls++; return draining })
  assert.equal(harness.beginQuit(), true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(harness.beginQuit(), true)
  assert.equal(calls, 1)
  finish()
  await harness.waitForQuit()
  assert.equal(harness.beginQuit(), false)
  assert.equal(calls, 1)
}))

test('a Git helper that never exits cannot hold up quitting past the deadline', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let entered!: () => void
  const stopping = new Promise<void>((resolve) => { entered = resolve })
  let finish!: () => void
  harness.configureUsageStop(async () => {})
  harness.configureGitHelperStop(() => { entered(); return new Promise<void>((resolve) => { finish = resolve }) })
  try {
    assert.equal(harness.beginQuit(), true)
    await stopping
    assert.equal(harness.beginQuit(), true)
    t.mock.timers.tick(30_001)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), false)
  } finally { finish(); t.mock.timers.reset() }
}))

test('with nothing but the Git helper left, quitting does not wait: it ends with the app', async () => fixture(async (harness) => {
  harness.configureGitHelperStop(() => assert.fail('the helper needs no separate stop'))
  assert.equal(harness.beginQuit(), false)
}))

test('overall quit deadline releases repeated exit requests despite a stuck config write', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finish!: () => void
  harness.configureUsageStop(async () => {})
  harness.configureBlockedConfig(new Promise<void>((resolve) => { finish = resolve }))
  try {
    assert.equal(harness.beginQuit(), true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), true)
    t.mock.timers.tick(30_001)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.beginQuit(), false)
  } finally { finish(); t.mock.timers.reset() }
}))

test('quit admission prevents a zero-tab pending creation from spawning', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    harness.beginQuit()
    await assert.rejects(() => harness.createMain(), /shutting down/)
    assert.equal(harness.spawns.length, 0)
  })
})
