import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  pause,
  SOURCE,
  switchFixture,
  titleGate,
  waitFor,
  writeSessionName,
} from './main-lifecycle.helpers.suite.js'

function screenTurn(h: Harness, id: string): void {
  h.sessionScreen(id, 'working')
  h.sessionScreen(id, 'idle')
}

const tabTitle = async (h: Harness, id: string) => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.title

for (const cli of ['claude', 'codex', 'antigravity'] as const) {
  test('New session names ' + cli + ' once after idle and verified discovery', () => switchFixture(async (h, _root, profile) => {
    const tab = (await h.request('desktop:create-tab', null, profile.id, '   ', { cli })).tabs[0]!
    const reads: unknown[] = []
    h.setCloseSummaryGenerator(async (_signal, name, id, automatic) => {
      reads.push([name, id, automatic])
      return { text: 'Fix login redirects', source: 'local' }
    })
    h.sessionScreen(tab.id, 'idle')
    h.sessionScreen(tab.id, 'working')
    h.sessionScreen(tab.id, 'approval-needed')
    h.ownedCloseSummarySessions().add(SOURCE)
    if (cli === 'codex') h.updateSessionId(tab.id, SOURCE)
    await pause(350)
    assert.deepEqual(reads, [])
    h.sessionScreen(tab.id, 'idle')
    h.sessionScreen(tab.id, 'idle')
    if (cli === 'antigravity') {
      await pause(350)
      assert.deepEqual(reads, [])
      h.updateSessionId(tab.id, SOURCE)
    }
    await waitFor(() => tabTitle(h, tab.id), title => title === 'Fix login redirects', 'automatic Desktop label')
    screenTurn(h, tab.id)
    await pause(350)
    assert.deepEqual(reads, [[cli, tab.lastSessionId ?? SOURCE, true]])
    assert.deepEqual(h.spawns[0]!.written, [])
    assert.equal(profile.tabs[0]?.title, 'Fix login redirects')
    assert.equal(profile.tabs[0]?.renamePending, undefined)
  }))
}

const typoCorrection = ['Fix sortinng', '\x1b[D', '\x7f', '\r']
const longTitle = 'Sleep button in session toolbar'

for (const [cli, first, expected] of [
  ['claude', longTitle, longTitle],
  ['claude', 'Open /etc/passwd', 'Later work'],
  ['codex', longTitle, 'Later work'],
] as const) {
  test(cli + ' automatic naming ' + (first === expected ? 'takes' : 'refuses') + ' "' + first + '"', () => switchFixture(async (h, _root, profile) => {
    const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli })).tabs[0]!
    let reads = 0
    h.setCloseSummaryGenerator(async () => ({ text: reads++ ? 'Later work' : first, source: 'local' }))
    if (cli === 'codex') {
      h.ownedCloseSummarySessions().add(SOURCE)
      h.updateSessionId(tab.id, SOURCE)
    }
    screenTurn(h, tab.id)
    await waitFor(() => tabTitle(h, tab.id), title => title === expected, 'automatic label')
    assert.equal(reads, first === expected ? 1 : 2)
    assert.deepEqual(h.spawns[0]!.written, [])
  }))
}

test('the wand keeps its three-word limit for Claude', () => switchFixture(async (h, _root, profile) => {
  const tab = (await h.request('desktop:create-tab', 'new', profile.id, 'Mine', { cli: 'claude' })).tabs[0]!
  h.setCloseSummaryGenerator(async () => ({ text: longTitle, source: 'model' }))
  assert.match((await h.request('desktop:rename-from-history', tab.id))!, /No usable chat history/)
  assert.equal(await tabTitle(h, tab.id), 'Mine')
}))

