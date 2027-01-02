import assert from 'node:assert/strict'
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
} from './desktop-config.js'
import type { WorkspaceProfile } from './types.js'
import type { DesktopSessionsPage } from './desktop-session-catalog.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  SOURCE,
  switchFixture,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

async function saveCodexRollout(root: string, id: string) {
  const date = new Date().toISOString().slice(0, 10)
  const folder = join(root, 'CODEX_HOME', 'sessions', ...date.split('-'))
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'rollout-' + date + '-' + id + '.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n')
}

for (const cli of ['codex', 'antigravity'] as const) test('immediate Restart resumes the conversation first saved at ' + cli + ' exit', () =>
  switchFixture(async (h, root, profile) => {
    const { folders } = h.mockOtherCliSideChat()
    const opened = await h.request('desktop:create-tab', 'new', profile.id, 'Fast exit', { cli })
    const tab = opened.activeTabId!
    folders.set(cli + ':' + SOURCE, root)
    if (cli === 'codex') await saveCodexRollout(root, SOURCE)
    else {
      const store = join(root, 'ANTIGRAVITY_GEMINI_DIR', 'antigravity-cli')
      await mkdir(join(store, 'conversations'), { recursive: true })
      await writeFile(join(store, 'conversations', SOURCE + '.db'), 'conversation')
      await writeFile(join(store, 'history.jsonl'), JSON.stringify({ conversationId: SOURCE, workspace: root }) + '\n')
    }
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.lastSessionId, null)
    h.spawns[0]!.emitExit()
    const resumed = await h.request('desktop:restart-tab', tab)
    assert.equal(resumed.tabs[0]!.lastSessionId, SOURCE)
    assert.deepEqual(h.spawns[1]!.args.slice(-2), [cli === 'codex' ? 'resume' : '--conversation', SOURCE])
    await h.flushConfig()
    const saved = JSON.parse(await readFile(join(root, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, SOURCE)
  }))

test('an exit scan cannot consume the ID of a Codex peer that opens during discovery', () =>
  switchFixture(async (h, root, profile) => {
    const first = (await h.request('desktop:create-tab', 'new', profile.id, 'First', { cli: 'codex' })).activeTabId!
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    h.holdDiscovery(first, wait)
    h.spawns[0]!.emitExit()
    try {
      await h.request('desktop:create-tab', 'new', profile.id, 'Second', { cli: 'codex' })
      await saveCodexRollout(root, SOURCE)
    } finally { resume() }
    const tabs = async () => (await h.request('desktop:get-state')).tabs
    await waitFor(tabs, list => list[0]!.status === 'completed', 'first tab exited')
    assert.equal((await tabs())[0]!.lastSessionId, null)
    await waitFor(tabs, list => list[1]!.lastSessionId === SOURCE, 'live peer still claims its own ID')
  }))

/** Run without this computer's own Claude Code model variables, which decide whether a resume passes a model. */
async function withoutModelVariables(run: () => Promise<void>): Promise<void> {
  const removed = Object.entries(process.env).filter(([name]) => /^(ANTHROPIC_(DEFAULT_.*)?MODEL|CLAUDE_CODE_USE_)/i.test(name))
  for (const [name] of removed) delete process.env[name]
  try { await run() } finally { for (const [name, value] of removed) process.env[name] = value }
}

test('restarting another CLI tab preserves a resize that arrives while quota setup is pending', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), showCliUsage: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  let quotaSetupEntered = false
  let releaseQuotaSetup: () => void = () => {}
  const holdQuotaSetup = new Promise<void>((resolveHold) => { releaseQuotaSetup = resolveHold })
  h.mockOtherCliForQuotaRestart({
    holdQuotaSetup,
    onQuotaSetupEntered: () => { quotaSetupEntered = true },
  })

  try {
    const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
    const tabId = created.activeTabId!
    assert.equal(h.spawns.length, 1)

    await h.request('desktop:resize-tab', tabId, 100, 30)
    const restarting = h.request('desktop:restart-tab', tabId)
    await waitFor(async () => quotaSetupEntered, Boolean, 'restart entered quota setup')

    // Resize arrives after the old session was removed from managedTabs and while quota setup is awaiting:
    await h.request('desktop:resize-tab', tabId, 150, 42)
    releaseQuotaSetup()
    await restarting

    assert.equal(h.spawns.length, 2)
    assert.deepEqual([h.spawns[1]!.cols, h.spawns[1]!.rows], [150, 42])
  } finally {
    releaseQuotaSetup()
  }
}))

