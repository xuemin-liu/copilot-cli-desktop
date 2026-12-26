import assert from 'node:assert/strict'
import test from 'node:test'
import { registerGitIpc } from './git-ipc.js'
import type { GitIpcEvent } from './git-ipc.js'
import type { GitService } from './git-service.js'

type Handler = (event: GitIpcEvent, ...args: unknown[]) => unknown

function setup(options: { mainWindowId?: number; service?: boolean; untrusted?: boolean; moving?: boolean; gitWindow?: { id: number; profileId: string } } = {}) {
  const handlers = new Map<string, Handler>()
  const calls: Array<[string, ...unknown[]]> = []
  const record = (name: string) => (...args: unknown[]): unknown => { calls.push([name, ...args]); return { name } }
  const fake = {
    subscribe: record('subscribe'), unsubscribe: record('unsubscribe'), unsubscribeAll: record('unsubscribeAll'), rescan: record('rescan'),
    trust: record('trust'), getStatus: record('getStatus'), getDiff: record('getDiff'), getLog: record('getLog'), getLogPage: record('getLogPage'),
    getCommitDetails: record('getCommitDetails'), getCommitDiff: record('getCommitDiff'),
    stage: record('stage'), unstage: record('unstage'), commit: record('commit'), commitSelected: record('commitSelected'), cancel: record('cancel'),
    fetch: record('fetch'), pull: record('pull'), push: record('push'),
    inspectWorktreeStorage: record('inspectWorktreeStorage'), cancelStorage: record('cancelStorage'), recoverWorktreeCaches: record('recoverWorktreeCaches'),
    getBranches: record('getBranches'), getWorktrees: record('getWorktrees'), removeWorktree: record('removeWorktree'), createBranch: record('createBranch'), switchBranch: record('switchBranch'), discard: record('discard'), amend: record('amend'), getHeadCommit: record('getHeadCommit'),
  }
  let service: GitService | null = options.service === false ? null : fake as unknown as GitService
  registerGitIpc({
    ipcMain: { handle: (channel, listener) => { handlers.set(channel, listener as unknown as Handler) } },
    service: () => service,
    assertTrustedSender: () => { if (options.untrusted) throw new Error('untrusted') },
    assertCanWrite: () => { if (options.moving) throw new Error('moving panel') },
    isMainWindowSender: event => event.sender.id === (options.mainWindowId ?? 1),
    ...(options.gitWindow ? { isGitWindowSender: (event: GitIpcEvent, profileId: string) => event.sender.id === options.gitWindow!.id && profileId === options.gitWindow!.profileId } : {}),
  })
  const listeners = new Map<string, Array<() => void>>()
  const sender = (id = 1): GitIpcEvent => ({ sender: { id, on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) } } })
  const call = (channel: string, event: GitIpcEvent, ...args: unknown[]): unknown => {
    const handler = handlers.get(channel)
    assert.ok(handler, `no handler for ${channel}`)
    return handler(event, ...args)
  }
  return { handlers, calls, call, sender, listeners, endService: () => { service = null } }
}

const PROFILE = '0123456789abcdef'

test('a moving panel can still read Git state and cancel work but cannot start a write', () => {
  const { call, sender, calls } = setup({ moving: true, gitWindow: { id: 2, profileId: PROFILE } })
  for (const name of ['stage', 'unstage', 'commit', 'commit-selected', 'sync', 'amend', 'discard', 'worktree-remove', 'worktree-storage-recover', 'branch']) {
    assert.throws(() => call('desktop:git-' + name, sender(2), PROFILE), /moving panel/)
  }
  call('desktop:git-status', sender(2), PROFILE, 'repo-3')
  call('desktop:git-cancel', sender(2), PROFILE, 'repo-3')
  assert.deepEqual(calls.map(entry => entry[0]), ['getStatus', 'cancel'])
})

