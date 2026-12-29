import assert from 'node:assert/strict'
import {
  access,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { workspaceIdentity } from './wsl-location.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('resuming a stored session keeps its own model and effort; a new session gets the workspace default', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  capabilities.supportedOptions = [...capabilities.supportedOptions, '--model', '--effort']
  profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'high' }
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { selectedModel: 'chosen-in-session' } }) + '\n')
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  for (const spawn of [harness.spawns[0]!, (await harness.request('desktop:restart-tab', tabId), harness.spawns.at(-1)!)]) {
    assert.ok(spawn.args.includes(`--resume=${SOURCE}`), spawn.args.join(' '))
    assert.ok(!['--model', '--effort', '--reasoning-effort'].some((flag) => spawn.args.includes(flag)), spawn.args.join(' '))
  }
  await harness.request('desktop:create-tab', 'new', profile.id)
  const fresh = harness.spawns.at(-1)!.args
  assert.deepEqual(fresh.slice(fresh.indexOf('--model'), fresh.indexOf('--model') + 4), ['--model', 'workspace-model', '--effort', 'high'])
}))

test('Continue and the picker start fresh with the workspace model when Copilot has no session to resume', async () => {
  for (const mode of ['continue', 'picker'] as const) {
    await fixture(async (harness, directory) => {
      const { profile, capabilities } = configure(harness, directory)
      capabilities.supportedOptions = [...capabilities.supportedOptions, '--model', '--reasoning-effort']
      profile.launch = { ...profile.launch, model: 'workspace-model', reasoningEffort: 'low' }
      profile.defaultResumeMode = mode
      const flag = mode === 'continue' ? '--continue' : '--resume'
      await harness.createMain()
      const fresh = harness.spawns[0]!.args
      assert.ok(!fresh.includes(flag) && fresh.some((arg) => arg.startsWith('--session-id=')), fresh.join(' '))
      assert.deepEqual(fresh.slice(fresh.indexOf('--model'), fresh.indexOf('--model') + 4), ['--model', 'workspace-model', '--reasoning-effort', 'low'])
      const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify({ type: 'session.start', data: {} }) + '\n')
      await harness.request('desktop:create-tab', null, profile.id)
      const resumed = harness.spawns.at(-1)!.args
      assert.ok(resumed.includes(flag), resumed.join(' '))
      assert.ok(!['--model', '--reasoning-effort'].some((option) => resumed.includes(option)), resumed.join(' '))
    })
  }
})

function assertRestricted(args: string[]): void {
  assert.ok(args.includes('--available-tools=view,glob,grep,ask_user'))
  assert.ok(args.includes('--mode=interactive'))
  assert.ok(args.includes('--no-remote') && args.includes('--no-remote-export'))
  for (const forbidden of ['--allow-all', '--autopilot', 'autopilot', '--agent', '--worktree']) assert.ok(!args.includes(forbidden), `Unexpected launch arg: ${forbidden}`)
}

test('explicit CLI close removes legacy profile settings and helper files', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const opened = await harness.createMain()
  const tab = opened.tabs[0]!
  const profile = join(directory, 'browser-profiles', tab.browserProfileId!)
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'settings.json'), 'saved-page')
  await mkdir(join(directory, 'Partitions', encodeURIComponent(`browser-debug:${tab.browserProfileId}`)), { recursive: true })
  const helper = harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_HELPER!
  await access(helper)
  const closed = await harness.request('desktop:close-tab', tab.id)
  assert.equal(closed.tabs.length, 0)
  await assert.rejects(access(profile))
  await assert.rejects(access(helper))
  assert.deepEqual(harness.browserStorageClears.map(entry => entry.operation), ['closeAllConnections', 'clearData', 'clearCache', 'clearAuthCache'])
  assert.ok(harness.browserStorageClears.every(entry => entry.partition === `persist:browser-debug:${tab.browserProfileId}`))
  await assert.rejects(async () => harness.request('desktop:browser-state', tab.id), /closed/)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs, [])
}))

test('failed capability detection reports a retryable error before launching a configured model', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.launch.model = 'gpt-5.3-codex'
    capabilities.probeFailed = true
    await assert.rejects(harness.createMain(), /Could not determine Copilot CLI capabilities.*Retry CLI detection from Settings/)
    assert.equal(harness.spawns.length, 0)
  })
})

test('a successful probe without --model retains the unsupported-option error', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.launch.model = 'gpt-5.3-codex'
    await assert.rejects(harness.createMain(), /This Copilot CLI version does not support --model/)
    assert.equal(harness.spawns.length, 0)
  })
})

