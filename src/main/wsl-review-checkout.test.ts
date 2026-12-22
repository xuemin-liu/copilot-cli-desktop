import test from 'node:test'
import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { createReviewerArea, planReviewerArea, prepareMeetingReviewWorktree, privateMeetingProject, projectCredentialSettings, removeReviewerAreaDetailed } from './pr-review-launch.js'
import { ReviewReservations } from './pr-review-reservations.js'
import { createGitFixture } from './fixtures/git-fixture.js'
import { GitTrustStore } from './git-trust.js'
import { fullCommit, readReviewRepo, reviewRepository, validRevision } from './wsl-review-repo.js'
import { unattendedCheckout, verifiedLocalCheckout, checkoutChoice, checkoutHelp, chooseWslCheckout, linuxCheckoutHelp, localMeetingCheckout, meetingCheckoutChoices, pinWslReview, sameWslCheckout } from './wsl-review-checkout.js'
import { wslReviewDialog } from './wsl-review-dialog.js'

test('WSL repository identity keeps scheme, port and path while dropping no embedded secrets', () => {
  const expected = 'https://github.com/org/app'
  for (const remote of ['https://GitHub.com/Org/App.git', 'git@github.com:org/app', 'ssh://git@github.com:22/Org/App.git']) {
    assert.equal(reviewRepository(remote), expected)
  }
  for (const remote of ['https://user@github.com/org/app', 'https://u:pass@host/org/app', 'https://host/repo', 'git@/x:y',
    'https://host/org/../org/app', '//host/x/y', 'file:///repo/app', 'ext::git', '/home/test', 'https://host/a%20b/b',
    'https://host/org/app?token=q', 'https://host/org/app\nhttps://host/org/other']) assert.equal(reviewRepository(remote), null)
  assert.notEqual(reviewRepository('https://host:3001/org/app'), reviewRepository('https://host/org/app'))
  assert.notEqual(reviewRepository('http://host/org/app'), reviewRepository('https://host/org/app'))
  assert.notEqual(reviewRepository('ssh://git@host:2222/org/app'), reviewRepository('git@host:org/app'))
  assert.equal(validRevision({ head: 'f'.repeat(40), repository: expected }), true)
  for (const value of ['a'.repeat(41), 'a'.repeat(39), 'HEAD', 'refs/heads/main', null, 42]) assert.equal(fullCommit(value), false)
})

test('Windows reviewers require an approved matching Desktop project and recheck origin and consent', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const path = f.repo('local')
  const trust = new GitTrustStore(join(f.root, 'approvals.json'))
  const git = (...args: string[]) => f.plain(path, ...args)
  git('remote', 'add', 'origin', 'https://example.invalid/owner/project.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const { revision } = await readReviewRepo(path, f.runner, trust, 'feature')
  const entry = { id: 'desktop-only', path }
  let current = true
  const options = { runner: f.runner, trust, projects: () => [entry], current: () => current }
  assert.equal(await chooseWslCheckout(options, { ...revision, repository: 'https://other.invalid/owner/project' }, async () => assert.fail()), 'mismatch')
  assert.equal(await chooseWslCheckout(options, revision, async () => false), 'declined')
  const approved = await chooseWslCheckout(options, revision, async () => true)
  assert.ok(typeof approved !== 'string')
  assert.equal(approved.privateHistory, false)
  assert.equal(approved.id, entry.id)
  assert.equal(await pinWslReview(options, approved, [revision.head]), true)
  assert.equal(await pinWslReview(options, approved, ['HEAD']), 'commit')
  assert.equal(await pinWslReview({ ...options, projects: () => [] }, approved, [revision.head]), 'changed')
  current = false
  assert.equal(await pinWslReview(options, approved, [revision.head]), 'changed')
  current = true
  git('branch', 'feature')
  await assert.rejects(readReviewRepo(path, f.runner, trust, 'feature'))
  git('remote', 'set-url', '--push', 'origin', 'https://other.invalid/owner/project')
  await assert.rejects(readReviewRepo(path, f.runner, trust, 'next'))
  git('remote', 'set-url', 'origin', 'https://example.invalid/owner/replaced.git')
  assert.equal(await pinWslReview(options, approved, [revision.head]), 'changed')
  git('remote', 'set-url', 'origin', 'https://example.invalid/owner/project.git')
  git('config', 'http.extraHeader', 'test: placeholder')
  assert.equal(await chooseWslCheckout(options, revision, async () => assert.fail()), 'trust')
})

