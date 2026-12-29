import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import {
  existsSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
} from './desktop-config.js'
import type { DesktopState } from './types.js'
import {
  findGitForTests,
  supportsNulWorktreeList,
} from './fixtures/git-fixture.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  checkoutGate,
  configure,
  linkedWorktree,
  pause,
  randomSessionId,
  sameFolderText,
  startWorktreeSession,
  waitFor,
  worktreeRepository,
} from './main-lifecycle.helpers.suite.js'

test('a new session can choose its own worktree over the project setting, either way, without changing the project', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    await harness.createMain()
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--worktree')), 'the project does not use worktrees')
    await harness.request('desktop:create-tab', null, profile.id, 'In a worktree', { worktree: true })
    const worktreeArg = harness.spawns[1]!.args.find((arg) => arg.startsWith('--worktree='))
    assert.match(worktreeArg ?? '', /^--worktree=desktop-in-a-worktree-[0-9a-f]{6}$/, harness.spawns[1]!.args.join(' '))
    assert.ok(!harness.spawns[1]!.args.some((arg) => arg.startsWith('--session-id=')), 'Copilot refuses --session-id with --worktree')
    assert.equal(profile.launch.worktree, false, 'the project setting is unchanged')
    // The other way round: a worktree project, one session in the project folder.
    profile.launch = { ...profile.launch, worktree: true }
    await harness.request('desktop:create-tab', null, profile.id, 'In the folder', { worktree: false })
    assert.ok(!harness.spawns[2]!.args.some((arg) => arg.startsWith('--worktree')), harness.spawns[2]!.args.join(' '))
    assert.ok(harness.spawns[2]!.args.some((arg) => arg.startsWith('--session-id=')))
    await harness.request('desktop:create-tab', null, profile.id, 'Project default')
    assert.ok(harness.spawns[3]!.args.some((arg) => arg.startsWith('--worktree=')), 'no choice: the project setting applies')
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Bad', { worktree: 'yes' }), /Invalid session options/)
  })
})

test('other CLIs create a worktree only on request, restart there and clean up only their own checkout', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const { profile } = configure(h, repo)
    profile.launch = { ...profile.launch, worktree: true }
    h.createTestWindow()
    h.mockOtherCliSideChat()
    h.mockMeetingArgs([])
    for (const cli of ['claude', 'codex', 'antigravity'] as const) {
      // An ordinary tab here and one on an existing worktree below do not depend on the CLI, so one CLI covers them.
      if (cli === 'claude') {
        const ordinary = await h.request('desktop:create-tab', null, profile.id, 'Default', { cli })
        assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, repo))
        await h.request('desktop:close-tab', ordinary.activeTabId)
      }
      const opened = await h.request('desktop:create-tab', null, cli === 'codex' ? undefined : profile.id, 'Fix it', { cli, worktree: true })
      const tab = opened.tabs.find(entry => entry.id === opened.activeTabId)!
      const path = tab.launchWorktreePath!
      assert.equal(tab.ownsLaunchWorktree, true)
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
      assert.ok(!h.spawns.at(-1)!.args.some(arg => arg.startsWith('--worktree')))
      assert.match(plain(path, 'branch', '--show-current').trim(), /^desktop-fix-it-[0-9a-f]{6}$/)
      assert.equal((await readFile(join(path, 'a.txt'), 'utf8')).trim(), 'one')
      await h.request('desktop:restart-tab', tab.id)
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
      await h.flushConfig()
      const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs.find(entry => entry.title === 'Fix it')!
      assert.equal(saved.ownsLaunchWorktree, true)
      assert.equal(saved.launchWorktreePath, path)
      if (cli === 'claude') {
        const shared = await h.request('desktop:create-tab', null, profile.id, 'Existing', { cli, worktreePath: path })
        const other = shared.tabs.find(entry => entry.id === shared.activeTabId)!
        assert.equal(other.ownsLaunchWorktree, undefined)
        await h.request('desktop:close-tab', other.id)
        await h.worktreeCleanups()
        assert.ok(existsSync(path))
      }
      await h.request('desktop:close-tab', tab.id)
      await h.worktreeCleanups()
      assert.equal(existsSync(path), false)
    }
  })
})

