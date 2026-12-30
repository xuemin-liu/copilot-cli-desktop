import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { GitTurnsView } from './git-ipc.js'
import type { TurnFiles } from './checkpoint-store.js'
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { GitTrustStore } from './git-trust.js'
import { CheckoutFailure } from './checkout-failure.js'
import { callCheckout } from './wsl-checkout.js'
import type { GitNotesDiff, GitOperationResult, GitProjectView, GitRepoStatusView, GitWorktreeView, WorktreeStorageReport } from './git-types.js'
import { checkStagedNotes, stageNotesFixture } from './fixtures/git-notes.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'
import { WslWorkspaces } from './wsl-workspaces.js'
import { worktreeHolders } from './wsl-worktree-access.js'
import { WslWorktreeLifecycle } from './wsl-worktree-lifecycle.js'
import { WslWorktreeStore } from './wsl-worktree-store.js'
import { WslClient, WslCloneRefusal } from './wsl-client.js'
import { WslCheckpoints } from './wsl-checkpoints.js'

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
    worker?: ReturnType<typeof spawn>
    protected override async verifyDistribution() {}
    protected override async prepareWorker() {
      const bundle = await readFile(new URL('./wsl-worker.bundle.mjs', import.meta.url))
      const { args } = this.workerLaunch(bundle.length)
      return { bundle, spawnWorker: () => this.worker = spawn('/bin/sh', args.slice(6), { cwd: '/', env }) }
    }
  }
  const profile = '0123456789abcdef'
  return { home, root, git, LinuxClient, profile, env }
}

test('WSL Git notes verify staged edits beyond the whole-file preview in the Linux worker', {
  skip: process.platform !== 'linux', timeout: 90_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  stageNotesFixture(root, git)
  const client = new LinuxClient(profile, { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }, {
    notify: () => {}, trust: new GitTrustStore(join(home, 'trust.json')),
    gitHost: { idle: () => true, confirm: async () => false },
  })
  t.after(() => client.close())
  const opened = await client.git(7, 'open', [profile]) as GitProjectView
  const repo = opened.repos.find(item => item.folder === root)
  assert.ok(repo && repo.state === 'ready')
  await assert.rejects(client.git(7, 'notes-diff', [profile, repo.id, '../not-an-entry', true, false]), /Invalid file/)
  await checkStagedNotes(home, profile, repo.id, root, {
    readRepoStatus: (id, sender, repoId) => client.git(sender, 'status', [id, repoId]) as Promise<GitRepoStatusView>,
    readRepoDiff: async (id, sender, ...args) => {
      const result = await client.git(sender, 'notes-diff', [id, ...args]) as GitNotesDiff
      assert.ok(JSON.stringify(result).length < 4000, 'only the selected hunks and their redactions cross WSL')
      return result
    },
    openReads: (id, sender) => client.git(sender, 'open', [id]) as Promise<GitProjectView>,
    closeReads: (id, sender) => { void client.git(sender, 'close', [id]) },
  })
})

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
  // A storage report of the same checkout, started as the cleanup is confirmed, never holds the cleanup up.
  let reported: Promise<PromiseSettledResult<unknown>[]> | undefined
  confirm = async (sender, detail) => {
    assert.equal(sender, 7)
    assert.ok(detail.includes(failed.path) && detail.includes(failed.branch!) && detail.includes(failed.head!) && detail.includes(target.name))
    assert.match(detail, /branch will be kept/)
    assert.equal(held, false)
    assert.equal(wsl.reservations.busy(target.guid, failed.path), false)
    reported = Promise.allSettled([wsl.git(id, 7, 'worktree-storage', [id, repo.id, randomUUID(), failed.path, { branch: failed.branch, headOid: failed.head }])])
    return true
  }
  assert.equal((await manual(failed)).ok, true)
  const report = (await reported)![0]!
  // Stopped by the cleanup, as a rule. One that finished first is the read-only report.
  assert.ok(report.status === 'fulfilled' ? (report.value as WorktreeStorageReport).readOnlyReason
    : /Cancelled|unavailable for this worktree/.test(String(report.reason)), JSON.stringify(report))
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

