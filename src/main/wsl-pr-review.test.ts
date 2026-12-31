import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DeliveryGrant } from './deliver-pr.js'
import { parseWslMeetingCommand } from './wsl-meeting-commands.js'
import { WslDelivery, validWslPr, wslPrStatus, wslPull } from './wsl-pr-review.js'
import type { WslPrAction } from './wsl-protocol.js'

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const pr = 'https://github.com/Org/Repo/pull/11'
const prompt = { intent: 'review-and-fix-pr', offset: 10, asked: { repository: 'Org/Repo', number: 11, prUrl: pr } } as const
const start = { action: 'start', head, base, pr, prompt } as const
const valid = (value: unknown) => validWslPr(value as WslPrAction, post => !!post)

test('WSL reviews require an exact PR identity and full commit hashes, never a ref or fetch argument', () => {
  assert.ok(valid(start))
  const reviewerOverrides = [{ cli: 'codex', reasoningEffort: 'high' }]
  assert.ok(valid({ ...start, reviewerOverrides }))
  assert.ok(!valid({ ...start, reviewerOverrides: [{ cli: 'codex', model: ' spaced ' }] }))
  assert.ok(!valid({ ...start, reviewerOverrides: [{ cli: 'codex', id: 'x' }] }))
  assert.ok(!valid({ action: 'status', reviewerOverrides }))
  assert.equal(wslPull(pr)?.repository, 'https://github.com/org/repo')
  assert.equal(wslPull('http://local:3000/a/b/pulls/2')?.repository, 'http://local:3000/a/b')
  assert.equal(wslPull('https://gitlab.com/group/team/repo/-/merge_requests/6')?.repository, 'https://gitlab.com/group/team/repo')
  for (const url of ['11', pr + '?token=secret', pr + '/files', pr.replace('github', 'name@github'),
    pr.replace('Org', '..'), pr.replace('Org', 'Org%2f..'), pr.replace('11', '0')]) assert.equal(wslPull(url), null)
  for (const bad of [{ head: 'HEAD' }, { head: 'a'.repeat(41) }, { base: 'main' }, { base: '--help' }, { prompt: null },
    { pr: pr.replace('11', '12') }, { pr: pr.replace('Org', 'Other') }, { pr: pr.replace('github.com', 'another.com') },
    { prompt: { ...prompt, offset: -1 } }, { prompt: { ...prompt, intent: 'confirm' } }, { prompt: { ...prompt, asked: {} } },
    { prompt: { intent: 'other', offset: 42 } }, { action: 'launch' }]) assert.equal(valid({ ...start, ...bad }), false)
  assert.ok(valid({ action: 'wait', seconds: 45 }))
  assert.equal(valid({ action: 'wait', seconds: 60 }), false)
  assert.equal(valid({ action: 'round-limit', recordId: '../other' }), false)
})

test('WSL transports the live blocker head and linked note ID', async () => {
  const finish = await parseWslMeetingCommand('/repo', ['pr-reviewers', '-Action', 'round-limit', '-RecordId', '41', '-BlockingHead', head], '', null)
  assert.deepEqual(finish, { command: 'pr-reviewers', action: 'round-limit', recordId: '41', blockingHead: head })
  assert.ok(valid(finish))
  assert.equal(valid({ ...finish, blockingHead: 'HEAD' }), false)
  const retry = await parseWslMeetingCommand('/repo', ['pr-reviewers', '-Action', 'start', '-Pr', pr, '-Head', head, '-Base', base, '-RetryOf', '41'], '', prompt)
  assert.deepEqual(retry, { command: 'pr-reviewers', ...start, retryOf: '41' })
  assert.ok(valid(retry))
  assert.equal(valid({ ...retry, retryOf: '../other' }), false)
})