test('other CLI worktree launch errors never fall back and identify a preserved checkout', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.createTestWindow()
    h.mockOtherCliSideChat()
    const open = () => h.request('desktop:create-tab', null, profile.id, null, { cli: 'claude', worktree: true })
    await assert.rejects(open, /supported local Git repository/)
    const { repo, plain } = await worktreeRepository(directory, git.path)
    profile.path = repo
    const alternates = join(repo, '.git', 'objects', 'info', 'alternates')
    await writeFile(alternates, ' '.repeat(65537))
    await assert.rejects(open, /supported local Git repository/)
    await rm(alternates)
    plain(repo, 'config', 'filter.example.smudge', 'cat')
    await assert.rejects(open, /Review this repository's Git settings/)
    plain(repo, 'config', '--unset', 'filter.example.smudge')
    assert.equal(existsSync(repo + '.worktrees'), false)
    assert.equal(plain(repo, 'branch', '--list', 'desktop-*'), '')
    h.failMeetingSetup()
    await assert.rejects(open, /desktop-claude-code-[0-9a-f]{6} at .*project\.worktrees.*Meeting setup failed/)
    assert.equal((await readdir(profile.path + '.worktrees')).length, 1)
    assert.equal(h.spawns.length, 0)
  })
})

for (const agent of ['copilot','claude'] as const) test('a dormant '+agent+' tab protects its owned worktree, resumes there and drops ownership on repair', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const name = 'desktop-test-123abc'
    const path = join(repo + '.worktrees', name)
    plain(repo, 'worktree', 'add', '-q', '-b', name, path)
    const { profile } = configure(h, repo)
    profile.tabs = [
      { title: 'Owned', ...(agent==='copilot'?{launchWorktree:false}:{cli:agent}), lastSessionId: null, launchWorktreePath: path, ownsLaunchWorktree: true },
      { title: 'Shown', lastSessionId: null, active: true },
    ]
    h.createTestWindow()
    h.mockOtherCliSideChat()
    h.mockMeetingArgs([])
    await h.restore()
    const tab = (await h.request('desktop:get-state')).tabs[0]!
    assert.equal(tab.status, 'dormant')
    assert.equal(tab.ownsLaunchWorktree, true)
    assert.ok(h.gitSessionFolders().includes(path))
    await h.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, path))
    await h.request('desktop:unload-tab', tab.id)
    plain(repo, 'worktree', 'remove', path)
    await assert.rejects(async () => h.request('desktop:restart-tab', tab.id), /worktree|folder/i)
    h.chooseFolder(repo)
    h.answerMessageBoxes(0)
    const repaired = await h.request('desktop:choose-tab-folder', tab.id)
    assert.equal(repaired.tabs[0]!.ownsLaunchWorktree, undefined)
    assert.equal(repaired.tabs[0]!.launchWorktreePath, undefined)
    assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, repo))
  })
})

async function slowWorktree(h: Harness, directory: string) {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  await h.createMain()
  const checkout = checkoutGate()
  let signal: AbortSignal | undefined
  h.setNextSpawn(async options => {
    signal = options.signal
    signal.addEventListener('abort', checkout.release, { once: true })
    await checkout.wait
  })
  const launched = h.request('desktop:create-tab', 'new', profile.id, 'Checkout', { worktree: true })
  void launched.catch(() => {})
  await waitFor(() => signal, Boolean, 'checkout started')
  const tab = (await h.request('desktop:get-state')).activeTabId!
  return { tab, launched, signal: signal!, complete: checkout.release }
}

test('closing a starting worktree aborts checkout after one shared page decision and preserves siblings', async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  const decision = checkoutGate()
  let calls = 0, finishes = 0
  h.onToolRelease(async () => { calls++; await decision.wait; return () => { finishes++ } })
  const first = h.request('desktop:close-tab', start.tab)
  const second = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => calls, Boolean, 'page veto checked')
    assert.equal(start.signal.aborted, false)
    decision.release()
    await waitFor(() => start.signal.aborted, Boolean, 'checkout cancelled')
    await assert.rejects(start.launched, /cancelled/)
    await Promise.all([first, second])
    assert.deepEqual([calls, finishes], [1, 1])
    assert.equal(h.spawns.length, 1)
    assert.equal(h.spawns[0]!.stopped, false)
    const state = await h.request('desktop:get-state')
    assert.equal(state.tabs.length, 1)
    assert.notEqual(state.activeTabId, start.tab)
    assert.equal(h.transitionsPending(), false)
  } finally { decision.release(); start.complete() }
}))