test('Linux turn checkpoints reopen the original store after switching homes and back', {
  skip: process.platform !== 'linux', timeout: 45_000,
}, async t => {
  const { home, root, git, LinuxClient, profile, env } = await linuxGit(t)
  const other = await mkdtemp(join(home, 'second-home-'))
  await mkdir(join(other, '.local/bin'), { recursive: true })
  await symlink(process.execPath, join(other, '.local/bin/node'))
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  const target = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }
  const wsl = new WslWorkspaces({
    profile: () => ({ id: profile, wsl: target }) as WorkspaceProfile, userData: () => home, notify() {},
    gitHost: { idle: () => true, confirm: async () => false },
    createClient: (...args) => new LinuxClient(...args),
  })
  t.after(() => wsl.dispose())
  const turns = new WslCheckpoints({
    userData: () => home, enabled: () => true, workspaces: wsl, error: assert.fail, installed: async () => [target],
  })
  const storage = (path: string) => join(path, '.copilot-desktop-checkpoints')
  const connect = async (path: string) => {
    wsl.remove(profile)
    env.HOME = path
    const client = wsl.forProfile(profile)
    const view = await client.git(7, 'open', [profile]) as GitProjectView
    const repo = view.repos.find(r => r.folder === root)!
    assert.deepEqual(await turns.read(client, 7, 'turns', [profile, repo.id]), { available: true, turns: [] })
    const stores = await readdir(storage(path))
    assert.equal(stores.length, 1)
    return stores[0]!
  }
  const first = await connect(home)
  const marker = join(storage(home), first, 'marker')
  await writeFile(marker, 'original')
  assert.notEqual(await connect(other), first)
  assert.equal(await connect(home), first)
  assert.equal(await readFile(marker, 'utf8'), 'original')

  // The live worker still owns the first store, but a new worker can already reach the second.
  env.HOME = other
  await turns.clear()
  assert.deepEqual(await readdir(storage(home)), [])
  assert.deepEqual(await readdir(storage(other)), [])
})

