import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type { DesktopState } from './types.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('file links reveal existing workspace files, report missing targets, and refuse unknown tabs and paths outside', async () => {
  await fixture(async (harness, directory) => {
    configure(harness, directory)
    const state = await harness.createMain()
    await assert.rejects(() => harness.request('desktop:reveal-path', 'tab-999', 'C:\\Windows\\notepad.exe'), /Invalid session tab/)
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, join('..', 'outside.txt')), { ok: false, reason: 'outside-workspace' })
    assert.deepEqual(harness.shellCalls, [])
    const folder = join(directory, 'folder with spaces')
    const file = join(folder, 'example.txt')
    await mkdir(folder)
    await writeFile(file, 'link fixture')
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, 'folder with spaces/example.txt'), { ok: true })
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, file), { ok: true })
    assert.deepEqual(harness.shellCalls, [
      { action: 'reveal', target: file },
      { action: 'reveal', target: file },
    ])
    assert.deepEqual(await harness.request('desktop:reveal-path', state.activeTabId, 'missing.txt'), { ok: false, reason: 'missing' })
    assert.equal(harness.shellCalls.length, 2, 'missing targets must not launch Explorer')
    await harness.request('desktop:open-external-url', 'https://example.com/')
    assert.deepEqual(harness.shellCalls[2], { action: 'open', target: 'https://example.com/' })
  })
})

test('a workspace folder is revealed by its profile only, from the main window', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  await h.createMain()
  await h.request('desktop:reveal-workspace', profile.id)
  assert.deepEqual(h.shellCalls, [{ action: 'reveal', target: profile.path }])
  for (const id of ['unknown', profile.path, null]) await assert.rejects(async () => h.request('desktop:reveal-workspace', id), /Invalid workspace profile/)
  await assert.rejects(async () => h.requestSettings('desktop:reveal-workspace', profile.id))
  await assert.rejects(async () => h.requestSettings('desktop:show-item-menu', [{ id: 'a', label: 'A', enabled: true }], null))
  profile.path = join(directory, 'gone')
  await assert.rejects(async () => h.request('desktop:reveal-workspace', profile.id), /missing or its drive/)
  assert.equal(h.shellCalls.length, 1)
}))

test('terminal PR discovery rejects unowned, inactive and stale sessions before any lookup', async () => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  const initial = await h.createMain()
  const tab = initial.tabs.find(t => t.id === initial.activeTabId)!
  const list = (pid: number | null, page: unknown = null) => h.request('desktop:terminal-pr-list', tab.id, randomUUID(), page, pid)
  const cancelled = { kind: 'cancelled', workspace: null }
  await assert.rejects(async () => h.requestWithFrame('desktop:terminal-pr-list', 'https://example.org/'))
  assert.deepEqual(await list(-1), cancelled)
  assert.deepEqual(await list(tab.processId, { repository: 'other/repo' }), { kind: 'unavailable', workspace: null })
  assert.deepEqual(await list(tab.processId), { kind: 'unknown', workspace: null })
  const messages = h.answerMessageBoxes(0)
  const url = 'https://github.com/example/repo/pull/806'
  assert.deepEqual(await h.request('desktop:terminal-pr-preview', tab.id, randomUUID(), url, tab.processId), { kind: 'cancelled' })
  assert.equal(messages.length, 1)
  assert.match(messages[0]!.detail, /Unknown/)
  await h.createMain()
  assert.deepEqual(await list(tab.processId), cancelled)
  await h.request('desktop:activate-tab', tab.id)
  await h.request('desktop:pop-out-tab', tab.id)
  assert.deepEqual(await list(tab.processId), cancelled)
  assert.deepEqual(await h.requestIn(tab.id, 'desktop:terminal-pr-list', tab.id, randomUUID(), null, tab.processId),
    { kind: 'unknown', workspace: null })
}))