for (const error of [false, true]) test('a ' + (error ? 'failed' : 'vetoed') + ' close leaves a starting worktree alone', async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  h.onToolRelease(async () => { if (error) throw new Error('page error'); return null })
  try {
    const close = h.request('desktop:close-tab', start.tab)
    if (error) await assert.rejects(close, /page error/)
    else await close
    assert.equal(start.signal.aborted, false)
  } finally { start.complete() }
  await start.launched
  assert.equal(h.spawns.length, 2)
  assert.equal(h.spawns[1]!.stopped, false)
  h.onToolRelease(async () => () => {})
  await h.request('desktop:close-tab', start.tab)
  assert.equal(h.spawns[1]!.stopped, true)
}))

test('quit aborts a starting worktree without waiting for a page decision, and waits for bridge disposal', async () => fixture(async (h, directory) => {
  const disposal = checkoutGate(), page = checkoutGate()
  let disposing = false, released = false, finished = false, quit = false
  h.onBridgeDisposal(async () => { disposing = true; await disposal.wait })
  const start = await slowWorktree(h, directory)
  h.onToolRelease(async () => { released = true; await page.wait; return () => { finished = true } })
  const close = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => released, Boolean, 'page decision started')
    assert.equal(h.beginQuit(), true)
    const stopped = h.waitForQuit().then(() => { quit = true })
    await waitFor(() => start.signal.aborted && disposing, Boolean, 'checkout aborted before disposal')
    await pause(50)
    assert.equal(quit, false)
    disposal.release()
    await waitFor(() => quit, Boolean, 'quit completed before page decision')
    await stopped
    await close
    await assert.rejects(start.launched, /cancelled/)
    assert.equal(h.spawns.length, 1)
    assert.equal(h.transitionsPending(), false)
  } finally { disposal.release(); page.release(); start.complete() }
  await waitFor(() => finished, Boolean, 'late release finalized')
}))

for (const quit of [false, true]) test((quit ? 'quit' : 'close') + ' during restart prevents a replacement worktree launch', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const tab = (await h.request('desktop:create-tab', 'new', profile.id, 'Restart', { worktree: true })).activeTabId!
  const stop = checkoutGate(), entered = checkoutGate()
  h.blockSessionStop(tab, stop.wait, entered.release)
  const restart = h.request('desktop:restart-tab', tab)
  await entered.wait
  const closed = quit ? (h.beginQuit(), h.waitForQuit()) : h.request('desktop:close-tab', tab)
  stop.release()
  await assert.rejects(restart, /cancelled|shutting down/)
  await closed
  assert.equal(h.spawns.length, 1)
  assert.equal(h.spawns[0]!.stopped, true)
  assert.equal(h.transitionsPending(), false)
}))

for (const decision of ['during stop', 'during checkout', 'veto']) test('a page decision follows a replacement checkout: ' + decision, async () => fixture(async (h, directory) => {
  const start = await slowWorktree(h, directory)
  const page = checkoutGate(), stop = checkoutGate(), replacement = checkoutGate()
  let stopping = false, calls = 0, finishes = 0
  let signal: AbortSignal | undefined
  h.blockSessionStop(start.tab, stop.wait, () => { stopping = true })
  h.onToolRelease(async () => {
    calls++
    await page.wait
    return decision === 'veto' ? null : () => { finishes++ }
  })
  h.setNextSpawn(async options => {
    signal = options.signal
    signal.addEventListener('abort', replacement.release, { once: true })
    await replacement.wait
  })
  const restart = h.request('desktop:restart-tab', start.tab)
  void restart.catch(() => {})
  const closed = h.request('desktop:close-tab', start.tab)
  try {
    await waitFor(() => calls, Boolean, 'original page asked')
    start.complete()
    await start.launched
    await waitFor(() => stopping, Boolean, 'old session stopping')
    if (decision === 'during stop') {
      page.release()
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    stop.release()
    if (decision !== 'during stop') {
      await waitFor(() => signal, Boolean, 'replacement checkout began')
      page.release()
    }
    if (decision === 'veto') {
      await closed
      assert.equal(signal?.aborted, false)
      replacement.release()
      await restart
      assert.equal(h.spawns.length, 3)
      assert.equal(h.spawns[2]!.stopped, false)
    } else {
      if (decision === 'during checkout') await waitFor(() => signal?.aborted, Boolean, 'replacement checkout aborted')
      else await waitFor(() => finishes, Boolean, 'closed before replacement checkout')
      await assert.rejects(restart, /cancelled/)
      await closed
      assert.equal(h.spawns.length, 2)
      assert.equal(finishes, 1)
    }
    assert.equal(calls, 1)
  } finally { start.complete(); page.release(); stop.release(); replacement.release() }
}))

test('quit waits for ordinary close teardown already running behind a restart', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = (await h.createMain()).activeTabId!
  const stop = checkoutGate(), entered = checkoutGate()
  h.setNextSpawn(async () => { h.blockSessionStop(tab, stop.wait, entered.release) })
  const restart = h.request('desktop:restart-tab', tab)
  let settled = false
  const closed = h.request('desktop:close-tab', tab).then(state => { settled = true; return state })
  try {
    await restart
    await entered.wait
    h.beginQuit()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false)
  } finally { stop.release() }
  assert.equal((await closed).tabs.some(item => item.id === tab), false)
  await h.waitForQuit()
}))