/** Isolated CLI stores. `record` writes the end of a Claude Code transcript. */
async function resumeFixture(run: (h: Harness, root: string, profile: WorkspaceProfile, record: (id: string, effort: string) => Promise<void>) => Promise<void>) {
  await withoutModelVariables(() => switchFixture((h, root, profile) => run(h, root, profile, async (id, effort) => {
    const folder = join(root, 'CLAUDE_CONFIG_DIR', 'projects', 'project')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, `${id}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: id, cwd: root, effort, message: { model: 'claude-sonnet-5-5' } }) + '\n')
  })))
}

const CLAUDE_SAVED = { approval: 'allow-all', model: 'opus', reasoningEffort: 'low' }
const CLAUDE_ALLOW = '--dangerously-skip-permissions'

function stripSettingsMcpArgs(args: readonly string[]): string[] {
  const out: string[] = []
  let stripped = 0
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mcp-config' && args[i + 1]?.endsWith('settings-mcp.json')) {
      stripped++
      i++
      continue
    }
    out.push(args[i]!)
  }
  assert.equal(stripped, 1, 'interactive Claude Code launch includes settings-mcp.json')
  return out
}

test('a restarted Claude Code tab keeps the model and effort its conversation last used (#580)', () => resumeFixture(async (h, root, profile, record) => {
  profile.otherCli = { claude: CLAUDE_SAVED }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const tabId = created.activeTabId!
  const id = created.tabs[0]!.lastSessionId!
  const fresh = [CLAUDE_ALLOW, '--model', 'opus', '--effort', 'low', '--session-id', id]
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), fresh)
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), fresh, 'a conversation that was never stored starts with the saved settings')

  // Its first prompt reaches the store only as the process ends.
  h.blockSessionStop(tabId, record(id, 'high'), () => {})
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), [CLAUDE_ALLOW, '--effort', 'high', '--resume', id])
  await record(id, 'max')
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), [CLAUDE_ALLOW, '--effort', 'max', '--resume', id])

  // Claude Code would resume on the variable's model instead of the one that the session moved to.
  process.env.ANTHROPIC_MODEL = 'haiku'
  try { await h.request('desktop:restart-tab', tabId) } finally { delete process.env.ANTHROPIC_MODEL }
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), [CLAUDE_ALLOW, '--model', 'claude-sonnet-5-5', '--effort', 'max', '--resume', id])

  // The flags are built again after the stop, but not the meeting address, which can run the CLI.
  const meeting = h.mockMeetingArgs(['--mcp-config', 'tab.json'])
  await h.request('desktop:restart-tab', tabId)
  assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), [CLAUDE_ALLOW, '--effort', 'max', '--mcp-config', 'tab.json', '--resume', id])
  assert.equal(meeting.count, 1)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(root, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs[0]!.otherCliConfig, CLAUDE_SAVED, 'the saved settings do not change')
}))

for (const cli of ['claude', 'codex', 'antigravity'] as const) {
  test(`a ${cli} tab restored at launch, and one opened from History, resumes with its own model and effort`, () => resumeFixture(async (h, root, profile, record) => {
    const { folders } = h.mockOtherCliSideChat()
    const config = {
      claude: CLAUDE_SAVED,
      codex: { approval: 'never', model: 'gpt-x', reasoningEffort: 'high' },
      antigravity: { approval: 'allow-all', model: 'gemini-x' },
    }[cli]
    if (cli === 'claude') await record(SOURCE, 'high')
    if (cli === 'antigravity') {
      const store = join(root, 'ANTIGRAVITY_GEMINI_DIR', 'antigravity-cli')
      await mkdir(join(store, 'conversations'), { recursive: true })
      await writeFile(join(store, 'conversations', `${SOURCE}.db`), 'conversation')
      await writeFile(join(store, 'history.jsonl'), JSON.stringify({ conversationId: SOURCE, workspace: root }) + '\n')
    }
    folders.set(`${cli}:${SOURCE}`, root)
    const expected = {
      claude: [CLAUDE_ALLOW, '--effort', 'high', '--resume', SOURCE],
      codex: ['--ask-for-approval', 'never', '--no-daemon', '--no-alt-screen', 'resume', SOURCE],
      antigravity: [CLAUDE_ALLOW, '--model', 'gemini-x', '--no-server', '--conversation', SOURCE],
    }[cli]
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, cli, otherCliConfig: config }]
    await h.restore()
    await waitFor(async () => h.spawns.length, (count) => count === 1, 'the saved tab started')
    assert.deepEqual(h.spawns[0]!.args, expected)

    await h.request('desktop:close-tab', (await h.request('desktop:get-state')).tabs[0]!.id)
    const query = { text: '', workspaceId: profile.id, cli: null, status: 'closed', offset: 0 }
    const { rows } = await h.request('desktop:list-desktop-sessions', query) as unknown as DesktopSessionsPage
    await h.request('desktop:open-desktop-session', rows[0]!.id)
    assert.equal(h.spawns.length, 2)
    assert.deepEqual(h.spawns[1]!.args, expected)
  }))
}

test('a saved effort this build does not know blocks a new conversation, never a stored one; a saved approval blocks both', () => resumeFixture(async (h, _root, profile, record) => {
  await record(SOURCE, 'ultra9')
  const stale = { model: 'gpt-x', reasoningEffort: 'ultra9' }
  profile.tabs = [
    { title: 'Stored Claude', lastSessionId: SOURCE, cli: 'claude', otherCliConfig: stale },
    { title: 'Unstored Claude', lastSessionId: FORK, cli: 'claude', otherCliConfig: stale },
    { title: 'Codex', lastSessionId: SOURCE, cli: 'codex', otherCliConfig: stale },
    { title: 'Approval', lastSessionId: FORK, cli: 'codex', otherCliConfig: { approval: 'sometimes' } },
  ]
  await h.restore()
  const tab = async (title: string) => (await h.request('desktop:get-state')).tabs.find((candidate) => candidate.title === title)!
  const restart = async (title: string) => h.request('desktop:restart-tab', (await tab(title)).id)
  await restart('Stored Claude')
  assert.deepEqual(h.spawns.at(-1)!.args, ['--resume', SOURCE])
  await restart('Codex')
  assert.deepEqual(h.spawns.at(-1)!.args, ['--no-daemon', '--no-alt-screen', 'resume', SOURCE])
  const spawned = h.spawns.length
  await assert.rejects(restart('Unstored Claude'), /Reasoning effort "ultra9"/)
  await assert.rejects(restart('Approval'), /Approval "sometimes"/)
  assert.equal(h.spawns.length, spawned)
  assert.deepEqual((await tab('Approval')).otherCliBlocked?.map((field) => field.key), ['approval'])
}))

test('a model read from the conversation never stops a Claude Code tab from restarting', () => resumeFixture(async (h, _root, profile, record) => {
  process.env.ANTHROPIC_MODEL = 'haiku'
  try {
    const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
    const tabId = created.activeTabId!
    const id = created.tabs[0]!.lastSessionId!
    // The first turn reaches the store only as the process ends, after the settings were checked.
    h.mockOtherCliHelp('--resume --effort --dangerously-skip-permissions')
    let recorded!: () => void
    h.blockSessionStop(tabId, new Promise<void>((resolve) => { recorded = resolve }), () => { void record(id, 'high').then(recorded) })
    let state = await h.request('desktop:restart-tab', tabId)
    assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), ['--effort', 'high', '--resume', id])
    assert.equal(state.tabs[0]!.status, 'running')
    // Nothing is saved that the user could clear to get past it.
    h.mockOtherCliHelp(null)
    state = await h.request('desktop:restart-tab', tabId)
    assert.deepEqual(stripSettingsMcpArgs(h.spawns.at(-1)!.args), ['--resume', id])
    assert.equal(state.tabs[0]!.otherCliBlocked, undefined)
  } finally { delete process.env.ANTHROPIC_MODEL }
}))