test('quiet meetings require exactly one trusted clone with the commit already on an origin branch', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const first = f.repo('first'), second = f.repo('second')
  const trust = new GitTrustStore(join(f.root, 'trust.json'))
  for (const folder of [first, second]) f.plain(folder, 'remote', 'add', 'origin', identity)
  const { revision } = await readReviewRepo(second, f.runner, trust, { meeting: true })
  const projects = [first, second].map((path, i) => ({ id: String(i), path }))
  const options = { runner: f.runner, trust, current: () => true, projects: () => projects, meeting: true }
  const run = f.runner.run.bind(f.runner)
  const network: string[] = []
  f.runner.run = async request => {
    if (request.kind === 'network' || request.args.includes('fetch')) {
      network.push(request.args.join(' '))
      throw Error('Unexpected fetch')
    }
    return run(request)
  }
  assert.equal(await localMeetingCheckout({ ...options, projects: () => [] }, revision), 'no-project')
  assert.equal(await localMeetingCheckout(options, { ...revision, repository: identity + 'Other' }), 'mismatch')
  assert.equal(await localMeetingCheckout(options, revision), 'commit') // present as HEAD only
  const candidates = await meetingCheckoutChoices(options, revision)
  assert.deepEqual(candidates.map(c => c.id), ['0', '1'])
  const request = { topic: 'Plan', changes: false }
  const dialog = wslReviewDialog(request, revision, candidates, true)
  assert.deepEqual(dialog.choices.map(c => [c.label, c.checkout?.id]), [
    ['Posts only', undefined], ['Include code 1', '0'], ['Include code 2', '1'],
  ])
  assert.ok(dialog.scope.includes('2. ' + candidates[1]!.project))
  const required = { ...request, requireCode: true }
  assert.deepEqual(wslReviewDialog(required, revision, [], false).choices, [])
  assert.deepEqual(wslReviewDialog(required, revision, [...candidates, ...candidates, ...candidates], true).choices, [])
  const privateCopy = { ...candidates[0]!, origin: 'https://hidden@bitbucket.org/team/project.git', privateHistory: true }
  const known = wslReviewDialog(required, revision, [privateCopy], true)
  assert.doesNotMatch(known.scope, /hidden@/)
  assert.deepEqual(known.choices.map(c => c.remember), [undefined, true])
  assert.equal(wslReviewDialog(required, revision, [privateCopy], false).choices.length, 1)
  const unexpected = async () => assert.fail('An unpinned checkout cannot be approved')
  assert.match(String(await verifiedLocalCheckout(options, revision, unexpected)), /No fetch/)
  f.plain(second, 'update-ref', 'refs/remotes/origin/main', revision.head)
  assert.match(String(await verifiedLocalCheckout(options, revision, async () => false)), /declined/)
  const selected = await localMeetingCheckout(options, revision)
  assert.ok(typeof selected !== 'string')
  assert.equal(selected.id, '1')
  const grant = { ...checkoutChoice(selected), repository: selected.repository }
  assert.deepEqual(await unattendedCheckout(options, revision, grant), selected)
  assert.equal(await unattendedCheckout(options, revision, { ...grant, id: '0' }), null)
  assert.equal(selected.localCommit, revision.head)
  assert.deepEqual(await verifiedLocalCheckout(options, revision, async () => true), selected)
  assert.match(String(await verifiedLocalCheckout(options, revision, async () => {
    f.plain(second, 'update-ref', '-d', 'refs/remotes/origin/main')
    return true
  })), /changed/)
  f.plain(second, 'update-ref', 'refs/remotes/origin/main', revision.head)
  assert.equal(await sameWslCheckout(options, selected), true)
  f.plain(first, 'fetch', '-q', second, 'main:refs/remotes/origin/main')
  assert.equal(await localMeetingCheckout(options, revision), 'ambiguous')
  assert.match(String(await verifiedLocalCheckout(options, revision, unexpected)), /exactly one/)
  const choice = checkoutChoice(selected)
  assert.deepEqual(await localMeetingCheckout(options, revision, choice), selected)
  assert.equal(await localMeetingCheckout(options, revision, { ...choice, id: '0' }), 'ambiguous')
  assert.equal(await localMeetingCheckout(options, revision, checkoutChoice({ ...selected, privateHistory: true })), 'ambiguous')
  f.plain(second, 'update-ref', '-d', 'refs/remotes/origin/main')
  assert.equal(await sameWslCheckout(options, selected), false)
  assert.equal(await unattendedCheckout(options, revision, grant), null)
  assert.equal(await localMeetingCheckout({ ...options, current: () => false }, revision), 'cancelled')
  f.plain(first, 'config', 'http.extraHeader', 'test: placeholder')
  assert.equal(await localMeetingCheckout({ ...options, projects: () => projects.slice(0, 1) }, revision), 'trust')
  assert.deepEqual(network, [])
})

