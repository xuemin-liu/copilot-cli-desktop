import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { normalizeDesktopConfig, DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { agreedMessage, digestMessage, postMessage, voteMessage } from './meeting-messages.js'
import { isItemExplicitApproval } from './pr-forge-evidence.js'
import { buildReviewerBrief } from './pr-temp-reviewers.js'
import {
  DEFAULT_MINOR_DEFERRAL_ROUNDS, isMinorDeferralRounds, minorDeferralActive, minorDeferralRounds,
} from './review-deferral.js'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const TOOLS_DIR = resolve('resources', 'pr-workflows')

test('minor-finding deferral is off by default, opt-in, and applies from the configured round on', () => {
  assert.equal(DEFAULT_DESKTOP_CONFIG.minorFindingDeferral, false)
  assert.equal(DEFAULT_DESKTOP_CONFIG.minorFindingDeferralRounds, DEFAULT_MINOR_DEFERRAL_ROUNDS)
  assert.equal(DEFAULT_MINOR_DEFERRAL_ROUNDS, 6)
  assert.equal(minorDeferralRounds(DEFAULT_DESKTOP_CONFIG), null)
  const on = normalizeDesktopConfig({ minorFindingDeferral: true, minorFindingDeferralRounds: 4 })
  assert.equal(minorDeferralRounds(on), 4)
  for (const value of [0, 21, 2.5, '6', null]) {
    assert.equal(normalizeDesktopConfig({ minorFindingDeferral: true, minorFindingDeferralRounds: value }).minorFindingDeferralRounds, 6, String(value))
    assert.equal(isMinorDeferralRounds(value), false)
  }
  assert.equal(normalizeDesktopConfig({ minorFindingDeferral: 'yes' }).minorFindingDeferral, false)
  assert.equal(minorDeferralActive(null, 99), false)
  assert.equal(minorDeferralActive(6, 5), false)
  assert.equal(minorDeferralActive(6, 6), true, 'in round six itself, without a seventh')
  assert.equal(minorDeferralActive(6, 7), true)
})

const brief = (round: number, minorDeferralRounds?: number | null) => buildReviewerBrief({
  tag: '[Codex CLI]', repository: 'o/r', prLabel: 'PR #1', prNumber: 1, prUrl: 'https://github.com/o/r/pull/1', round,
  head: HEAD, base: BASE, marker: '🤖 ', ...(minorDeferralRounds === undefined ? {} : { minorDeferralRounds }),
})

test('a hidden PR reviewer is told about deferral only from the configured round on', () => {
  assert.doesNotMatch(brief(6), /Deferring minor findings/, 'no setting')
  assert.doesNotMatch(brief(9, null), /Deferring minor findings/, 'setting off')
  assert.doesNotMatch(brief(5, 6), /Deferring minor findings/, 'below the threshold')
  const active = brief(6, 6)
  assert.match(active, /## Deferring minor findings \(active from round 6; this is round 6\)/)
  assert.match(active, /`Follow-up: <what> — <why it can wait> \(deferred at round 6\)`/)
  assert.match(active, /never defer anything with a correctness, reliability, resource-leak, security, privacy, data-loss/)
  assert.match(active, /With a Blocking or any other finding that may not be deferred, post a findings review as usual/)
  assert.match(active, /Keep severity label words out of the whole approval/)
  assert.match(active, /does not approve the pull request by itself/)
  assert.match(brief(8, 6), /this is round 8/)
  // An earlier round allowed deferral; this one no longer does (turned off, or its round raised): the recorded
  // follow-ups are carried forward, and nothing new is deferred.
  const seen = (round: number, minorDeferralRounds: number | null) => buildReviewerBrief({
    tag: '[Codex CLI]', repository: 'o/r', prLabel: 'PR #1', prNumber: 1, prUrl: null, round, head: HEAD, base: BASE, marker: '🤖 ',
    minorDeferralRounds, minorDeferralSeen: true,
  })
  for (const later of [seen(7, null), seen(7, 8)]) {
    assert.doesNotMatch(later, /## Deferring minor findings/)
    assert.match(later, /## Follow-ups from earlier rounds \(round 7\)/)
    assert.match(later, /do not defer anything new/)
    assert.match(later, /repeat them in your next verdict, including your approval/)
    assert.match(later, /Every open finding holds approval[^.]*carry it forward as an existing follow-up/)
  }
  assert.match(seen(7, 6), /## Deferring minor findings/, 'still active: the usual section')
  assert.doesNotMatch(brief(7, null), /Follow-ups from earlier rounds/, 'never active: nothing about follow-ups')
})

test('meeting messages carry the deferral notes only while it applies', () => {
  const host = { title: 'host', folder: null }
  const folder = join('C:', 'm', 'K7QF')
  const plain = [
    postMessage({ id: 'K7QF', round: 2, topic: 't', host, post: 'p', folder, hasChanges: false, previousReplies: true, joinedLate: false }),
    voteMessage({ id: 'K7QF', round: 3, host, summary: 's', folder, joinedLate: false }),
    digestMessage({ id: 'K7QF', round: 2, vote: false, folder, replies: [], late: [] }),
    agreedMessage('K7QF', 3, 1, folder),
  ]
  for (const text of plain) assert.doesNotMatch(text, /Deferring minor findings|Follow-up/)
  assert.match(postMessage({ id: 'K7QF', round: 6, topic: 't', host, post: 'p', folder, hasChanges: false, previousReplies: true, joinedLate: false, deferral: true }),
    /Deferring minor findings is on for this meeting[^\n]*\(deferred at round 6\)/)
  const vote = voteMessage({ id: 'K7QF', round: 7, host, summary: 's', folder, joinedLate: false, deferral: true })
  assert.match(vote, /you may AGREE and add the points you defer as Follow-up lines below it\. OBJECT for anything that may not be deferred/)
  assert.ok(vote.indexOf('Deferring minor') < vote.indexOf('-----'), 'the note is the desktop\'s, above the host\'s material')
  assert.match(digestMessage({ id: 'K7QF', round: 6, vote: false, folder, replies: [], late: [], deferral: true }), /you may propose to close, listing those follow-ups/)
  assert.match(agreedMessage('K7QF', 7, 2, folder, true), /Follow-up lines the reviewers added to their votes are in .*round-7.replies\.md/)
})

test('an approval with follow-ups still counts in every classifier; a severity label anywhere in it does not', async () => {
  const { hasAffirmativeFindingLabel, isExplicitTextApprovalForRevision } = await import(pathToFileURL(join(TOOLS_DIR, 'pr-forge.mjs')).href) as {
    hasAffirmativeFindingLabel(body: string): boolean
    isExplicitTextApprovalForRevision(item: { body: string }, head: string, base: string, requireExplicitBase?: boolean): boolean
  }
  const approval = (lines: string[]) => [`Approved at ${HEAD}`, '', '[Codex CLI]', '', ...lines, '', `Reviewed base: ${BASE}`].join('\n')
  const withFollowUps = approval([
    'Typecheck and tests pass.',
    'Follow-up: rename `x` to `count` — cosmetic, no behaviour change (deferred at round 6)',
    '- Follow-up: wrap the long line in config.ts — readability only (deferred at round 6)',
  ])
  const forge = (body: string) => isExplicitTextApprovalForRevision({ body }, HEAD, BASE)
  const desktop = (body: string) => isItemExplicitApproval({ kind: 'issue', id: 1, user: 'me', userId: 1, body, commitId: null, createdAtMs: 0 }, HEAD, BASE, false)
  assert.equal(forge(withFollowUps), true, 'pr-forge.mjs')
  assert.equal(desktop(withFollowUps), true, 'Desktop seat verification')
  assert.equal(hasAffirmativeFindingLabel('Follow-up: rename x — cosmetic (deferred at round 6)'), false, 'pr-approve.mjs accepts the note')
  for (const open of [
    'Follow-up: **Nit** rename x — cosmetic (deferred at round 6)',
    'No **Blocking** issues remain.',
    'Non-blocking: the error message is wrong',
    'Blocking: the logout race is still open',
  ]) {
    const body = approval(['Typecheck and tests pass.', open])
    assert.equal(forge(body), false, `pr-forge.mjs: ${open}`)
    assert.equal(desktop(body), false, `Desktop: ${open}`)
    assert.equal(hasAffirmativeFindingLabel(open), true, `pr-approve.mjs: ${open}`)
  }
  // A findings review that also defers a minor point is still not an approval.
  const mixed = ['[Codex CLI]', '', '**Blocking**: the logout race is still open.', '', 'Follow-up: rename x — cosmetic (deferred at round 6)'].join('\n')
  assert.equal(forge(mixed), false)
  assert.equal(desktop(mixed), false)
})
