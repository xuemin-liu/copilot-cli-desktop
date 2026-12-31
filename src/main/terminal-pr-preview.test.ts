import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitFixture } from './fixtures/git-fixture.js'
import { GitRunner } from './git-runner.js'
import { LinuxTerminalPulls } from './wsl-terminal-pr-preview.js'
import { parseTerminalPullUrl, terminalPullInput, type TerminalPullPage } from './terminal-pr-preview-types.js'
import { authorizeTerminalPullPreview, checkedPullList, checkedPullPreview, decodePullPreview, readTerminalPullPreview, readTerminalPulls,
  terminalPullRepository, terminalPullWorkspace } from './terminal-pr-preview.js'

const url = 'https://github.com/example/repo/pull/609'
const target = parseTerminalPullUrl(url)!
const head = 'a'.repeat(40)
const payload = (state = 'SUCCESS', oid = head) => ({ data: { repository: { nameWithOwner: 'Example/Repo', pullRequest: {
  number: 609, title: 'Preview PR', state: 'OPEN', isDraft: false, headRefOid: head, statusCheckRollup: { state, commit: { oid } },
  viewerDidAuthor: true, isCrossRepository: false,
} } } })

test('only raw canonical GitHub PR URLs are accepted', () => {
  assert.deepEqual(target, { url, owner: 'example', repository: 'repo', number: 609 })
  for (const invalid of [url + '/', url + '?', url + '#', url + '\n', url + '/files', url.replace('/609', '/0609'),
    url.replace('/609', '/2147483648'), url.replace('https:', 'http:'), url.replace('github.com', 'github.com:443'),
    url.replace('github.com', 'github.com.evil'), url.replace('github.com', 'user@github.com'), url.replace('/repo/', '/%72epo/'),
    url.replace('/repo/', '/../'), url.replace('/repo/', '/./'), url.replace('/repo/', '/other/../repo/')]) assert.equal(parseTerminalPullUrl(invalid), null, invalid)
})

test('check summary is bound to the current head and never passes partial, malformed or mismatched results', () => {
  assert.deepEqual(decodePullPreview(payload(), target), { kind: 'ready', title: 'Preview PR', state: 'open', head, checks: 'passed', review: 'own' })
  for (const [state, expected] of [['FAILURE', 'failed'], ['ERROR', 'failed'], ['PENDING', 'pending'], ['EXPECTED', 'pending'], ['NEW_STATE', 'unknown']]) {
    assert.equal((decodePullPreview(payload(state), target) as { checks: string }).checks, expected)
  }
  assert.equal((decodePullPreview(payload('SUCCESS', 'b'.repeat(40)), target) as { checks: string }).checks, 'unknown')
  assert.equal((decodePullPreview({ ...payload(), errors: [{ message: 'Forbidden' }] }, target) as { checks: string }).checks, 'unknown')
  const renamed = payload()
  renamed.data.repository.nameWithOwner = 'other/repo'
  assert.deepEqual(decodePullPreview(renamed, target), { kind: 'unavailable' })
  const wrong = payload()
  wrong.data.repository.pullRequest.number = 1
  assert.deepEqual(decodePullPreview(wrong, target), { kind: 'unavailable' })
})

test('review hints require explicit viewer ownership and a same-repository PR without losing partial previews', () => {
  const hint = (fields: object) => {
    const source = payload()
    Object.assign(source.data.repository.pullRequest, fields)
    const result = decodePullPreview(source, target)
    assert.equal(result.kind, 'ready')
    return result.review
  }
  assert.equal(hint({ isDraft: true }), 'own')
  assert.equal(hint({ viewerDidAuthor: false }), 'other-author')
  assert.equal(hint({ isCrossRepository: true }), 'fork')
  assert.equal(hint({ viewerDidAuthor: 'true' }), 'unknown')
  assert.equal(hint({ isCrossRepository: undefined }), 'unknown')
})

