import assert from 'node:assert/strict'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type { DesktopState } from './types.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import type { DesktopSessionsPage } from './desktop-session-catalog.js'
import type {
  AgentSwitchPreview,
  AgentSwitchResult,
} from './session-agent-switch.js'
import type { SessionCli } from './session-cli.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  linkedWorktree,
  previewSwitch,
  SOURCE,
  startWorktreeSession,
  switchFixture,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

const startSwitch = async (h: Harness, preview: AgentSwitchPreview, cli: SessionCli) =>
  h.request<AgentSwitchResult>('desktop:switch-session-agent', preview.token, cli, preview.title)

function pauseSwitchLookup(h: Harness, holdRecheck = false) {
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  h.blockWorktreeLookups(new Promise<void>(resolve => { release = resolve }), entered, holdRecheck)
  return { started, release }
}

test('agent switch between each pair of CLIs resumes the verified conversation, preserving workspace, title, source and local defaults', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    const clis = ['copilot', 'claude', 'codex', 'antigravity'] as const
    profile.defaultResumeMode = 'picker'
    profile.launch = { ...profile.launch, worktree: true }
    profile.otherCli = { claude: { approval: 'allow-all' }, codex: { sandbox: 'read-only', model: 'example' } }
    for (const from of clis) {
      const created = await h.request('desktop:create-tab', 'new', profile.id, `Task from ${from}`, { cli: from, worktree: false })
      const source = created.tabs.find(tab => tab.id === created.activeTabId)!
      const process = h.spawns.at(-1)!
      for (const to of clis.filter(cli => cli !== from)) {
        const review = await previewSwitch(h, source.id)
        assert.equal(review.folder, root)
        assert.equal(review.transfer.cli, from)
        assert.deepEqual(review.choices.map(item => item.cli), clis.filter(cli => cli !== from))
        assert.ok(review.choices.every(item => !item.error), JSON.stringify(review.choices))
        if (to === 'codex') {
          assert.match(review.choices.find(item => item.cli === to)!.permissions, /Read only/)
          assert.match(review.choices.find(item => item.cli === to)!.settings, /example/)
        }
        const result = await startSwitch(h, review, to)
        const state = await h.request('desktop:get-state')
        const target = state.tabs.find(tab => tab.id === result.tabId)!
        assert.equal(state.activeTabId, target.id)
        assert.equal(target.cli ?? 'copilot', to)
        assert.equal(target.title, source.title)
        assert.equal(target.workspaceProfileId, profile.id)
        assert.equal(target.launchWorktree, false)
        assert.equal(state.tabs.find(item => item.id === source.id)?.lastSessionId, source.lastSessionId)
        assert.equal(process.stopped, false)
        const spawn = h.spawns.at(-1)!
        assert.equal(spawn.cwd, root)
        assert.deepEqual(spawn.written, [])
        assert.ok(spawn.args.some(arg => /^(--resume|resume|--conversation)/.test(arg)))
        assert.equal(target.lastSessionId, clipboard.ids.at(-1))
        assert.ok(spawn.args.join(' ').includes(target.lastSessionId!))
        if (source.lastSessionId) assert.ok(!spawn.args.join(' ').includes(source.lastSessionId))
        assert.equal(spawn.args.includes('--dangerously-skip-permissions'), to === 'claude')
        assert.equal(spawn.args.includes('--sandbox'), to === 'codex')
        assert.equal(result.retry, undefined)
      }
    }
    assert.equal(profile.launch.worktree, true)
    assert.deepEqual(clipboard.writes, [])
  }))
test('agent switch rejects unsupported permission settings before spending a model turn', () =>
  switchFixture(async (h, _root, profile, capture) => {
    const state = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'codex' })
    h.mockOtherCliHelp('--model')
    profile.otherCli = { claude: { approval: 'allow-all' } }
    const review = await previewSwitch(h, state.activeTabId!)
    await assert.rejects(startSwitch(h, review, 'claude'), /dangerously-skip-permissions/)
    assert.deepEqual(capture.ids, [])
  }))

async function storeHistoryFixture(root: string, id: string) {
  const directory = join(root, 'session-state', id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'workspace.yaml'), `cwd: ${root}\nname: Original\nuser_named: true\n`)
  await writeFile(join(directory, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: root } },
  }) + '\n' + JSON.stringify({ type: 'user.message', data: { content: 'Original' } }) + '\n')
}

