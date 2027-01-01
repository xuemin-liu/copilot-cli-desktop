import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceProfile } from './desktop-config.js'
import { chatReviewerChoices, chatReviewerOverride } from './session-chat-reviewers.js'

test('Chat picks one configured row, independent of order but sensitive to edits and workspace overrides', () => {
  const profile = createWorkspaceProfile(process.cwd(), 'default')
  profile.otherCli = { codex: { model: 'inherited', reasoningEffort: 'high' } }
  const first = { id: 'one', cli: 'codex' as const }
  const second = { id: 'two', cli: 'codex' as const, model: 'custom', reasoningEffort: 'medium' }
  const entries = [first, second]
  const choices = chatReviewerChoices(profile, entries)
  assert.deepEqual(choices.map(c => c.label), ['Codex CLI 1 (inherited, high effort)', 'Codex CLI 2 (custom, medium effort)'])
  const key = choices[1]!.key
  assert.equal(chatReviewerOverride(profile, entries, undefined), undefined)
  assert.deepEqual(chatReviewerOverride(profile, [second, first], key), [{ cli: 'codex', model: 'custom', reasoningEffort: 'medium' }])
  for (const edit of [{ model: 'new' }, { cli: 'claude' as const }, { reasoningEffort: 'high' }]) {
    assert.throws(() => chatReviewerOverride(profile, [first, { ...second, ...edit }], key), /no longer available/)
  }
  profile.otherCli = { codex: { model: 'changed' } }
  assert.throws(() => chatReviewerOverride(profile, entries, choices[0]!.key), /no longer available/)
  profile.reviewerOverride = true
  profile.reviewerEntries = [second]
  assert.throws(() => chatReviewerOverride(profile, entries, key), /no longer available/)
  assert.equal(chatReviewerChoices(profile, entries).length, 1)
  profile.reviewerEntries = []
  assert.deepEqual(chatReviewerChoices(profile, entries), [])
})