test('fixed GraphQL request declines redirects, excludes PR bodies and checks current authorization before dispatch', async () => {
  const controller = new AbortController()
  let calls = 0
  let sent: { endpoint: unknown; init: RequestInit | undefined } | undefined
  // Only recorded here: the preview turns anything the request throws into 'unavailable', a failed assertion too.
  const request: typeof fetch = async (endpoint, init) => {
    calls++
    sent = { endpoint, init }
    return new Response(null, { status: 302, headers: { Location: 'https://example.org/' } })
  }
  const token = async () => 'fake_token'
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => true, token, request), { kind: 'unavailable' })
  assert.equal(calls, 1)
  assert.equal(sent?.endpoint, 'https://api.github.com/graphql')
  assert.equal(sent.init?.method, 'POST')
  assert.equal(sent.init.redirect, 'manual')
  const body = JSON.parse(String(sent.init.body))
  assert.match(body.query, /followRenames: false/)
  assert.match(body.query, /\bviewerDidAuthor\b/)
  assert.match(body.query, /\bisCrossRepository\b/)
  assert.doesNotMatch(body.query, /\b(?:mutation|body|bodyHTML)\b/)
  assert.deepEqual(body.variables, { owner: 'example', repo: 'repo', number: 609 })
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => true, async () => null, request), { kind: 'signed-out' })
  assert.equal(calls, 1)
  let current = true
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => current, async () => { current = false; return 'fake_token' }, request), { kind: 'cancelled' })
  assert.equal(calls, 1)
})

test('cross-repository and unknown workspace require consent bound to current workspace and session', async () => {
  let prompts = 0
  let current = true
  let repo: string | null = 'example/repo'
  const workspace = async () => repo
  const confirm = async () => { prompts++; return true }
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), true)
  assert.equal(prompts, 0)
  repo = 'other/repo'
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), true)
  assert.equal(prompts, 1)
  repo = null
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => false), false)
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => { current = false; return true }), false)
  current = true
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => { repo = 'third/repo'; return true }), false)
  current = false
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), false)
  assert.equal(prompts, 1)
})

const untrusted = { isTrusted: async () => false, areIncludesApproved: async () => false }

function cleanConfigFixture(read: GitRunner['run']) {
  const runner = new GitRunner({ gitPath: join(tmpdir(), 'fixture-git'), gitVersion: { major: 2, minor: 50 }, hooksDirectory: tmpdir() })
  runner.run = async options => options.args[0] === 'config'
    ? { exitCode: 1, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false, cancelled: false, timedOut: false, durationMs: 1 }
    : read(options)
  return async () => ({ runner, trust: untrusted })
}

test('repository discovery refuses linked or unsafe Git entries before invoking Git', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-pr-preview-'))
  try {
    const workspace = join(root, 'workspace')
    const other = join(root, 'other')
    await mkdir(workspace)
    await mkdir(other)
    let reads = 0
    const runner = cleanConfigFixture(async () => {
      reads++
      return { exitCode: 0, stdout: Buffer.from('https://github.com/example/repo.git'), stderr: '', stdoutTruncated: false, cancelled: false, timedOut: false, durationMs: 1 }
    })
    const signal = new AbortController().signal
    await symlink(other, join(workspace, '.git'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), null)
    assert.equal(reads, 0)
    await rm(join(workspace, '.git'), { recursive: true, force: true })
    await mkdir(join(workspace, '.git', 'objects', 'info'), { recursive: true })
    if (process.platform === 'win32') {
      await writeFile(join(workspace, '.git', 'objects', 'info', 'alternates'), '\\\\server\\share\\objects\n')
      assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), null)
      assert.equal(reads, 0)
      await rm(join(workspace, '.git', 'objects', 'info', 'alternates'))
    }
    assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), 'example/repo')
    assert.equal(reads, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const workspace = { repository: 'example/repo', branch: 'feature/Pick' }
const summary = (number: number, head = workspace.branch, owner: string | null = 'example/repo') => ({
  number, title: 'Change ' + number, baseRefName: number === 1 ? 'release' : 'main', headRefName: head,
  baseRepository: { nameWithOwner: 'Example/Repo' }, headRepository: owner ? { nameWithOwner: owner } : null,
  isCrossRepository: owner !== workspace.repository,
})
const connection = (nodes: unknown[], cursor: string | null = null) => ({
  nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor },
})
const listing = (open: unknown, matches?: unknown) => ({ data: { repository: { nameWithOwner: 'Example/Repo', open, matches } } })
const token = async () => 'fake_token'
const signal = new AbortController().signal
const readList = (data: unknown, page: TerminalPullPage | null = null, branch: string | null = workspace.branch) =>
  readTerminalPulls({ ...workspace, branch }, page, '.', signal, () => true, token, async () => Response.json(data))

