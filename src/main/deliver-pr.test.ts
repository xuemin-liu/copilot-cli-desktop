import assert from 'node:assert/strict'
import test from 'node:test'
import { DELIVERY_GRANT_MS, deliveryExpiresAt, deliveryPullUrlMatches, deliveryStartAllowed, isDeliverPrRequest, matchesDeliveryPull, readDeliveryTarget, type DeliveryGrant } from './deliver-pr.js'
import type { ForgePullEvidenceSnapshot } from './pr-forge-evidence.js'

test('only a first blocker handoff opens a bounded delivery continuation after a long review', () => {
  const grant: DeliveryGrant = { target: { repository: 'owner/repo', head: 'fix', base: 'main' }, origin: 'origin',
    checkout: 'repo', meetingId: 'PLAN', profileId: 'profile', sessionId: 'host', expiresAt: 100 }
  assert.ok(deliveryStartAllowed(grant, 99))
  assert.equal(deliveryStartAllowed(grant, 99, '41'), false)
  grant.review = { endedAt: null, outcome: null, roundLimitRecordId: null }
  assert.equal(deliveryStartAllowed(grant, 99), false)
  assert.ok(deliveryExpiresAt(grant) > 200)
  for (const outcome of ['approved', 'stopped', 'round-limit'] as const) {
    grant.review = { endedAt: 200, outcome, roundLimitRecordId: '41' }
    assert.equal(deliveryStartAllowed(grant, 201, '41'), false)
  }
  grant.review.blockingHead = 'a'.repeat(40)
  assert.equal(deliveryStartAllowed(grant, 201), false)
  assert.equal(deliveryStartAllowed(grant, 201, '42'), false)
  assert.ok(deliveryStartAllowed(grant, 201, '41'))
  assert.equal(deliveryStartAllowed(grant, 200 + DELIVERY_GRANT_MS, '41'), false)
  grant.review.retryOf = '40'
  assert.equal(deliveryStartAllowed(grant, 201, '41'), false)
})

test('delivery classifies explicit live requests and a valid new branch target', () => {
  assert.equal(isDeliverPrRequest('Please discuss /deliver-pr'), false)
  assert.equal(isDeliverPrRequest('/deliver-pr-other'), false)
  assert.equal(isDeliverPrRequest('/deliver-pr Fix handling of old data'), true)
  const plan = '<!-- deliver-pr {"repository":"Owner/Repo","base":"main","head":"fix/pr-workflow"} -->\nUpdate the adapters.'
  assert.deepEqual(readDeliveryTarget(plan), { repository: 'owner/repo', base: 'main', head: 'fix/pr-workflow' })
  assert.equal(readDeliveryTarget(plan.replace('fix/pr-workflow', 'main')), null)
  assert.equal(readDeliveryTarget(plan.replace('fix/pr-workflow', 'fix/../work')), null)
  assert.equal(readDeliveryTarget(plan.split('\n')[0]!), null)
})

test('native delivery continuation requires authoritative evidence of the exact authored PR and named refs', () => {
  const target = { repository: 'owner/repo', head: 'feat/deliver', base: 'main' }
  const head = '1'.repeat(40)
  const base = '2'.repeat(40)
  const pull = { number: 84, authorId: 7, headRepo: 'owner/repo', baseRepo: 'owner/repo', headRef: target.head, baseRef: target.base }
  const snapshot = { forge: 'github', open: true, merged: false, head, base, sameRepo: true, actorId: 7, actorLogin: 'alice', items: [], pull } satisfies ForgePullEvidenceSnapshot
  const matches = (evidence: ForgePullEvidenceSnapshot) => matchesDeliveryPull(evidence, target, 84, head, base)
  for (const forge of ['github', 'gitee', 'gitea'] as const) assert.equal(matches({ ...snapshot, forge }), true)
  assert.equal(matches({ ...snapshot, forge: 'gitlab' }), false)
  assert.equal(matches({ ...snapshot, sameRepo: false }), false)
  assert.equal(matches({ ...snapshot, actorId: null }), false)
  assert.equal(matches({ ...snapshot, open: false }), false)
  assert.equal(matches({ ...snapshot, head: '3'.repeat(40) }), false)
  assert.equal(matches({ ...snapshot, base: '3'.repeat(40) }), false)
  const { pull: _identity, ...incomplete } = snapshot
  assert.equal(matches(incomplete), false)
  assert.equal(matches({ ...snapshot, pull: { ...pull, number: 85 } }), false)
  assert.equal(matches({ ...snapshot, pull: { ...pull, authorId: 8 } }), false)
  assert.equal(matches({ ...snapshot, pull: { ...pull, headRef: 'feat/unrelated' } }), false)
  assert.equal(matches({ ...snapshot, pull: { ...pull, baseRef: 'release' } }), false, 'retargeted branch at the same base SHA')
  assert.equal(matches({ ...snapshot, pull: { ...pull, baseRepo: 'owner/another-repo' } }), false)
})

test('delivery compares the web origin of a custom-port SSH remote and rejects a different repository', () => {
  const target = { repository: 'owner/repo', head: 'feat/deliver', base: 'main' }
  const origin = 'ssh://git@git.example:2222/owner/repo.git'
  assert.equal(deliveryPullUrlMatches(origin, 'https://git.example/owner/repo/pulls/84', 84, target), true)
  assert.equal(deliveryPullUrlMatches(origin, 'https://git.example:2222/owner/repo/pulls/84', 84, target), false)
  assert.equal(deliveryPullUrlMatches(origin, 'https://git.example/owner/other/pulls/84', 84, target), false)
  assert.equal(deliveryPullUrlMatches(origin, 'https://other.example/owner/repo/pulls/84', 84, target), false)
})
