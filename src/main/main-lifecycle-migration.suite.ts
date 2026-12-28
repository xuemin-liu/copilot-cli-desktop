import assert from 'node:assert/strict'
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { MigrationService } from './migration-service.js'
import {
  readMigrationArchive,
  writeMigrationArchive,
} from './migration-archive.js'
import { fileEntry } from './migration-inventory.js'
import { MigrationImportFailure } from './migration-import.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { migrationOnly } from './main-lifecycle.helpers.suite.js'

test('read-only migration preserves pending sessions, typing and resize while import admission counts pending creation', migrationOnly, async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((resolve) => { release = resolve }))
  const pending = harness.createMain()
  harness.configureMigration(true, false)
  assert.throws(() => harness.checkMigrationIdle(), /Close every Desktop session/)
  release()
  const state = await pending
  await harness.request('desktop:write-tab', state.activeTabId, 'typing during inventory')
  await harness.request('desktop:resize-tab', state.activeTabId, 91, 37)
  assert.ok(harness.spawns[0]!.written.includes('typing during inventory'))
  assert.deepEqual(harness.spawns[0]!.resized.at(-1), [91, 37])
  assert.equal(harness.spawns[0]!.stopped, false)
}))

test('export IPC snapshots settings while a Desktop session stays open and accepts input', migrationOnly, async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const state = await harness.createMain()
  await writeFile(join(directory, 'settings.json'), '{"model":"live-session-model"}')
  const zip = join(directory, 'snapshot.zip')
  const service = new MigrationService({
    roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
    appVersion: 'test', cliVersion: () => '1.0.82', assertIdle: async () => harness.checkMigrationIdle(),
    plugins: async () => [], exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
    progress: () => { assert.equal(service.exclusive, false) },
  })
  harness.configureMigrationExport(service, zip)
  assert.throws(() => harness.checkMigrationIdle(), /Close every Desktop session/)
  await harness.requestSettings('desktop-settings:migration-export', { categories: ['settings'], projectIds: [] })
  assert.deepEqual(harness.shellCalls, [{ action: 'reveal', target: zip }])
  assert.equal(JSON.parse((await readMigrationArchive(zip)).files.find((file) => file.path === 'copilot/settings.json')!.data.toString()).model, 'live-session-model')
  await harness.request('desktop:write-tab', state.activeTabId, 'still running after export')
  assert.ok(harness.spawns[0]!.written.includes('still running after export'))
  assert.equal(harness.spawns[0]!.stopped, false)
}))

test('export IPC silences only expected cancellation from a destroyed Settings sender', migrationOnly, async () => fixture(async (harness, directory) => {
  for (const [destroyed, aborted] of [[true, true], [false, true], [true, false]]) {
    const error = aborted ? new DOMException('Cancelled', 'AbortError') : new Error('export failed')
    const service = new MigrationService({
      roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {},
      flushSettings: async () => { if (aborted) service.cancel(); throw error }, plugins: async () => [], exportUsage: async () => {},
      restoreUsage: async () => {}, reloaded: async () => {}, progress: () => {},
    })
    harness.configureMigrationExport(service, join(directory, 'snapshot.zip'), destroyed)
    const request = harness.requestSettings('desktop-settings:migration-export', { categories: ['settings'], projectIds: [] })
    if (destroyed && aborted) assert.equal(await request, false)
    else await assert.rejects(request, (actual) => aborted ? service.isCancellation(actual) : actual === error)
  }
}))

test('closed Settings cancellation is quiet for inventory, archive open and preview', migrationOnly, async () => fixture(async (harness, directory) => {
  const zip = join(directory, 'snapshot.zip')
  await writeFile(join(directory, 'copilot-instructions.md'), 'before')
  await writeMigrationArchive(zip, { version: 1, createdAt: new Date().toISOString(), platform: 'win32', appVersion: 'test', cliVersion: null, projects: [], entries: [], warnings: [] }, [fileEntry('copilot/copilot-instructions.md', 'knowledge', Buffer.from('after'))])
  for (const [channel, phase] of [['inventory', 'Discovering files'], ['open', 'Validating archive'], ['preview', 'Preparing import preview']]) {
    let cancelling = false
    const service = new MigrationService({
      roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {}, plugins: async () => [],
      exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
      progress: (value) => { if (cancelling && value.phase === phase) service.cancel() },
    })
    await service.open(zip)
    harness.configureMigrationExport(service, zip, true)
    cancelling = true
    const args = channel === 'inventory' ? [{ categories: ['knowledge'], projectIds: [] }] : channel === 'preview' ? [{ categories: ['knowledge'], replace: [], allowPermissions: false }] : []
    assert.equal(await harness.requestSettings(`desktop-settings:migration-${channel}`, ...args), null)
    assert.equal(service.busy, false)
  }
}))

test('import IPC quiets completed cancellation rollback but preserves failed rollback and live-sender errors', migrationOnly, async () => fixture(async (harness, directory) => {
  for (const [index, [destroyed, breakRollback]] of [[true, false], [true, true], [false, false]].entries()) {
    const root = join(directory, String(index)); await mkdir(root)
    const destination = join(root, 'copilot-instructions.md'), zip = join(root, 'snapshot.zip')
    await writeFile(destination, 'before')
    await writeMigrationArchive(zip, { version: 1, createdAt: new Date().toISOString(), platform: 'win32', appVersion: 'test', cliVersion: null, projects: [], entries: [], warnings: [] }, [fileEntry('copilot/copilot-instructions.md', 'knowledge', Buffer.from('after')), fileEntry('copilot/instructions/second.md', 'knowledge', Buffer.from('second write'))])
    const service = new MigrationService({
      roots: { copilot: root, desktop: root, agentSkills: join(root, 'skills') },
      appVersion: 'test', cliVersion: () => null, assertIdle: async () => {}, plugins: async () => [],
      exportUsage: async () => {}, restoreUsage: async () => {}, reloaded: async () => {},
      progress: (value) => { if (value.completed === 1) { if (breakRollback) writeFileSync(destination, 'external change'); service.cancel() } },
    })
    await service.open(zip)
    const preview = await service.preview({ categories: ['knowledge'], replace: ['copilot/copilot-instructions.md'], allowPermissions: false })
    harness.configureMigrationExport(service, zip, destroyed)
    const request = harness.requestSettings('desktop-settings:migration-apply', preview.id)
    if (destroyed && !breakRollback) assert.equal(await request, null)
    else await assert.rejects(request, (error) => error instanceof MigrationImportFailure && service.isCancellation(error) === !breakRollback)
    assert.equal(await readFile(destination, 'utf8'), breakRollback ? 'external change' : 'before')
    assert.equal(service.status().lastImport?.status, breakRollback ? 'failed' : 'cancelled')
  }
}))
