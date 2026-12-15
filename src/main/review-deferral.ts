/**
 * Opt-in deferral of minor review findings once a review has gone on for N rounds (Settings → Reviewers). Off, nothing
 * here is used and every prompt reads as before. On, from round N a reviewer may record eligible minor points as
 * follow-ups in its own verdict instead of holding the review open for them. Reaching N never approves a pull request or
 * closes a meeting by itself: approval and the close vote work exactly as before.
 *
 * No `node:` imports: the renderer's Settings page uses the limits.
 */

export const DEFAULT_MINOR_DEFERRAL_ROUNDS = 6
export const MIN_MINOR_DEFERRAL_ROUNDS = 1
export const MAX_MINOR_DEFERRAL_ROUNDS = 20

export function isMinorDeferralRounds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_MINOR_DEFERRAL_ROUNDS && value <= MAX_MINOR_DEFERRAL_ROUNDS
}

/** The threshold in force: null while the setting is off. */
export function minorDeferralRounds(settings: { minorFindingDeferral: boolean; minorFindingDeferralRounds: number }): number | null {
  return settings.minorFindingDeferral ? settings.minorFindingDeferralRounds : null
}

/** Deferral applies in round `round` (1-based, counting review rounds) once it has reached the threshold. */
export function minorDeferralActive(afterRounds: number | null | undefined, round: number): boolean {
  return typeof afterRounds === 'number' && round >= afterRounds
}

/** What may be deferred, what never may, and how a deferral is written. Shared by pull request reviews and meetings. */
export function minorDeferralRules(round: number): string[] {
  return [
    'Only minor points may be deferred: cosmetic, naming, readability or minor cleanup items. Whatever their label (Nit or Non-blocking), never defer anything with a correctness, reliability, resource-leak, security, privacy, data-loss, compatibility or contract, or test-coverage impact, any user-visible text or documented behaviour that is wrong, anything Blocking, or anything whose severity you are unsure of: those stay open findings, handled as usual.',
    `Record each deferred point on its own line as \`Follow-up: <what> — <why it can wait> (deferred at round ${round})\`. A follow-up is not fixed and not dropped: it stays on the record. Do not put a severity label in a Follow-up line (no Blocking, Non-blocking or Nit, in bold or followed by a colon).`,
  ]
}

/** The section a hidden pull request reviewer's brief gets while deferral is active. */
export function prReviewerDeferralSection(round: number, afterRounds: number): string {
  return `
## Deferring minor findings (active from round ${afterRounds}; this is round ${round})
${minorDeferralRules(round).map((rule) => `- ${rule}`).join('\n')}
- With no open finding left, post your approval as usual and list the deferred points in it as \`Follow-up:\` lines. Keep severity label words out of the whole approval, including phrases such as "no Blocking issues": the author's tools would read it as open findings.
- With a Blocking or any other finding that may not be deferred, post a findings review as usual. Any eligible minor points go in that same review as \`Follow-up:\` lines; they do not hold the review open.
- Repeat the follow-ups recorded in earlier rounds that are still pending in your next verdict, so they reach your final approval.
- Reaching round ${afterRounds} does not approve the pull request by itself: approve only a head you reviewed with nothing open.
`
}

/**
 * A later round of a pull request review in which deferral no longer applies (the setting was turned off, or its round
 * raised) after an earlier round allowed it: the follow-ups already recorded stay on the record, nothing new is deferred.
 */
export function prReviewerPendingFollowUpsSection(round: number): string {
  return `
## Follow-ups from earlier rounds (round ${round})
- Earlier rounds of this review allowed deferring minor findings, and that no longer applies: do not defer anything new; every finding in this round is handled as usual.
- Any \`Follow-up:\` lines your earlier verdicts on this pull request recorded and that are still pending stay on the record: repeat them in your next verdict, including your approval, so they reach your final one. Keep severity label words out of them and out of the whole approval.
`
}

/** A reviewer's round of a meeting while deferral is active. */
export function meetingReviewDeferralNote(round: number): string {
  return [
    'Deferring minor findings is on for this meeting from now on: record eligible minor points as follow-ups, not as open items.',
    ...minorDeferralRules(round),
  ].join(' ')
}

/** A vote while deferral is active: AGREE may carry follow-ups; anything that may not be deferred is still an objection. */
export function meetingVoteDeferralNote(round: number): string {
  return [
    'Deferring minor findings is on: you may AGREE and add the points you defer as Follow-up lines below it. OBJECT for anything that may not be deferred.',
    ...minorDeferralRules(round),
  ].join(' ')
}

/** The host's digest while deferral is active. */
export const MEETING_HOST_DEFERRAL_NOTE = 'Deferring minor findings is on: when only deferred minor points (Follow-up lines) remain, you may propose to close, listing those follow-ups in the agreed items so they stay on the record. Anything else a reviewer raised is still handled as usual.'