test('storage inspection and cancellation are scoped to the trusted sender and checked arguments', () => {
  const { call, sender, calls } = setup({ gitWindow: { id: 2, profileId: PROFILE } })
  const id = 'a'.repeat(36)
  const head = { branch: 'task', headOid: 'b'.repeat(40) }
  const channel = 'desktop:git-worktree-storage'
  call(channel, sender(2), PROFILE, 'repo-1', id, 'linked', head)
  call(channel + '-cancel', sender(2), PROFILE, 'repo-1', id)
  assert.deepEqual(calls, [['inspectWorktreeStorage', 2, PROFILE, 'repo-1', id, 'linked', head], ['cancelStorage', 2, PROFILE, 'repo-1', id]])
  assert.throws(() => call(channel, sender(3), PROFILE, 'repo-1', id, 'linked', head), /main window/)
  assert.throws(() => call(channel, sender(), PROFILE, 'repo-1', id, 'linked', {}), /Invalid branch/)
  assert.throws(() => call(channel + '-cancel', sender(), PROFILE, 'repo-1', 'bad'), /Invalid storage/)
})

test('cache recovery takes only a bounded list of distinct opaque IDs from a trusted Git window', () => {
  const { call, sender, calls } = setup({ gitWindow: { id: 2, profileId: PROFILE } })
  const request = 'a'.repeat(36)
  const choice = 'b'.repeat(36)
  const move = (ids: unknown, id = 2) => call('desktop:git-worktree-storage-recover', sender(id), PROFILE, 'repo-1', request, ids)
  assert.throws(() => move([choice], 3), /main window/)
  for (const invalid of [null, [], [choice, choice], new Array(1), [null], ['../cache'], ['node_modules'], Array(9).fill(choice)]) {
    assert.throws(() => move(invalid), /Invalid (storage|cache)/)
  }
  move([choice])
  assert.deepEqual(calls, [['recoverWorktreeCaches', 2, PROFILE, 'repo-1', request, [choice]]])
})

test('every channel is registered', () => {
  const { handlers } = setup()
  assert.deepEqual([...handlers.keys()].sort(), [
    'desktop:git-amend', 'desktop:git-branch', 'desktop:git-branches', 'desktop:git-cancel', 'desktop:git-close', 'desktop:git-commit', 'desktop:git-commit-details', 'desktop:git-commit-diff', 'desktop:git-commit-selected', 'desktop:git-diff', 'desktop:git-discard', 'desktop:git-head-commit', 'desktop:git-log', 'desktop:git-log-page', 'desktop:git-open', 'desktop:git-rescan',
    'desktop:git-stage', 'desktop:git-status', 'desktop:git-sync', 'desktop:git-trust', 'desktop:git-turn-diff', 'desktop:git-turn-files', 'desktop:git-turns', 'desktop:git-unstage', 'desktop:git-worktree-remove', 'desktop:git-worktree-storage', 'desktop:git-worktree-storage-cancel', 'desktop:git-worktree-storage-recover', 'desktop:git-worktrees',
  ])
})

test('valid calls reach the service with the sender id', () => {
  const { call, sender, calls } = setup()
  call('desktop:git-open', sender(), PROFILE)
  call('desktop:git-close', sender(), PROFILE)
  call('desktop:git-rescan', sender(), PROFILE)
  call('desktop:git-status', sender(), PROFILE, 'repo-3')
  call('desktop:git-diff', sender(), PROFILE, 'repo-3', 'e12-4', true)
  call('desktop:git-log', sender(), PROFILE, 'repo-3', 20, 40)
  call('desktop:git-trust', sender(), PROFILE, 'repo-3', 'a'.repeat(64))
  assert.deepEqual(calls.map(entry => entry[0]), ['subscribe', 'unsubscribe', 'rescan', 'getStatus', 'getDiff', 'getLog', 'trust'])
  assert.deepEqual(calls[0], ['subscribe', 1, PROFILE])
  assert.deepEqual(calls[4], ['getDiff', 1, PROFILE, 'repo-3', 'e12-4', true, false])
  call('desktop:git-diff', sender(), PROFILE, 'repo-3', 'e12-4', false, true)
  assert.deepEqual(calls.at(-1), ['getDiff', 1, PROFILE, 'repo-3', 'e12-4', false, true])
})