test('failed capability detection does not stop a running session during restart', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    // The tab never got a prompt, so Copilot did not store it and the restart would start it fresh with this model.
    const opened = await harness.createMain()
    profile.launch.model = 'gpt-5.3-codex'
    capabilities.probeFailed = true
    await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), /Could not determine Copilot CLI capabilities/)
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0]!.stopped, false)
  })
})

test('restarting a tab Copilot never stored refuses an unsupported model or effort before stopping it', async () => {
  for (const [field, flag] of [['model', '--model'], ['reasoningEffort', '--reasoning-effort']] as const) {
    await fixture(async (harness, directory) => {
      const { profile } = configure(harness, directory)
      const opened = await harness.createMain()
      profile.launch = { ...profile.launch, ...(field === 'model' ? { model: 'gpt-5.3-codex' } : { reasoningEffort: 'high' }) }
      await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), new RegExp(`does not support ${flag}`))
      assert.equal(harness.spawns.length, 1)
      assert.equal(harness.spawns[0]!.stopped, false)
    })
  }
})

test('Restricted mode is refused when capability detection failed, and a restart leaves the session running', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    const opened = await harness.createMain()
    assert.ok(harness.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
    capabilities.probeFailed = true
    capabilities.toolAllowlist = false
    await assert.rejects(async () => harness.request('desktop:restart-tab', opened.activeTabId), /Restricted mode was not started/)
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0]!.stopped, false)
    await assert.rejects(harness.createMain(), /Restricted mode was not started/)
    assert.equal(harness.spawns.length, 1)
  })
})

test('a probe that failed at startup is asked again at launch, for Restricted mode with launch options too', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.launch.mode = 'plan'
    const working = { ...capabilities, supportedOptions: [...capabilities.supportedOptions] }
    capabilities.probeFailed = true
    capabilities.toolAllowlist = false
    const rechecks = harness.recheckFinds(working)
    await harness.createMain()
    assert.equal(rechecks.count, 1)
    assert.ok(harness.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
    assert.ok(!harness.spawns[0]!.args.includes('--deny-tool=write'))
    // Detection works now, so the next launch does not ask again.
    await harness.createMain()
    assert.equal(rechecks.count, 1)
  })
})

test('session launch keeps the inherited PATH when adding the Copilot runtime directory', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'Path'
    const inheritedPath = process.env[pathKey] ?? ''

    await harness.createMain()

    assert.equal(
      harness.spawns[0]?.env[pathKey],
      ['C:/Program Files/nodejs', inheritedPath].filter(Boolean).join(';'),
    )
  })
})

test('session launch protects credentials inherited from the ambient environment', async () => {
  const name = 'DESKTOP_LIFECYCLE_TEST_TOKEN'
  const previous = process.env[name]
  process.env[name] = 'test-only-secret'
  try {
    await fixture(async (harness, directory) => {
      configure(harness, directory)
      await harness.createMain()
      assert.ok(harness.spawns[0]?.args.includes(`--secret-env-vars=${name}`))
    })
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
})

test('restart IPC reapplies side-chat restrictions after profile escalation, before stopping the old PTY', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    const sideId = opened.activeTabId!
    profile.permissionPreset = 'full-access'
    profile.launch = { ...profile.launch, mode: 'autopilot', agent: 'writer', worktree: true, remoteControl: 'enable', remoteExport: 'enable' }
    const restarted = await harness.request('desktop:restart-tab', sideId)
    assert.equal(harness.spawns.length, 3)
    assertRestricted(harness.spawns[2]!.args)
    assert.equal(harness.spawns[0]!.stopped, false)
    assert.equal(harness.spawns[1]!.stopped, true)
    assert.equal(restarted.tabs.find((tab) => tab.id === sideId)?.sessionPermissionPreset, 'read-only')
    assert.equal(restarted.tabs.find((tab) => tab.id === sideId)?.lastSessionId, FORK)
    capabilities.toolAllowlist = false
    await assert.rejects(async () => harness.request('desktop:restart-tab', sideId), /tool allowlists/)
    assert.equal(harness.spawns.length, 3)
    assert.equal(harness.spawns[2]!.stopped, false)
  })
})

test('restored side chats remain restricted under a full-access autopilot workspace', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'full-access'
    profile.launch.mode = 'autopilot'
    profile.tabs = [{ title: 'Main', lastSessionId: SOURCE }, { title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }]
    await harness.restore()
    const state = await harness.request('desktop:get-state')
    assert.equal(state.tabs.length, 2)
    // The pair is on screen, so both start at once, in either order: tell them apart by session.
    const spawnOf = (id: string): string[] => harness.spawns.find((spawn) => spawn.args.some((arg) => arg.endsWith(id)))!.args
    assert.ok(spawnOf(SOURCE).includes('--allow-all'), 'resume preserves the original startup baseline')
    assertRestricted(spawnOf(FORK))
    assert.equal(state.tabs[1]!.sideParentTabId, state.tabs[0]!.id)
    assert.equal(state.tabs[1]!.sessionPermissionPreset, 'read-only')
  })
})