test('the Linux worker reports the caches of an unused linked worktree read-only, in a trusted repository with reviewed settings too', {
  skip: process.platform !== 'linux', timeout: 90_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  await writeFile(join(root, '.gitignore'), 'node_modules/\n.cache/\n')
  await writeFile(join(root, 'package.json'), '{}\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  // A reviewed setting, as Husky leaves one. The host answers trust questions for the workspace folder only.
  git(root, 'config', 'core.hooksPath', '.husky/_')
  // Beside the workspace, where Desktop creates worktrees: outside the workspace folder.
  const linked = root + '.worktrees/feature'
  git(root, 'worktree', 'add', '-b', 'feature', linked)
  await mkdir(join(linked, 'node_modules/pkg'), { recursive: true })
  await writeFile(join(linked, 'node_modules/.package-lock.json'), '{}')
  await writeFile(join(linked, 'node_modules/pkg/index.js'), 'x'.repeat(4096))
  await mkdir(join(linked, '.cache'))
  await writeFile(join(linked, '.cache/CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# test\n')
  await writeFile(join(linked, '.cache/data'), 'y'.repeat(2048))
  let sessions: string[] = []
  const client = new LinuxClient(profile, { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }, {
    notify: () => {}, trust: new GitTrustStore(join(home, 'trust.json')), sessionWorktrees: () => sessions,
    gitHost: { idle: () => true, confirm: async () => false },
  })
  t.after(() => client.close())
  const opened = await client.git(7, 'open', [profile]) as GitProjectView
  const review = opened.repos.find(item => item.folder === root)!
  assert.equal(review.state, 'needs-review')
  const expected = { branch: 'feature', headOid: git(linked, 'rev-parse', 'HEAD') }
  const scan = (request: string = randomUUID()) =>
    client.git(7, 'worktree-storage', [profile, review.id, request, linked, expected]) as Promise<WorktreeStorageReport>
  await assert.rejects(scan(), /not available/)
  const trusted = await client.git(7, 'trust', [profile, review.id, review.configHash]) as GitProjectView
  assert.equal(trusted.repos.find(item => item.folder === root)?.state, 'ready')

  const report = await scan()
  assert.deepEqual(report.candidates.map(item => [item.path, item.kind]).sort(), [['.cache', 'tagged'], ['node_modules', 'dependencies']])
  assert.ok(report.candidates.every(item => item.bytes >= 2048 && !item.selectionId && !item.readOnlyReason))
  assert.equal(report.readOnlyReason, 'Moving caches is unavailable in WSL. This report is read-only.')
  assert.equal(report.incomplete, false)
  await assert.rejects(client.git(7, 'worktree-storage-recover', [profile, review.id, randomUUID(), [randomUUID()]]), /unavailable in WSL/)

  // A cancel sent straight behind its report stops that report and no other.
  const kept = randomUUID(), stopped = randomUUID()
  const running = scan(stopped)
  const cancelled = assert.rejects(running, /Cancelled/)
  await client.git(7, 'worktree-storage-cancel', [profile, review.id, stopped])
  await cancelled
  const other = scan(kept)
  await client.git(7, 'worktree-storage-cancel', [profile, review.id, stopped])
  assert.equal((await other).candidates.length, 2)

  // A session of this workspace in the checkout: refused, as on this computer.
  sessions = [linked]
  await assert.rejects(scan(), /A Desktop session or terminal uses this worktree/)
  sessions = []
  assert.equal((await scan()).candidates.length, 2)

  // Settings of its own that nobody reviewed are not covered by the repository's trust, and the host is not asked.
  git(root, 'config', 'extensions.worktreeConfig', 'true')
  git(linked, 'config', '--worktree', 'core.hooksPath', '.other')
  const again = (await client.git(7, 'rescan', [profile]) as GitProjectView).repos.find(item => item.folder === root)!
  if (again.state === 'needs-review') await client.git(7, 'trust', [profile, again.id, again.configHash])
  await assert.rejects(scan(), /Could not verify this worktree\. Its Git settings need review\./)
  assert.equal(client.closed, false)
  assert.equal(git(linked, 'status', '--porcelain'), '')
})

test('Linux turn checkpoints follow two simultaneous linked sessions without touching their repositories', {
  skip: process.platform !== 'linux', timeout: 60_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  const target = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }
  const trust = new GitTrustStore(join(home, 'trust.json'))
  const trees = [join(home, 'Tree'), join(home, 'tree')] as const
  git(home, 'init', '-b', 'main', root)
  await writeFile(join(root, 'edit'), 'committed\n')
  await writeFile(join(root, 'delete'), 'delete me\n')
  await writeFile(join(root, '.gitignore'), 'ignored\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'base')
  const client = new LinuxClient(profile, target, { trust, sessionWorktrees: () => trees })
  t.after(() => client.close())
  const base = join(home, '.copilot-desktop-checkpoints')
  const record = (type: string, data = {}, extra = {}) => JSON.stringify({ type, data, ...extra }) + '\n'
  const prompt = (content: string) => record('user.message', { content })
  const idle = record('assistant.turn_start', { turnId: 'a' }) + record('assistant.message', { content: 'done' })
    + record('assistant.turn_end', { turnId: 'a' })
  const session = async (folder: string, index: number) => {
    git(root, 'worktree', 'add', '-b', 'task-' + index, folder)
    const launch = randomUUID(), sessionId = randomUUID()
    const child = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh',
      launch, process.execPath, 'console.log("ready"); process.stdin.resume()'], { cwd: folder })
    t.after(() => { child.kill() })
    await once(child.stdout, 'data')
    const dir = join(home, '.copilot/session-state', sessionId)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'events.jsonl')
    const history = record('session.start', { sessionId, startTime: new Date().toISOString(), context: { cwd: folder } })
      + prompt('past') + idle
    await writeFile(path, history + record('session.resume', { context: { cwd: folder } }))
    const bind = () => writeFile(join(dir, 'inuse.' + child.pid + '.lock'), '')
    if (index === 1) await bind()
    await writeFile(join(folder, 'edit'), 'staged\n')
    git(folder, 'add', 'edit')
    await writeFile(join(folder, 'edit'), 'pre-existing\n')
    await writeFile(join(folder, 'ignored'), 'not captured')
    await symlink(join(root, 'edit'), join(folder, 'link'))
    const fingerprint = () => [git(folder, 'show-ref'), git(folder, 'rev-parse', 'HEAD'),
      git(folder, 'ls-files', '--stage'), git(folder, 'count-objects', '-v')]
    return { watch: { launch, sessionId, folder, boundary: Buffer.byteLength(history) }, dir, path, fingerprint, bind }
  }
  const sessions = [await session(trees[0], 1), await session(trees[1], 2)] as const
  const before = sessions.map(s => s.fingerprint())
  const owner = await client.call({ op: 'checkpoints', action: 'identity' })
  const scope = 'd'.repeat(64)
  const control = (action: 'open' | 'clear' | 'prune') => client.call({ op: 'checkpoints', action, owner, scope })
  await mkdir(base, { mode: 0o755 })
  await chmod(base, 0o755)
  await assert.rejects(control('open'), /private Linux/)
  await rm(base, { recursive: true })
  await symlink(root, base)
  await assert.rejects(control('open'), /private Linux/)
  await rm(base)
  await control('open')
  assert.equal((await stat(base)).mode & 0o777, 0o700)
  const view = await client.git(7, 'open', [profile]) as GitProjectView
  const repo = (folder: string) => view.repos.find(r => r.folder === folder)!.id
  const turns = async (folder: string) => (await client.git(7, 'turns', [profile, repo(folder)]) as GitTurnsView).turns
  const until = async (condition: () => Promise<boolean>) => {
    for (let i = 0; i < 160; i++) { if (await condition()) return; await delay(80) }
    assert.fail('Timed out waiting for Linux turn capture')
  }
  const directory = join(base, (await readdir(base))[0]!)
  const metadata = async () => Promise.all((await readdir(directory)).filter(name => /^[0-9a-f]{24}$/.test(name))
    .map(async name => JSON.parse(await readFile(join(directory, name, 'meta.json'), 'utf8').catch(() => '{}'))))
  await Promise.all(sessions.map(async ({ watch, path }) => {
    await client.call({ op: 'checkpoints', action: 'watch', scope, watch })
    await appendFile(path, record('user.message', { content: 'child' }, { agentId: 'sub' }) + prompt('edit ' + watch.folder + '\nsecond line'))
  }))
  // The CLI can write a prompt before it creates the lock. No further bytes arrive until the edit.
  await delay(400)
  await sessions[1].bind()
  await until(async () => (await metadata()).filter(m => sessions.some(s => m.sessions?.[s.watch.sessionId]?.turns[0].before?.commit)).length === 2)
  await Promise.all(sessions.map(async ({ watch, path, fingerprint }, index) => {
    const { folder, sessionId } = watch
    await writeFile(join(folder, 'edit'), 'updated ' + sessionId + '\n')
    await writeFile(join(folder, 'new'), 'created\n')
    await rm(join(folder, 'delete'))
    await appendFile(path, idle)
    await until(async () => (await turns(folder))[0]?.state === 'complete')
    const listed = await turns(folder)
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.sessionId, sessionId)
    assert.equal(listed[0]?.label, 'edit ' + folder)
    assert.equal(listed[0]?.notCaptured, 1)
    const args = [profile, repo(folder), sessionId, 1]
    const files = await client.git(7, 'turn-files', args) as TurnFiles
    assert.deepEqual(files.files.map(file => file.path), ['delete', 'edit', 'new'])
    const patch = await client.git(7, 'turn-diff', [...args, 'edit']) as { text: string }
    assert.match(patch.text, /-pre-existing/)
    assert.ok(patch.text.includes('+updated ' + sessionId))
    assert.deepEqual(fingerprint(), before[index])
  }))
  assert.deepEqual(await turns(root), [])
  const [first, second] = sessions
  await assert.rejects(client.git(7, 'turn-files', [profile, repo(first.watch.folder), second.watch.sessionId, 1]))
  await appendFile(first.path, prompt('too fast') + idle + prompt('interrupted') + record('abort'))
  await until(async () => (await turns(first.watch.folder)).filter(t => t.state === 'incomplete').length === 2)
  const incomplete = (await turns(first.watch.folder)).filter(t => t.state === 'incomplete')
  assert.equal(incomplete.length, 2)
  assert.ok(incomplete.every(t => t.note && !t.unchanged && !t.diffable))
  // Trust can change between snapshots. A descriptor from a different checkout must never authorize the end.
  await appendFile(first.path, prompt('changed Git settings'))
  await until(async () => (await metadata()).some(m => m.sessions?.[first.watch.sessionId]?.turns[3]?.before?.commit))
  git(root, 'config', 'core.hooksPath', 'new-hooks')
  await appendFile(first.path, idle)
  await until(async () => (await turns(first.watch.folder)).some(t => t.label === 'changed Git settings' && t.state !== 'open'))
  const held = (await turns(first.watch.folder)).find(t => t.label === 'changed Git settings')!
  assert.match(held.note ?? '', /review/, JSON.stringify(held))
  git(root, 'config', '--unset', 'core.hooksPath')
  await writeFile(join(first.dir, 'workspace.yaml'), 'cwd: ' + root + '\n')
  await appendFile(first.path, prompt('moved outside'))
  await until(async () => (await metadata()).some(m => m.sessions?.[first.watch.sessionId]?.turns[4]?.before?.reason?.includes('changed')))
  await appendFile(first.path, idle)
  await until(async () => (await turns(first.watch.folder)).some(t => t.label === 'moved outside' && t.state === 'incomplete'))
  await rm(join(first.dir, 'workspace.yaml'))
  await appendFile(second.path, prompt('closed'))
  await client.call({ op: 'checkpoints', action: 'end', launch: second.watch.launch })
  assert.equal((await turns(second.watch.folder))[0]?.state, 'incomplete')
  await rm(second.dir, { recursive: true })
  await control('prune')
  assert.deepEqual(await turns(second.watch.folder), [])
  await appendFile(first.path, prompt('disable mid-turn'))
  await until(async () => (await turns(first.watch.folder)).some(t => t.state === 'open'))
  await control('clear')
  await appendFile(first.path, idle)
  await delay(250)
  assert.deepEqual(await readdir(base), [])
  assert.equal((await client.git(7, 'turns', [profile, repo(root)]) as GitTurnsView).available, false)
  assert.deepEqual(first.fingerprint(), before[0])
})