test('commit details and patches require an object ID and pass the literal path to the scoped service', () => {
  const { call, sender, calls } = setup()
  const oid = 'b'.repeat(40)
  assert.throws(() => call('desktop:git-commit-details', sender(), PROFILE, 'repo-1', 'main'), /Invalid commit/)
  for (const path of ['', 'bad\0path', null]) {
    assert.throws(() => call('desktop:git-commit-diff', sender(), PROFILE, 'repo-1', oid, path), /Invalid file path/)
  }
  call('desktop:git-commit-details', sender(), PROFILE, 'repo-1', oid)
  call('desktop:git-commit-diff', sender(), PROFILE, 'repo-1', oid, '-topic.txt')
  assert.deepEqual(calls, [
    ['getCommitDetails', 1, PROFILE, 'repo-1', oid],
    ['getCommitDiff', 1, PROFILE, 'repo-1', oid, '-topic.txt'],
  ])
})

test('History pages accept only full commit IDs and keep the requested revision', async () => {
  const { call, sender, calls } = setup()
  for (const revision of ['HEAD', '--all', 'a'.repeat(39), null]) {
    await assert.rejects(call('desktop:git-log-page', sender(), PROFILE, 'repo-1', revision, 50, 0) as Promise<unknown>, /Invalid commit/)
  }
  assert.equal(calls.length, 0)
  for (const length of [40, 64]) {
    const oid = 'b'.repeat(length)
    await call('desktop:git-log-page', sender(), PROFILE, 'repo-1', oid, 50, 100, 'f'.repeat(64))
    assert.deepEqual(calls.at(-1), ['getLogPage', 1, PROFILE, 'repo-1', 50, 100, oid, 'f'.repeat(64)])
  }
})

test('arguments are validated before the service sees them', () => {
  const { call, sender, calls } = setup()
  for (const bad of ['', 'short', 'ZZZZZZZZZZZZZZZZ', '0123456789abcdef0', '../0123456789', 7, null, undefined, {}]) {
    assert.throws(() => call('desktop:git-open', sender(), bad), /Invalid workspace/, JSON.stringify(bad))
  }
  for (const bad of ['', 'repo-0', 'repo-', 'repo-1x', 'tab-1', '..\\repo-1', 'repo-1234567890', 3]) {
    assert.throws(() => call('desktop:git-status', sender(), PROFILE, bad), /Invalid repository/, JSON.stringify(bad))
  }
  for (const bad of ['', 'e1', 'e1-', 'x1-1', 'e1-1; rm', '../e1-1', 5]) {
    assert.throws(() => call('desktop:git-diff', sender(), PROFILE, 'repo-1', bad, false), /Invalid file/, JSON.stringify(bad))
  }
  assert.throws(() => call('desktop:git-diff', sender(), PROFILE, 'repo-1', 'e1-1', 'yes'), /Invalid diff side/)
  assert.throws(() => call('desktop:git-diff', sender(), PROFILE, 'repo-1', 'e1-1', true, 'yes'), /Invalid diff view/)
  for (const bad of [0, 201, 1.5, -1, '10', NaN, Infinity]) {
    assert.throws(() => call('desktop:git-log', sender(), PROFILE, 'repo-1', bad, 0), /Invalid limit/, String(bad))
  }
  for (const bad of [-1, 100_001, 1.5, '0']) {
    assert.throws(() => call('desktop:git-log', sender(), PROFILE, 'repo-1', 10, bad), /Invalid offset/, String(bad))
  }
  for (const bad of ['', 'abc', 'G'.repeat(64), 'a'.repeat(63), 1]) {
    assert.throws(() => call('desktop:git-trust', sender(), PROFILE, 'repo-1', bad), /Invalid repository settings/, JSON.stringify(bad))
  }
  assert.equal(calls.length, 0)
})

test('only the main window may use the Git channels', () => {
  const { call, sender, calls, handlers } = setup({ mainWindowId: 1 })
  for (const channel of handlers.keys()) {
    assert.throws(() => call(channel, sender(2), PROFILE, 'repo-1', 'e1-1', false, 0), /main window/, channel)
  }
  assert.equal(calls.length, 0)
})

test('an untrusted frame, or migration in progress, is rejected first', () => {
  const { call, sender, calls } = setup({ untrusted: true })
  assert.throws(() => call('desktop:git-open', sender(), PROFILE), /untrusted/)
  assert.equal(calls.length, 0)
})

