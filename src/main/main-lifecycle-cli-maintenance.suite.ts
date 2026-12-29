import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import type { CodexUpdateState } from './codex-npm-update.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configure } from './main-lifecycle.helpers.suite.js'

test('usage failures neither block CLI maintenance nor misreport a successful CLI update', async () => fixture(async (harness) => {
  harness.configureMaintenance()
  await harness.maintain('install')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
  await harness.maintain('update')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
  assert.deepEqual(harness.maintenanceCalls, ['install', 'retry-resolution', 'update', 'retry-resolution'])
}))

test('installing or updating the CLI and starting a Copilot session keep each other out', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.configureMaintenance()
  let finish!: () => void
  harness.holdMaintenance(new Promise<void>((resolve) => { finish = resolve }))
  // No session is running, so the update is admitted. A session started while it runs would launch the program that is
  // being replaced.
  const updating = harness.maintain('update')
  for (let turn = 0; turn < 20 && !harness.maintenanceCalls.includes('update'); turn++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(harness.maintenanceCalls.includes('update'), 'the update command is running')
  assert.equal(harness.maintenanceStatus(), 'running')
  await assert.rejects(harness.createMain(), /Copilot CLI is being installed or updated/)
  assert.equal(harness.spawns.length, 0)
  finish()
  await updating
  assert.equal(harness.maintenanceStatus(), 'succeeded')

  // The other way round: a session that is still being prepared is not in the list of running tabs yet.
  let prepared!: () => void
  harness.blockSpawnPlan(new Promise<void>((resolve) => { prepared = resolve }))
  const starting = harness.createMain()
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(harness.maintain('update'), /A session is starting or stopping/)
  prepared()
  const opened = await starting
  assert.equal(harness.spawns.length, 1)
  await assert.rejects(harness.maintain('update'), /Close all running Copilot sessions/)
  await harness.request('desktop:close-tab', opened.activeTabId)
  await harness.maintain('update')
  assert.equal(harness.maintenanceStatus(), 'succeeded')
}))

test('session and background Codex resolution share the startup update gate', async () => {
  for (const succeeds of [true, false]) await fixture(async (harness) => {
    let finish!: (state: CodexUpdateState) => void
    let fail!: (error: Error) => void
    const work = new Promise<CodexUpdateState>((resolve, reject) => { finish = resolve; fail = reject })
    const update = harness.startTestCodexUpdate(work)
    const background = harness.codexBackgroundResolution()
    const launch = harness.codexLaunchResolution()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(update.calls, 1)
    assert.equal(update.probes, 0, 'no Codex consumer probes an installation while the update is in progress')
    if (succeeds) {
      update.version = '0.172.0'
      finish({ status: 'updated', message: 'Fixture update succeeded' })
    } else {
      fail(new Error('Fixture update failed'))
    }
    assert.deepEqual((await Promise.all([background, launch])).map((result) => result.version), [update.version, update.version])
    assert.equal(update.calls, 1)
  })
})

test('quit cancels a Codex update check and waits for an active npm installation', async () => {
  for (const installing of [false, true]) await fixture(async (harness) => {
    let finish!: (state: CodexUpdateState) => void
    const update = harness.startTestCodexUpdate(new Promise((resolve) => { finish = resolve }), installing)
    const previousQuitCalls = harness.quitCalls()
    assert.equal(harness.beginQuit(), installing)
    assert.equal(update.signal.aborted, !installing)
    if (installing) assert.equal(harness.beginQuit(), true, 'repeated quit stays deferred')
    assert.equal(harness.quitCalls(), previousQuitCalls)
    finish({ status: 'current', message: 'Fixture finished' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(harness.quitCalls(), previousQuitCalls + Number(installing))
  })
})

test('a session cannot slip in between the checks of a CLI update and the update itself', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.configureMaintenance()
  // The update is admitted, then waits for usage to be written before it runs the command.
  let flushed!: () => void
  harness.holdUsageFlush(new Promise<void>((resolve) => { flushed = resolve }))
  const updating = harness.maintain('update')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(harness.maintenanceCalls.includes('update'), false, 'the command has not started yet')
  await assert.rejects(harness.createMain(), /Copilot CLI is being installed or updated/)
  assert.equal(harness.spawns.length, 0)
  flushed()
  await updating
  assert.equal(harness.maintenanceStatus(), 'succeeded')
}))
