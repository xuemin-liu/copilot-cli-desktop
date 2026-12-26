import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { GitTrustStore } from './git-trust.js'
import type { GitOperationResult, GitProjectView, GitRepoStatusView, GitWorktreeView } from './git-types.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'
import { WslWorkspaces } from './wsl-workspaces.js'
import { worktreeHolders } from './wsl-worktree-access.js'
import { WslWorktreeLifecycle } from './wsl-worktree-lifecycle.js'
import { WslWorktreeStore } from './wsl-worktree-store.js'
import { WslClient } from './wsl-client.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

// Run the real host protocol and bundled worker in Linux, replacing wsl.exe and the distro lookup.
async function linuxGit(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'desktop-wsl-git-'))
  const root = join(home, 'project')
  const env = { HOME: home, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await symlink(process.execPath, join(home, '.local/bin/node'))
  await writeFile(join(home, '.gitconfig'), '[user]\n name = Panel Test\n email = panel@example.test\n')
  class LinuxClient extends WslClient {
    protected override async verifyDistribution() {}
    protected override async prepareWorker() {
      const bundle = await readFile(new URL('./wsl-worker.bundle.mjs', import.meta.url))
      const { args } = this.workerLaunch(bundle.length)
      return { bundle, spawnWorker: () => spawn('/bin/sh', args.slice(6), { cwd: '/', env }) }
    }
  }
  const profile = '0123456789abcdef'
  return { home, root, git, LinuxClient, profile }
}