test('picker accepts only bounded PR numbers in the displayed repository and canonical URLs in any workspace', () => {
  for (const input of ['609', ' #609 ', url, ' ' + url + ' ']) assert.deepEqual(terminalPullInput(input, workspace.repository), target)
  for (const input of ['609', '#609']) assert.equal(terminalPullInput(input, null), null)
  assert.deepEqual(terminalPullInput(url, null), target)
  assert.deepEqual(terminalPullInput(url, 'other/repo'), target)
  assert.equal(terminalPullInput('#2147483647', workspace.repository)?.number, 2147483647)
  for (const input of ['0', '#0', '#', '1.2', '#2147483648', '0609', '#0609', '6e2', '6 09', '-2', 'PR 609', '+3', url + '/files']) {
    assert.equal(terminalPullInput(input, workspace.repository), null, input)
  }
  for (const invalid of ['bad.name/repo', 'under_score/repo', 'a'.repeat(40) + '/repo', 'owner/..']) {
    assert.equal(terminalPullInput('609', invalid), null)
  }
})

test('origin and full symbolic HEAD use the verified launch directory and do not conflate detached or failed reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pr-picker-'))
  try {
    await mkdir(join(root, '.git'))
    let origin = 'git@github.com:Example/Repo.git\n'
    let ref = 'refs/heads/feature/Pick\r\n'
    let status = 0
    let truncated = false
    const commands: string[][] = []
    const runtime = cleanConfigFixture(async options => {
      commands.push([...options.args])
      assert.equal(options.kind, 'read')
      assert.equal(options.signal, signal)
      assert.ok(options.environment?.extra?.GIT_CEILING_DIRECTORIES)
      const remote = options.args[0] === 'remote'
      return { exitCode: remote ? 0 : status, stdout: Buffer.from(remote ? origin : ref),
        stderr: '', stdoutTruncated: !remote && truncated, cancelled: false, timedOut: false, durationMs: 1 }
    })
    const read = () => terminalPullWorkspace(root, undefined, signal, runtime)
    assert.deepEqual(await read(), workspace)
    assert.deepEqual(commands, [['remote', 'get-url', '--all', 'origin'], ['symbolic-ref', '--quiet', 'HEAD']])
    const detached = { ...workspace, branch: null }
    truncated = true
    assert.deepEqual(await read(), detached)
    truncated = false
    status = 1
    assert.deepEqual(await read(), detached)
    status = 0
    for (ref of ['refs/tags/v1', 'HEAD', 'refs/heads/first\nrefs/heads/other', 'refs/heads/']) assert.deepEqual(await read(), detached)
    for (origin of ['https://github.com/bad.name/repo.git', 'https://github.com/a/b\nhttps://github.com/a/other',
      'git@example.org:example/repo', 'https://github.com/a/../example/repo', 'https://github.com:8080/example/repo',
      'https://user@github.com/example/repo', 'https://github.com/example/%2e%2e/example/repo']) assert.equal(await read(), null)
    assert.equal(await terminalPullWorkspace(root, join(root, 'missing'), signal, async () => assert.fail('no fallback')), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one fixed read lists open PRs and separately checks branch matches beyond page one', async () => {
  let body: { query: string; variables: object } | undefined
  const result = await readTerminalPulls(workspace, null, '.', signal, () => true, token, async (endpoint, options) => {
    assert.equal(endpoint, 'https://api.github.com/graphql')
    assert.equal(options?.redirect, 'manual')
    body = JSON.parse(String(options?.body))
    return Response.json(listing(connection([summary(4, 'other'), summary(3, workspace.branch, 'fork/repo'), summary(2)], 'open1'),
      connection([summary(2), summary(1), summary(6, 'feature/pick'), summary(7, workspace.branch, null),
        { ...summary(8, workspace.branch, 'fork/repo'), isCrossRepository: false }, { ...summary(9), isCrossRepository: true }], 'branch1')))
  })
  assert.ok(body)
  assert.match(body.query, /followRenames: false/)
  assert.match(body.query, /headRefName: \$branch/)
  assert.doesNotMatch(body.query, /\b(?:mutation|body|bodyHTML|statusCheckRollup)\b/)
  assert.deepEqual(body.variables, { owner: 'example', repo: 'repo', branch: workspace.branch, readBranch: true, readOpen: true,
    branchAfter: null, openAfter: null })
  assert.equal(result.kind, 'ready')
  assert.deepEqual(result.pulls.map(pull => [pull.number, pull.matchesBranch, pull.base]),
    [[4, false, 'main'], [3, false, 'main'], [2, true, 'main'], [1, true, 'release']])
  assert.deepEqual(result.next, { ...workspace, openAfter: 'open1', branchAfter: 'branch1' })
})