test('a session keeps its own worktree choice when it restarts before Copilot stored it', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    await harness.createMain()
    const latest = async () => (await harness.request('desktop:get-state')).tabs.at(-1)!
    // A normal project, one session in a worktree: Copilot has not stored it yet, so a restart starts it fresh.
    await harness.request('desktop:create-tab', null, profile.id, 'In a worktree', { worktree: true })
    const chosen = await latest()
    assert.equal(chosen.launchWorktree, true)
    await harness.request('desktop:restart-tab', chosen.id)
    assert.ok(harness.spawns.at(-1)!.args.some((arg) => arg.startsWith('--worktree=')), `restart keeps the worktree: ${harness.spawns.at(-1)!.args.join(' ')}`)
    // A worktree project, one session in the project folder.
    profile.launch = { ...profile.launch, worktree: true }
    await harness.request('desktop:create-tab', null, profile.id, 'In the folder', { worktree: false })
    const folder = await latest()
    assert.equal(folder.launchWorktree, false)
    await harness.request('desktop:restart-tab', folder.id)
    assert.ok(!harness.spawns.at(-1)!.args.some((arg) => arg.startsWith('--worktree')), `restart stays in the folder: ${harness.spawns.at(-1)!.args.join(' ')}`)
    assert.equal(profile.launch.worktree, true, 'the project setting is unchanged')
    // Saved and restored: the tab starts as it first did.
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    const savedTabs = saved.profiles[0]!.tabs
    assert.deepEqual(savedTabs.filter((tab) => tab.title === 'In the folder').map((tab) => tab.launchWorktree), [false])
  })
})

test('a restored tab Copilot never stored starts the way it first started, worktree or not', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  profile.tabs = [{ title: 'In the folder', lastSessionId: null, launchWorktree: false }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--worktree')), `restore stays in the folder: ${harness.spawns[0]!.args.join(' ')}`)
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.launchWorktree, false)
}))

test('a new session can start in an existing worktree of the project, and restarts and restores there', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    // Even in a project whose sessions get a new worktree, an existing one is never combined with --worktree.
    profile.launch = { ...profile.launch, worktree: true }
    const feature = await linkedWorktree(directory, 'feature', 'feature/login')
    await harness.createMain()
    const listed = await harness.request('desktop:list-session-worktrees', profile.id) as { path: string; name: string; branch: string | null }[]
    assert.deepEqual(listed.map((entry) => [entry.path.toLowerCase(), entry.name, entry.branch]), [[feature.toLowerCase(), 'feature', 'feature/login']])
    await harness.request('desktop:create-tab', null, profile.id, 'On the feature', { worktreePath: feature })
    const started = harness.spawns.at(-1)!
    assert.ok(sameFolderText(started.cwd, feature), `runs in the worktree: ${started.cwd}`)
    assert.ok(!started.args.some((arg) => arg.startsWith('--worktree')), started.args.join(' '))
    assert.ok(started.args.some((arg) => arg.startsWith('--session-id=')), 'an ordinary fresh session, with its own id')
    const tab = (await harness.request('desktop:get-state')).tabs.at(-1)!
    assert.ok(sameFolderText(tab.launchWorktreePath ?? '', feature))
    assert.equal(tab.launchWorktree, false)
    assert.equal(profile.launch.worktree, true, 'the project setting is unchanged')
    await harness.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, feature), 'a restart runs there again')
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.ok(sameFolderText(saved.profiles[0]!.tabs.find((entry) => entry.title === 'On the feature')?.launchWorktreePath ?? '', feature))
    // Only a listed linked worktree is accepted: not the main checkout, not some other folder, not with a new worktree too.
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Main', { worktreePath: directory }), /no longer a worktree/)
    await mkdir(join(directory, 'plain'))
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Plain', { worktreePath: join(directory, 'plain') }), /no longer a worktree/)
    await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'Both', { worktree: true, worktreePath: feature }), /Invalid session options/)
  })
})