test('Linux turn checkpoint ownership distinguishes an empty environment from an exited process', {
  skip: process.platform !== 'linux', timeout: 10_000,
}, async t => {
  const { checkpointEnvironment } = await import('./wsl-checkpoint-log.js')
  const child = spawn('/bin/sleep', ['10'], { env: {} })
  t.after(() => { child.kill() })
  const exit = once(child, 'exit')
  await once(child, 'spawn')
  const pid = child.pid!
  assert.equal(await checkpointEnvironment(pid), '', 'a live process still needs a valid launch marker')
  child.kill()
  await exit
  assert.equal(await checkpointEnvironment(pid), null)
})

// Keep a child in state Z until the test releases it. This is the exit window where Linux can deny
// access to /proc/<pid>/environ even to the child's owner. Use a private parent, never pause the test runner.
async function delayedReap(t: TestContext, home: string, command: string, args: string[]) {
  const release = join(home, 'reap-' + randomUUID())
  const parent = spawn(process.execPath, ['-e', `
    const fs = require('node:fs')
    const [release, command, ...args] = process.argv.slice(1)
    const child = require('node:child_process').spawn(command, args, { stdio: ['inherit', 'ignore', 'ignore'] })
    fs.writeSync(1, String(child.pid))
    const word = new Int32Array(new SharedArrayBuffer(4))
    const end = Date.now() + 20000
    while (!fs.existsSync(release) && fs.existsSync(process.cwd()) && Date.now() < end) Atomics.wait(word, 0, 0, 40)
  `, release, command, ...args], { cwd: home })
  const done = once(parent, 'exit')
  const reap = async () => {
    parent.stdin.end()
    if (parent.exitCode === null && existsSync(home)) await writeFile(release, '')
    await done
  }
  t.after(reap)
  const pid = Number(String((await once(parent.stdout, 'data'))[0]))
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  return { pid, reap, async exit() {
    parent.stdin.end()
    for (let i = 0; i < 100; i++) {
      const info = await readFile('/proc/' + pid + '/stat', 'utf8')
      if (info.slice(info.lastIndexOf(')') + 2).startsWith('Z ')) return
      await delay(30)
    }
    assert.fail('Expected a child waiting to be reaped')
  } }
}