for (const [cli, action, keys] of [
  ['claude', 'edited', typoCorrection],
  ['codex', 'edited', typoCorrection],
  ['claude', 'recalled', ['\x1b[A', '\r']],
] as const) {
  test(cli + ' can name the ' + action + ' prompt after the command settles', () => switchFixture(async (h, _root, profile) => {
    const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli })).tabs[0]!
    let reads = 0
    h.setCloseSummaryGenerator(async () => { reads++; return { text: 'Fix sorting', source: 'local' } })
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    screenTurn(h, tab.id)
    if (cli === 'codex') {
      h.ownedCloseSummarySessions().add(SOURCE)
      h.updateSessionId(tab.id, SOURCE)
    }
    await pause(400)
    assert.equal(reads, 0, 'an uncertain command may still confirm a native name')
    await waitFor(() => tabTitle(h, tab.id), name => name === 'Fix sorting', action + ' first request')
    assert.equal(reads, 1)
    assert.deepEqual(h.spawns[0]!.written, keys)
  }))
}

test('an explicit resume before the first ID keeps the selected conversation out', () => switchFixture(async (h, _root, profile) => {
  const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'codex' })).tabs[0]!
  let reads = 0
  h.setCloseSummaryGenerator(async () => { reads++; return { text: 'Wrong title', source: 'local' } })
  for (const key of ['/resume', '\r']) await h.request('desktop:write-tab', tab.id, key)
  h.ownedCloseSummarySessions().add(SOURCE)
  h.updateSessionId(tab.id, SOURCE)
  screenTurn(h, tab.id)
  await pause(450)
  assert.equal(reads, 0)
  assert.equal(await tabTitle(h, tab.id), tab.title)
}))

test('an explicit placeholder, a scheduled launch and a restarted tab do not request automatic titles', () => switchFixture(async (h, _root, profile) => {
  let calls = 0
  h.setCloseSummaryGenerator(async () => { calls++; return null })
  const named = (await h.request('desktop:create-tab', 'new', profile.id, 'Claude Code', { cli: 'claude' })).activeTabId!
  const restarted = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'claude' })).activeTabId!
  await h.request('desktop:restart-tab', restarted)
  await h.scheduleBeforeRestore(profile.id, 'codex')
  const scheduled = (await h.request('desktop:get-state')).tabs.find(t => t.cli === 'codex')!
  h.ownedCloseSummarySessions().add(SOURCE)
  h.updateSessionId(scheduled.id, SOURCE)
  for (const id of [named, restarted, scheduled.id]) screenTurn(h, id)
  await pause(500)
  assert.equal(calls, 0)
  assert.equal(await tabTitle(h, named), 'Claude Code')
  assert.match((await tabTitle(h, scheduled.id))!, /Scheduled/)
}))

for (const action of ['wand', 'sidebar', 'command', 'switch', 'new work', 'close'] as const) {
  test('automatic naming yields to ' + action + ' while history is loading', () => switchFixture(async (h, _root, profile) => {
    const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'claude' })).tabs[0]!
    const held = titleGate<string>()
    let pending: AbortSignal | undefined
    let attempts = 0
    h.setCloseSummaryGenerator(async (signal, _cli, _id, automatic) => {
      if (!automatic) return { text: 'Wand title', source: 'model' }
      if (attempts++) return { text: 'Later work', source: 'local' }
      pending = signal
      return { text: await held.promise, source: 'local' }
    })
    screenTurn(h, tab.id)
    await waitFor(() => pending, Boolean, 'reading title')
    let expected: string | undefined = tab.title
    if (action === 'wand') {
      assert.equal(await h.request('desktop:rename-from-history', tab.id), null)
      expected = 'Wand title'
    } else if (action === 'sidebar') {
      await h.request('desktop:rename-tab', tab.id, tab.title)
    } else if (action === 'command') {
      await h.request('desktop:write-tab', tab.id, '/rename Mine')
      await h.request('desktop:write-tab', tab.id, '\r')
    } else if (action === 'switch') h.updateSessionId(tab.id, FORK)
    else if (action === 'new work') h.sessionScreen(tab.id, 'working')
    else {
      await h.request('desktop:close-tab', tab.id)
      expected = undefined
    }
    held.resolve('Stale name')
    assert.equal(pending?.aborted, true)
    assert.equal(await tabTitle(h, tab.id), expected)
    if (action !== 'close') {
      screenTurn(h, tab.id)
      if (action === 'new work') await waitFor(() => tabTitle(h, tab.id), title => title === 'Later work', 'next turn')
      else {
        await pause(350)
        assert.equal(attempts, 1)
        assert.equal(await tabTitle(h, tab.id), expected)
      }
    }
  }))
}