test('the WSL host journals independent grouped creations and cleans only authorized, idle checkouts through the worker', {
  skip: process.platform !== 'linux', timeout: 90_000,
}, async t => {
  const { home, root, git, LinuxClient, profile: id } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  const target = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }
  const workspace = { id, wsl: target, tabs: [] } as unknown as WorkspaceProfile
  const profile = (key: string) => key === id ? workspace : undefined
  const wsl = new WslWorkspaces({
    profile, userData: () => home, notify: () => {}, gitHost: { idle: () => true, confirm: async () => false },
    createClient: (...args) => new LinuxClient(...args),
  })
  t.after(() => wsl.dispose())
  const store = new WslWorktreeStore(join(home, 'worktrees.json'))
  const tabs: DesktopSessionTab[] = []
  let mode: 'keep' | 'ask' | 'safe' = 'safe'
  let confirm = async (_sender: number | undefined, _detail: string) => false
  let held = false
  const lifecycle = new WslWorktreeLifecycle({
    profile, wsl, store: () => store, mode: () => mode, stopped: () => false, notify: message => assert.fail(message),
    hold: () => { assert.ok(!held); held = true; return () => { held = false } },
    distribution: async () => {}, confirm: (sender, detail) => confirm(sender, detail),
    holders: (location, path) => worktreeHolders(location, path, [workspace], tabs, () => [], () => undefined),
  })
  const client = wsl.forProfile(id)
  const view = await client.git(7, 'open', [id]) as GitProjectView
  const repo = view.repos.find(item => item.folder === root)
  assert.ok(repo && repo.state === 'ready')
  const rows = () => lifecycle.git(id, 7, 'worktrees', [id, repo.id]) as Promise<GitWorktreeView[]>
  const manual = (row: GitWorktreeView, sender = 7) => lifecycle.git(id, sender, 'worktree-remove',
    [id, repo.id, row.path, { branch: row.branch, headOid: row.head }]) as Promise<GitOperationResult>
  const launch = (name: string, fail = false) => lifecycle.create(id, target, name, undefined, 1, 'session', () => {},
    async (path, owner) => {
      assert.ok(wsl.reservations.busy(target.guid, path))
      if (fail) throw new Error('CLI failed')
      assert.ok(owner)
      return { workspaceProfileId: id, wslWorktree: { name, path, branch: name }, title: name,
        wslWorktreeOwner: owner, wslDistro: target.name, fanOutGroupId: 'group' } as DesktopSessionTab
    })
  const [first, other] = await Promise.all([launch('desktop-one-111111'), launch('desktop-two-222222')])
  tabs.push(first, other)
  await assert.rejects(launch('desktop-three-333333', true), /CLI failed/)
  await assert.rejects(launch(first.title), /already exists/)
  assert.equal((await store.list(target)).length, 3)
  const existing = root + '.worktrees/desktop-existing-444444'
  git(root, 'worktree', 'add', '-b', 'desktop-existing-444444', existing)
  const list = await rows()
  const old = list.find(row => row.path === existing)!
  assert.equal(old.linux?.origin, 'existing')
  await assert.rejects(manual(old))
  const firstRow = list.find(row => row.branch === first.title)!
  assert.deepEqual(firstRow.linux?.sessions, [first.title])
  await assert.rejects(manual(firstRow), /session/)
  const failed = list.find(row => row.branch === 'desktop-three-333333')!
  assert.equal(failed.linux?.origin, 'desktop')
  await assert.rejects(manual(failed, 8))
  await assert.rejects(client.git(7, 'worktree-remove', [id, repo.id, failed.path]), /unavailable/)
  confirm = async (sender, detail) => {
    assert.equal(sender, 7)
    assert.ok(detail.includes(failed.path) && detail.includes(failed.branch!) && detail.includes(failed.head!) && detail.includes(target.name))
    assert.match(detail, /branch will be kept/)
    assert.equal(held, false)
    assert.equal(wsl.reservations.busy(target.guid, failed.path), false)
    return true
  }
  assert.equal((await manual(failed)).ok, true)
  assert.equal(existsSync(failed.path), false)
  assert.equal(git(root, 'rev-parse', failed.branch!), failed.head)
  tabs.shift()
  await lifecycle.closed(first)
  assert.equal(existsSync(firstRow.path), false)
  assert.equal(existsSync(existing), true)
  assert.equal(git(root, 'branch', '--list', first.title), '')
  const otherPath = other.wslWorktree!.path
  assert.equal(existsSync(otherPath), true)
  tabs.pop()
  mode = 'keep'
  await lifecycle.closed(other)
  assert.equal(existsSync(otherPath), true)
  mode = 'ask'
  confirm = async (sender, detail) => {
    assert.equal(sender, undefined)
    assert.match(detail, /generated branch/)
    return false
  }
  await lifecycle.closed(other)
  assert.equal(existsSync(otherPath), true)
  // Another session arrives between the preview and confirmation.
  confirm = async () => { tabs.push(other); return true }
  await assert.rejects(lifecycle.closed(other), /session/)
  tabs.pop()
  assert.equal(existsSync(otherPath), true)
  assert.equal(held, false)
  const last = (await rows()).find(row => row.path === otherPath)!
  confirm = async () => { await client.git(7, 'close', [id]); return true }
  await assert.rejects(manual(last), /changed/)
  assert.equal(existsSync(otherPath), true)

  // Closing a group runs one cleanup at a time, including any native prompt.
  const sibling = await launch('desktop-ask-555555')
  const prompts: string[] = []
  confirm = async (_sender, detail) => {
    if (prompts.length) assert.equal(existsSync(otherPath), false, 'the previous cleanup must finish before the next prompt')
    prompts.push(detail)
    return true
  }
  await Promise.all([lifecycle.closed(other), lifecycle.closed(sibling)])
  assert.equal(prompts.length, 2)
  assert.ok(prompts[0]!.includes(otherPath) && prompts[1]!.includes(sibling.wslWorktree!.path))
  mode = 'safe'
  confirm = async () => assert.fail('safe mode must not prompt for a clean worktree')
  const pair = await Promise.all([launch('desktop-safe-666666'), launch('desktop-safe-777777')])
  await Promise.all(pair.map(item => lifecycle.closed(item)))
  for (const item of [other, sibling, ...pair]) {
    assert.equal(existsSync(item.wslWorktree!.path), false)
    assert.equal(git(root, 'branch', '--list', item.title), '')
  }
  assert.deepEqual(await store.list(target), [])
  assert.equal(existsSync(existing), true)
})