test('only a still matching remembered checkout can fetch missing origin branches for a quiet review', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const path = f.repo('saved')
  const trust = new GitTrustStore(join(f.root, 'trust.json'))
  const origin = 'https://fixture-user@bitbucket.org/org/repo.git'
  f.plain(path, 'remote', 'add', 'origin', origin)
  const { revision } = await readReviewRepo(path, f.runner, trust, { meeting: true })
  const options = { runner: f.runner, trust, current: () => true, projects: () => [{ id: 'saved', path }], meeting: true }
  const selected = await chooseWslCheckout(options, revision, async () => true)
  assert.ok(typeof selected !== 'string')
  const choice = checkoutChoice(selected)
  assert.doesNotMatch(JSON.stringify(choice), /fixture-user/)
  const run = f.runner.run.bind(f.runner)
  const fetches: string[][] = []
  f.runner.run = async request => {
    if (request.kind === 'network' || request.args.includes('fetch')) {
      fetches.push([...request.args])
      f.plain(path, 'update-ref', 'refs/remotes/origin/main', revision.head)
      return run({ ...request, kind: 'read', args: ['rev-parse', 'HEAD'] })
    }
    return run(request)
  }
  for (const bad of [{ ...selected, origin: origin.replace('fixture-user', 'someone') }, { ...selected, project: path + 'other' },
    { ...selected, id: 'old' }, { ...selected, privateHistory: false }]) {
    assert.equal(await localMeetingCheckout(options, revision, checkoutChoice(bad)), 'commit')
  }
  assert.equal(await localMeetingCheckout(options, revision), 'commit')
  assert.deepEqual(fetches, [])
  assert.deepEqual(await localMeetingCheckout(options, revision, choice), { ...selected, localCommit: revision.head })
  assert.deepEqual(fetches, [['fetch', '--quiet', '--no-tags', '--', origin, '+refs/heads/*:refs/remotes/origin/*']])
  f.plain(path, 'config', 'http.extraHeader', 'test: placeholder')
  assert.equal(await localMeetingCheckout(options, revision, choice), 'trust')
  assert.equal(fetches.length, 1)
})

const identity = 'https://bitbucket.org/Team/Repo'
const alternate = 'ssh://git@altssh.bitbucket.org:443/Team/Repo.git'
const username = 'https://review.name_1@bitbucket.org/Team/Repo.git'