test('nothing runs once the service has been shut down', () => {
  const { call, sender, endService } = setup()
  endService()
  assert.throws(() => call('desktop:git-open', sender(), PROFILE), /closing/)
})

test('a reload, crash or close of the renderer releases its subscriptions, registered once', () => {
  const { call, sender, calls, listeners } = setup()
  const event = sender(1)
  call('desktop:git-open', event, PROFILE)
  call('desktop:git-open', event, PROFILE)
  assert.equal(listeners.get('did-navigate')?.length, 1, 'listeners are attached once per renderer')
  for (const name of ['did-start-loading', 'did-start-navigation', 'did-frame-navigate', 'did-navigate-in-page']) {
    assert.equal(listeners.has(name), false, name + ' can fire without replacing the main document')
  }
  for (const name of ['did-navigate', 'render-process-gone', 'destroyed'] as const) {
    calls.length = 0
    listeners.get(name)?.[0]?.()
    assert.deepEqual(calls, [['unsubscribeAll', 1]], name)
  }
})

test('stage and unstage take a bounded list of valid file ids and the file list version they were made from', () => {
  const { call, sender, calls } = setup()
  call('desktop:git-stage', sender(), PROFILE, 'repo-3', ['e4-0', 'e4-12'], 4)
  call('desktop:git-unstage', sender(), PROFILE, 'repo-3', ['e4-1'], 4)
  assert.deepEqual(calls, [['stage', 1, PROFILE, 'repo-3', ['e4-0', 'e4-12'], 4], ['unstage', 1, PROFILE, 'repo-3', ['e4-1'], 4]])
  calls.length = 0
  for (const channel of ['desktop:git-stage', 'desktop:git-unstage']) {
    for (const bad of [[], 'e1-0', null, ['e1-0', 5], ['..\\x'], ['e1-0; calc'], ['e1'], Array.from({ length: 5_001 }, (_item, index) => `e1-${index}`)]) {
      assert.throws(() => call(channel, sender(), PROFILE, 'repo-1', bad, 1), /Invalid file/, `${channel} ${JSON.stringify(bad)?.slice(0, 40)}`)
    }
    for (const bad of [-1, 1.5, '1', null, 1_000_000_001, NaN]) {
      assert.throws(() => call(channel, sender(), PROFILE, 'repo-1', ['e1-0'], bad), /Invalid file list version/, String(bad))
    }
    assert.throws(() => call(channel, sender(), 'nope', 'repo-1', ['e1-0'], 1), /Invalid workspace/)
    assert.throws(() => call(channel, sender(), PROFILE, 'repo-0', ['e1-0'], 1), /Invalid repository/)
  }
  assert.equal(calls.length, 0, 'nothing reached the service')
})

test('commit validates the message, the version and the hooks approval before the service sees them', () => {
  const { call, sender, calls } = setup()
  call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'feat: a thing', 3, null)
  call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'feat: a thing', 3, 'a'.repeat(64))
  const unborn = { branch: 'main', headOid: null }
  call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'feat: a thing', 3, 'a'.repeat(64), unborn)
  assert.deepEqual(calls.map(entry => entry.slice(4)), [
    ['feat: a thing', 3, null], ['feat: a thing', 3, 'a'.repeat(64)], ['feat: a thing', 3, 'a'.repeat(64), null, unborn],
  ])
  calls.length = 0
  for (const bad of ['', '   \n', 'a\0b', 'x'.repeat(100_001), 5, null, undefined]) {
    assert.throws(() => call('desktop:git-commit', sender(), PROFILE, 'repo-1', bad, 3, null), /Invalid commit message/, JSON.stringify(bad)?.slice(0, 30))
  }
  for (const bad of ['', 'abc', 'G'.repeat(64), 5, undefined]) {
    assert.throws(() => call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'ok', 3, bad), /Invalid hooks approval/, JSON.stringify(bad))
  }
  assert.throws(() => call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'ok', -2, null), /Invalid file list version/)
  assert.throws(() => call('desktop:git-commit', sender(), PROFILE, 'repo-1', 'ok', 3, 'a'.repeat(64), { branch: 'main', headOid: 'bogus' }), /Invalid commit/)
  assert.equal(calls.length, 0)
})

