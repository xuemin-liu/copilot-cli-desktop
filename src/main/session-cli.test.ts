import {
  CliDisabledError,
  SESSION_CLIS,
  defaultSessionCli,
  disabledCliList,
  validateDisabledClis,
  validateReviewerChoices,
} from './session-cli.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_REVIEWER_CLIS, normalizeReviewerClis, otherCliLaunchKey } from './session-cli.js'

test('the launch key changes when a tab restarts as another version, so the sidebar reads the fresh lookup', () => {
  const before = otherCliLaunchKey([{ cli: 'claude', cliVersion: '2.1.0' }, { cli: 'claude', cliVersion: '2.1.0' }])
  const restarted = otherCliLaunchKey([{ cli: 'claude', cliVersion: '2.1.5' }, { cli: 'claude', cliVersion: '2.1.0' }])
  assert.notEqual(restarted, before)
  assert.notEqual(otherCliLaunchKey([{ cli: 'claude', cliVersion: '2.1.0' }, { cli: 'codex', cliVersion: '0.50.0' }]), otherCliLaunchKey([{ cli: 'claude', cliVersion: '2.1.0' }]))
})

test('the launch key ignores Copilot tabs and tab order, and is empty without another CLI', () => {
  assert.equal(otherCliLaunchKey([{ cliVersion: '1.0.82' }]), '')
  assert.equal(
    otherCliLaunchKey([{ cli: 'codex', cliVersion: '0.50.0' }, { cliVersion: '1.0.82' }, { cli: 'claude', cliVersion: '2.1.0' }]),
    otherCliLaunchKey([{ cli: 'claude', cliVersion: '2.1.0' }, { cli: 'codex', cliVersion: '0.50.0' }]),
  )
})

test('legacy reviewer CLI normalization preserves canonical order and deduplicates', () => {
  assert.deepEqual(normalizeReviewerClis(undefined), DEFAULT_REVIEWER_CLIS)
  assert.deepEqual(normalizeReviewerClis([]), DEFAULT_REVIEWER_CLIS)
  assert.deepEqual(normalizeReviewerClis(['unknown-cli', 42]), DEFAULT_REVIEWER_CLIS)
  assert.deepEqual(
    normalizeReviewerClis(['antigravity', 'codex', 'claude', 'codex', 'copilot']),
    ['copilot', 'claude', 'codex', 'antigravity'],
  )
})

test('disabled CLIs default to none, keep all four disabled and reject malformed edits', () => {
  for (const value of [null, 'copilot', ['unknown'], ['codex', 1]]) {
    assert.deepEqual(disabledCliList(value), [])
    assert.throws(() => validateDisabledClis(value))
  }
  assert.throws(() => validateDisabledClis(['codex', 'codex']))
  assert.deepEqual(validateDisabledClis([...SESSION_CLIS].reverse()), SESSION_CLIS)
})

test('New session skips missing and disabled choices without changing discovery data', () => {
  const choices = SESSION_CLIS.map(cli => ({ cli, label: cli, version: null, error: cli === 'claude' ? 'missing' : null }))
  assert.equal(defaultSessionCli(choices, []), 'copilot')
  assert.equal(defaultSessionCli(choices, ['copilot']), 'codex')
  assert.equal(defaultSessionCli(choices, SESSION_CLIS), undefined)
  assert.equal(choices[0]?.error, null)
})

test('disabled reviewer rows can be retained but cannot be added or reassigned', () => {
  const saved = [{ id: 'one', cli: 'claude' as const }]
  validateReviewerChoices(['claude'], saved, saved)
  validateReviewerChoices(['claude'], [], saved)
  assert.throws(() => validateReviewerChoices(['claude'], saved, []), CliDisabledError)
  assert.throws(() => validateReviewerChoices(['claude'], saved, [{ id: 'one', cli: 'codex' }]), CliDisabledError)
})