test('the migration worker inspects a physical folder, linked checkouts and destination trust without granting access', {
  skip: process.platform !== 'linux', timeout: 60_000,
}, async t => {
  const { home, root, git, LinuxClient } = await linuxGit(t)
  const trust = new GitTrustStore(join(home, 'trust.json'))
  const feature = join(home, 'linked')
  const check = async (folder = root) => {
    const client = new LinuxClient('migration', { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root: folder }, { trust })
    try { return await client.call({ op: 'profile-check', worktrees: [feature, home] }) }
    finally { client.close() }
  }
  await mkdir(root)
  assert.equal((await check()).git, 'none')
  await symlink(root, join(home, 'alias'))
  await assert.rejects(check(join(home, 'alias')), /physical Linux folder/)
  await assert.rejects(check(join(home, 'absent')), /missing/)
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  git(root, 'worktree', 'add', '-b', 'feature', feature)
  const clean = await check()
  assert.equal(clean.git, 'clean')
  assert.deepEqual(clean.linked, [feature])
  const subfolder = join(root, 'subfolder')
  await mkdir(subfolder)
  assert.equal((await check(subfolder)).git, 'parent')
  git(root, 'config', 'core.hooksPath', 'hooks')
  const held = await check()
  assert.equal(held.identity, clean.identity)
  assert.equal(held.git, 'review')
  assert.equal(await trust.isTrusted(root, held.configHash!), false)
  await trust.trust(root, held.configHash!)
  assert.equal((await check()).git, 'approved')
  git(root, 'config', 'include.path', '../bad-config')
  await writeFile(join(home, 'bad-config'), 'this is not valid Git configuration')
  assert.equal((await check()).git, 'includes')
  assert.deepEqual((await check(feature)).linked, [])
})

test('Linux branch cancellation during preflight, the write and lock retry', {
  skip: process.platform !== 'linux', timeout: 60_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  git(root, 'branch', 'other')
  const head = { branch: 'main', headOid: git(root, 'rev-parse', 'HEAD') }
  // Only the worker sees this wrapper. The runner's abort kills the blocked process.
  // A missed cancellation times out without ever executing the blocked switch.
  await writeFile(join(home, '.local/bin/git'), `#!/bin/sh
case " $* " in
  *" config --file "*)
    if test -f "$HOME/gate"; then rm "$HOME/gate"; else exec /usr/bin/git "$@"; fi ;;
  *" check-ref-format refs/heads/format "*) ;;
  *" switch "*" --create running "*) ;;
  *" switch "*" other ") touch "$HOME/gate"; exec /usr/bin/git "$@" ;;
  *) exec /usr/bin/git "$@" ;;
esac
touch "$HOME/entered"
sleep 8
exit 1
`, { mode: 0o755 })
  const client = new LinuxClient(profile, { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }, {
    trust: new GitTrustStore(join(home, 'trust.json')),
    gitHost: { idle: () => true, confirm: async () => true },
  })
  t.after(() => client.close())
  // Only the branch request should be able to reach the armed config scan.
  await client.call({ op: 'pause', paused: true })
  const view = await client.git(7, 'open', [profile]) as GitProjectView
  const repo = view.repos.find(item => item.folder === root)
  assert.ok(repo && repo.state === 'ready')
  const branch = (name: string, action = 'create') =>
    client.git(7, 'branch', [profile, repo.id, action, name, head]) as Promise<GitOperationResult>
  const cancelAtBarrier = async (name: string, action = 'create') => {
    const marker = join(home, 'entered')
    await rm(marker, { force: true })
    const operation = branch(name, action)
    let settled = false
    const done = () => { settled = true }
    void operation.then(done, done)
    const deadline = Date.now() + 10_000
    while (!existsSync(marker)) {
      assert.ok(!settled && Date.now() < deadline, 'Missed barrier for ' + name)
      await delay(10)
    }
    assert.ok(!settled, 'Operation finished before cancellation for ' + name)
    await client.git(7, 'cancel', [profile, repo.id])
    return operation
  }
  const unchanged = () => {
    assert.equal(git(root, 'branch', '--show-current'), head.branch)
    assert.equal(git(root, 'rev-parse', 'HEAD'), head.headOid)
    assert.equal(git(root, 'branch', '--list', 'early', 'format', 'running'), '')
  }
  await writeFile(join(home, 'gate'), '')
  await assert.rejects(cancelAtBarrier('early'), /cancel/i)
  unchanged()
  await assert.rejects(cancelAtBarrier('format'), /cancel/i)
  unchanged()
  const running = await cancelAtBarrier('running')
  assert.equal(running.reason, 'cancelled')
  assert.equal(running.status?.summary.branch, 'main')
  unchanged()
  assert.match((await branch('other')).message, /already exists/)
  // The first switch hits the lock and arms the next attempt's validation.
  await writeFile(join(root, '.git/index.lock'), '')
  await assert.rejects(cancelAtBarrier('other', 'switch'), /cancel/i)
  unchanged()
})