test('a chosen worktree stays valid when more worktrees than the start-in list shows are added later', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const chosen = await linkedWorktree(directory, 'zz-chosen', 'chosen')
    await harness.createMain()
    await harness.request('desktop:create-tab', null, profile.id, 'Chosen', { worktreePath: chosen })
    for (let index = 0; index < 50; index++) await linkedWorktree(directory, `aa-${String(index).padStart(2, '0')}`, `branch-${index}`)
    const listed = await harness.request('desktop:list-session-worktrees', profile.id) as { path: string }[]
    assert.equal(listed.length, 50)
    assert.ok(!listed.some((entry) => sameFolderText(entry.path, chosen)), 'the chosen worktree is past the list cap now')
    const tab = (await harness.request('desktop:get-state')).tabs.at(-1)!
    await harness.request('desktop:restart-tab', tab.id)
    assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, chosen), `a restart still runs there: ${harness.spawns.at(-1)!.cwd}`)
  })
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const chosen = await linkedWorktree(directory, 'zz-chosen', 'chosen')
    for (let index = 0; index < 50; index++) await linkedWorktree(directory, `aa-${String(index).padStart(2, '0')}`, `branch-${index}`)
    profile.tabs = [{ title: 'Chosen', lastSessionId: null, launchWorktree: false, launchWorktreePath: chosen }]
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
    await harness.restoreSaved()
    assert.ok(sameFolderText(harness.spawns[0]!.cwd, chosen), `a restore still runs there: ${harness.spawns[0]!.cwd}`)
  })
})

test('a restored tab whose worktree is gone is not started elsewhere, keeps its binding, and a replacement changes only that session', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const feature = await linkedWorktree(directory, 'feature', 'feature')
  const gone = await linkedWorktree(directory, 'gone', 'gone')
  await rm(join(directory, '.git', 'worktrees', 'gone'), { recursive: true })
  profile.tabs = [
    { title: 'Feature', lastSessionId: null, launchWorktree: false, launchWorktreePath: feature },
    { title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.restoreSaved()
  // The shown tab would have started first: it is not started in the project folder instead.
  assert.equal(harness.spawns.length, 0)
  let goneTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Gone')!
  assert.equal(goneTab.status, 'dormant')
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', gone), 'the saved binding is kept')
  assert.equal(goneTab.folderMissing?.kind, 'worktree')
  assert.equal(goneTab.folderMissing?.reason, 'unusable')
  // Check again refuses the same way, and nothing starts.
  await assert.rejects(async () => harness.request('desktop:restart-tab', goneTab.id), /cannot be used as a worktree of this project/)
  assert.equal(harness.spawns.length, 0)
  const featureTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Feature')!
  await harness.request('desktop:restart-tab', featureTab.id)
  assert.ok(sameFolderText(harness.spawns[0]!.cwd, feature), harness.spawns[0]!.cwd)

  // A folder that is not a worktree of the project is refused; a cancelled confirmation changes nothing.
  await mkdir(join(directory, 'plain'))
  harness.chooseFolder(join(directory, 'plain'))
  await assert.rejects(async () => harness.request('desktop:choose-tab-folder', goneTab.id), /cannot be used as a worktree of this project/)
  harness.chooseFolder(feature)
  const cancelled = harness.answerMessageBoxes(1)
  await harness.request('desktop:choose-tab-folder', goneTab.id)
  assert.equal(cancelled.length, 1)
  assert.match(cancelled[0]!.detail, /for this session only/)
  goneTab = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Gone')!
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', gone), 'a cancelled choice keeps the binding')
  assert.equal(harness.spawns.length, 1)

  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', goneTab.id)
  assert.equal(harness.spawns.length, 2)
  assert.ok(sameFolderText(harness.spawns[1]!.cwd, feature), `it starts in the chosen worktree: ${harness.spawns[1]!.cwd}`)
  const tabs = (await harness.request('desktop:get-state')).tabs
  goneTab = tabs.find((tab) => tab.title === 'Gone')!
  assert.ok(sameFolderText(goneTab.launchWorktreePath ?? '', feature))
  assert.equal(goneTab.folderMissing, undefined)
  assert.ok(sameFolderText(tabs.find((tab) => tab.title === 'Feature')!.launchWorktreePath ?? '', feature), 'the sibling is unchanged')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.path, directory), 'the project folder is unchanged')
  assert.ok(sameFolderText(saved.profiles[0]!.tabs.find((entry) => entry.title === 'Gone')?.launchWorktreePath ?? '', feature))
}))