async function checkNativeHistoryPrivacy(h: Harness, root: string, id: string) {
  const native = await h.request<DesktopState>('desktop:open-session-history', id)
  assert.ok(h.spawns.at(-1)!.args.includes('--resume=' + id))
  h.spawns.at(-1)!.emitData('private-redraw-via-native-history')
  await h.request('desktop:close-tab', native.activeTabId!)
  await checkPrivateRedraws(root)
}

async function checkPrivateRedraws(root: string, expectOrdinary = false) {
  const sessions = join(root, 'logs', 'sessions')
  let ordinary = false
  for (const launch of await readdir(sessions).catch(() => [])) {
    for (const file of await readdir(join(sessions, launch))) {
      const text = await readFile(join(sessions, launch, file), 'utf8')
      assert.doesNotMatch(text, /private-redraw/)
      if (text.includes('ordinary-output')) ordinary = true
    }
  }
  if (expectOrdinary) assert.ok(ordinary)
}

test('native History resumes privately even when the Desktop archive is unreadable', () => fixture(async (h, root) => {
  const { profile, capabilities } = configure(h, root)
  const sessionArchive = { version: 1, summaries: {}, closed: [{}] }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), sessionArchive, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await storeHistoryFixture(root, SOURCE)
  await checkNativeHistoryPrivacy(h, root, SOURCE)
  await h.flushConfig()
  assert.deepEqual((await readDesktopConfig(join(root, 'desktop.json'))).sessionArchive, sessionArchive)
}))

test('agent switch protects the imported ID after launch failure and native conversation changes', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'claude' })
    for (const fail of [true, false]) {
      const preview = await previewSwitch(h, source.activeTabId!)
      if (fail) h.setNextSpawn(async () => { throw new Error('launch failed') })
      const result = await startSwitch(h, preview, 'copilot')
      const id = capture.ids.at(-1)!
      await storeHistoryFixture(root, id)
      if (fail) {
        assert.equal(result.retry, true)
        await h.request('desktop:cancel-agent-switch', preview.token)
      } else {
        h.updateSessionId(result.tabId, FORK)
        await h.request('desktop:close-tab', result.tabId)
      }
      await h.flushConfig()
      assert.ok((await readDesktopConfig(join(root, 'desktop.json'))).protectedSessionIds?.includes(id))
      await checkNativeHistoryPrivacy(h, root, id)
    }
  }))

test('agent switch protects the first redraw and split banner in the picker and Continue', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    await h.request('desktop:close-tab', result.tabId)
    for (const mode of ['picker', 'continue']) {
      const tab = await h.request('desktop:create-tab', mode, profile.id)
      const spawn = h.spawns.at(-1)!
      assert.ok(spawn.args.includes(mode === 'picker' ? '--resume' : '--continue'))
      spawn.emitData('private-redraw-before\nSession ')
      spawn.emitData('ID: ' + id + '\nprivate-redraw-same-chunk')
      assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === tab.activeTabId)?.lastSessionId, id)
      spawn.emitData('private-redraw-after')
      await h.request('desktop:close-tab', tab.activeTabId!)
    }
    await checkPrivateRedraws(root)
  }))

test('agent switch refuses read-only settings before import and retries a failed save without reimporting', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const review = await previewSwitch(h, source.activeTabId!)
    h.holdDesktopConfigWrite(config => !!config.protectedSessionIds?.length, async () => { throw new Error('ENOSPC') })
    assert.equal((await startSwitch(h, review, 'copilot')).retry, true)
    assert.equal(h.spawns.length, 1)
    const resumed = await startSwitch(h, review, 'copilot')
    assert.ok(resumed.tabId)
    assert.equal(capture.ids.length, 1)
    await h.flushConfig()
    const file = join(root, 'desktop.json')
    const config = await readDesktopConfig(file)
    assert.deepEqual(config.protectedSessionIds, capture.ids)
    assert.equal(config.pendingCopilotImports, undefined)
    await writeFile(file, JSON.stringify({ ...config, workspaceDefaultsVersion: 42 }))
    assert.equal((await h.runStartupConfigAndSweepForTest()).writesBlocked, true)
    await assert.rejects(startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot'), /read-only/)
    assert.equal(capture.ids.length, 1)
  }))