test('Bitbucket Cloud aliases and username-only HTTPS origins give the same fixed-point identity', () => {
  const meetingOrigin = (input: string) => reviewRepository(input, true)
  assert.equal(reviewRepository(username), null)
  assert.equal(reviewRepository(alternate), 'ssh://altssh.bitbucket.org:443/Team/Repo')
  for (const url of [identity, identity + '.git/', 'git@bitbucket.org:Team/Repo.git', 'git@ssh.bitbucket.org:Team/Repo',
    'ssh://git@SSH.Bitbucket.org:22/Team/Repo.git', alternate, username, 'https://a-b@Bitbucket.org:443/Team/Repo/']) {
    assert.equal(meetingOrigin(url), identity, url)
    assert.equal(validRevision({ repository: url, head: 'a'.repeat(40) }, true), url === identity)
  }
  assert.notEqual(meetingOrigin(alternate.toLowerCase()), identity)
  assert.notEqual(meetingOrigin('ssh://git@altssh.bitbucket.org.example:443/Team/Repo'), identity)
  for (const host of ['https://ssh.bitbucket.org', 'http://bitbucket.org', 'https://altssh.bitbucket.org',
    'ssh://git@altssh.bitbucket.org', 'ssh://git@altssh.bitbucket.org:22', 'ssh://git@ssh.bitbucket.org:443',
    'ssh://altssh.bitbucket.org:443', 'ssh://other@bitbucket.org', 'ssh://git@bitbucket.org:443',
    'https://user@bitbucket.org:8443', 'http://user@bitbucket.org', 'https://user@other.example']) {
    assert.equal(meetingOrigin(host + '/Team/Repo'), null, host)
  }
  for (const user of ['', ':', 'name:', 'name:secret', 'x-token-auth:secret', 'x-bitbucket-api-token-auth:secret',
    'john@doe', 'name%3Atoken', 'user name', 'a'.repeat(65)]) {
    assert.equal(meetingOrigin('https://' + user + '@bitbucket.org/Team/Repo'), null)
  }
  for (const url of ['git@altssh.bitbucket.org:Team/Repo', username + '/extra', alternate + '?q=1', username + '#ref',
    username + '\n' + identity, identity + '.git.git', identity + '/../Other']) assert.equal(meetingOrigin(url), null)
})

test('mixed origins require meeting consent and the original trusted clone, even after normalization', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const linux = f.repo('linux')
  const windows = f.repo('windows')
  const git = (...args: string[]) => f.plain(windows, ...args)
  f.plain(linux, 'remote', 'add', 'origin', alternate)
  git('remote', 'add', 'origin', username)
  git('fetch', '-q', linux, 'main:refs/remotes/origin/main')
  const trust = new GitTrustStore(join(f.root, 'trust.json'))
  const { revision } = await readReviewRepo(linux, f.runner, trust, { meeting: true })
  assert.notEqual((await readReviewRepo(linux, f.runner, trust, 'task')).revision.repository, identity)
  await assert.rejects(readReviewRepo(windows, f.runner, trust))
  assert.equal(revision.repository, identity)
  const projects = () => [{ id: 'win', path: windows }]
  const options = { runner: f.runner, projects, trust, current: () => true, meeting: true }
  const never = async () => assert.fail('Should not prompt')
  git('config', '--global', 'protocol.https.allow', 'never')
  git('remote', 'set-url', 'origin', identity)
  const standard = await chooseWslCheckout(options, revision, async () => true)
  assert.ok(typeof standard !== 'string' && !standard.privateHistory)
  assert.equal(await pinWslReview(options, standard, [revision.head]), true)
  git('remote', 'set-url', 'origin', username)
  assert.equal(await chooseWslCheckout({ ...options, meeting: false }, revision, never), 'origin')
  await assert.rejects(readReviewRepo(windows, f.runner, trust, 'task'))
  assert.equal(await chooseWslCheckout(options, revision, async () => false), 'declined')
  const approved = await chooseWslCheckout(options, revision, async () => true)
  assert.ok(typeof approved !== 'string' && approved.privateHistory)
  assert.equal(approved.repository, identity)
  assert.equal(await pinWslReview(options, approved, [revision.head]), true)
  assert.equal(await pinWslReview(options, approved, ['a'.repeat(40)]), 'commit')
  assert.equal(await sameWslCheckout({ ...options, meeting: false }, approved), false)
  git('remote', 'set-url', 'origin', username.replace('review.name_1', 'someone'))
  assert.equal(await pinWslReview(options, approved, [revision.head]), 'changed')
  git('remote', 'set-url', 'origin', username)
  assert.ok((await projectCredentialSettings(f.runner, windows)).length)
  for (const [key, value] of [['remote.other.url', username], ['remote.origin.pushurl', username], ['http.extraHeader', 'private'],
    ['credential.helper', 'private'], ['url.https://private@example.org/.insteadOf', 'test:']] as const) {
    git('config', key, value)
    assert.ok((await projectCredentialSettings(f.runner, windows, { origin: username })).length, key)
    git('config', '--unset', key)
  }
  const unrelated = f.repo('other')
  f.plain(unrelated, 'remote', 'add', 'origin', 'https://other.invalid/Team/Repo')
  git('config', 'remote.other.url', 'https://secret@example.org/team/repo')
  const several = () => [...projects(), { id: 'other', path: unrelated }]
  assert.equal(await chooseWslCheckout({ ...options, projects: several }, revision, never), 'credentials')
  git('config', '--add', 'remote.origin.url', identity)
  assert.equal(await chooseWslCheckout(options, revision, never), 'origin')
  assert.equal(await chooseWslCheckout({ ...options, current: () => false }, revision, never), 'cancelled')
})