test('selected commit validates the exact file selection and expected head in its own Git window', () => {
  const { call, sender, calls } = setup({ mainWindowId: 1, gitWindow: { id: 2, profileId: PROFILE } })
  const channel = 'desktop:git-commit-selected'
  const expected = { branch: 'main', headOid: null }
  const ids = ['e5-1', 'e5-9']
  assert.throws(() => call(channel, sender(2), PROFILE, 'repo-1', [], 'message', 5, null, expected), /Invalid file selection/)
  assert.throws(() => call(channel, sender(2), PROFILE, 'repo-1', ids, 'message', 5, null), /Invalid branch/)
  assert.throws(() => call(channel, sender(2), 'a'.repeat(16), 'repo-1', ids, 'message', 5, null, expected), /only available/)
  call(channel, sender(2), PROFILE, 'repo-1', ids, 'message', 5, 'f'.repeat(64), expected)
  assert.deepEqual(calls, [['commitSelected', 2, PROFILE, 'repo-1', ids, 'message', 5, 'f'.repeat(64), expected]])
})

test('cancel takes only a workspace and a repository, and the write channels are main-window only', () => {
  const { call, sender, calls, handlers } = setup({ mainWindowId: 1 })
  call('desktop:git-cancel', sender(), PROFILE, 'repo-2')
  assert.deepEqual(calls, [['cancel', 1, PROFILE, 'repo-2']])
  assert.throws(() => call('desktop:git-cancel', sender(), PROFILE, 'repo-0'), /Invalid repository/)
  for (const channel of ['desktop:git-stage', 'desktop:git-unstage', 'desktop:git-commit', 'desktop:git-cancel', 'desktop:git-sync', 'desktop:git-branch', 'desktop:git-discard', 'desktop:git-amend']) {
    assert.ok(handlers.has(channel), channel)
    assert.throws(() => call(channel, sender(2), PROFILE, 'repo-1', ['e1-0'], 1, null), /main window/, channel)
  }
})

const OID = 'a'.repeat(40)
const SEEN = { branch: 'main', headOid: OID, upstream: 'origin/main' }

test('sync accepts only the three operations, a remote only for a push, and the branch a pull or push was asked for', () => {
  const { call, sender, calls } = setup()
  call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'fetch', null, null)
  call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'pull', null, SEEN)
  call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'push', null, SEEN)
  const local = { branch: 'feature/x', headOid: 'b'.repeat(64), upstream: null }
  call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'push', 'origin', local)
  assert.deepEqual(calls, [['fetch', 1, PROFILE, 'repo-1'], ['pull', 1, PROFILE, 'repo-1', SEEN], ['push', 1, PROFILE, 'repo-1', null, SEEN], ['push', 1, PROFILE, 'repo-1', 'origin', local]])
  for (const upstream of [undefined, 1, '', 'a\nb', 'x'.repeat(4_097)]) {
    assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'push', null, { ...SEEN, upstream }), /Invalid upstream/)
  }
  calls.length = 0
  for (const bad of ['force-push', 'clone', '', 5, null, undefined]) {
    assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', bad, null, SEEN), /Invalid operation/, String(bad))
  }
  for (const bad of ['', '-oProxyCommand=x', 'a\0b', 'a\nb', 'x'.repeat(201), 5, undefined]) {
    assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'push', bad, SEEN), /Invalid remote/, String(bad))
  }
  assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'fetch', 'origin', null), /Only a push takes a remote/)
  assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-0', 'fetch', null, null), /Invalid repository/)
  // A pull or push must say which branch and commit it was asked for; a fetch must not.
  for (const operation of ['pull', 'push']) {
    for (const bad of [undefined, null, 'main', [], {}, { branch: 'main' }, { headOid: OID }, { branch: '', headOid: OID }, { branch: 'a\nb', headOid: OID }, { branch: 'x'.repeat(256), headOid: OID },
      { branch: 'main', headOid: 'zz' }, { branch: 'main', headOid: 'A'.repeat(40) }, { branch: 'main', headOid: 'a'.repeat(39) }, { branch: 5, headOid: OID }]) {
      assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', operation, null, bad), /Invalid (branch|commit)/, `${operation} ${JSON.stringify(bad)}`)
    }
  }
  assert.throws(() => call('desktop:git-sync', sender(), PROFILE, 'repo-1', 'fetch', null, SEEN), /not tied to a branch/)
  assert.equal(calls.length, 0, 'nothing reached the service')
})