test('agent switch suppresses in-tab resume output before Copilot confirms the new binding', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const switched = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const imported = capture.ids[0]!
    await storeHistoryFixture(root, imported)
    await h.request('desktop:close-tab', switched.tabId)
    const ordinary = await h.request('desktop:create-tab', 'new', profile.id, 'Other')
    const tab = ordinary.tabs.find(t => t.id === ordinary.activeTabId)!
    const spawn = h.spawns.at(-1)!
    const lock = (id: string) => join(root, 'session-state', id, 'inuse.7700.lock')
    await storeHistoryFixture(root, tab.lastSessionId!)
    h.configureBinding(tab.id, 7700, [7700])
    await writeFile(lock(tab.lastSessionId!), '')
    await h.refreshRecords(tab.id)
    spawn.emitData('ordinary-output')
    for (const keys of ['/res', 'ume ' + imported, '\r']) await h.request('desktop:write-tab', tab.id, keys)
    await rm(lock(tab.lastSessionId!))
    await writeFile(lock(imported), '')
    spawn.emitData('Session ID: ' + imported + '\nprivate-redraw-before-refresh')
    // Refresh the cached lock inventory without waiting for the periodic scan.
    await h.bindingReader(tab.id).read(tab.lastSessionId!, undefined, true)
    await h.refreshRecords(tab.id)
    assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === tab.id)?.lastSessionId, imported)
    spawn.emitData('private-redraw-after-refresh')
    await h.request('desktop:close-tab', tab.id)
    await checkPrivateRedraws(root, true)
  }))

test('agent switch protects native History after persistent save failure and cancellation across restart', () =>
  switchFixture(async (h, root, profile, capture) => {
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude' })
    const review = await previewSwitch(h, source.activeTabId!)
    const blockSave = () => h.holdDesktopConfigWrite(config => !!config.protectedSessionIds?.length, async () => {
      blockSave()
      throw new Error('ENOSPC')
    })
    blockSave()
    assert.equal((await startSwitch(h, review, 'copilot')).retry, true)
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    await h.request('desktop:cancel-agent-switch', review.token)
    await h.resetRuntimeForColdStartForTest()
    const saved = await readDesktopConfig(join(root, 'desktop.json'))
    assert.equal(saved.pendingCopilotImports?.length, 1)
    assert.equal(saved.protectedSessionIds, undefined)
    h.holdDesktopConfigWrite(() => false, async () => {})
    await h.runStartupConfigAndSweepForTest()
    await checkNativeHistoryPrivacy(h, root, id)
  }))

test('agent switch keeps Claude side chat forks private while unrelated tabs still log', () =>
  switchFixture(async (h, root, profile, capture) => {
    const { folders } = h.mockOtherCliSideChat()
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'codex' })
    h.spawns.at(-1)!.emitData('ordinary-output')
    h.updateSessionId(source.activeTabId!, SOURCE)
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'claude')
    const id = capture.ids[0]!
    folders.set('claude:' + id, root)
    h.spawns.at(-1)!.emitData('private-redraw-parent')
    const opened = await h.request('desktop:fork-side-chat', result.tabId, id, 'Side')
    const child = opened.tabs.find(t => t.sideChat)!
    assert.equal(child.sideForkSourceId, id)
    h.spawns.at(-1)!.emitData('private-redraw-child')
    await h.request('desktop:close-tab', child.id)
    await h.request('desktop:close-tab', result.tabId)
    await h.request('desktop:close-tab', source.activeTabId!)
    await h.flushConfig()
    assert.ok((await readDesktopConfig(join(root, 'desktop.json'))).protectedSessionIds?.includes(child.lastSessionId!))
    await checkPrivateRedraws(root, true)
  }))