test('a worktree a dormant tab resumes in is kept even while its saved folder is still being read', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    const savedId = randomSessionId()
    profile.tabs = [{ title: 'Saved there', lastSessionId: savedId }, { title: 'Shown', lastSessionId: null }]
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    let releaseReads!: () => void
    harness.blockDormantFolderReads(new Promise<void>((resolve) => { releaseReads = resolve }))
    await harness.restore()
    const shared = await startWorktreeSession(harness, directory, git.path)
    // The saved session started in that worktree; the dormant tab has not read so yet.
    await mkdir(join(directory, 'session-state', savedId), { recursive: true })
    await writeFile(join(directory, 'session-state', savedId, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId: savedId, startTime: new Date().toISOString(), context: { cwd: shared.worktree } } }) + '\n')
    const asked = harness.answerMessageBoxes(0)
    await harness.request('desktop:close-tab', shared.tabId)
    // Without waiting for the read, the cleanup would finish here and remove the worktree.
    await Promise.race([harness.worktreeCleanups(), new Promise((resolve) => setTimeout(resolve, 1_000))])
    releaseReads()
    await harness.worktreeCleanups()
    assert.equal(asked.length, 0)
    assert.equal(await access(shared.worktree).then(() => true, () => false), true, 'the dormant tab resumes there')
    const dormant = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Saved there')!
    assert.equal(dormant.status, 'dormant')
    assert.equal(dormant.worktree?.name, shared.name)
  })
})

test('closing a worktree session explains a paused operation even if it began during confirmation', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { profile, capabilities } = configure(h, directory)
    profile.defaultResumeMode = 'new'
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    h.createTestWindow()
    await h.createMain()
    const notices = h.captureWorkflowNotifications()
    const admin = (cwd: string) => execFileSync(git.path, ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' }).trim()
    const first = await startWorktreeSession(h, directory, git.path)
    await mkdir(join(admin(first.worktree), 'rebase-merge'))
    const prompts = h.answerMessageBoxes(0)
    await h.request('desktop:close-tab', first.tabId)
    await h.worktreeCleanups()
    assert.equal(prompts.length, 0)
    assert.ok(existsSync(first.worktree))
    assert.match(notices.find(n => n.title === 'Worktree kept')?.body ?? '', /rebase.*git status.*finish or abort/)

    await h.requestSettings('desktop-settings:update-preferences', { worktreeCleanup: 'ask' })
    const second = await startWorktreeSession(h, directory, git.path)
    const notes = join(second.worktree, 'notes.txt')
    writeFileSync(notes, 'uncommitted')
    const accepted = h.answerMessageBoxes(0, () => mkdir(join(admin(second.worktree), 'sequencer')))
    await h.request('desktop:close-tab', second.tabId)
    await h.worktreeCleanups()
    assert.equal(accepted.length, 1)
    assert.equal(await readFile(notes, 'utf8'), 'uncommitted')
    assert.ok(!h.shellCalls.some(call => call.action === 'trash'))
    const kept = notices.filter(n => n.title === 'Worktree kept').at(-1)
    assert.match(kept?.body ?? '', /cherry-pick or revert.*git status/)
    assert.ok(kept?.body.includes(second.name))

    const third = await startWorktreeSession(h, directory, git.path)
    writeFileSync(join(admin(third.worktree), 'gitdir'), 'invalid backpointer\n')
    await h.request('desktop:close-tab', third.tabId)
    await h.worktreeCleanups()
    assert.equal(accepted.length, 1, 'no confirmation offered for an unverifiable worktree')
    assert.ok(existsSync(third.worktree))
    assert.match(notices.find(n => n.title === 'Worktree kept' && n.body.includes(third.name))?.body ?? '', /could not verify.*git status/)
  })
})