test('branch changes carry the branch name and the head the person saw, and nothing else gets through', () => {
  const { call, sender, calls } = setup()
  const seen = { branch: 'main', headOid: OID }
  call('desktop:git-branches', sender(), PROFILE, 'repo-1')
  call('desktop:git-worktrees', sender(), PROFILE, 'repo-1')
  call('desktop:git-worktree-remove', sender(), PROFILE, 'repo-1', 'D:\\one.worktrees\\done', seen)
  call('desktop:git-branch', sender(), PROFILE, 'repo-1', 'create', 'feature/x', seen)
  call('desktop:git-branch', sender(), PROFILE, 'repo-1', 'switch', 'other', { branch: null, headOid: 'b'.repeat(64) })
  assert.deepEqual(calls, [['getBranches', 1, PROFILE, 'repo-1'], ['getWorktrees', 1, PROFILE, 'repo-1', undefined, undefined], ['removeWorktree', 1, PROFILE, 'repo-1', 'D:\\one.worktrees\\done', seen], ['createBranch', 1, PROFILE, 'repo-1', 'feature/x', seen], ['switchBranch', 1, PROFILE, 'repo-1', 'other', { branch: null, headOid: 'b'.repeat(64) }]])
  calls.length = 0
  const request = '8cf60f1c-0788-4fa4-85b8-cdeced26aceb'
  const priorityPath = 'D:\\one.worktrees\\later'
  call('desktop:git-worktrees', sender(), PROFILE, 'repo-1', priorityPath, request)
  assert.deepEqual(calls, [['getWorktrees', 1, PROFILE, 'repo-1', priorityPath, request]])
  calls.length = 0
  assert.throws(() => call('desktop:git-worktrees', sender(), PROFILE, 'repo-1', priorityPath, 'invalid'), /Invalid worktree check request/)
  for (const bad of ['delete', 'force', '', 5, null, undefined]) assert.throws(() => call('desktop:git-branch', sender(), PROFILE, 'repo-1', bad, 'x', seen), /Invalid operation/, String(bad))
  for (const bad of ['', '-f', '--force', 'a\0b', 'a\nb', 'x'.repeat(256), 5, null, undefined]) {
    assert.throws(() => call('desktop:git-branch', sender(), PROFILE, 'repo-1', 'switch', bad, seen), /Invalid branch name/, String(bad))
  }
  for (const bad of [undefined, null, 'main', [], {}, { branch: 'main' }, { headOid: OID }, { branch: '', headOid: OID }, { branch: 5, headOid: OID }, { branch: 'main', headOid: 'zz' }, { branch: 'main', headOid: 'A'.repeat(40) }]) {
    assert.throws(() => call('desktop:git-branch', sender(), PROFILE, 'repo-1', 'switch', 'x', bad), /Invalid (branch|commit)/, JSON.stringify(bad))
  }
  assert.throws(() => call('desktop:git-branches', sender(), PROFILE, 'repo-0'), /Invalid repository/)
  assert.throws(() => call('desktop:git-worktrees', sender(), PROFILE, 'repo-0'), /Invalid repository/)
  for (const bad of ['', 'x'.repeat(5_000), 'D:\\a\u0000b', 'D:\\a\nb', 7, null]) assert.throws(() => call('desktop:git-worktree-remove', sender(), PROFILE, 'repo-1', bad), /Invalid worktree/)
  assert.throws(() => call('desktop:git-worktree-remove', sender(), PROFILE, 'repo-1', 'D:\\one.worktrees\\done', { branch: 'task', headOid: 'bad' }), /Invalid commit/)
  assert.equal(calls.length, 0, 'nothing reached the service')
})