test('Linux turn checkpoints drain a verified owner at exit and clear a failed launch on restart', {
  skip: process.platform !== 'linux', timeout: 45_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  await writeFile(join(root, 'file'), 'pre-existing\n')
  const target = { root, name: 'Linux', guid: '11111111-2222-3333-4444-555555555555' }
  const client = new LinuxClient(profile, target)
  t.after(() => client.close())
  const owner = await client.call({ op: 'checkpoints', action: 'identity' })
  const scope = 'c'.repeat(64)
  const open = { op: 'checkpoints', action: 'open', scope, owner } as const
  const prior = new LinuxClient(profile, target)
  try { await prior.call(open) } finally { prior.close() }
  const gitProcess = await delayedReap(t, home, '/usr/bin/git', ['--version'])
  await gitProcess.exit()
  // A new worker must be able to delete an inactive store, then reopen it, despite an unrelated defunct Git.
  try {
    await client.call({ ...open, action: 'clear' })
    await client.call(open)
  } finally { await gitProcess.reap() }
  const view = await client.git(7, 'open', [profile]) as GitProjectView
  const repo = view.repos.find(r => r.folder === root)!
  const list = () => client.git(7, 'turns', [profile, repo.id]) as Promise<GitTurnsView>
  const record = (type: string, data = {}) => JSON.stringify({ type, data }) + '\n'
  const until = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) { if (await check()) return; await delay(80) }
    assert.fail('Timed out waiting for turn state')
  }
  const launchSession = async (label?: string) => {
    const launch = randomUUID(), sessionId = randomUUID()
    const child = await delayedReap(t, home, '/bin/sh', ['-c',
      'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', launch, process.execPath, 'process.stdin.resume()'])
    const dir = join(home, '.copilot/session-state', sessionId)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'events.jsonl'), lock = join(dir, 'inuse.' + child.pid + '.lock')
    await writeFile(path, record('session.start', { sessionId, startTime: new Date().toISOString(), context: { cwd: root } }))
    if (label) await writeFile(lock, '')
    await client.call({ op: 'checkpoints', action: 'watch', scope, watch: { launch, sessionId, folder: root, boundary: 0 } })
    if (label) {
      await appendFile(path, record('user.message', { content: label }))
      const base = join(home, '.copilot-desktop-checkpoints')
      const directory = join(base, (await readdir(base))[0]!)
      await until(async () => {
        const name = (await readdir(directory)).find(n => /^[0-9a-f]{24}$/.test(n))
        const metadata = name && await readFile(join(directory, name, 'meta.json'), 'utf8').catch(() => null)
        return !!metadata && !!JSON.parse(metadata).sessions[sessionId]?.turns[0].before?.commit
      })
    }
    const exit = async (tail = '') => {
      await appendFile(path, tail + record('session.shutdown'))
      await rm(lock, { force: true })
      await child.exit()
      // Linux can observe the shutdown and missing lock before Windows reports the PTY exit.
      await delay(350)
      try { await client.call({ op: 'checkpoints', action: 'end', launch }) }
      finally { await child.reap() }
    }
    return { path, exit, sessionId }
  }
  const fresh = await launchSession()
  await fresh.exit()
  assert.deepEqual(await list(), { available: true, turns: [] })
  const failed = await launchSession('lost conversation')
  await appendFile(failed.path, record('session.resume', { sessionId: randomUUID() }))
  await until(async () => !!(await list()).warning)
  await failed.exit()
  assert.equal((await list()).warning, undefined)
  const last = await launchSession('finishes before exit')
  await writeFile(join(root, 'file'), 'final edit\n')
  await last.exit(record('assistant.turn_start', { turnId: 'a' }) + record('assistant.message', { content: 'done' })
    + record('assistant.turn_end', { turnId: 'a' }))
  const result = await list()
  assert.equal(result.warning, undefined)
  assert.equal(result.turns.length, 2)
  assert.equal(result.turns[0]?.state, 'complete', JSON.stringify(result))
  assert.equal(result.turns[1]?.state, 'incomplete')
  const patch = await client.git(7, 'turn-diff', [profile, repo.id, last.sessionId, 1, 'file']) as { text: string }
  assert.match(patch.text, /-pre-existing/)
  assert.match(patch.text, /\+final edit/)
  await client.call({ op: 'checkpoints', action: 'clear', scope, owner })
})

