import assert from 'node:assert/strict'
import {
  readdir,
  readFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configure } from './main-lifecycle.helpers.suite.js'

test('activity in several sessions is shown by one broadcast a second, not one for each session', async (t) => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.realActivityDelay()
  const tabs: string[] = []
  for (let index = 0; index < 5; index++) tabs.push((await harness.createMain()).activeTabId!)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = harness.countBroadcasts()
  // Five sessions working at once, their tools starting a fifth of a second apart, for three seconds.
  for (let tick = 0; tick < 15; tick++) {
    harness.activityChanged(tabs[tick % 5]!)
    t.mock.timers.tick(200)
  }
  t.mock.timers.tick(1_000)
  // Three seconds of activity and the second after it: one broadcast a second. It was one a second for each session.
  assert.ok(sent.count >= 3 && sent.count <= 4, `${sent.count} broadcasts`)
  // Nothing more is sent once the sessions are quiet.
  const quiet = sent.count
  t.mock.timers.tick(5_000)
  assert.equal(sent.count, quiet)
  // Closing a tab takes nothing away from the others: there is no timer of its own to clear, and their next change is
  // still shown, once.
  t.mock.timers.reset()
  await harness.request('desktop:close-tab', tabs[0]!)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const after = harness.countBroadcasts()
  harness.activityChanged(tabs[1]!)
  harness.activityChanged(tabs[2]!)
  t.mock.timers.tick(1_000)
  assert.equal(after.count, 1)
  t.mock.timers.reset()
}))

test('session output is written to that session\'s log in order, and is all there once its tab has closed', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  for (const chunk of ['one ', 'two ', 'three']) harness.spawns[0]!.emitData(chunk)
  harness.spawns[1]!.emitData('other session')
  await harness.request('desktop:close-tab', first)
  await harness.request('desktop:close-tab', second)
  const sessions = join(directory, 'logs', 'sessions')
  const [launch] = await readdir(sessions)
  assert.ok((await readFile(join(sessions, launch!, `${first}.log`), 'utf8')).includes('one two three'))
  assert.ok((await readFile(join(sessions, launch!, `${second}.log`), 'utf8')).includes('other session'))
  assert.ok(!(await readFile(join(sessions, launch!, `${first}.log`), 'utf8')).includes('other session'))
}))