test('only a live agreed grant for this private host, plan, profile, session and prompt authorizes the delivery review', () => {
  const grants = new Map<string, DeliveryGrant>()
  const delivery = new WslDelivery(grants)
  const target = { repository: 'org/repo', head: 'feat/task', base: 'main' }
  const post = '<!-- deliver-pr ' + JSON.stringify(target) + ' -->\nPlan'
  const grant = { target, origin: 'https://github.com/org/repo', checkout: 'host', sessionId: 'cli', profileId: 'linux',
    meetingId: 'ABCD', expiresAt: Date.now() + 60_000 } as DeliveryGrant
  const host = { intent: 'deliver-pr', offset: 5 } as const
  const authorized = () => delivery.authorized(host, 'cli', 'linux')
  delivery.arm(grant, 'guest:1', 5)
  assert.equal(authorized(), null)
  for (const mismatch of [post.replace('main', 'other'), post.replace('feat/task', 'feat/oops'), post.replace('org', 'other'), 'No vote']) {
    grant.agreedPost = mismatch
    assert.equal(authorized(), null)
  }
  grant.agreedPost = post
  assert.equal(authorized(), grant)
  assert.equal(delivery.authorized({ intent: 'confirm', offset: host.offset }, 'cli', 'linux'), null)
  assert.equal(new WslDelivery(grants).authorized(host, 'cli', 'linux'), null, 'a new host cannot inherit the grant')
  assert.equal(delivery.authorized(host, 'other', 'linux'), null)
  assert.equal(delivery.authorized(host, 'cli', 'different'), null)
  assert.equal(delivery.authorized({ ...host, offset: 6 }, 'cli', 'linux'), null)
  assert.equal(delivery.authorized(prompt, 'cli', 'linux'), null)
  grant.review = { outcome: 'round-limit', endedAt: Date.now(), roundLimitRecordId: '41', blockingHead: head }
  assert.equal(authorized(), null, 'initial start and before-push are spent')
  assert.equal(delivery.authorized(host, 'cli', 'linux', '41'), grant)
  assert.equal(delivery.authorized({ ...host, offset: 6 }, 'cli', 'linux', '41'), null)
  assert.equal(delivery.authorized(host, 'cli', 'linux', '42'), null)
  grants.set('guest:1', { ...grant })
  assert.equal(authorized(), null)
  delivery.arm({ ...grant, expiresAt: Date.now() }, 'guest:2', 5)
  assert.equal(authorized(), null)
  delivery.clear()
  assert.equal(authorized(), null)
  assert.deepEqual([...grants.keys()], ['guest:1'])
})

test('WSL status carries review evidence but omits Desktop control keys, tab ids and paths', () => {
  const secret = 'do-not-forward'
  const payload = wslPrStatus(JSON.stringify({ hostKey: secret, retryOf: '41', expectedReviewerTags: ['one'], allApprovedCurrentHead: false,
    group: { prUrl: pr, head, base, notice: secret, hostTabId: secret, seats: [
      { id: 'seat', tag: 'one', checkedOut: head, verdict: 'pending', tabId: secret, error: secret, keptCheckoutPath: secret },
    ] } }))
  assert.ok(!payload.includes(secret))
  assert.equal(JSON.parse(payload).retryOf, '41')
  assert.deepEqual(JSON.parse(payload).expectedReviewerTags, ['one'])
  assert.equal(JSON.parse(payload).group.seats[0].checkedOut, head)
})

test('WSL reports an obsolete round without forwarding Desktop diagnostics', () => {
  const status = (obsolete?: string) => JSON.parse(wslPrStatus(JSON.stringify({
    obsolete, group: { head, base, notice: obsolete, seats: [] },
  })))
  assert.equal(status().obsolete, false)
  const moved = status('private diagnostic')
  assert.equal(moved.obsolete, true)
  assert.ok(!JSON.stringify(moved).includes('private diagnostic'))
})

test('WSL forwards only checked pause fields, trusted guidance and the comment indicator', () => {
  const privateText = 'C:/private/checkout'
  const status = (state: string) => JSON.parse(wslPrStatus(JSON.stringify({
    obsolete: privateText, group: { head, base, notice: privateText,
      pause: { state, live: { head, base, extra: privateText }, blocked: privateText, advice: privateText, atLimit: true },
      seats: [{ verdict: 'incomplete', error: privateText, explained: true }] },
  })))
  const paused = status('conflict')
  assert.deepEqual(paused.group.pause.live, { head, base })
  assert.equal(paused.group.seats[0].explained, true)
  assert.match(paused.group.pause.advice, /merge conflict/)
  assert.doesNotMatch(paused.group.pause.advice, /push a resolution/)
  assert.match(paused.group.pause.nextStep, /handoff/)
  assert.ok(!JSON.stringify(paused).includes(privateText))
  assert.equal(status(privateText).group.pause, undefined)
})

test('WSL reports the re-review setting and a kept review with commit ids only', () => {
  const status = (fields: object) => JSON.parse(wslPrStatus(JSON.stringify({ ...fields, group: { head, base, seats: [] } })))
  const kept = { reviewedHead: head, reviewedBase: base, liveBase: 'c'.repeat(40) }
  assert.equal(status({}).rereviewOnTargetAdvance, false)
  assert.equal(status({}).retainedReview, null)
  assert.equal(status({ rereviewOnTargetAdvance: true }).rereviewOnTargetAdvance, true)
  assert.deepEqual(status({ retainedReview: { ...kept, folder: 'C:/private' } }).retainedReview, kept)
  assert.equal(status({ retainedReview: { ...kept, liveBase: 'C:/private' } }).retainedReview, null)
})