test('Linux turn checkpoint ownership survives worker replacement and an interrupted update-index', {
  skip: process.platform !== 'linux', timeout: 45_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  await writeFile(join(root, 'file'), 'base')
  git(root, 'add', 'file')
  git(root, 'commit', '-m', 'base')
  const workspace = join(home, 'workspace'), folder = join(home, 'sibling')
  git(root, 'worktree', 'add', '-b', 'workspace', workspace)
  git(root, 'worktree', 'add', '-b', 'sibling', folder)
  const target = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root: workspace }
  // The first shadow update-index leaves the lock it would leave after a hard stop.
  await writeFile(join(home, '.local/bin/git'), `#!/bin/sh
case " $* " in
  *" update-index "*)
    if [ -n "$GIT_DIR" ] && [ ! -e "$HOME/blocked" ]; then
      touch "$GIT_DIR/index.lock"
      touch "$HOME/blocked"
      exec /bin/sh -c 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done' sh "$PPID"
    fi;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o700 })
  const sessionId = randomUUID(), launch = randomUUID()
  const child = spawn('/bin/sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', launch,
    process.execPath, 'console.log("ready"); process.stdin.resume()'], { cwd: folder })
  t.after(() => { child.kill() })
  await once(child.stdout, 'data')
  const dir = join(home, '.copilot/session-state', sessionId)
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'events.jsonl')
  const line = (type: string, data: unknown) => JSON.stringify({ type, data }) + '\n'
  await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString(), context: { cwd: folder } })
    + line('user.message', { content: 'interrupted' }))
  await writeFile(join(dir, 'inuse.' + child.pid + '.lock'), '')
  const connect = async () => {
    const client = new LinuxClient(profile, target, { sessionWorktrees: () => [folder] })
    t.after(() => client.close())
    await client.syncSessionWorktrees()
    return client
  }
  const first = await connect()
  const owner = await first.call({ op: 'checkpoints', action: 'identity' })
  const scope = 'e'.repeat(64)
  const open = { op: 'checkpoints', action: 'open', scope, owner } as const
  await first.call(open)
  const watch = { launch, sessionId, folder, boundary: 0 }
  await first.call({ op: 'checkpoints', action: 'watch', scope, watch })
  const blocked = join(home, 'blocked')
  for (let i = 0; i < 120 && !existsSync(blocked); i++) await delay(80)
  assert.ok(existsSync(blocked))
  const next = await connect()
  let opened = false
  const opening = next.call(open).then(() => { opened = true })
  await delay(350)
  assert.equal(opened, false, 'a second owner must wait while a capture is in progress')
  first.worker!.kill('SIGKILL')
  await opening
  const view = await next.git(7, 'open', [profile]) as GitProjectView
  const repo = view.repos.find(r => r.folder === folder)!
  const list = async () => (await next.git(7, 'turns', [profile, repo.id]) as GitTurnsView).turns
  const prior = await list()
  assert.equal(prior[0]?.state, 'incomplete')
  assert.match(prior[0]?.note ?? '', /disconnected/)
  await next.call({ op: 'checkpoints', action: 'watch', scope, watch: { ...watch, boundary: null } })
  await appendFile(path, line('user.message', { content: 'after restart' }))
  const base = join(home, '.copilot-desktop-checkpoints')
  const directory = join(base, (await readdir(base))[0]!)
  const store = join(directory, (await readdir(directory)).find(n => /^[0-9a-f]{24}$/.test(n))!)
  for (let i = 0; i < 120; i++) {
    const meta = JSON.parse(await readFile(join(store, 'meta.json'), 'utf8'))
    if (meta.sessions[sessionId].turns[1]?.before) break
    await delay(80)
  }
  await appendFile(path, line('assistant.turn_start', { turnId: 'a' }) + line('assistant.message', { content: 'done' })
    + line('assistant.turn_end', { turnId: 'a' }))
  await next.call({ op: 'checkpoints', action: 'end', launch })
  const current = await list()
  assert.equal(current.length, 2)
  assert.equal(current[0]?.state, 'complete', JSON.stringify(current))
  assert.equal(current[0]?.unchanged, true)
  await next.call({ ...open, action: 'clear' })
})

test('the Linux issue inspector reports partial and registered work without changing either checkout', {
  skip: process.platform !== 'linux', timeout: 45_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  git(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const target = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }
  const wsl = new WslWorkspaces({
    profile: () => ({ id: profile, wsl: target }) as WorkspaceProfile, userData: () => home, notify() {},
    gitHost: { idle: () => true, confirm: async () => false },
    createClient: (...args) => new LinuxClient(...args),
  })
  t.after(() => wsl.dispose())
  const client = wsl.forProfile(profile)
  const inspect = (number: number) => client.call({ op: 'issue-checkout', repository: 'owner/repo', number })
  const absent = { worktree: false, folder: false, branch: false }
  assert.deepEqual(await inspect(829), absent)

  const area = root + '.worktrees'
  const orphan = join(area, 'desktop-fix-issue-829-111abc')
  await mkdir(orphan, { recursive: true })
  await writeFile(join(orphan, 'pending'), 'untouched')
  assert.deepEqual(await inspect(829), { ...absent, folder: true })

  const name = 'desktop-fix-issue-829-222abc'
  git(root, 'worktree', 'add', '-b', name, join(area, name), 'HEAD')
  const before = git(root, 'worktree', 'list', '--porcelain')
  assert.deepEqual(await inspect(829), { worktree: true, folder: true, branch: true })
  assert.deepEqual(await inspect(82), absent)
  await assert.rejects(client.call({ op: 'issue-checkout', repository: 'owner/other', number: 829 }))
  assert.equal(git(root, 'worktree', 'list', '--porcelain'), before)
  assert.equal(await readFile(join(orphan, 'pending'), 'utf8'), 'untouched')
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

test('a Linux rule cancels or times out one Git command while another checkout verification succeeds', {
  skip: process.platform !== 'linux', timeout: 45_000,
}, async t => {
  const { home, root, git, LinuxClient, profile } = await linuxGit(t)
  git(home, 'init', '-b', 'main', root)
  git(root, 'commit', '--allow-empty', '-m', 'base')
  git(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const head = git(root, 'rev-parse', 'HEAD')
  // Only the worker sees the delay. A missed cancel would leave the request pending until sleep exits.
  await writeFile(join(home, '.local/bin/git'), `#!/bin/sh
case " $* " in
  *" worktree list "*) if test -f "$HOME/invalid"; then
    echo "worktree private-path?token=test-secret"
    exit 0
  elif test -f "$HOME/hold"; then
    echo "private-path?token=test-secret" >&2
    touch "$HOME/entered"
    exec sleep 15
  fi ;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o755 })
  const client = new LinuxClient(profile, { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root }, {
    trust: new GitTrustStore(join(home, 'trust.json')),
  })
  t.after(() => client.close())
  const controller = new AbortController()
  const context = { gitReadTimeoutSeconds: 300, gitFetchTimeoutSeconds: 180 }
  const request = { op: 'worktree-prepare', name: 'desktop-test-aabbcc', start: head } as const
  const failure = (reason: 'timeout' | 'cancelled' | 'invalid', limit: number) => (error: unknown) => {
    assert.ok(error instanceof CheckoutFailure)
    assert.equal(error.diagnostic.operation, 'list')
    assert.equal(error.diagnostic.reason, reason)
    assert.equal(error.diagnostic.timeoutMs, limit)
    assert.doesNotMatch(error.message + JSON.stringify(error), /private-path|test-secret|desktop-wsl-git-/)
    return true
  }
  await writeFile(join(home, 'hold'), '')
  const pending = callCheckout(client, { ...context, signal: controller.signal }, request)
  let settled = false
  const done = () => { settled = true }
  void pending.then(done, done)
  const entered = join(home, 'entered'), deadline = Date.now() + 10_000
  try {
    while (!settled && !existsSync(entered) && Date.now() < deadline) await delay(10)
    assert.ok(existsSync(entered), 'Git reached the blocked listing')
    assert.equal(await callCheckout(client, context, { op: 'workflow-checkout', repository: 'owner/repo', head, branch: 'main' }), true)
    assert.equal(settled, false, 'the verification finished while the listing was still blocked')
  } finally {
    controller.abort()
    await assert.rejects(pending, failure('cancelled', 300_000))
  }
  await assert.rejects(callCheckout(client, { ...context, gitReadTimeoutSeconds: 1 }, request), failure('timeout', 1_000))
  await rm(join(home, 'hold'))
  await writeFile(join(home, 'invalid'), '')
  await assert.rejects(callCheckout(client, context, request), failure('invalid', 300_000))
  await rm(join(home, 'invalid'))
  assert.equal((await callCheckout(client, context, request)).start, head)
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