test('agent switch uses the reviewed Copilot model on import and keeps redraws private after History reopen', () =>
  switchFixture(async (h, root, profile, capture) => {
    profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'high' }
    const source = await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'claude' })
    const result = await startSwitch(h, await previewSwitch(h, source.activeTabId!), 'copilot')
    const first = h.spawns.at(-1)!
    assert.match(first.args.join(' '), /--model workspace-model --effort high/)
    const id = capture.ids[0]!
    await storeHistoryFixture(root, id)
    first.emitData('private-redraw-before')
    await h.request('desktop:close-tab', result.tabId)
    const page = await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
      { text: '', workspaceId: profile.id, status: 'closed', cli: 'copilot', offset: 0 })
    const reopened = await h.request<DesktopState>('desktop:open-desktop-session', page.rows[0]!.id)
    const second = h.spawns.at(-1)!
    assert.ok(second.args.includes('--resume=' + id))
    assert.ok(!second.args.includes('--model'))
    second.emitData('private-redraw-after')
    await h.request('desktop:close-tab', reopened.activeTabId!)
    await checkNativeHistoryPrivacy(h, root, id)
  }))

test('agent switch from Claude to Codex resumes the exact reviewed conversation once, without Copilot', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    const worktree = await linkedWorktree(root, 'feature', 'feature')
    const created = await h.request('desktop:create-tab', 'new', profile.id, 'Goal', { cli: 'claude', worktreePath: worktree })
    const source = created.tabs[0]!
    h.setUnresolvedCopilot()
    const review = await previewSwitch(h, source.id)
    assert.equal(review.transfer.text, 'Bluebird')
    assert.equal(review.folder, worktree)
    assert.ok(review.choices.find(item => item.cli === 'copilot')?.error)
    assert.deepEqual(clipboard.writes, [])
    review.transfer.text = 'Reviewed notes'
    review.title = 'Parser'
    h.setNextSpawn(async () => { assert.deepEqual(clipboard.writes, []) })
    const starting = startSwitch(h, review, 'codex')
    await assert.rejects(startSwitch(h, review, 'codex'), /Review the switch/)
    const result = await starting
    assert.equal(result.retry, undefined)
    assert.equal(clipboard.ids.length, 1)
    assert.deepEqual(clipboard.writes, [])
    const tabs = (await h.request('desktop:get-state')).tabs
    assert.equal(tabs.length, 2)
    assert.equal(tabs[1]!.title, 'Parser')
    assert.equal(tabs[1]!.launchWorktreePath, worktree)
    assert.equal(h.spawns[1]!.cwd, worktree)
    assert.deepEqual(h.spawns[1]!.written, [])
    assert.ok(!h.spawns[1]!.args.join(' ').includes('Reviewed notes'))
    await h.flushConfig()
    assert.doesNotMatch(await readFile(join(root, 'desktop.json'), 'utf8'), /Reviewed notes|Fix the parser/)
  }))
test('agent switch rejects unauthorized windows, stale source or settings, invalid data and failed launches without copying', () =>
  switchFixture(async (h, _root, profile, clipboard) => {
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Name', { cli: 'claude' })).activeTabId!
    const preview = async () => {
      const review = await previewSwitch(h, id)
      review.transfer.text = 'Manual notes'
      return review
    }
    const cancelled = await preview()
    await h.request('desktop:cancel-agent-switch', cancelled.token)
    await assert.rejects(startSwitch(h, cancelled, 'codex'), /Review the switch/)
    const reloaded = await preview()
    h.windowFor().webContents.emit('did-navigate')
    await assert.rejects(startSwitch(h, reloaded, 'codex'), /Review the switch/)
    await h.request('desktop:pop-out-tab', id)
    await assert.rejects(async () => h.requestIn(id, 'desktop:preview-agent-switch', id), /main window/)
    const original = await preview()
    await assert.rejects(async () => h.requestIn(id, 'desktop:switch-session-agent', original.token, 'codex', 'Name', null), /main window/)
    h.windowFor(id).close()
    await assert.rejects(startSwitch(h, original, 'claude'), /different available/)
    const stale = await preview()
    clipboard.text = 'A later message'
    await assert.rejects(startSwitch(h, stale, 'codex'), /Review the switch/)
    const renamed = await preview()
    await h.request('desktop:rename-tab', id, 'Changed')
    await assert.rejects(startSwitch(h, renamed, 'codex'), /Review the switch/)
    const restarted = await preview()
    await h.request('desktop:restart-tab', id)
    await assert.rejects(startSwitch(h, restarted, 'codex'), /Review the switch/)
    const resumed = await preview()
    h.updateSessionId(id, FORK)
    await assert.rejects(startSwitch(h, resumed, 'codex'), /Review the switch/)
    const settings = await preview()
    profile.otherCli = { codex: { model: 'changed' } }
    await assert.rejects(startSwitch(h, settings, 'codex'), /Review the switch/)
    const failed = await preview()
    h.setNextSpawn(async () => { throw new Error('launch failure') })
    assert.equal((await startSwitch(h, failed, 'codex')).retry, true)
    assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.id), [id])
    const retried = await startSwitch(h, failed, 'codex')
    assert.equal(clipboard.ids.length, 1)
    assert.equal((await h.request('desktop:get-state')).activeTabId, retried.tabId)
    await assert.rejects(startSwitch(h, failed, 'codex'), /Review the switch/)
    assert.deepEqual(clipboard.writes, [])
  }))