test('failure guidance never echoes an unknown worker message, URL or Git error', () => {
  for (const problem of ['trust', 'origin', 'head', 'root', 'git', username, 'toString', null]) {
    const help = linuxCheckoutHelp({ problem, message: username })
    assert.match(help, /WSL|Linux/)
    assert.doesNotMatch(help, /review.name_1|bitbucket.org/)
  }
  assert.match(checkoutHelp('commit'), /Push.*origin branch/)
  assert.match(checkoutHelp('trust'), /Git panel/)
  assert.match(checkoutHelp('mismatch'), /host, port/)
  assert.match(checkoutHelp('declined'), /declined/)
})

test('private meeting worktrees preserve exact non-tip history, isolate metadata and survive recovery', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const project = f.repo('Windows clone')
  const git = (...args: string[]) => f.plain(project, ...args).trim()
  git('remote', 'add', 'origin', username)
  for (let i = 2; i <= 8; i++) git('commit', '--allow-empty', '-qm', 'commit ' + i)
  const commit = git('rev-parse', 'HEAD~1')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('reset', '--hard', 'HEAD~7') // Only the remote-tracking branch reaches the requested history.
  git('config', '--global', 'protocol.version', '0')
  git('config', '--global', 'submodule.recurse', 'true')
  const refs = git('show-ref')
  const records = join(f.root, 'seats.json')
  const reserve = async (area: ReturnType<typeof planReviewerArea>) => {
    const store = new ReviewReservations(records)
    const launchId = basename(area.root)
    await store.reserve({ launchId, root: area.root, checkout: area.checkout, project: privateMeetingProject(area),
      ref: area.ref, repository: 'meeting/TEST', reviewer: 'meeting:' + launchId, number: 1 })
    return new ReviewReservations(records).list().find(record => record.launchId === launchId)!
  }
  const interrupted = await reserve(planReviewerArea(f.root))
  assert.deepEqual(await removeReviewerAreaDetailed(interrupted, f.runner), { outcome: 'removed' })
  for (const dirty of [false, true]) {
    const area = await createReviewerArea(f.root)
    const saved = await reserve(area)
    await prepareMeetingReviewWorktree(f.runner, project, area, commit, { privateHistory: true })
    assert.equal(area.project, saved.project)
    // Git expands Windows 8.3 names in TEMP. Resolve both sides through the OS, as cleanup does.
    const common = realpathSync.native(area.commonDir)
    assert.equal(common, realpathSync.native(join(area.project, '.git')))
    assert.equal(dirname(realpathSync.native(area.gitdir)), join(common, 'worktrees'))
    const read = (...args: string[]): string => f.plain(area.checkout, ...args).trim()
    assert.equal(read('rev-parse', 'HEAD'), commit)
    assert.equal(read('rev-list', '--count', 'HEAD'), '7')
    assert.equal(read('branch', '--show-current'), '')
    assert.equal(read('remote'), '')
    assert.doesNotMatch(read('config', '--local', '--list'), /bitbucket|review.name_1/)
    assert.equal(existsSync(join(area.commonDir, 'objects', 'info', 'alternates')), false)
    assert.equal(existsSync(join(area.commonDir, 'FETCH_HEAD')), false)
    assert.equal(git('show-ref'), refs)
    if (dirty) writeFileSync(join(area.checkout, 'kept.txt'), 'personal edits')
    assert.deepEqual(await removeReviewerAreaDetailed(saved, f.runner), dirty ? { outcome: 'kept', reason: 'dirty' } : { outcome: 'removed' })
    assert.equal(existsSync(area.root), dirty)
    assert.equal(git('remote', 'get-url', 'origin'), username)
  }
})