/** The processes that still work in a folder, such as a Git that should have stopped. */
async function runningIn(folder: string): Promise<string[]> {
  const found: string[] = []
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const cwd = await readlink('/proc/' + pid + '/cwd').catch(() => null)
    if (cwd === folder || cwd === folder + ' (deleted)' || cwd?.startsWith(folder + '/')) found.push(pid)
  }
  return found
}

test('the Linux worker clones with the shared hardened clone, answers what a stop left behind and ends Git when its connection closes', {
  skip: process.platform !== 'linux', timeout: 120_000,
}, async t => {
  const { home, LinuxClient } = await linuxGit(t)
  const parent = join(home, 'src')
  await mkdir(parent)
  const location = { name: 'Linux', guid: '11111111-2222-3333-4444-555555555555', root: parent }
  // A server that accepts and never answers keeps Git in its download for as long as a step needs.
  const sockets = new Set<Socket>()
  const silent = createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
  await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
  t.after(() => { for (const socket of sockets) socket.destroy(); silent.close() })
  const hanging = 'https://127.0.0.1:' + (silent.address() as AddressInfo).port + '/owner/repo.git'
  const closed = createServer()
  await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
  const unreachable = 'https://127.0.0.1:' + (closed.address() as AddressInfo).port + '/owner/repo.git'
  await new Promise(resolve => closed.close(resolve))

  const start = (address: string, folder: string, confirmed = address) => {
    const phases: string[] = []
    const client = new LinuxClient('clone', location, { cloneProgress: phase => { phases.push(phase) } })
    t.after(() => client.close())
    const target = join(parent, folder)
    const result = client.call({ op: 'clone', input: address, folder, address: confirmed, target })
    return { client, phases, target, result }
  }
  const downloading = async (run: ReturnType<typeof start>) => {
    for (let waited = 0; !(await runningIn(run.target)).length; waited += 50) {
      assert.ok(waited < 20_000, 'Git never started in ' + run.target)
      await delay(50)
    }
    assert.ok(run.phases.includes('cloning'))
  }

  // Nothing answers at that port: the fixed text, and the reserved folder is gone again.
  const refused = start(unreachable, 'unreachable')
  assert.deepEqual(await refused.result, { status: 'failed', message: 'Git could not reach the host. Check the address and network connection.' })
  assert.equal(existsSync(refused.target), false)
  assert.deepEqual(refused.phases, ['checking', 'cloning'])
  // One clone for each connection, and nothing else on it.
  await assert.rejects(refused.client.call({ op: 'clone', input: unreachable, folder: 'again', address: unreachable, target: join(parent, 'again') }),
    (error: Error) => error instanceof WslCloneRefusal && /Invalid WSL clone request/.test(error.message))
  assert.equal(existsSync(join(parent, 'again')), false)

  // What the person confirmed on the host is what Linux clones, or nothing.
  const other = start(unreachable, 'changed', 'https://127.0.0.1/owner/other.git')
  assert.deepEqual(await other.result, { status: 'failed', message: 'The destination changed. Choose the Linux folder again.' })
  assert.deepEqual(other.phases, [])
  assert.equal(existsSync(other.target), false)

  // Linux Git settings that send the address elsewhere are refused before any network call.
  const settings = await readFile(join(home, '.gitconfig'), 'utf8')
  await writeFile(join(home, '.gitconfig'), settings + '[url "' + hanging.replace('owner/repo.git', '') + '"]\n insteadOf = https://github.com/\n')
  const rewritten = start('https://github.com/owner/repo.git', 'rewritten')
  const rewrite = await rewritten.result
  assert.ok(rewrite.status === 'failed' && /Git settings change this repository address/.test(rewrite.message), JSON.stringify(rewrite))
  assert.equal(existsSync(rewritten.target), false)
  assert.equal(sockets.size, 0, 'nothing was contacted')
  await writeFile(join(home, '.gitconfig'), settings)

  // A cancel stops Git, and the clone itself answers whether a folder with partial files is left.
  const cancelled = start(hanging, 'cancelled')
  await downloading(cancelled)
  assert.equal(await cancelled.client.call({ op: 'clone-cancel' }), null)
  const stopped = await cancelled.result
  if (existsSync(cancelled.target)) {
    assert.ok(stopped.status === 'failed' && /^Clone cancelled\. Check for partial files at /.test(stopped.message) && stopped.message.includes(cancelled.target), JSON.stringify(stopped))
  } else assert.deepEqual(stopped, { status: 'cancelled' })
  assert.deepEqual(await runningIn(cancelled.target), [])

  // Desktop quits or the connection drops: nobody hears the answer, but Git stops and the helper exits by itself.
  const dropped = start(hanging, 'dropped')
  await downloading(dropped)
  const worker = dropped.client.worker!
  const exited = once(worker, 'exit')
  dropped.client.close()
  await assert.rejects(dropped.result, (error: Error) => !(error instanceof WslCloneRefusal))
  await Promise.race([exited, delay(15_000).then(() => assert.fail('the helper did not exit'))])
  assert.deepEqual(await runningIn(dropped.target), [])
  // Only an empty folder is ever removed. What Git wrote before it was stopped stays where it is.
  if (existsSync(dropped.target)) assert.deepEqual(await readdir(dropped.target), ['.git'])
})