test('linked session worktrees require the project registration and an unresolved new worktree cannot match the project branch', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  t.after(() => fixture.cleanup())
  const root = fixture.repo('project')
  const linked = join(fixture.root, 'linked')
  const other = fixture.repo('other')
  fixture.plain(root, 'remote', 'add', 'origin', 'git@github.com:Example/Repo.git')
  fixture.plain(root, 'worktree', 'add', '-q', '-b', workspace.branch, linked)
  const runner = async () => ({ runner: fixture.runner, trust: untrusted })
  assert.deepEqual(await terminalPullWorkspace(root, linked, signal, runner), workspace)
  assert.deepEqual(await terminalPullWorkspace(root, undefined, signal, runner, { autoWorktree: linked }), workspace)
  assert.equal(await terminalPullWorkspace(root, other, signal, runner), null)
  for (const autoWorktree of [null, other, root]) {
    assert.deepEqual(await terminalPullWorkspace(root, undefined, signal, runner, { autoWorktree }), { ...workspace, branch: null })
  }
  fixture.plain(linked, 'checkout', '-q', '--detach')
  assert.deepEqual(await terminalPullWorkspace(root, linked, signal, runner), { ...workspace, branch: null })
})

test('native list and preview check config before running Git in the project or its linked worktree', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  t.after(() => fixture.cleanup())
  const root = fixture.repo('project')
  const linked = join(fixture.root, 'linked')
  fixture.plain(root, 'worktree', 'add', '-q', '-b', 'topic', linked)
  await writeFile(join(root, '.git', 'extra.conf'), '[remote "origin"]\n\turl = https://github.com/example/repo.git\n')
  fixture.plain(root, 'config', 'include.path', 'extra.conf')
  const run = fixture.runner.run.bind(fixture.runner)
  const commands: string[][] = []
  fixture.runner.run = async options => {
    commands.push([...options.args])
    return run(options)
  }
  let approved = false
  const trust = { isTrusted: async () => approved, areIncludesApproved: async () => approved }
  const runtime = async () => ({ runner: fixture.runner, trust })
  for (const tree of [undefined, linked]) {
    assert.equal(await terminalPullWorkspace(root, tree, signal, runtime), null)
    assert.equal(await terminalPullRepository(root, tree, signal, runtime), null)
  }
  assert.ok(commands.length > 0 && commands.every(args => args[0] === 'config' && args.includes('--file') && args.includes('--no-includes')))
  approved = true
  assert.deepEqual(await terminalPullWorkspace(root, linked, signal, runtime), { repository: workspace.repository, branch: 'topic' })
  assert.equal(await terminalPullRepository(root, undefined, signal, runtime), workspace.repository)
})

test('Linux PR reads require trusted Git config and can be cancelled before the workspace opens', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  t.after(() => fixture.cleanup())
  const root = fixture.repo('project')
  fixture.plain(root, 'remote', 'add', 'origin', 'https://github.com/Example/Repo.git')
  fixture.plain(root, 'config', 'core.hooksPath', 'custom-hooks')
  const reads = new LinuxTerminalPulls()
  let trusted = false
  const runtime = async () => ({ runner: fixture.runner, trust: { isTrusted: async () => trusted, areIncludesApproved: async () => false } })
  const request = { op: 'terminal-pr-list' as const, page: null, key: 'list' }
  assert.deepEqual(await reads.read(root, request, runtime), { kind: 'unknown', workspace: null })
  trusted = true
  assert.equal(await reads.read(root, { op: 'terminal-pr-origin', key: 'origin' }, runtime), workspace.repository)
  assert.deepEqual(await reads.read(root, { op: 'terminal-pr-detail', key: 'detail', expectedOrigin: 'other/repo', url }, runtime),
    { kind: 'cancelled' })
  const pending = reads.read(root, request, async signal => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    signal.throwIfAborted()
    return null
  })
  await assert.rejects(reads.read(root, request, runtime), /Duplicate/)
  reads.cancel(request.key)
  assert.deepEqual(await pending, { kind: 'cancelled', workspace: null })
})

test('same-named forks can fill a page, and either open or branch pagination can end first', async () => {
  const first = await readList(listing(connection([]), connection([summary(3, workspace.branch, 'someone/repo')], 'forkPage')))
  assert.equal(first.kind, 'ready')
  assert.deepEqual(first.pulls, [])
  assert.deepEqual(first.next, { ...workspace, branchAfter: 'forkPage', openAfter: null })
  const second = await readList(listing(undefined, connection([summary(1)])), first.next)
  assert.equal(second.kind, 'ready')
  assert.equal(second.next, null)
  assert.equal(second.pulls[0]?.matchesBranch, true)
  const last = await readList(listing(connection([summary(5)])), { ...workspace, openAfter: 'next', branchAfter: null })
  assert.equal(last.kind, 'ready')
  assert.equal(last.pulls.length, 1)
  const detached = await readList(listing(connection([summary(1)])), null, null)
  assert.equal(detached.kind, 'ready')
  assert.equal(detached.pulls[0]?.matchesBranch, false)
  assert.deepEqual(await readList(listing(connection([])), null, null),
    { kind: 'ready', workspace: { ...workspace, branch: null }, next: null, pulls: [] })
})