test('agent switch rechecks ownership before creation and again on retry', () =>
  switchFixture(async (h, _root, profile, capture) => {
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Original', { cli: 'codex' })).activeTabId!
    const review = await previewSwitch(h, id)
    capture.owned = false
    await assert.rejects(startSwitch(h, review, 'claude'), /Ownership lost/)
    assert.equal(capture.ids.length, 0)
    capture.owned = true
    const next = await previewSwitch(h, id)
    h.setNextSpawn(async () => { throw new Error('launch failure') })
    assert.equal((await startSwitch(h, next, 'claude')).retry, true)
    capture.owned = false
    assert.equal((await startSwitch(h, next, 'claude')).retry, true)
    assert.equal(capture.ids.length, 1)
    assert.equal((await h.request('desktop:get-state')).tabs.length, 1)
  }))
test('agent switch checks the linked checkout again after asynchronous setup for both launch paths', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    for (const cli of ['copilot', 'codex'] as const) {
      const linked = await linkedWorktree(root, cli, 'topic')
      const created = await h.request('desktop:create-tab', 'new', profile.id, 'Task', { cli: 'claude', worktreePath: linked })
      await h.request('desktop:unload-tab', created.activeTabId!)
      h.checkMigrationIdle()
      const review = await previewSwitch(h, created.activeTabId!)
      review.transfer.text = 'Do not copy this'
      const hold = pauseSwitchLookup(h, true)
      const switching = startSwitch(h, review, cli)
      await hold.started
      try {
        // With a dormant source the pending launch is the only thing keeping migration out.
        assert.throws(() => h.checkMigrationIdle(), /Close every Desktop session/)
        // Even valid Git pointers at exactly the reviewed path cannot stand in for the original folder.
        await rename(linked, linked + '-old')
        await linkedWorktree(root, cli, 'topic')
      } finally { hold.release() }
      await assert.rejects(switching, /Review the switch/)
      h.checkMigrationIdle()
      assert.equal((await h.request('desktop:get-state')).activeTabId, created.activeTabId)
    }
    assert.equal(h.spawns.length, 2)
    assert.deepEqual(clipboard.writes, [])
  }))

test('agent switch retains an existing worktree, refuses a subdirectory or missing worktree and ignores resume defaults', () =>
  switchFixture(async (h, root, profile) => {
    const linked = await linkedWorktree(root, 'checkout', 'topic')
    profile.path = linked
    profile.launch = { ...profile.launch, worktree: true }
    const id = (await h.request('desktop:create-tab', 'new', profile.id, 'Topic', { cli: 'claude' })).activeTabId!
    h.spawns[0]!.emitExit()
    await waitFor(() => h.request('desktop:get-state'), state => state.tabs[0]?.status === 'completed', 'Claude exit')
    const review = await previewSwitch(h, id)
    assert.equal(review.folder, linked)
    const dest = await startSwitch(h, review, 'copilot')
    const last = h.spawns.at(-1)!
    assert.equal(last.cwd, linked)
    assert.ok(!last.args.some(arg => arg.startsWith('--worktree')))
    assert.ok(last.args.some(arg => arg.startsWith('--resume')))
    const tab = (await h.request('desktop:get-state')).tabs.find(tab => tab.id === dest.tabId)!
    const sub = join(linked, 'sub')
    await mkdir(sub)
    const sessionDir = join(root, 'session-state', tab.lastSessionId!)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'workspace.yaml'), `cwd: ${sub}\n`)
    await assert.rejects(previewSwitch(h, tab.id), /exact folder/)
    await rename(linked, linked + '-moved')
    await assert.rejects(previewSwitch(h, id))
    assert.equal(h.spawns.length, 2)
  }))