async function copilotLog(h: Harness, root: string, tab: { id: string; lastSessionId: string | null }) {
  const folder = join(root, 'session-state', tab.lastSessionId!)
  const log = join(folder, 'events.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  await mkdir(folder, { recursive: true })
  await writeFile(log, line('session.start', { sessionId: tab.lastSessionId, startTime: new Date().toISOString() }))
  await writeFile(join(folder, 'inuse.7700.lock'), '')
  h.configureBinding(tab.id, 7700, [7700])
  await h.refreshRecords(tab.id)
  const begin = line('user.message', { content: 'Fix sorting' }) + line('assistant.turn_start', { turnId: '1' })
  const end = line('assistant.turn_end', { turnId: '1' })
  return async (failed = false) => {
    const records = failed ? begin + line('abort', {}) + begin + end + line('session.error', { message: 'failed' })
      : begin + line('assistant.message', { content: 'Done' }) + end
    await appendFile(log, records)
    await h.refreshRecords(tab.id)
  }
}

for (const origin of ['internal', 'unnamed automation', 'picker', 'continue', 'schedule', 'native'] as const) {
  test('Copilot skips history naming for ' + origin, () => fixture(async (h, root) => {
    const { profile, capabilities } = configure(h, root)
    capabilities.supportedOptions.push('--interactive')
    h.createTestWindow()
    if (origin === 'internal') await h.createMain()
    else if (origin === 'unnamed automation') await h.createUnnamedAutomation()
    else if (origin === 'schedule') await h.scheduleBeforeRestore(profile.id, 'copilot')
    else await h.request('desktop:create-tab', origin === 'native' ? null : origin, profile.id)
    const tab = (await h.request('desktop:get-state')).tabs[0]!
    const finish = await copilotLog(h, root, tab)
    if (origin === 'native') await writeSessionName(root, tab.lastSessionId!, 'From Copilot')
    let calls = 0
    h.setCloseSummaryGenerator(async () => { calls++; return { text: 'Unwanted label', source: 'local' } })
    await finish()
    await pause(500)
    assert.equal(calls, 0)
    assert.equal(await tabTitle(h, tab.id), origin === 'native' ? 'From Copilot' : tab.title)
    assert.deepEqual(h.spawns[0]!.written, [])
  }))
}

test('Copilot can name a completed turn after a control-key edit', () => fixture(async (h, root) => {
  const { profile } = configure(h, root)
  h.createTestWindow()
  const tab = (await h.request('desktop:create-tab', 'new', profile.id)).tabs[0]!
  const finish = await copilotLog(h, root, tab)
  const keys = ['sorting', '\x01', 'Fix ', '\r']
  for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
  h.setCloseSummaryGenerator(async () => ({ text: 'Fix sorting', source: 'local' }))
  await finish()
  await waitFor(() => tabTitle(h, tab.id), name => name === 'Fix sorting', 'edited Copilot request')
  assert.deepEqual(h.spawns[0]!.written, keys)
}))

test('a native name arriving during generation wins over the automatic fallback', () => fixture(async (h, root) => {
  const { profile } = configure(h, root)
  h.createTestWindow()
  const tab = (await h.request('desktop:create-tab', 'new', profile.id)).tabs[0]!
  const finish = await copilotLog(h, root, tab)
  const reply = titleGate<string>()
  let reading = false
  h.setCloseSummaryGenerator(async () => {
    reading = true
    return { text: await reply.promise, source: 'local' }
  })
  await finish()
  await waitFor(() => reading, Boolean, 'reading Copilot history')
  await writeSessionName(root, tab.lastSessionId!, 'Native name')
  reply.resolve('Stale title')
  await waitFor(() => tabTitle(h, tab.id), title => title === 'Native name', 'native name takes precedence')
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('Copilot uses a Desktop fallback only after a final answer and still adopts native names', () => fixture(async (h, root) => {
  const { profile } = configure(h, root)
  h.createTestWindow()
  const tab = (await h.request('desktop:create-tab', null, profile.id)).tabs[0]!
  const finish = await copilotLog(h, root, tab)
  let calls = 0
  h.setCloseSummaryGenerator(async () => { calls++; return { text: 'Fix sorting', source: 'local' } })
  await finish(true)
  await pause(400)
  assert.equal(calls, 0)
  await finish()
  await waitFor(() => tabTitle(h, tab.id), value => value === 'Fix sorting', 'Copilot fallback')
  assert.equal(calls, 1)
  assert.equal(profile.tabs[0]?.autoTitle, true)
  assert.equal(profile.tabs[0]?.renamePending, undefined)
  await writeSessionName(root, tab.lastSessionId!, 'Native label')
  await h.refreshNames()
  assert.equal(await tabTitle(h, tab.id), 'Native label')
  await h.request('desktop:close-tab', tab.id)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

for (const cli of ['copilot', 'claude', 'codex', 'antigravity'] as const) {
  test('WSL automatic ' + cli + ' titles use only the live worker and launch', () => fixture(async h => {
    const profile = configureWsl(h)
    profile.permissionPreset = 'read-only'
    profile.wslHistoryModel = { title: true, summary: true, model: 'auto', auth: 'gh-cli', login: 'tester', host: 'github.com',
      location: 'wsl:' + profile.wsl!.guid + ':' + profile.wsl!.root }
    h.createTestWindow()
    let connected = true
    let opens = 0
    const title = cli === 'claude' ? longTitle : 'Linux title'
    const requests: unknown[] = []
    h.stubWsl((_id, raw) => {
      const request = raw as import('./wsl-protocol.js').WslRequest
      if (request.op === 'launch') {
        const args = cli === 'copilot' ? ['--session-id=' + SOURCE] : cli === 'claude' ? ['--session-id', SOURCE] : []
        return { program: '/bin/' + cli, args, sessionId: args.length ? SOURCE : null, version: '1.0.105', warning: null }
      }
      if (request.op === 'session-model') requests.push(request)
      if (request.op === 'session-name') return { value: null, stamp: 10, ageMs: 10, idle: null }
      if (request.op === 'session-title') {
        requests.push(request)
        return title
      }
    }, path => path, () => connected, { opened: () => opens++ })
    h.startableWsl(true)
    const tab = (await h.request('desktop:create-tab', 'new', profile.id, null, { cli })).tabs[0]!
    if (!tab.lastSessionId) h.updateSessionId(tab.id, SOURCE)
    const baseline = opens
    connected = false
    screenTurn(h, tab.id)
    await pause(400)
    assert.equal(requests.length, 0)
    connected = true
    const keys = cli === 'claude' ? typoCorrection : []
    for (const key of keys) await h.request('desktop:write-tab', tab.id, key)
    screenTurn(h, tab.id)
    await waitFor(() => tabTitle(h, tab.id), name => name === title, 'Linux label')
    assert.equal(opens, baseline)
    assert.equal(requests.length, 1)
    const request = requests[0] as { source: { launchId: string } }
    assert.ok(request.source.launchId)
    assert.deepEqual(request, { op: 'session-title', automaticProject: profile.wsl!.root,
      source: { cli, id: SOURCE, launchId: request.source.launchId } })
    assert.deepEqual(h.spawns[0]!.written, keys)
  }))
}
