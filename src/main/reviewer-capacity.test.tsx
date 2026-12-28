import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReviewerCapacitySettings } from '../renderer/components/SettingsApp.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { DEFAULT_REVIEWER_LIMITS, hiddenSlotError, meetingPlaceError, reviewerLimits } from './reviewer-capacity.js'
import { DEFAULT_TIERED_REVIEW, validateTierCapacity } from './tiered-review-settings.js'

test('live usage stays visible above the limit and available slots never go negative', () => {
  const snapshot = { ...DEFAULT_DESKTOP_CONFIG, hiddenReviewerSlotsInUse: 14, meetingParticipantLimit: 1,
    reviewerEntries: [{ id: 'a', cli: 'codex' as const }, { id: 'b', cli: 'claude' as const }] }
  const html = renderToStaticMarkup(<ReviewerCapacitySettings snapshot={snapshot} save={async () => {}} />)
  assert.match(html, /14 of 12 hidden slots in use/)
  assert.match(html, /0 available/)
  assert.match(html, /six pairs/)
  assert.match(html, /meeting limit of 1 is too low for Desktop/)
  assert.equal(html.match(/type="number"/g)?.length, 3)
})

test('new requests must fit in full while existing reservations survive decreases', () => {
  assert.equal(hiddenSlotError(10, 12, 2), null)
  assert.equal(hiddenSlotError(13, 12, 0), null)
  assert.match(hiddenSlotError(11, 12, 2)!, /11\/12 .*2 more requested/)
  assert.match(meetingPlaceError(7, 8, 2)!, /7\/8 .*2 more requested/)
  const raised = reviewerLimits({ hiddenReviewerSlots: 15 }, DEFAULT_REVIEWER_LIMITS)
  assert.equal(hiddenSlotError(13, raised.hiddenReviewerSlots, 2), null)
  assert.equal(raised.reviewerListLimit, 8)
})

test('Settings distinguishes live, disconnected and retained seats and shows release delay without hiding controls', () => {
  const retained = { run: 'PR #23 · ab123456', reviewer: 'Claude Code', state: 'Retained for inspection' as const,
    reason: 'Peek remains available.', held: false, finishedAt: 120, releasedAt: 145 }
  const snapshot = { ...DEFAULT_DESKTOP_CONFIG, hiddenReviewerSlotsInUse: 1,
    reviewerSlots: [retained, { ...retained, run: 'Meeting X7YP', state: 'Disconnected' as const,
      held: true, releasedAt: null, reason: 'Waiting for confirmed session exit.' }], recentReleases: [retained] }
  const html = renderToStaticMarkup(<ReviewerCapacitySettings snapshot={snapshot} save={async () => {}} />)
  assert.match(html, /1 of 12 hidden slots in use/)
  assert.match(html, /PR #23 · ab123456.*Retained for inspection · Slot released in 25 ms/)
  assert.match(html, /Meeting X7YP.*Disconnected · Slot held.*Waiting for confirmed session exit/)
  assert.match(html, /Recent releases \(1\)/)
  assert.match(html, /Save reviewer limits/)
})

test('tiered assignments use the whole list but only concurrent reviewers need slots', () => {
  const tier = { ...DEFAULT_TIERED_REVIEW, tier: 'lite' as const, concurrency: 2,
    reviewers: Array.from({ length: 4 }, (_, i) => ({ id: String(i), cli: 'codex' as const })) }
  const limits = { ...DEFAULT_REVIEWER_LIMITS, hiddenReviewerSlots: 2 }
  validateTierCapacity(tier, limits, 'Tier')
  assert.throws(() => validateTierCapacity({ ...tier, concurrency: 3 }, limits, 'Tier'), /needs 3/)
  assert.throws(() => validateTierCapacity(tier, { ...limits, reviewerListLimit: 3 }, 'Tier'), /4 reviewers/)
})