test('discard takes only file ids and the file list version the person saw', () => {
  const { call, sender, calls } = setup()
  call('desktop:git-discard', sender(), PROFILE, 'repo-1', ['e3-0', 'e3-12'], 3)
  assert.deepEqual(calls, [['discard', 1, PROFILE, 'repo-1', ['e3-0', 'e3-12'], 3]])
  calls.length = 0
  for (const bad of [[], 'e3-0', null, undefined, ['a.txt'], ['../../x'], ['e3-0', 5], Array.from({ length: 501 }, (_, index) => `e1-${index}`)]) {
    assert.throws(() => call('desktop:git-discard', sender(), PROFILE, 'repo-1', bad, 3), /Invalid file/, JSON.stringify(bad)?.slice(0, 40))
  }
  for (const bad of [-1, 1.5, '3', null, undefined, 2_000_000_000]) assert.throws(() => call('desktop:git-discard', sender(), PROFILE, 'repo-1', ['e3-0'], bad), /Invalid file list version/, String(bad))
  assert.throws(() => call('desktop:git-discard', sender(), PROFILE, 'repo-0', ['e3-0'], 3), /Invalid repository/)
  assert.equal(calls.length, 0, 'nothing reached the service')
})

test('amend carries the message, the file list version, the hooks approval and the commit that was on screen', () => {
  const { call, sender, calls } = setup()
  const seen = { branch: 'main', headOid: OID }
  call('desktop:git-head-commit', sender(), PROFILE, 'repo-1')
  call('desktop:git-amend', sender(), PROFILE, 'repo-1', 'fix: reworded', 4, null, seen)
  call('desktop:git-amend', sender(), PROFILE, 'repo-1', 'fix: reworded', 4, 'a'.repeat(64), { branch: null, headOid: 'b'.repeat(64) })
  assert.deepEqual(calls.map(entry => entry[0]), ['getHeadCommit', 'amend', 'amend'])
  assert.deepEqual(calls[1]!.slice(1), [1, PROFILE, 'repo-1', 'fix: reworded', 4, null, seen])
  calls.length = 0
  for (const bad of ['', '   ', 'a\0b', 'x'.repeat(100_001), 5, null, undefined]) {
    assert.throws(() => call('desktop:git-amend', sender(), PROFILE, 'repo-1', bad, 4, null, seen), /Invalid commit message/, JSON.stringify(bad)?.slice(0, 30))
  }
  for (const bad of ['', 'abc', 'G'.repeat(64), 5, undefined]) assert.throws(() => call('desktop:git-amend', sender(), PROFILE, 'repo-1', 'ok', 4, bad, seen), /Invalid hooks approval/, JSON.stringify(bad))
  assert.throws(() => call('desktop:git-amend', sender(), PROFILE, 'repo-1', 'ok', -1, null, seen), /Invalid file list version/)
  for (const bad of [undefined, null, 'main', {}, { branch: 'main' }, { headOid: OID }, { branch: 'main', headOid: 'zz' }]) {
    assert.throws(() => call('desktop:git-amend', sender(), PROFILE, 'repo-1', 'ok', 4, null, bad), /Invalid (branch|commit)/, JSON.stringify(bad))
  }
  assert.throws(() => call('desktop:git-head-commit', sender(), PROFILE, 'repo-0'), /Invalid repository/)
  assert.equal(calls.length, 0, 'nothing reached the service')
})