test('closing a worktree session reports failed cleanup without promising the folder was kept', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    await harness.createMain()
    const notices = harness.captureWorkflowNotifications()
    const first = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(first.worktree, 'notes.txt'), 'unsaved')
    harness.answerMessageBoxes(0, () => { throw new Error('prompt failed') })
    await harness.request('desktop:close-tab', first.tabId)
    await harness.worktreeCleanups()
    const warning = notices.find(n => n.title === 'Worktree cleanup failed')
    assert.match(warning?.body ?? '', /prompt failed/)
    assert.doesNotMatch(warning!.body, /was kept/)
    assert.ok(existsSync(first.worktree))

    const second = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(second.worktree, 'notes.txt'), 'unsaved')
    harness.answerMessageBoxes(0)
    // A lock during trash must stop unregistering the now-missing worktree.
    harness.beforeTrash(() => { execFileSync(git.path, ['worktree', 'lock', second.worktree], { cwd: second.repo }) })
    await harness.request('desktop:close-tab', second.tabId)
    await harness.worktreeCleanups()
    const latest = notices.filter(n => n.title === 'Worktree cleanup failed').at(-1)
    const { plain } = await worktreeRepository(directory, git.path)
    assert.match(latest?.body ?? '', supportsNulWorktreeList(plain, second.repo) ? /^Git still lists the worktree\./ : /^Git registration is unknown\./)
    assert.match(latest!.body, /The path is missing\..*Branch cleanup was skipped\..*Could not remove worktree/)
    assert.doesNotMatch(latest!.body, /was kept/)
    assert.equal(existsSync(second.worktree), false)
  })
})

test('storage inspection is blocked during session cleanup, even for the first Git panel', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo } = await worktreeRepository(directory, git.path)
    const { profile } = configure(h, repo)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const { tabId, worktree, name } = await startWorktreeSession(h, directory, git.path)
    writeFileSync(join(worktree, 'notes.txt'), 'unsaved')
    writeFileSync(join(worktree, '.gitignore'), 'cache/\n')
    await mkdir(join(worktree, 'cache'))
    writeFileSync(join(worktree, 'cache', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55')
    h.answerMessageBoxes(0)
    let refusal: unknown
    h.beforeTrash(async () => {
      const project = await h.request<import('./git-types.js').GitProjectView>('desktop:git-open', profile.id)
      const id = project.repos[0]!.id
      const rows = await h.request<import('./git-types.js').GitWorktreeView[]>('desktop:git-worktrees', profile.id, id)
      const row = rows.find(item => item.branch === name)!
      try {
        await h.request('desktop:git-worktree-storage', profile.id, id, randomUUID(), row.path, { headOid: row.head, branch: name })
      } catch (error) { refusal = error }
      await h.request('desktop:git-close', profile.id)
    })
    await h.request('desktop:close-tab', tabId)
    await h.worktreeCleanups()
    assert.match(String(refusal), /Storage inspection is unavailable/)
    assert.equal(existsSync(worktree), false)
  })
})

test('Reopen last closed session during the cleanup prompt protects its original checkout', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo } = await worktreeRepository(directory, git.path)
    const { profile } = configure(h, repo)
    profile.defaultResumeMode = 'new'
    h.createTestWindow()
    const { tabId, worktree } = await startWorktreeSession(h, directory, git.path)
    const notes = join(worktree, 'notes.txt')
    writeFileSync(notes, 'saved locally')
    const prompts = h.holdMessageBoxes()
    await h.request('desktop:close-tab', tabId)
    await waitFor(async () => prompts.length, count => count === 1, 'worktree removal prompt')
    try {
      await h.request('desktop:reopen-session')
      assert.ok(sameFolderText(h.spawns.at(-1)!.cwd, worktree))
    } finally {
      prompts[0]!.answer(0)
      await h.worktreeCleanups()
    }
    assert.equal(await readFile(notes, 'utf8'), 'saved locally')
  })
})