test('duplicate fork IPC reports existing side chat instead of ignoring UUID/title and changing focus', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    await harness.request('desktop:activate-tab', main.activeTabId)
    await assert.rejects(async () => harness.request('desktop:fork-side-chat', main.activeTabId, SOURCE, 'Different title'), /already has a side chat/)
    const after = await harness.request('desktop:get-state')
    assert.equal(after.activeTabId, main.activeTabId)
    assert.deepEqual(after.tabs.map((tab) => [tab.id, tab.title, tab.lastSessionId]), opened.tabs.map((tab) => [tab.id, tab.title, tab.lastSessionId]))
    assert.equal(harness.spawns.length, 2)
  })
})

test('profile permission edits affect new sessions but restart preserves an existing session permission', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const opened = await harness.createMain()
    profile.permissionPreset = 'full-access'

    const restarted = await harness.request('desktop:restart-tab', opened.activeTabId)

    assert.equal(harness.spawns.length, 2)
    assert.ok(!harness.spawns[1]!.args.includes('--allow-all'))
    assert.equal(restarted.tabs[0]?.sessionPermissionPreset, 'default')
  })
})

test('default auto-resume mints an id when it actually starts a fresh session', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const opened = await harness.createMain()
    const sessionId = opened.tabs[0]?.lastSessionId
    assert.ok(sessionId)
    assert.ok(harness.spawns[0]?.args.includes(`--session-id=${sessionId}`))

    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"auto","allowAllPermissions":false}}\n')
    harness.spawns[0]!.emitData('\u001b[?25h')
    const changed = await waitFor(() => harness.request('desktop:get-state'), state => state.tabs[0]?.sessionPermissionMode === 'assisted',
      'the permission monitor reads the newly created session log')
    assert.equal(changed.tabs[0]?.sessionPermissionMode, 'assisted')
  })
})

test('restored sessions use their persisted permission instead of the current profile default', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.defaultResumeMode = 'new'
    profile.tabs = [{ title: 'Existing', lastSessionId: SOURCE, sessionPermissionPreset: 'full-access' }]

    await harness.restore()
    const state = await harness.request('desktop:get-state')

    assert.ok(harness.spawns[0]!.args.includes('--allow-all'))
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--available-tools=')))
    assert.equal(state.tabs[0]?.sessionPermissionPreset, 'full-access')
  })
})

test('structured permission events update only the session and resume without replaying mode as a baseline flag', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    profile.defaultResumeMode = 'new'
    const opened = await harness.createMain()
    const tabId = opened.activeTabId!

    const sessionId = opened.tabs[0]!.lastSessionId!
    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"on","allowAllPermissions":true}}\n')
    harness.spawns[0]!.emitData('\u001b[?25h')
    const changed = await waitFor(() => harness.request('desktop:get-state'), state => state.tabs[0]?.sessionPermissionMode === 'allow-all', 'the new permission mode')

    assert.equal(profile.permissionPreset, 'read-only')
    assert.equal(changed.tabs[0]?.sessionPermissionPreset, 'read-only')
    assert.equal(changed.tabs[0]?.sessionPermissionMode, 'allow-all')
    assert.equal(harness.spawns.length, 1)

    const restarted = await harness.request('desktop:restart-tab', tabId)
    assert.equal(restarted.tabs[0]?.lastSessionId, sessionId)
    assert.equal(restarted.tabs[0]?.sessionPermissionPreset, 'read-only')
    assert.equal(restarted.tabs[0]?.sessionPermissionMode, 'allow-all')
    assert.equal(harness.spawns.length, 2)
    assert.ok(!harness.spawns[1]!.args.includes('--allow-all'))
    assert.ok(harness.spawns[1]!.args.some((arg) => arg.startsWith('--available-tools=')))
  })
})