test('only validated PR fields from the Linux worker reach the renderer', () => {
  const pull = { number: 5, title: 'Test', base: 'main', matchesBranch: true }
  const extra = { ...pull, body: 'ignored' }
  const page = { ...workspace, openAfter: 'cursor', branchAfter: null }
  const result = { kind: 'ready' as const, workspace: { ...workspace, root: '/ignored' }, pulls: [extra], next: page }
  assert.deepEqual(checkedPullList(result, null), { kind: 'ready', workspace, pulls: [pull], next: page })
  assert.throws(() => checkedPullList(result, { ...page, branch: 'elsewhere' }))
  assert.throws(() => checkedPullList({ ...result, next: { ...page, openAfter: 'invalid cursor' } }, null))
  assert.throws(() => checkedPullList({ ...result, pulls: [{ ...pull, number: -5 }] }, null))
  const detail = { kind: 'ready', title: 'Test', head, state: 'draft', checks: 'unknown', review: 'own' } as const
  const worker = { ...detail, extra: 'ignored' }
  assert.deepEqual(checkedPullPreview(worker), detail)
  assert.deepEqual(checkedPullPreview({ ...worker, review: 'invalid' as 'own' }), { ...detail, review: 'unknown' })
  assert.deepEqual(checkedPullPreview({ ...worker, head: 'invalid' }), { kind: 'unavailable' })
})

test('unknown origins, stale sessions and malformed or mismatched cursors stop before authentication', async () => {
  let calls = 0
  const auth = async () => { calls++; return null }
  assert.equal((await readTerminalPulls(null, null, '.', signal, () => true, auth)).kind, 'unknown')
  assert.equal((await readTerminalPulls(workspace, null, '.', signal, () => false, auth)).kind, 'cancelled')
  const page = { ...workspace, openAfter: 'cursor', branchAfter: null }
  for (const change of [{ branch: 'new' }, { repository: 'other/repo' }, { openAfter: null }, { openAfter: 'a'.repeat(1025) },
    { openAfter: 'with spaces' }, { branchAfter: '\n' }]) {
    assert.equal((await readTerminalPulls(workspace, { ...page, ...change }, '.', signal, () => true, auth)).kind, 'cancelled')
  }
  assert.equal(calls, 0)
  const controller = new AbortController()
  assert.equal((await readTerminalPulls(workspace, null, '.', controller.signal, () => true,
    async () => { controller.abort(); return 'fake_token' }, async () => { calls++; return Response.json({}) })).kind, 'cancelled')
  assert.equal(calls, 0)
})

test('errors keep the displayed repository for number entry and never present incomplete branch results as complete', async () => {
  const unavailable = { kind: 'unavailable', workspace }
  const signedOut = { kind: 'signed-out', workspace }
  assert.deepEqual(await readTerminalPulls(workspace, null, '.', signal, () => true, async () => null), signedOut)
  const status = (code: number) => readTerminalPulls(workspace, null, '.', signal, () => true, token, async () => new Response(null, { status: code }))
  assert.deepEqual(await status(401), signedOut)
  assert.deepEqual(await status(403), unavailable)
  const valid = listing(connection([summary(1)]), connection([]))
  for (const invalid of [{ ...valid, errors: [{ message: 'partial' }] }, { data: { repository: { ...valid.data.repository, nameWithOwner: 'other/repo' } } },
    listing(connection([{ ...summary(1), baseRepository: { nameWithOwner: 'other/repo' } }]), connection([])),
    listing(connection([summary(0)]), connection([])), listing(connection([summary(2147483648)]), connection([])),
    listing(connection([summary(1)])), listing(connection([summary(1)], 'bad page'), connection([])),
    listing(connection([]), connection([], 'empty')), listing(connection([]), { nodes: [] })]) assert.deepEqual(await readList(invalid), unavailable)
  assert.deepEqual(await readList(listing(connection([summary(1)], 'repeat')), { ...workspace, openAfter: 'repeat', branchAfter: null }), unavailable)
  assert.deepEqual(await readTerminalPulls(workspace, null, '.', signal, () => true, token, async () => new Response('x'.repeat(262145))), unavailable)
})