test('closing a worktree session removes its worktree and branch when nothing is lost, and asks before discarding changes', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
    harness.createTestWindow()
    await harness.createMain()
    const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
    const { execFileSync } = await import('node:child_process')
    const branches = (repo: string): string[] => execFileSync(git.path, ['branch', '--format=%(refname:short)'], { cwd: repo, encoding: 'utf8' }).split('\n').filter(Boolean)

    // Clean: removed without a prompt, branch and all.
    const asked = harness.answerMessageBoxes(1)
    const clean = await startWorktreeSession(harness, directory, git.path)
    await harness.request('desktop:close-tab', clean.tabId)
    await harness.worktreeCleanups()
    assert.equal(asked.length, 0, 'nothing to lose, nothing asked')
    assert.equal(await exists(clean.worktree), false)
    assert.ok(!branches(clean.repo).includes(clean.name))
    const launches = harness.spawns.length
    await assert.rejects(harness.request('desktop:reopen-session'), /worktree is unavailable/)
    assert.equal(harness.spawns.length, launches)
    assert.equal(await exists(clean.worktree), false)

    // Changes: asked; keeping leaves everything as it was.
    const dirty = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(dirty.worktree, 'notes.txt'), 'unsaved\n')
    await harness.request('desktop:close-tab', dirty.tabId)
    await harness.worktreeCleanups()
    assert.equal(asked.length, 1)
    assert.match(asked[0]!.detail, /1 uncommitted change/)
    assert.equal(await exists(join(dirty.worktree, 'notes.txt')), true)
    assert.ok(branches(dirty.repo).includes(dirty.name))

    // Changes, confirmed: the folder goes to the Recycle Bin and git forgets it.
    const confirmed = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(confirmed.worktree, 'notes.txt'), 'unsaved\n')
    // Git names the folder by its real path (macOS: /private/var for /var).
    const confirmedReal = realpathSync.native(confirmed.worktree).toLowerCase()
    let accepted = harness.answerMessageBoxes(0)
    await harness.request('desktop:close-tab', confirmed.tabId)
    await harness.worktreeCleanups()
    assert.equal(accepted.length, 1)
    assert.ok(harness.shellCalls.some((call) => call.action === 'trash' && call.target.toLowerCase() === confirmedReal))
    assert.equal(await exists(confirmed.worktree), false)
    assert.ok(!execFileSync(git.path, ['worktree', 'list', '--porcelain'], { cwd: confirmed.repo, encoding: 'utf8' }).includes(confirmed.name))

    // Locked while the confirmation was open: kept, folder, registration and branch.
    const lockedLate = await startWorktreeSession(harness, directory, git.path)
    writeFileSync(join(lockedLate.worktree, 'notes.txt'), 'unsaved\n')
    const trashesBefore = harness.shellCalls.filter((call) => call.action === 'trash').length
    const lockedAsked = harness.answerMessageBoxes(0, () => {
      execFileSync(git.path, ['worktree', 'lock', lockedLate.worktree], { cwd: lockedLate.repo })
    })
    await harness.request('desktop:close-tab', lockedLate.tabId)
    await harness.worktreeCleanups()
    assert.equal(lockedAsked.length, 1)
    assert.equal(harness.shellCalls.filter((call) => call.action === 'trash').length, trashesBefore, 'a locked worktree is never trashed')
    assert.equal(await exists(join(lockedLate.worktree, 'notes.txt')), true)
    assert.ok(branches(lockedLate.repo).includes(lockedLate.name))
    accepted = harness.answerMessageBoxes(0)

    // Another open tab runs there: kept, without asking.
    const shared = await startWorktreeSession(harness, directory, git.path)
    const other = (await harness.request('desktop:create-tab', 'new', profile.id, 'Also there')) as DesktopState
    const otherId = harness.spawns.at(-1)!.args.find((arg) => arg.startsWith('--session-id='))!.slice('--session-id='.length)
    await mkdir(join(directory, 'session-state', otherId), { recursive: true })
    await writeFile(join(directory, 'session-state', otherId, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId: otherId, startTime: new Date().toISOString(), context: { cwd: shared.worktree } } }) + '\n')
    await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === other.activeTabId)?.sessionCwd, Boolean, 'the other tab reports its folder')
    const before = accepted.length
    await harness.request('desktop:close-tab', shared.tabId)
    await harness.worktreeCleanups()
    assert.equal(accepted.length, before)
    assert.equal(await exists(shared.worktree), true, 'still in use by another tab')

    // Keep: never touched.
    await harness.requestSettings('desktop-settings:update-preferences', { worktreeCleanup: 'keep' })
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { worktreeCleanup: 'always' }), /Invalid desktop preferences/)
    const kept = await startWorktreeSession(harness, directory, git.path)
    await harness.request('desktop:close-tab', kept.tabId)
    await harness.worktreeCleanups()
    assert.equal(await exists(kept.worktree), true)
  })
})