test('Linux Git panel sync, publish, amend and switch against a disposable bare remote', {
  skip: process.platform !== 'linux', timeout: 120_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  const peer = join(home, 'peer')
  const remote = join(home, 'origin.git')
  git(home, 'init', '--bare', '-b', 'main', remote)
  git(home, 'clone', remote, root)
  const change = async (folder: string, text: string) => writeFile(join(folder, 'file'), text + '\n')
  await change(root, 'base')
  git(root, 'add', 'file')
  git(root, 'commit', '-m', 'base')
  git(root, 'push', '-u', 'origin', 'main')
  git(home, 'clone', remote, peer)
  git(root, 'worktree', 'add', '-b', 'occupied', join(home, 'other'))
  let idle = true
  let confirm = async () => true
  const hookStarted = deferred<void>()
  const client = new LinuxClient(profile, { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }, {
    notify: (_sender, event, value) => {
      if (event === 'progress' && (value as { text: string }).text.includes('hook-started')) hookStarted.resolve()
    },
    trust: new GitTrustStore(join(home, 'trust.json')),
    gitHost: { idle: () => idle, confirm: () => confirm() },
  })
  t.after(() => client.close())
  const open = async () => {
    const view = await client.git(7, 'open', [profile]) as GitProjectView
    const repo = view.repos.find(item => item.folder === root)
    assert.ok(repo, JSON.stringify(view))
    assert.equal(repo.state, 'ready', JSON.stringify(repo))
    return repo.id
  }
  let id = await open()
  const call = (channel: string, ...args: unknown[]) => client.git(7, channel, [profile, id, ...args])
  const status = () => call('status') as Promise<GitRepoStatusView>
  const expected = () => ({ branch: git(root, 'branch', '--show-current'), headOid: git(root, 'rev-parse', 'HEAD') })
  const write = (channel: string, ...args: unknown[]) => call(channel, ...args) as Promise<GitOperationResult>
  const success = async (op: Promise<GitOperationResult>) => {
    const result = await op
    assert.ok(result.ok, result.message + ' ' + result.output)
    assert.ok(result.status)
    return result.status
  }
  const branch = (name: string, action = 'switch') => write('branch', action, name, expected())
  const sync = (action: string, publish: string | null = null) => {
    if (action === 'fetch') return write('sync', action, null, null)
    const seen = expected()
    const upstream = git(root, 'for-each-ref', '--format=%(upstream:short)', 'refs/heads/' + seen.branch) || null
    return write('sync', action, publish, { ...seen, upstream })
  }
  const before = expected()
  const created = await success(branch('topic', 'create'))
  assert.equal(created.summary.branch, 'topic')
  assert.equal(created.summary.upstream, null)
  await assert.rejects(write('branch', 'switch', 'main', before), /branch changed/i)
  await change(root, 'staged')
  git(root, 'add', 'file')
  await change(root, 'unstaged')
  assert.equal((await success(sync('fetch'))).staged.length, 1)
  assert.equal(git(root, 'show', ':file'), 'staged')
  const other = join(home, 'other.git')
  git(home, 'init', '--bare', '-b', 'main', other)
  git(root, 'remote', 'add', 'other', other)
  const unpublished = { ...expected(), upstream: null }
  assert.equal((await sync('push')).reason, 'needs-upstream')
  git(root, 'config', 'branch.topic.remote', 'other')
  git(root, 'config', 'branch.topic.merge', 'refs/heads/topic')
  await assert.rejects(write('sync', 'push', null, unpublished), /upstream changed/)
  await assert.rejects(write('sync', 'push', 'origin', unpublished), /upstream changed/)
  for (const destination of [remote, other]) assert.equal(git(destination, 'branch', '--list', 'topic'), '')
  git(root, 'branch', '--unset-upstream')
  assert.equal((await sync('push')).reason, 'needs-upstream')
  assert.equal((await success(sync('push', 'origin'))).summary.upstream, 'origin/topic')
  // Losing the last panel must not kill a running hook or let a new panel write over the commit.
  const hook = join(root, '.git/hooks/pre-commit')
  await writeFile(hook, '#!/bin/sh\necho hook-started >&2\nfor i in $(seq 1 200); do\n  test -f "$HOME/continue" && exit 0\n  sleep 0.05\ndone\nexit 1\n', { mode: 0o755 })
  const staged = await status()
  const commit = (hash: string | null) => write('commit', 'local', staged.generation, hash, expected())
  const approval = await commit(null)
  assert.equal(approval.reason, 'hooks-need-approval')
  assert.ok(approval.hooksHash)
  const running = commit(approval.hooksHash)
  await Promise.race([hookStarted.promise, running.then(result => assert.fail(result.message))])
  await client.git(7, 'close', [profile])
  id = await open()
  await assert.rejects(sync('fetch'), /still working/)
  await writeFile(join(home, 'continue'), '')
  const finished = await running
  assert.ok(finished.ok, finished.message)
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'local')
  await rm(hook)
  const local = await status()
  const amended = await success(write('amend', 'edited', local.generation, null, expected()))
  assert.equal(amended.unstaged.length, 1)
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'edited')
  const tracked = { ...expected(), upstream: 'origin/topic' }
  git(root, 'config', 'branch.topic.remote', 'other')
  await assert.rejects(write('sync', 'push', null, tracked), /upstream changed/)
  assert.equal(git(other, 'branch', '--list', 'topic'), '')
  assert.equal(git(remote, 'rev-parse', 'topic'), unpublished.headOid)
  git(root, 'config', 'branch.topic.remote', 'origin')
  assert.equal((await success(sync('push'))).summary.ahead, 0)
  assert.equal(git(remote, 'rev-parse', 'topic'), expected().headOid)
  assert.equal((await branch('main')).ok, false)
  assert.equal(await readFile(join(root, 'file'), 'utf8'), 'unstaged\n')
  await change(root, 'staged')
  assert.equal((await branch('occupied')).ok, false)
  assert.equal(expected().branch, 'topic')
  confirm = async () => { idle = false; return true }
  assert.equal((await branch('main')).reason, 'agent-working')
  idle = true
  const asked = deferred<void>()
  const decision = deferred<boolean>()
  confirm = () => { asked.resolve(); return decision.promise }
  const switching = branch('main')
  await asked.promise
  await assert.rejects(sync('fetch'), /still working/)
  // Waiting for a panel decision on the main checkout must not drop an independent rule launch.
  const name = 'desktop-rule-222222'
  const plan = await client.call({ op: 'worktree-prepare', name })
  const added = await client.call({ op: 'worktree', name, plan, timeoutMinutes: 1 })
  assert.equal(git(added.path, 'rev-parse', 'HEAD'), plan.start)
  assert.equal(expected().branch, 'topic')
  await call('cancel')
  assert.equal((await switching).reason, 'cancelled')
  decision.resolve(true)
  assert.equal(expected().branch, 'topic')
  const closing = deferred<void>()
  confirm = () => { closing.resolve(); return new Promise<boolean>(() => {}) }
  const abandoned = branch('main')
  await closing.promise
  await client.git(7, 'close', [profile])
  id = await open()
  assert.equal((await abandoned).reason, 'cancelled')
  assert.equal(expected().branch, 'topic')
  confirm = async () => true
  assert.equal((await success(branch('main'))).summary.branch, 'main')

  const advance = async (text: string) => {
    await change(peer, text)
    git(peer, 'commit', '-am', text)
    git(peer, 'push', 'origin', 'main')
  }
  // An ignored file is still the user's data. Both commands must stop before replacing it.
  await writeFile(join(root, '.git/info/exclude'), '.env\n')
  await writeFile(join(root, '.env'), 'local only\n')
  await writeFile(join(peer, '.env'), 'tracked template\n')
  git(peer, 'add', '.env')
  await advance('upstream')
  assert.equal((await success(sync('fetch'))).summary.behind, 1)
  git(root, 'branch', 'template', 'origin/main')
  const beforeCollision = expected()
  for (const attempt of [() => branch('template'), () => sync('pull')]) {
    const result = await attempt()
    assert.equal(result.reason, 'local-changes', result.message + ' ' + result.output)
    assert.match(result.message, /move/i)
    assert.deepEqual(expected(), beforeCollision)
    assert.equal(await readFile(join(root, '.env'), 'utf8'), 'local only\n')
  }
  await rm(join(root, '.env'))
  await change(root, 'blocks pull')
  assert.equal((await sync('pull')).reason, 'local-changes')
  await change(root, 'base')
  assert.equal((await success(sync('pull'))).summary.headOid, git(peer, 'rev-parse', 'HEAD'))
  await advance('remote edit')
  await change(root, 'local edit')
  git(root, 'commit', '-am', 'diverge')
  assert.equal((await sync('push')).reason, 'rejected')
  assert.equal((await sync('pull')).reason, 'diverged')
  assert.throws(() => git(root, 'merge', 'origin/main'), /Command failed/)
  const conflict = await status()
  assert.equal(conflict.summary.merging, true)
  assert.deepEqual(conflict.conflicted.map(item => item.path), ['file'])
  await client.git(7, 'close', [profile])
  client.close()

  // The fetch refspec only covers main. Publishing another branch sets remote/merge but leaves its upstream unresolved.
  const single = join(home, 'single')
  git(home, 'clone', '--single-branch', '--branch', 'main', remote, single)
  git(single, 'switch', '-c', 'narrow')
  const narrow = new LinuxClient(profile, { ...client.target, root: single }, {
    trust: new GitTrustStore(join(home, 'single-trust.json')),
    gitHost: { idle: () => true, confirm: async () => true },
  })
  t.after(() => narrow.close())
  const view = await narrow.git(7, 'open', [profile]) as GitProjectView
  const repo = view.repos.find(item => item.folder === single)
  assert.ok(repo)
  for (const message of ['first', 'second']) {
    if (message === 'second') {
      // This parent has no upstream and has never been published on its own.
      git(single, 'commit', '--allow-empty', '-m', 'part one')
      git(single, 'branch', 'part-one')
    }
    await change(single, message)
    git(single, 'commit', '-am', message)
    const seen = { branch: 'narrow', headOid: git(single, 'rev-parse', 'HEAD'), upstream: null }
    const publish = (to: string | null): Promise<GitOperationResult> =>
      narrow.git(7, 'sync', [profile, repo.id, 'push', to, seen]) as Promise<GitOperationResult>
    const offer = await publish(null)
    assert.equal(offer.reason, 'needs-upstream')
    assert.match(offer.message, /cannot determine the upstream/)
    const published = await success(publish('origin'))
    assert.equal(published.summary.upstream, null)
    const checkPublished = async (branch: string, generation: number, headOid = seen.headOid) => {
      const info = await narrow.git(7, 'head-commit', [profile, repo.id]) as { publishedTo: string[] }
      assert.deepEqual(info.publishedTo, ['origin/narrow'])
      const amend = await narrow.git(7, 'amend', [profile, repo.id, 'rewrite', generation, null, { branch, headOid }]) as GitOperationResult
      assert.equal(amend.reason, 'published', amend.message)
      assert.equal(git(single, 'rev-parse', 'HEAD'), headOid)
    }
    await checkPublished('narrow', published.generation)
    if (message === 'second') {
      const next = await success(narrow.git(7, 'branch', [profile, repo.id, 'create', 'next', seen]) as Promise<GitOperationResult>)
      await checkPublished('next', next.generation)
      const parent = git(remote, 'rev-parse', 'narrow^')
      const part = await success(narrow.git(7, 'branch', [profile, repo.id, 'switch', 'part-one', { branch: 'next', headOid: seen.headOid }]) as Promise<GitOperationResult>)
      assert.equal(part.summary.headOid, parent)
      await checkPublished('part-one', part.generation, parent)
    }
    assert.equal(git(remote, 'rev-parse', 'narrow'), seen.headOid)
  }
  await narrow.git(7, 'close', [profile])
})