test('the Turns channels read the checkpoint store for the repository the service names, and validate what they are given', async () => {
  const handlers = new Map<string, Handler>()
  const asked: unknown[][] = []
  let root: string | null = 'D:\\project'
  let store: object | null = {
    listTurns: async (...args: unknown[]) => { asked.push(['listTurns', ...args]); return [{ n: 1 }] },
    turnFiles: async (...args: unknown[]) => { asked.push(['turnFiles', ...args]); return { files: [], truncated: false } },
    turnDiff: async (...args: unknown[]) => { asked.push(['turnDiff', ...args]); return { text: 'patch', truncated: false } },
  }
  const service = { repoRootFor: (...args: unknown[]) => { asked.push(['repoRootFor', ...args]); return root } }
  registerGitIpc({
    ipcMain: { handle: (channel, listener) => { handlers.set(channel, listener as unknown as Handler) } },
    service: () => service as unknown as GitService,
    assertTrustedSender: () => undefined,
    isMainWindowSender: () => true,
    checkpoints: async () => store as never,
  })
  const event: GitIpcEvent = { sender: { id: 7, on: () => undefined } }
  const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => handlers.get(channel)!(event, ...args))
  const session = '123e4567-e89b-42d3-a456-426614174000'

  assert.deepEqual(await call('desktop:git-turns', PROFILE, 'repo-1'), { available: true, turns: [{ n: 1 }] })
  assert.deepEqual(await call('desktop:git-turn-files', PROFILE, 'repo-1', session, 3), { files: [], truncated: false })
  assert.deepEqual(await call('desktop:git-turn-diff', PROFILE, 'repo-1', session, 3, 'src/a b.ts'), { text: 'patch', truncated: false })
  assert.deepEqual(asked, [
    ['repoRootFor', 7, PROFILE, 'repo-1'], ['listTurns', 'D:\\project'],
    ['repoRootFor', 7, PROFILE, 'repo-1'], ['turnFiles', 'D:\\project', session, 3],
    ['repoRootFor', 7, PROFILE, 'repo-1'], ['turnDiff', 'D:\\project', session, 3, 'src/a b.ts'],
  ])

  asked.length = 0
  for (const bad of [
    ['desktop:git-turns', 'nope', 'repo-1'], ['desktop:git-turns', PROFILE, 'repo-x'],
    ['desktop:git-turn-files', PROFILE, 'repo-1', '../../etc', 1], ['desktop:git-turn-files', PROFILE, 'repo-1', session, 0],
    ['desktop:git-turn-files', PROFILE, 'repo-1', session, 1.5], ['desktop:git-turn-files', PROFILE, 'repo-1', session, '1'],
    ['desktop:git-turn-diff', PROFILE, 'repo-1', session, 1, ''], ['desktop:git-turn-diff', PROFILE, 'repo-1', session, 1, 'a\0b'], ['desktop:git-turn-diff', PROFILE, 'repo-1', session, 1, 7],
  ] as const) await assert.rejects(() => call(bad[0], ...bad.slice(1)), /Invalid/, JSON.stringify(bad))
  assert.deepEqual(asked, [], 'nothing reaches the service or the store')

  // The repository above the project folder has no checkpoints, and neither has anything while the feature is off.
  root = null
  assert.deepEqual(await call('desktop:git-turns', PROFILE, 'repo-1'), { available: false, turns: [] })
  await assert.rejects(() => call('desktop:git-turn-files', PROFILE, 'repo-1', session, 1), /not available/)
  root = 'D:\\project'
  store = null
  assert.deepEqual(await call('desktop:git-turns', PROFILE, 'repo-1'), { available: false, turns: [] })
  await assert.rejects(() => call('desktop:git-turn-diff', PROFILE, 'repo-1', session, 1, 'a.txt'), /not available/)
})

test('a Git tab in its own window reaches its own workspace, on every request, and no other', async () => {
  const other = 'fedcba9876543210'
  const { call, sender, calls } = setup({ gitWindow: { id: 7, profileId: PROFILE } })
  await call('desktop:git-open', sender(7), PROFILE)
  await call('desktop:git-status', sender(7), PROFILE, 'repo-1')
  assert.deepEqual(calls.map(([name]) => name), ['subscribe', 'getStatus'])
  await assert.rejects(async () => call('desktop:git-open', sender(7), other), /only available in the main window/)
  await assert.rejects(async () => call('desktop:git-status', sender(7), other, 'repo-1'), /only available in the main window/)
  await assert.rejects(async () => call('desktop:git-commit', sender(7), other, 'repo-1', 'message', 1, null, null), /only available in the main window/)
  await assert.rejects(async () => call('desktop:git-status', sender(8), PROFILE, 'repo-1'), /only available in the main window/, 'another window is refused')
  await assert.rejects(async () => call('desktop:git-status', sender(7), 'not-a-profile', 'repo-1'), /only available in the main window/)
  await call('desktop:git-status', sender(1), other, 'repo-1')
  assert.equal(calls.length, 3, 'the main window still reaches every workspace')
})
