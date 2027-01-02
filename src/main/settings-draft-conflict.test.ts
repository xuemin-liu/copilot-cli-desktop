import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { createWorkspaceProfile } from './desktop-config.js'
import {
  captureWorkspaceProfileDraftBase,
  editTrackedDraft,
  failTrackedDraftSave,
  finishTrackedDraftSave,
  hasEditedFieldConflict,
  hasWorkspaceProfileDraftConflict,
  isTieredReviewScopeRemoved,
  reconcileTrackedDraft,
  sameJsonValue,
  sameProviderValue,
  sameReviewerEntryList,
  shouldApplySnapshotRevision,
  workspaceProfileEditableSlice,
} from '../renderer/settings-draft-conflict.js'

test('shouldApplySnapshotRevision ignores strictly older revisions and accepts equal or missing ones', () => {
  assert.equal(shouldApplySnapshotRevision(5, 4), false)
  assert.equal(shouldApplySnapshotRevision(5, 5), true)
  assert.equal(shouldApplySnapshotRevision(5, 6), true)
  assert.equal(shouldApplySnapshotRevision(undefined, 1), true)
  assert.equal(shouldApplySnapshotRevision(5, undefined), true)
})

test('tracked draft defers conflict while saving, flags external changes when idle, and collapses matching updates', () => {
  const initial = { type: 'openai' as const, baseUrl: 'https://a.example/v1', model: 'm1', offline: false }
  const edited = { ...initial, model: 'm2' }
  const external = { ...initial, model: 'm3' }

  const draft = editTrackedDraft(initial, null, edited, false, sameProviderValue)
  assert.ok(draft)
  assert.equal(draft.conflicted, false)

  // Self-save broadcast arriving while saving must not flag a conflict.
  const duringSave = reconcileTrackedDraft(draft, external, true, sameProviderValue)
  assert.equal(duringSave?.conflicted, false)

  // External change while not saving flags a conflict.
  const conflicted = reconcileTrackedDraft(draft, external, false, sameProviderValue)
  assert.equal(conflicted?.conflicted, true)

  // External change matching the draft collapses cleanly.
  const caughtUp = reconcileTrackedDraft(draft, edited, false, sameProviderValue)
  assert.equal(caughtUp, null)

  // Save finish clears matching draft, preserves newer in-flight typing, and detects external divergence.
  assert.equal(finishTrackedDraftSave(draft, edited, edited, edited, sameProviderValue), null)
  const typedMore = editTrackedDraft(initial, draft, { ...edited, offline: true }, true, sameProviderValue)
  const afterSave = finishTrackedDraftSave(typedMore, edited, edited, edited, sameProviderValue)
  assert.equal(afterSave?.value.offline, true)
  assert.equal(afterSave?.conflicted, false)

  // Failed save collapses a draft reverted back to live, or flags conflict if live moved while saving.
  const reverted = editTrackedDraft(initial, draft, initial, true, sameProviderValue)
  assert.equal(failTrackedDraftSave(reverted, initial, sameProviderValue), null)
  assert.equal(failTrackedDraftSave(draft, external, sameProviderValue)?.conflicted, true)

  // With collapseOnEqual: false (e.g. inheriting workspace pinning an equal override), equal drafts stay open.
  const pinnedEqual = editTrackedDraft(initial, draft, initial, false, sameProviderValue, { collapseOnEqual: false })
  assert.ok(pinnedEqual)
  assert.equal(pinnedEqual.conflicted, false)
  assert.equal(reconcileTrackedDraft(pinnedEqual, initial, false, sameProviderValue, { collapseOnEqual: false })?.conflicted, false)
  assert.ok(failTrackedDraftSave(pinnedEqual, initial, sameProviderValue, { collapseOnEqual: false }))
})

test('hasEditedFieldConflict checks only edited fields and isTieredReviewScopeRemoved detects deleted scopes', () => {
  assert.equal(hasEditedFieldConflict({ maxActive: 50 }, { maxActive: 50, maxPerSession: 20 }), false)
  assert.equal(hasEditedFieldConflict({ maxActive: 50 }, { maxActive: 60, maxPerSession: 10 }), true)

  assert.equal(isTieredReviewScopeRemoved('', []), false)
  assert.equal(isTieredReviewScopeRemoved('p1', [{ id: 'p1' }]), false)
  assert.equal(isTieredReviewScopeRemoved('p1', [{ id: 'p1', general: true }]), true)
  assert.equal(isTieredReviewScopeRemoved('p1', [{ id: 'p2' }]), true)
})

test('workspaceProfileEditableSlice ignores tab churn and per-group bases avoid false conflicts from unrelated edits', () => {
  const profile = createWorkspaceProfile(resolve('Projects', 'Alpha'))
  const before = workspaceProfileEditableSlice(profile)
  const withTabChurn = {
    ...profile,
    tabs: [{ title: 'Renamed Tab', lastSessionId: '22222222-2222-2222-2222-222222222222' }],
  }
  assert.equal(sameJsonValue(before, workspaceProfileEditableSlice(withTabChurn)), true)

  // Editing name alone does not conflict when Desktop defaults update inherited launch settings.
  let bases = captureWorkspaceProfileDraftBase({}, before, { kind: 'name' })
  const afterDefaultsUpdate = workspaceProfileEditableSlice({
    ...profile,
    launch: { ...profile.launch, model: 'gpt-5' },
  })
  assert.equal(hasWorkspaceProfileDraftConflict(bases, afterDefaultsUpdate), false)

  // Starting a launch field edit after the defaults update captures the new visible base without conflicting.
  bases = captureWorkspaceProfileDraftBase(bases, afterDefaultsUpdate, { kind: 'launchFields', fields: ['launch.model'] })
  assert.equal(hasWorkspaceProfileDraftConflict(bases, afterDefaultsUpdate), false)

  // Concurrent external rename or launch-model change on an edited field DOES flag a conflict.
  assert.equal(hasWorkspaceProfileDraftConflict(bases, workspaceProfileEditableSlice({ ...profile, name: 'Beta' })), true)
  assert.equal(
    hasWorkspaceProfileDraftConflict(bases, workspaceProfileEditableSlice({ ...profile, launch: { ...profile.launch, model: 'other' } })),
    true,
  )

  const reviewers = [{ id: 'r1', cli: 'copilot' as const }]
  const changedReviewers = [{ id: 'r1', cli: 'claude' as const }]
  assert.equal(sameReviewerEntryList(reviewers, changedReviewers), false)
})