test('agent switch respects tab limits, rejects side chats and reviewers, and can leave an unloaded source asleep', () =>
  switchFixture(async (h, _root, profile, clipboard) => {
    const created = await h.request('desktop:create-tab', 'new', profile.id, 'Main', { cli: 'claude' })
    const main = created.tabs[0]!
    const paired = await h.request('desktop:fork-side-chat', main.id, main.lastSessionId!, 'Side')
    const side = paired.tabs.find(tab => tab.sideChat)!
    await assert.rejects(previewSwitch(h, side.id), /unavailable/)
    await assert.rejects(previewSwitch(h, await h.addBackgroundReviewer(profile.id, main.id)), /unavailable/)
    await h.request('desktop:unload-tab', main.id)
    const review = await previewSwitch(h, main.id)
    const result = await startSwitch(h, review, 'antigravity')
    const tabs = (await h.request('desktop:get-state')).tabs
    assert.equal(tabs.find(tab => tab.id === main.id)?.status, 'dormant')
    assert.equal(tabs.find(tab => tab.id === result.tabId)?.cli, 'antigravity')
    const next = await previewSwitch(h, main.id)
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id, maxSessionTabs: 3 }, EMPTY_COPILOT_CAPABILITIES)
    await assert.rejects(startSwitch(h, next, 'codex'), /Close a session/)
    assert.deepEqual(clipboard.writes, [])
  }))

test('agent switch serializes Desktop worktree cleanup with a source close during launch', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await switchFixture(async (h, root, profile, clipboard) => {
    profile.path = join(root, 'project')
    const source = await startWorktreeSession(h, root, git.path)
    const review = await previewSwitch(h, source.tabId)
    const hold = pauseSwitchLookup(h)
    const switching = startSwitch(h, review, 'claude')
    await hold.started
    try {
      await h.request('desktop:close-tab', source.tabId)
      assert.ok(existsSync(source.worktree))
    } finally { hold.release() }
    await assert.rejects(switching, /unavailable/)
    await h.worktreeCleanups()
    assert.equal(existsSync(source.worktree), false, 'cleanup continues when the switch rolls back')
    assert.equal(h.spawns.length, 1)
    assert.deepEqual(clipboard.writes, [])

    const kept = await startWorktreeSession(h, root, git.path)
    const dest = await startSwitch(h, await previewSwitch(h, kept.tabId), 'claude')
    await h.request('desktop:close-tab', kept.tabId)
    await h.worktreeCleanups()
    assert.ok(existsSync(kept.worktree))
    assert.equal((await h.request('desktop:get-state')).activeTabId, dest.tabId)
  })
})

test('disabled CLIs cannot create native forks or spend a switch turn from a stale preview', () =>
  switchFixture(async (h, root, profile, clipboard) => {
    const { capabilities } = configure(h, root)
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    const { codex, agy } = h.mockOtherCliSideChat()
    let copies = 0
    agy.copy = async () => { copies++; return SOURCE }
    const open = async (cli: SessionCli) => (await h.request('desktop:create-tab', 'new', profile.id, cli, { cli })).activeTabId!
    const claude = await open('claude')
    const codexTab = await open('codex')
    const antigravity = await open('antigravity')
    const review = await previewSwitch(h, claude)
    const turns = clipboard.ids.length
    await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['codex', 'antigravity', 'claude'] })
    await assert.rejects(startSwitch(h, review, 'codex'), /Codex CLI is disabled/)
    for (const id of [claude, codexTab]) await assert.rejects(h.request('desktop:fork-side-chat', id, SOURCE, 'Copy'), /is disabled/)
    await assert.rejects(h.request('desktop:fork-antigravity-tab', antigravity, SOURCE, 'Copy'), /is disabled/)
    assert.equal(copies, 0)
    assert.equal(clipboard.ids.length, turns)
    assert.ok(!codex.calls.some(call => call.kind === 'fork'))
    assert.equal(h.spawns.length, 3)
  }))