test('side-chat runtime mode is displayed but never persisted or replayed as a launch flag', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    const main = await harness.createMain()
    const opened = await harness.createSide(profile, main.activeTabId!)
    const sideId = opened.activeTabId!
    const sessionDirectory = join(directory, 'session-state', FORK)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'), '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"on","allowAllPermissions":true}}\n')
    harness.spawns[1]!.emitData('\u001b[?25h')
    // The permission monitor attaches and reads the log asynchronously (output starts a read; it also polls): wait for
    // the mode rather than for a fixed time a slow runner can miss.
    const changed = await waitFor(() => harness.request('desktop:get-state'),
      (state) => state.tabs.find((tab) => tab.id === sideId)?.sessionPermissionMode === 'allow-all', 'side chat shows allow-all')
    assert.equal(changed.tabs.find((tab) => tab.id === sideId)?.sessionPermissionMode, 'allow-all')
    assert.equal(profile.tabs.find((tab) => tab.sideChat)?.sessionPermissionMode, undefined)

    await harness.request('desktop:restart-tab', sideId)
    assertRestricted(harness.spawns[2]!.args)
  })
})

test('remote tabs are never persisted as restorable local sessions', async () => {
  await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    profile.permissionPreset = 'read-only'
    capabilities.remoteSessions = true
    const state = await harness.request('desktop:connect-remote-session', 'remote-session-1', workspaceIdentity(profile))
    assert.equal(state.tabs[0]?.remote, true)
    assert.equal(state.tabs[0]?.sessionPermissionPreset, null)
    assert.ok(!harness.spawns[0]!.args.some((arg) => arg.startsWith('--available-tools=')))
    assert.deepEqual(profile.tabs, [])
  })
})

test('a fresh worktree launch carries no --session-id, a --name only when named, and adopts the id the CLI writes to the store', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.launch = { ...profile.launch, worktree: true }
    profile.defaultResumeMode = 'new'
    harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
    const opened = await harness.createMain()
    const args = harness.spawns[0]!.args
    const worktreeArg = args.find((arg) => arg.startsWith('--worktree='))
    assert.ok(worktreeArg, args.join(' '))
    const worktreeName = worktreeArg.slice('--worktree='.length)
    assert.match(worktreeName, /^desktop-[a-z0-9-]+-[0-9a-f]{6}$/, 'the desktop names the worktree')
    assert.ok(!args.some((arg) => arg.startsWith('--name=')), 'nobody named the startup session, so Copilot names it')
    assert.equal(opened.tabs[0]?.autoTitle, true)
    assert.ok(!args.some((arg) => arg.startsWith('--session-id=')), 'Copilot refuses --session-id with --worktree')
    assert.ok(!args.some((arg) => arg.startsWith('--resume')), 'a fresh launch does not resume')
    assert.equal(opened.tabs[0]?.lastSessionId, null)

    // The CLI picks the id and writes the session's log under COPILOT_HOME, which the fixture points at `directory`.
    const sessionId = '99999999-9999-4999-8999-999999999999'
    const sessionDirectory = join(directory, 'session-state', sessionId)
    await mkdir(sessionDirectory, { recursive: true })
    await writeFile(join(sessionDirectory, 'events.jsonl'),
      JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: join(directory, 'project.worktrees', worktreeName) } } }) + '\n'
      + '{"type":"session.permissions_changed","data":{"allowAllPermissionMode":"auto","allowAllPermissions":false}}\n')
    let state = opened
    for (let attempt = 0; attempt < 60 && state.tabs[0]?.lastSessionId !== sessionId; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      state = await harness.request('desktop:get-state')
    }
    assert.equal(state.tabs[0]?.lastSessionId, sessionId, 'the tab learned its id from the store')
    harness.spawns[0]!.emitData('\u001b[?25h')
    for (let attempt = 0; attempt < 30 && state.tabs[0]?.sessionPermissionMode !== 'assisted'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      state = await harness.request('desktop:get-state')
    }
    assert.equal(state.tabs[0]?.sessionPermissionMode, 'assisted', 'the permission monitor follows the discovered session')
  })
})

test('a saved tab whose session Copilot never stored starts fresh under the same id instead of failing to resume', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  // Opened without a name and closed before its first prompt: Copilot never stored it.
  profile.tabs = [{ title: profile.name, lastSessionId: SOURCE, autoTitle: true }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const args = harness.spawns[0]!.args
  assert.ok(!args.some((arg) => arg.startsWith('--resume')), args.join(' '))
  assert.ok(args.includes(`--session-id=${SOURCE}`), 'the tab keeps its id')
  assert.ok(!args.some((arg) => arg.startsWith('--name=')), 'still unnamed')
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.lastSessionId, SOURCE)
  // Once stored, a restart resumes it.
  await mkdir(join(directory, 'session-state', SOURCE), { recursive: true })
  await writeFile(join(directory, 'session-state', SOURCE, 'events.jsonl'), '{"type":"session.start"}\n')
  await harness.request('desktop:restart-tab', (await harness.request('desktop:get-state')).tabs[0]!.id)
  assert.ok(harness.spawns[1]!.args.includes(`--resume=${SOURCE}`), harness.spawns[1]!.args.join(' '))
}))