for (const name of ['Ubuntu', 'Rocky10']) test(`terminal PR discovery in ${name} stays on the verified session worker and rechecks consent`, async () => fixture(async h => {
  const profile = createWorkspaceProfile({ name, guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  const tree = name === 'Ubuntu' ? undefined : { path: '/home/u/repo.worktrees/topic', name: 'topic', branch: 'topic' }
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const id = await h.createWslCli(profile.id, 'codex', undefined, tree)
  const pid = (await h.request<DesktopState>('desktop:get-state')).tabs.find(tab => tab.id === id)!.processId
  const calls: string[] = []
  const workspace = { repository: 'org/repo', branch: 'topic' }
  const list = { kind: 'ready', workspace, next: null, pulls: [{ number: 12, title: 'Topic', base: 'main', matchesBranch: true }] }
  const target = 'https://github.com/Org/Repo/pull/12'
  const detail = { kind: 'ready', title: 'Topic', head: 'a'.repeat(40), state: 'open', checks: 'passed', review: 'own' }
  let signedIn = false
  let origin: string | null = workspace.repository
  let allowWorktree = true
  const read = () => h.request('desktop:terminal-pr-list', id, randomUUID(), null, pid)
  const preview = () => h.request('desktop:terminal-pr-preview', id, randomUUID(), target, pid)
  h.stubWsl((profileId, raw, root) => {
    if (raw.op === 'worktrees') return allowWorktree ? [tree] : []
    const request = raw as import('./wsl-protocol.js').WslRequest
    assert.equal(profileId, profile.id)
    assert.equal(root, tree?.path)
    calls.push(request.op)
    if (request.op === 'terminal-pr-list') return list
    if (request.op === 'terminal-pr-origin') return origin
    if (request.op === 'terminal-pr-detail') {
      assert.equal(request.expectedOrigin, origin)
      assert.equal(request.url, target)
      return signedIn ? detail : { kind: 'signed-out' }
    }
    throw new Error('Unexpected operation')
  }, path => path)
  const messages = h.answerMessageBoxes(1)
  assert.deepEqual(await read(), list)
  assert.deepEqual(calls, ['terminal-pr-list'])
  assert.deepEqual(await preview(), { kind: 'signed-out' })
  signedIn = true
  assert.deepEqual(await preview(), detail)
  assert.equal(messages.length, 0)
  origin = 'elsewhere/project'
  assert.deepEqual(await preview(), { ...detail, review: 'outside-workspace' })
  assert.match(messages[0]!.detail, new RegExp(name))
  assert.deepEqual(calls.slice(-3), ['terminal-pr-origin', 'terminal-pr-origin', 'terminal-pr-detail'])
  origin = null
  assert.deepEqual(await preview(), { ...detail, review: 'outside-workspace' })
  h.answerMessageBoxes(1, () => { origin = 'changed/project' })
  assert.deepEqual(await preview(), { kind: 'cancelled' })
  assert.deepEqual(calls.slice(-2), ['terminal-pr-origin', 'terminal-pr-origin'])
  if (tree) {
    allowWorktree = false
    const before = calls.length
    assert.deepEqual(await read(), { kind: 'unavailable', workspace: null })
    assert.equal(calls.length, before, 'no fallback to the project or Windows account')
    h.invalidateWslWorktree(id)
  } else {
    assert.ok(profile.wsl)
    const changed = { ...profile, wsl: { ...profile.wsl, name: 'Different distribution' } }
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [changed], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  }
  const before = calls.length
  const prompts = h.answerMessageBoxes(1)
  assert.deepEqual(await read(), { kind: 'unavailable', workspace: null })
  assert.deepEqual(await preview(), { kind: 'unavailable' })
  assert.equal(prompts.length, 0, 'an invalid Linux session cannot honor consent')
  assert.equal(calls.length, before)
}))

test('terminal PR discovery aborts the Linux read on a workspace change and rejects the late result', async () => fixture(async (h, directory) => {
  const profile = configureWsl(h)
  const other = createWorkspaceProfile(directory, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, other], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const tab = await h.createWslCli(profile.id, 'codex')
  const pid = (await h.request<DesktopState>('desktop:get-state')).tabs.find(item => item.id === tab)!.processId
  let key: string | undefined
  let finish!: (value: unknown) => void
  const cancellations: string[] = []
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'terminal-pr-list') {
      key = request.key
      return new Promise(resolve => { finish = resolve })
    }
    if (request.op === 'terminal-pr-cancel') { cancellations.push(request.key); return null }
    throw new Error('Unexpected operation')
  }, path => path)
  const lookup = h.request('desktop:terminal-pr-list', tab, randomUUID(), null, pid)
  await waitFor(async () => key, value => !!value, 'Linux picker lookup started')
  await h.request('desktop:cancel-terminal-pr-preview', tab, randomUUID())
  assert.deepEqual(cancellations, [])
  await h.request('desktop:activate-profile', other.id)
  finish({ kind: 'unknown', workspace: null })
  assert.deepEqual(await lookup, { kind: 'cancelled', workspace: null })
  assert.deepEqual(cancellations, [key])
}))

test('desktop:open-file opens a workspace file whose filename contains spaces', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    harness.createTestWindow()
    const state = await harness.createMain()
    const docs = join(directory, 'docs')
    const spacedFile = join(docs, 'my notes.md')
    await mkdir(docs, { recursive: true })
    await writeFile(spacedFile, '# My Notes\nline 2\n')

    assert.deepEqual(await harness.request('desktop:open-file', { tabId: state.activeTabId }, 'docs/my notes.md', { line: 2 }), { ok: true })
    assert.deepEqual(await harness.request('desktop:open-file', { tabId: state.activeTabId }, spacedFile, null), { ok: true })
    const tools = await harness.request('desktop:tools-state', 800) as {
      projects: { profileId: string; tabs: { id: string; kind: string; title: string; file?: { root: string; path: string; line?: number } }[] }[]
    }
    const fileTabs = tools.projects.find(project => project.profileId === profile.id)!.tabs.filter(tab => tab.kind === 'file')
    assert.equal(fileTabs.length, 1, 'relative and absolute paths with spaces open the same file tab')
    assert.equal(fileTabs[0]!.title, 'my notes.md')
    assert.equal(fileTabs[0]!.file?.path, 'docs/my notes.md')
    const read = await harness.request('desktop:file-read', profile.id, fileTabs[0]!.id, null) as { status: string; kind?: string; text?: string }
    assert.equal(read.status, 'ok')
    assert.equal(read.kind, 'markdown')
    assert.equal(read.text, '# My Notes\nline 2\n')
  })
})

test('Copy file verifies the native write and refuses stale tabs, links and changed profiles', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const clipboard = h.mockFileClipboard()
  const open = async (path: string) => {
    assert.deepEqual(await h.request('desktop:open-file', { profileId: profile.id, folder: directory }, path, null), { ok: true })
    const tools = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-state', 800)
    const id = tools.projects[0]!.activeId
    const read = await h.request<{ revision: string; copyable: boolean }>('desktop:file-read', profile.id, id, null)
    return { ...read, id, copy: () => h.request('desktop:file-command', profile.id, id, 'copy-file', read.revision) }
  }
  const path = join(directory, 'report #1.txt')
  await writeFile(path, 'report')
  await mkdir(join(directory, 'data'))
  await writeFile(join(directory, 'data', 'note.txt'), 'note')
  const report = await open('report #1.txt')
  assert.equal(report.copyable, true)
  clipboard.ignore = true
  await assert.rejects(report.copy(), /confirm/)
  assert.equal(clipboard.uri, 'file:///sentinel')
  clipboard.ignore = false
  await report.copy()
  assert.equal(clipboard.uri, pathToFileURL(path).href)
  await rename(path, path + '.old')
  await assert.rejects(report.copy(), /changed/)
  await writeFile(path, 'edited')
  await assert.rejects(report.copy(), /changed/)
  const note = await open('data/note.txt')
  await assert.rejects(report.copy(), /Select the file/)
  const pending = assert.rejects(note.copy(), /Select the file/)
  await h.request('desktop:tools-action', profile.id, { type: 'select', id: report.id })
  await pending
  await h.request('desktop:tools-action', profile.id, { type: 'select', id: note.id })
  await rename(join(directory, 'data'), join(directory, 'original'))
  await symlink(join(directory, 'original'), join(directory, 'data'), 'junction')
  await assert.rejects(note.copy(), /changed/)
  const linked = await h.request<{ copyable: boolean }>('desktop:file-read', profile.id, note.id, null)
  assert.equal(linked.copyable, false)
  Object.assign(profile, { path: null, wsl: { name: 'Test', guid: 'test', root: '/home/test' } })
  await assert.rejects(note.copy(), /local workspace/)
  assert.equal(clipboard.writes, 2)
}))

test('WSL file copy stays bound to the active tab, distribution and latest request', async () => fixture(async h => {
  const target = { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/test' }
  const profile = createWorkspaceProfile(target)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const clipboard = h.mockFileClipboard()
  const revision = 'a'.repeat(64)
  let duringProof: () => unknown = () => { throw Error('Unexpected proof') }
  h.stubWsl(async (_id, request) => {
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'read') return { status: 'ok', kind: 'text', text: 'abc', revision, size: 3 }
    if (request.op !== 'file-proof') throw Error('Unexpected request')
    await duringProof()
    return { size: 3, sha256: '0'.repeat(64) }
  }, path => path)
  const open = async (path: string) => {
    assert.deepEqual(await h.request('desktop:open-file', { profileId: profile.id, folder: target.root }, path, null), { ok: true })
    const tools = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-state', 800)
    return tools.projects[0]!.activeId
  }
  const other = await open('other.txt')
  const id = await open('test.txt')
  const read = await h.request<{ copyable: boolean }>('desktop:file-read', profile.id, id, null)
  const copy = () => h.request('desktop:file-command', profile.id, id, 'copy-file', revision)
  assert.equal(read.copyable, process.platform === 'win32')
  if (process.platform !== 'win32') {
    await assert.rejects(copy(), /unavailable/)
    return
  }
  const select = (id: string) => h.request('desktop:tools-action', profile.id, { type: 'select', id })
  duringProof = () => select(other)
  await assert.rejects(copy(), /Select the file/)
  await assert.rejects(copy(), /Select the file/)
  await select(id)
  const text = h.mockSwitchClis()
  duringProof = () => h.request('desktop:file-command', profile.id, id, 'copy-path')
  await assert.rejects(copy(), /newer copy/)
  assert.deepEqual(text.writes, ['/home/test/test.txt'])
  duringProof = () => { profile.wsl!.guid = '22222222-2222-3333-4444-555555555555' }
  await assert.rejects(copy(), /unavailable|Select the file/)
  assert.equal(clipboard.writes, 0)
}))
