import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { GitRunner, resolveGitExecutable } from './git-runner.js'
import { MeetingTurnReader } from './meeting-turns.js'
import { PR_APPROVAL_GATE, REGRESSION_ATTRIBUTION, REPEATED_CLAIMS, REVIEW_DISCOVERY, REVIEW_SEVERITY } from './review-guidance.js'
import {
  githubPullUrlKey,
  inspectReviewCommitAgentConfigs,
  makeReviewerArea,
  planReviewerArea,
  prepareAgnosticReviewWorktree,
  refreshAgnosticReviewWorktree,
  removeReviewerArea,
  reviewCheckoutState,
} from './pr-review-launch.js'
import { ReviewReservations } from './pr-review-reservations.js'
import {
  buildCopilotOneShotReviewerArgs,
  buildOtherCliReviewerCliArgs,
  otherCliReviewerOneShot,
  claudeBypassesPermissions,
  claudeTrustFolderForCheckout,
  interactiveSeatsToReconcile,
  isRecoveryReplay,
  buildReviewerBrief,
  cleanupReviewerSeatCredentials,
  parseAnyPullRequestInput,
  prReviewAndFixRequest,
  reconcileSeatWithEvidenceLoader,
  recoverSweptReviewerCredentials,
  repositoryLabelFromOrigin,
  resolveCopilotReviewerPreset,
  resolveOtherCliReviewerArgs,
  reviewerHelperDirAccess,
  shutdownActiveReviewerSeats,
  snapshotReviewerSeats,
  submitSeatReceipt,
  TempReviewerRegistry,
  type TempReviewerSeat,
  discloseAgentConfigs,
  undisclosedAgentConfigs,
} from './pr-temp-reviewers.js'

const HEAD = 'a'.repeat(40)
const HEAD2 = 'c'.repeat(40)
const BASE = 'b'.repeat(40)

import { sessionCliLabel, type ReviewerCli } from './session-cli.js'
import type { ResolvedReviewer } from './reviewer-settings.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'

const resolvedReviewers = (clis: readonly ReviewerCli[]): ResolvedReviewer[] => clis.map((cli) => {
  const name = sessionCliLabel(cli)
  const identity = { id: cli, name, label: name }
  return cli === 'copilot'
    ? { ...identity, cli, launch: DEFAULT_SESSION_LAUNCH_CONFIG, permissionPreset: 'full-access' }
    : { ...identity, cli, config: {} }
})

function wakeRound() {
  const registry = new TempReviewerRegistry()
  const { group } = registry.createGroup({
    hostTabId: 'host', hostSessionId: 'session', profileId: 'p', projectPath: '.', repository: 'one/two',
    prNumber: 1, prUrl: null, prLabel: 'PR #1', head: HEAD, base: BASE, origin: 'https://github.com/one/two',
    reviewers: resolvedReviewers(['claude', 'codex']), allowAll: false,
  })
  const offer = () => registry.offerWake(group.id, group.round)
  return { registry, group, offer, first: group.requiredSeats.get('claude')!, last: group.requiredSeats.get('codex')! }
}

test('PR wake ignores partial success, latches before curl connects and re-arms through same-round retries', async () => {
  const { registry, group, offer, first, last } = wakeRound()
  const signal = new AbortController().signal
  const initial = offer()!
  group.stage = 'active'
  registry.recordSeatOutcome(first, 'approved')
  assert.equal(initial.ready, false)
  registry.recordSeatOutcome(last, 'failed')
  assert.match((await initial.watch(signal))!, /pr_reviewers_wait/)
  assert.equal(registry.allSeatsSettledForRound(group), true)
  const retry = offer()!
  const result = retry.watch(signal)
  registry.wakeAll()
  assert.equal(retry.ready, false)
  registry.resetSeatGeneration(group.id, last.id)
  assert.equal(retry.ready, false)
  registry.recordSeatOutcome(last, 'failed')
  assert.match((await result)!, /pr_reviewers_wait/)
  const retryAgain = offer()!
  registry.resetSeatGeneration(group.id, last.id)
  registry.recordSeatOutcome(last, 'approved')
  assert.equal(retryAgain.ready, true)
  assert.equal(offer(), null)
  assert.equal(group.lastObservedHostSettledKey, null)
})

test('PR wake observes launch failure, attention and dismissal even with another seat running', () => {
  const { registry, group, offer, first, last } = wakeRound()
  const launch = offer()!
  registry.recordSeatOutcome(first, 'incomplete')
  assert.equal(launch.ready, true)
  group.stage = 'active'
  const active = offer()!
  last.needsAttention = true
  registry.wakeAll()
  assert.equal(active.ready, true)
  const dismissal = offer()!
  registry.dismissSeat(group.id, first.id)
  assert.equal(dismissal.ready, true)
  assert.equal(registry.allSeatsSettledForRound(group), false)
  const stop = offer()!
  registry.endGroup(group.id, 'stopped')
  assert.equal(stop.ready, true)
  registry.forgetEnded(group.id)
  assert.equal(registry.lookupWake(stop.key), null)
})

test('a stopped tab wakes the author immediately and remains eligible for Retry after settlement', () => {
  const { registry, group, offer, first, last } = wakeRound()
  group.stage = 'active'
  const active = offer()!
  registry.revokeSeat(first, 'stopped', 'Reviewer tab was closed.')
  assert.equal(active.ready, true)
  const remaining = offer()!
  registry.recordSeatOutcome(last, 'approved')
  assert.equal(remaining.ready, true)
  const retry = offer()
  assert.ok(retry)
  registry.resetSeatGeneration(group.id, first.id)
  assert.equal(retry.ready, false)
  registry.recordSeatOutcome(first, 'approved')
  assert.equal(retry.ready, true)
  assert.equal(offer(), null)
})

test('an otherwise settled round still offers a wake for a force-skipped seat until Dismiss', () => {
  const { registry, group, offer, first, last } = wakeRound()
  group.stage = 'active'
  registry.recordSeatOutcome(first, 'approved')
  registry.advanceRound(group.id, HEAD2, BASE, 'new head', { force: true })
  registry.recordSeatOutcome(last, 'approved')
  assert.equal(registry.allSeatsSettledForRound(group), true)
  assert.deepEqual([...group.skippedSeatsForHead], [last.id])
  const pending = offer()
  assert.ok(pending)
  registry.dismissSeat(group.id, last.id)
  assert.equal(pending.ready, true)
  assert.equal(offer(), null)
})

test('PR wake handles supersession, duplicate commands and a disconnected watcher', async () => {
  const { registry, group, offer } = wakeRound()
  const wake = offer()!
  const gone = new AbortController()
  const first = wake.watch(gone.signal)
  const second = wake.watch(gone.signal)
  assert.match((await first)!, /superseded/)
  gone.abort()
  assert.equal(await second, null)
  assert.equal(wake.watching, false)
  const again = wake.watch(new AbortController().signal)
  registry.advanceRound(group.id, HEAD2, BASE, 'new head', { force: true })
  assert.match((await again)!, /superseded/)
  assert.notEqual(offer()!.key, wake.key)
  assert.equal(registry.lookupWake(wake.key), null)
})

test('the PR registry preserves a Linux worktree path on Windows, including its case', () => {
  const projectPath = '/home/test/App.worktrees/Fix feature'
  const { group } = new TempReviewerRegistry().createGroup({
    hostTabId: 'host', hostSessionId: 'session', profileId: 'p', projectPath, wsl: true, repository: 'one/two',
    prNumber: 1, prUrl: null, prLabel: 'PR #1', head: HEAD, base: BASE, origin: 'https://github.com/one/two',
    reviewers: resolvedReviewers(['codex']), allowAll: false,
  })
  assert.equal(group.projectPath, projectPath)
  group.stage = 'active'
  const seat = group.requiredSeats.get('codex')!
  seat.lifecycle = 'running'
  // Between POST visibility and acknowledgement a native interactive poll
  // would claim this running Codex seat before Linux could store the receipt.
  assert.deepEqual(interactiveSeatsToReconcile([group]), [])
  assert.equal(interactiveSeatsToReconcile([{ ...group, wsl: false }])[0]?.seat, seat)
})

test('a managed follow-up uses the previous completed revision of that seat, never the author summary', () => {
  const { registry, group, first, last } = wakeRound()
  group.stage = 'active'
  const brief = (seat: TempReviewerSeat, forceFullDiff = false) => buildReviewerBrief({
    ...group, tag: seat.tag, priorHead: seat.priorHead ?? null, forceFullDiff,
  })
  assert.doesNotMatch(brief(first), /merge-base --is-ancestor/)
  for (const seat of [first, last]) {
    seat.checkedOut = HEAD
    seat.checkedOutBase = BASE
  }
  registry.recordSeatOutcome(first, 'findings')
  registry.recordSeatOutcome(last, 'timed-out')
  registry.advanceRound(group.id, HEAD2, BASE, 'Fixed everything')
  assert.deepEqual(group.roundHistory.map(entry => entry.head), [HEAD2])
  assert.ok(brief(first).includes(`git merge-base --is-ancestor ${HEAD} ${HEAD2}`))
  assert.ok(brief(first).includes(`git diff ${HEAD}..${HEAD2}`))
  assert.ok(brief(first).includes(`git diff ${BASE}...${HEAD2}`))
  for (const full of [brief(last), brief(first, true)]) {
    assert.match(full, /Reassess the full diff/)
    assert.doesNotMatch(full, /merge-base --is-ancestor/)
  }
  registry.resetSeatGeneration(group.id, 'claude')
  first.checkedOut = HEAD2
  first.checkedOutBase = BASE
  registry.recordSeatOutcome(first, 'approved')
  registry.recordSeatOutcome(last, 'findings') // stale checkout
  const third = 'd'.repeat(40)
  registry.advanceRound(group.id, third, BASE, 'Second fix')
  assert.ok(brief(first).includes(`git diff ${HEAD2}..${third}`))
  assert.doesNotMatch(brief(last), /merge-base --is-ancestor/)
})

test('a changed base, skipped or unfinished round cannot supply a previous head', () => {
  for (const outcome of ['failed', 'incomplete', 'running', 'skipped', 'base moved'] as const) {
    const { registry, group, first, last } = wakeRound()
    group.stage = 'active'
    first.checkedOut = HEAD
    first.checkedOutBase = BASE
    if (outcome === 'skipped') group.skippedSeatsForHead.add(first.id)
    first.lifecycle = outcome === 'base moved' || outcome === 'skipped' ? 'approved' : outcome
    registry.recordSeatOutcome(last, 'failed')
    registry.advanceRound(group.id, HEAD2, outcome === 'base moved' ? 'd'.repeat(40) : BASE, 'Updated', { force: true })
    assert.equal(first.priorHead, null, outcome)
  }
})

test('all temporary modes keep validation and describe evidence, budget and per-attempt reporting', () => {
  for (const mode of ['quick', 'verified', 'deep'] as const) {
    const brief = buildReviewerBrief({
      tag: '[Codex CLI]', repository: 'one/two', prLabel: 'PR #1', prNumber: 1, prUrl: null, marker: '🤖 ',
      head: HEAD, base: BASE, verificationMode: mode, verificationAttempt: '0123456789abcdef', timeoutMs: 90_000,
      prToolsDir: '/app/tools', seatReceiptConfigPath: '/helper/seat-receipt.json',
    })
    assert.match(brief, /90 second budget/)
    assert.match(brief, /pr-verify.mjs" 0123456789abcdef report/)
    assert.match(brief, /typecheck, build and relevant tests/)
    assert.match(brief, /try to disprove/)
    assert.ok(brief.includes(REVIEW_DISCOVERY) && brief.includes(REGRESSION_ATTRIBUTION))
    for (const rule of [REVIEW_SEVERITY, REPEATED_CLAIMS, PR_APPROVAL_GATE]) assert.equal(brief.split(rule).length, 2, rule)
    assert.match(brief, /Test-confirmed.*Reproduced.*Code-proven/)
    assert.equal(brief.includes('prepare base'), mode !== 'quick')
    assert.equal(brief.includes('runtime, functional and integration'), mode === 'deep')
    assert.match(brief, /Never bypass restrictions/)
  }
})

test('progress is display-only, sequenced, frozen on settlement and invalidated before handovers', async () => {
  let clock = 2000
  const registry = new TempReviewerRegistry(() => clock)
  const { group } = registry.createGroup({
    hostTabId: null, hostSessionId: null, profileId: 'p', projectPath: '.', repository: 'one/two',
    prNumber: 1, prUrl: null, prLabel: 'PR #1', head: HEAD, base: BASE, origin: 'https://github.com/one/two',
    reviewers: resolvedReviewers(['copilot']), allowAll: false, verificationMode: 'deep',
  })
  const seat = group.requiredSeats.get('copilot')!
  const view = () => registry.views()[0]!.seats[0]!.verification
  const progress = { sequence: 2, identified: 1, verifying: 1, confirmed: 0, disproved: 0, inconclusive: 0, tests: [] }
  seat.verification = { id: 'first' }
  assert.equal(registry.recordProgress(seat, 'first', progress), false, 'no consent')
  group.consentGranted = true
  group.stage = 'active'
  seat.lifecycle = 'running'
  seat.seatReceiptTokenHash = 'hash'
  const signature = registry.settledStateKey(group)
  const abort = new AbortController()
  const wait = registry.waitForChange(5000, abort.signal)
  assert.equal(registry.recordProgress(seat, 'wrong', progress), false)
  assert.equal(registry.recordProgress(seat, 'first', progress), true)
  assert.equal(registry.recordProgress(seat, 'first', { ...progress, sequence: 1 }), false)
  assert.equal(registry.recordProgress(seat, 'first', progress), false)
  assert.deepEqual(view()?.report, progress)
  assert.equal(registry.views()[0]?.verificationMode, 'deep')
  assert.equal(registry.settledStateKey(group), signature)
  assert.doesNotMatch(registry.statusPayload(group), /identified|verifying|tokens|verification/)
  assert.equal(seat.submittedReceipt, null)
  assert.equal(registry.allApprovedCurrentHead(group), false)
  abort.abort()
  assert.equal(await wait, 'aborted', 'progress never woke the host')
  const previous = snapshotReviewerSeats([group])
  const generation = seat.generation
  registry.advanceRound(group.id, HEAD2, BASE, 'new head', { force: true })
  assert.equal(seat.generation, generation)
  assert.equal(view(), undefined, 'old progress cleared synchronously on in-place reuse')
  assert.equal(seat.seatReceiptTokenHash, null)
  seat.verification = { id: 'next' }
  let stopped = false
  await shutdownActiveReviewerSeats(previous, null, async () => { stopped = true })
  assert.equal(stopped, false, 'old shutdown did not reach new attempt')
  assert.equal(registry.recordProgress(seat, 'first', progress), false)
  assert.equal(registry.recordProgress(seat, 'next', progress), true)
  registry.recordSeatOutcome(seat, 'incomplete')
  assert.equal(registry.recordProgress(seat, 'next', { ...progress, sequence: 3 }), false)
  assert.equal(view()?.endedAt, 2000)
  registry.resetSeatGeneration(group.id, seat.id, { keepArea: true })
  assert.equal(view(), undefined)
  seat.verification = { id: 'retry' }
  assert.equal(registry.recordProgress(seat, 'next', progress), false)
  assert.equal(registry.recordProgress(seat, 'retry', progress), true)
  clock = 3000
  registry.endGroup(group.id, 'stopped', null)
  assert.equal(view()?.endedAt, 3000)
  assert.deepEqual(view()?.report, progress)
  assert.equal(registry.recordProgress(seat, 'retry', { ...progress, sequence: 3 }), false)
})

test('a failed verification folder discloses the limitation and keeps reporting available', () => {
  const brief = buildReviewerBrief({
    tag: '[Codex CLI]', repository: 'one/two', prLabel: 'PR #1', prNumber: 1, prUrl: null, marker: '🤖 ',
    head: HEAD, base: BASE, verificationAttempt: '0123456789abcdef', prToolsDir: '/app/tools',
    verificationWarning: 'Temporary tests are unavailable.',
  })
  assert.match(brief, /Temporary tests are unavailable. Disclose this limitation/)
  assert.doesNotMatch(brief, /prepare head|prepare base/)
  assert.match(brief, /0123456789abcdef report/)
})

test('reviewer model versions and counts do not become PR targets', () => {
  for (const clause of [
    'with codex gpt-6.3-astra high and claude code cli with fable 5.2', 'with 2 codex reviewers', 'using claude-sonnet-4-6',
    'with Codex CLI (gpt-6.3-astra, high effort)', 'with Claude Code (claude-fable-5-2)',
    'with Codex CLI (gpt-6.3-astra, high effort), Claude Code (claude-fable-5-2)',
    'with Codex CLI (gpt-6.3-astra, high effort) and Claude Code (claude-fable-5-2).',
    ...['.', ',', '!', '?'].map(mark => 'with Claude Code (claude-fable-5-2)' + mark),
  ]) {
    assert.deepEqual(prReviewAndFixRequest('review and fix PR 42 ' + clause), { number: 42, repository: null })
    assert.deepEqual(prReviewAndFixRequest('/review-and-fix-pr ' + clause), { number: null, repository: null })
    assert.deepEqual(prReviewAndFixRequest('review and fix my PR ' + clause), { number: null, repository: null })
    assert.deepEqual(prReviewAndFixRequest('review and fix https://github.com/o/r/pull/42 ' + clause), { number: 42, repository: 'o/r' })
  }
  for (const text of [
    'PR 42 with codex and PR 43', 'PR 42 with codex 43', 'PR 42 43 with codex', 'PR 42 with codex, not claude',
    'PR 42 with Codex CLI (PR 43)', 'PR 42 with Codex CLI (PR 43).', 'PR 42 with Claude Code (43)', 'PR 42 with Codex CLI (gpt-6.3-astra, 43)',
  ]) {
    assert.equal(prReviewAndFixRequest('review and fix ' + text), null)
  }
})

test('parseAnyPullRequestInput, repositoryLabelFromOrigin, and prReviewAndFixRequest work across Gitea, GitLab, GitHub, and plain numbers', () => {
  assert.deepEqual(
    parseAnyPullRequestInput('http://omaha:3001/daq/daq-service/pulls/12'),
    {
      number: 12,
      prLabel: 'PR #12',
      prUrl: 'http://omaha:3001/daq/daq-service/pulls/12',
      repository: 'omaha:3001/daq/daq-service',
    },
  )
  assert.deepEqual(
    parseAnyPullRequestInput('https://gitlab.example.com/team/sub/project/-/merge_requests/7'),
    {
      number: 7,
      prLabel: 'MR !7',
      prUrl: 'https://gitlab.example.com/team/sub/project/-/merge_requests/7',
      repository: 'gitlab.example.com/team/sub/project',
    },
  )
  assert.deepEqual(
    parseAnyPullRequestInput('https://github.com/octo/demo/pull/99'),
    {
      number: 99,
      prLabel: 'PR #99',
      prUrl: 'https://github.com/octo/demo/pull/99',
      repository: 'octo/demo',
    },
  )
  assert.deepEqual(parseAnyPullRequestInput('!14'), { number: 14, prLabel: 'MR !14', prUrl: null, repository: null })
  assert.deepEqual(parseAnyPullRequestInput('42'), { number: 42, prLabel: 'PR #42', prUrl: null, repository: null })
  assert.throws(() => parseAnyPullRequestInput('http://user:secret@omaha:3001/org/repo/pulls/12'), /embedded credentials/)
  assert.throws(() => parseAnyPullRequestInput('https://github.com/octo/demo/pull/0'), /Invalid pull request number/)
  assert.throws(() => parseAnyPullRequestInput('https://gitlab.example.com/team/project/-/merge_requests/0'), /Invalid merge request number/)
  assert.throws(() => parseAnyPullRequestInput('http://omaha:3001/daq/daq-service/0'), /Invalid pull request number/)

  assert.equal(repositoryLabelFromOrigin('http://omaha:3001/daq/daq-service.git', 'fallback'), 'omaha:3001/daq/daq-service')
  assert.equal(repositoryLabelFromOrigin('git@omaha.local:daq/daq-service.git', 'fallback'), 'omaha.local/daq/daq-service')
  assert.equal(repositoryLabelFromOrigin('https://github.com/octo/demo.git', 'fallback'), 'octo/demo')
  assert.equal(repositoryLabelFromOrigin('file:///path/to/repo.git', 'local-repo'), 'local-repo')
  assert.equal(repositoryLabelFromOrigin('', 'local-repo'), 'local-repo')

  assert.deepEqual(prReviewAndFixRequest('/review-and-fix-pr'), { number: null, repository: null })
  assert.deepEqual(prReviewAndFixRequest('/review-and-fix-pr 18'), { number: 18, repository: null })
  assert.deepEqual(prReviewAndFixRequest('review and fix PR 42'), { number: 42, repository: null })
  assert.deepEqual(prReviewAndFixRequest('review and fix MR !7'), { number: 7, repository: null })
  assert.deepEqual(prReviewAndFixRequest('please review and fix my PR'), { number: null, repository: null })
  assert.deepEqual(
    prReviewAndFixRequest('start temp reviewers and fix https://github.com/octo/demo/pull/99'),
    { number: 99, repository: 'octo/demo' },
  )
  assert.deepEqual(
    prReviewAndFixRequest('review and fix http://omaha:3001/daq/daq-service/pulls/12'),
    { number: 12, repository: 'omaha:3001/daq/daq-service', prUrl: 'http://omaha:3001/daq/daq-service/pulls/12' },
  )
  assert.deepEqual(
    prReviewAndFixRequest('/review-and-fix-pr 18 focus on edge cases'),
    { number: 18, repository: null },
  )
  assert.deepEqual(
    prReviewAndFixRequest('/review-and-fix-pr http://omaha:3001/daq/daq-service/pulls/12 and check tests'),
    { number: 12, repository: 'omaha:3001/daq/daq-service', prUrl: 'http://omaha:3001/daq/daq-service/pulls/12' },
  )
  assert.deepEqual(
    prReviewAndFixRequest('review and fix PR 42 and make sure tests pass'),
    { number: 42, repository: null },
  )

  // Plain single-role commands and malformed/ambiguous targets must be rejected
  assert.equal(prReviewAndFixRequest('review PR 42'), null)
  assert.equal(prReviewAndFixRequest('fix PR 42'), null)
  assert.equal(prReviewAndFixRequest('do not review and fix PR 42'), null)
  assert.equal(prReviewAndFixRequest('review and fix PR 42 and PR 43'), null)
  assert.equal(prReviewAndFixRequest('/review-and-fix-pr 18 19'), null)
  assert.equal(prReviewAndFixRequest('/review-and-fix-pr foo'), null)
  assert.equal(prReviewAndFixRequest('/review-and-fix-pr 0'), null)
  assert.equal(prReviewAndFixRequest('review and fix 2 bugs'), null)
})

test('the brief names the local commit and the base\'s instruction files only when the worktree has them', () => {
  const options = { tag: '[Codex CLI]', repository: 'o/r', prLabel: 'PR #1', prNumber: 1, prUrl: 'https://github.com/o/r/pull/1', round: 1, head: HEAD, base: BASE, marker: '🤖 ' }
  const commit = 'c'.repeat(40)
  const swapped = buildReviewerBrief({ ...options, tip: { commit, files: ['AGENTS.md'] } })
  assert.ok(swapped.includes(`verify \`git rev-parse HEAD\` equals \`${commit}\``))
  assert.ok(swapped.includes('"AGENTS.md"') && swapped.includes(`git show ${HEAD}:<path>`))
  assert.ok(swapped.includes(`Approved at ${HEAD}`) && !swapped.includes(`Approved at ${commit}`), 'the verdict is about the PR head')
  const plain = buildReviewerBrief({ ...options, tip: { commit: HEAD, files: [] } })
  assert.equal(plain, buildReviewerBrief(options))
  assert.ok(plain.includes(`verify \`git rev-parse HEAD\` equals \`${HEAD}\``))
})

test('buildReviewerBrief instructs every reviewer CLI to run review-pr directly on the remote PR host and never perform local-only review', () => {
  for (const [cli, tag] of [
    ['copilot', '[Copilot CLI]'],
    ['claude', '[Claude Code]'],
    ['codex', '[Codex CLI]'],
    ['antigravity', '[Antigravity CLI]'],
  ] as const) {
    const brief = buildReviewerBrief({
      tag: '[' + sessionCliLabel(cli) + ']',
      repository: 'xuemin-liu/copilot-cli-desktop',
      prLabel: 'PR #322',
      prNumber: 322,
      prUrl: 'https://github.com/xuemin-liu/copilot-cli-desktop/pull/322',
      round: 2,
      head: HEAD,
      base: BASE,
      marker: '🤖 ',
      reviewPrSkillPath: '/app/resources/pr-workflows/skills/review-pr/SKILL.md',
      prToolsDir: '/app/resources/pr-workflows',
      seatStateDir: '/tmp/seat-state',
      checkoutPath: '/tmp/seat-checkout',
      roundHistory: [{ round: 2, head: HEAD, base: BASE, summary: '🤖 Fixed edge case' }],
      seatReceiptConfigPath: '/tmp/seat-receipt.json',
    })
    assert.match(brief, /review-pr\/SKILL\.md/)
    assert.match(brief, /Post all reviews, inline findings, thread replies, and approvals directly onto the PR on its remote host/)
    assert.ok(brief.includes(`Review complete with findings\`, then \`${tag}\`, \`Reviewed head: ${HEAD}\` and \`Reviewed base: ${BASE}\``))
    assert.match(brief, /Use the summary ID for the findings receipt/)
    assert.ok(brief.includes(tag), `brief includes reviewer tag ${tag}`)
    assert.ok(
      brief.includes(`pr-approve.mjs" "https://github.com/xuemin-liu/copilot-cli-desktop/pull/322" 322 ${HEAD} ${BASE}`),
      'passes full PR URL as first argument to pr-approve.mjs when available',
    )
    assert.ok(brief.includes(`\`${tag}\` on its own line, followed by your validation note`), 'documents pr-approve.mjs base-bound tagged format')
    assert.ok(brief.includes('pr-seat-receipt.mjs'), 'documents seat completion receipt helper')
    assert.ok(brief.includes('Prior Round Context'), 'includes prior round summary')
    assert.match(brief, /follow the `review-pr` validation policy when eligible, using Prior Round Context to verify earlier coverage and evidence of unrelated failures/)
    assert.match(brief, /Do NOT start `pr-poll\.mjs --watch-head`/, 'managed single-round brief forbids background poll loop')
    assert.doesNotMatch(brief, /--invert --watch-head --wait/, 'managed single-round brief never gives reviewer a watch-head wait command')
    assert.doesNotMatch(brief, /copilot-pr-reviewer|pr_review\(|pr-review -File/, 'never uses local review endpoints')
  }
  const giteaBrief = buildReviewerBrief({
    tag: '[Claude Code]',
    repository: 'omaha:3001/daq/daq-service',
    prLabel: 'PR #12',
    prNumber: 12,
    prUrl: 'http://omaha:3001/daq/daq-service/pulls/12',
    round: 1,
    head: HEAD,
    base: BASE,
    marker: '🤖 ',
    prToolsDir: '/app/resources/pr-workflows',
  })
  assert.ok(
    giteaBrief.includes(`pr-approve.mjs" "http://omaha:3001/daq/daq-service/pulls/12" 12 ${HEAD} ${BASE}`),
    'self-hosted Gitea brief passes PR URL (not host-prefixed repository label) as first pr-approve.mjs argument',
  )
})

test('resolveCopilotReviewerPreset and resolveOtherCliReviewerArgs apply verified allow-all flags when enabled and respect workspace settings when disabled', () => {
  assert.equal(resolveCopilotReviewerPreset('default', true, 'demo'), 'full-access')
  assert.equal(resolveCopilotReviewerPreset('read-only', true, 'demo'), 'full-access')
  assert.equal(resolveCopilotReviewerPreset('trusted-directory', false, 'demo'), 'trusted-directory')
  assert.throws(() => resolveCopilotReviewerPreset('read-only', false, 'demo'), /Restricted \(read-only\)/)

  assert.deepEqual(
    resolveOtherCliReviewerArgs('claude', { approval: 'plan', model: 'claude-sonnet-5', reasoningEffort: 'max' }, true, '  --dangerously-skip-permissions\n  --model <m>\n  --effort <effort>', 'demo'),
    { configForLaunch: { model: 'claude-sonnet-5', reasoningEffort: 'max' }, allowAllArgs: ['--dangerously-skip-permissions'] },
  )
  assert.deepEqual(
    resolveOtherCliReviewerArgs('claude', undefined, true, '  --permission-mode <mode>', 'demo'),
    { configForLaunch: undefined, allowAllArgs: ['--permission-mode', 'bypassPermissions'] },
  )
  assert.throws(
    () => resolveOtherCliReviewerArgs('claude', undefined, true, null, 'demo'),
    /Could not confirm that this Claude Code installation supports/,
  )

  assert.deepEqual(
    resolveOtherCliReviewerArgs('codex', { approval: 'on-request', sandbox: 'read-only', model: 'gpt-5-codex', reasoningEffort: 'high' }, true, '  --dangerously-bypass-approvals-and-sandbox\n  --model <m>\n  --config <value>', 'demo'),
    { configForLaunch: { model: 'gpt-5-codex', reasoningEffort: 'high' }, allowAllArgs: ['--dangerously-bypass-approvals-and-sandbox'] },
  )
  assert.deepEqual(
    resolveOtherCliReviewerArgs('codex', undefined, true, '  --ask-for-approval <a>\n  --sandbox <s>', 'demo'),
    { configForLaunch: undefined, allowAllArgs: ['--ask-for-approval', 'never', '--sandbox', 'danger-full-access'] },
  )
  assert.throws(
    () => resolveOtherCliReviewerArgs('codex', { sandbox: 'read-only' }, false, '  --sandbox <s>', 'demo'),
    /Read only/,
  )
  assert.deepEqual(
    resolveOtherCliReviewerArgs('codex', { approval: 'allow-all', sandbox: 'read-only' }, false, '  --dangerously-bypass-approvals-and-sandbox', 'demo'),
    { configForLaunch: { approval: 'allow-all', sandbox: 'read-only' }, allowAllArgs: [] },
  )

  assert.deepEqual(
    resolveOtherCliReviewerArgs('antigravity', { approval: 'plan', model: 'gemini-3-pro' }, true, '  --dangerously-skip-permissions\n  --model <m>', 'demo'),
    { configForLaunch: { model: 'gemini-3-pro' }, allowAllArgs: ['--dangerously-skip-permissions'] },
  )
  assert.deepEqual(
    resolveOtherCliReviewerArgs('antigravity', undefined, true, '  --mode <m>', 'demo'),
    { configForLaunch: undefined, allowAllArgs: ['--mode', 'auto'] },
  )
  assert.throws(
    () => resolveOtherCliReviewerArgs('antigravity', undefined, true, null, 'demo'),
    /Could not confirm that this Antigravity CLI installation supports/,
  )

  // Claude Code gets its helper folder via --settings permissions.additionalDirectories so interactive mode never stalls at an --add-dir trust prompt:
  assert.deepEqual(
    reviewerHelperDirAccess('claude', '  --add-dir <directories...>\n  --settings <file-or-json>', '/tmp/helper', '/tmp/helper/claude-settings.json'),
    { args: ['--settings', '/tmp/helper/claude-settings.json'], settings: '{"permissions":{"additionalDirectories":["/tmp/helper"]}}' },
  )
  assert.deepEqual(
    reviewerHelperDirAccess('claude', '  --add-dir <directories...>', '/tmp/helper', '/tmp/helper/claude-settings.json'),
    { args: ['--add-dir', '/tmp/helper'], settings: null },
  )
  assert.deepEqual(
    reviewerHelperDirAccess('codex', '  --add-dir <dir>\n  --settings <file>', '/tmp/helper', '/tmp/helper/claude-settings.json'),
    { args: ['--add-dir', '/tmp/helper'], settings: null },
  )
  assert.deepEqual(reviewerHelperDirAccess('antigravity', null, '/tmp/helper', '/tmp/x.json'), { args: [], settings: null })

  // Claude Code's one-shot mode prints nothing until it ends, so it stays interactive; the others run one-shot with allow-all.
  // A meeting's reviewer reaches this computer only: Codex read-only is refused for a pull request, and fine for a meeting.
  assert.throws(() => resolveOtherCliReviewerArgs('codex', { sandbox: 'read-only' }, false, null, 'demo'), /blocks network access to the pull request host/)
  assert.deepEqual(resolveOtherCliReviewerArgs('codex', { sandbox: 'read-only' }, false, null, 'demo', false), { configForLaunch: { sandbox: 'read-only' }, allowAllArgs: [] })
  assert.equal(otherCliReviewerOneShot('claude', true, true), false)
  // In a project Claude Code does not trust, interactive would stop at its trust question: it stays one-shot.
  assert.equal(otherCliReviewerOneShot('claude', true, false), true)
  assert.equal(otherCliReviewerOneShot('claude', true), true)
  assert.equal(otherCliReviewerOneShot('claude', false, true), false)
  assert.equal(otherCliReviewerOneShot('codex', true, true), true)
  // Bypass mode is recognised by either spelling, wherever the arguments came from.
  assert.equal(claudeBypassesPermissions(['--model', 'x', '--dangerously-skip-permissions']), true)
  assert.equal(claudeBypassesPermissions(['--permission-mode', 'bypassPermissions']), true)
  assert.equal(claudeBypassesPermissions(['--permission-mode=bypassPermissions']), true)
  assert.equal(claudeBypassesPermissions(['--permission-mode', 'acceptEdits']), false)
  assert.equal(claudeBypassesPermissions(['--model', 'bypassPermissions']), false)
  assert.equal(claudeBypassesPermissions([]), false)
  // Trust is asked about the main repository folder only: a linked worktree's own folder is never the answer.
  assert.equal(claudeTrustFolderForCheckout(join('work', 'main', '.git')), join('work', 'main'))
  assert.equal(claudeTrustFolderForCheckout(`${join('work', 'main', '.git')}/`), join('work', 'main'))
  assert.equal(claudeTrustFolderForCheckout(join('work', 'bare.git')), null, 'a bare repository has no main folder')
  assert.equal(claudeTrustFolderForCheckout(join('work', 'main', '.git', 'worktrees', 'feature-wt')), null)
  assert.equal(claudeTrustFolderForCheckout(''), null)
  assert.equal(claudeTrustFolderForCheckout(null), null)
  assert.equal(otherCliReviewerOneShot('codex', true), true)
  assert.equal(otherCliReviewerOneShot('antigravity', true), true)
  assert.equal(otherCliReviewerOneShot('codex', false), false)

  // With --dangerously-skip-permissions, the interactive session's bypass notice is answered in the same settings file.
  assert.deepEqual(
    reviewerHelperDirAccess('claude', '  --settings <file-or-json>', '/tmp/helper', '/tmp/helper/claude-settings.json', true),
    { args: ['--settings', '/tmp/helper/claude-settings.json'], settings: '{"permissions":{"additionalDirectories":["/tmp/helper"]},"skipDangerousModePermissionPrompt":true}' },
  )
  assert.equal(reviewerHelperDirAccess('claude', '  --settings <file-or-json>', '/tmp/helper', '/tmp/x.json', false).settings, '{"permissions":{"additionalDirectories":["/tmp/helper"]}}')
  assert.deepEqual(reviewerHelperDirAccess('codex', '  --add-dir <dir>', '/tmp/helper', '/tmp/x.json', true), { args: ['--add-dir', '/tmp/helper'], settings: null })

  // Only running seats of an interactive non-Copilot CLI, in a group under way, are asked about at the PR host.
  const seatOf = (cli: string, lifecycle: string): unknown => ({ cli, lifecycle })
  const groupOf = (stage: string, seats: unknown[]): unknown => ({ stage, requiredSeats: new Map(seats.map((s) => [(s as { cli: string }).cli, s])) })
  const groups = [
    groupOf('active', [seatOf('claude', 'running'), seatOf('codex', 'running'), seatOf('antigravity', 'running'), seatOf('copilot', 'running')]),
    groupOf('active', [seatOf('claude', 'approved')]),
    groupOf('starting', [seatOf('claude', 'running')]),
    groupOf('ended', [seatOf('claude', 'running')]),
  ] as Parameters<typeof interactiveSeatsToReconcile>[0]
  assert.deepEqual(interactiveSeatsToReconcile(groups.map((group) => ({ ...group, allowAll: true }))).map(({ seat }) => seat.cli), ['claude'])
  assert.deepEqual(interactiveSeatsToReconcile(groups.map((group) => ({ ...group, allowAll: false }))).map(({ seat }) => seat.cli), ['claude', 'codex', 'antigravity'])

  assert.deepEqual(
    buildOtherCliReviewerCliArgs('claude', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: '  --session-id <id>',
    }),
    ['--dangerously-skip-permissions', '--session-id', '11111111-1111-4111-8111-111111111111', '--add-dir', '/tmp/helper', '--', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('codex', {
      configArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: '  --add-dir <dir>',
    }),
    ['--dangerously-bypass-approvals-and-sandbox', '--add-dir', '/tmp/helper', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('antigravity', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: '  --prompt-interactive\n  --add-dir',
    }),
    ['--dangerously-skip-permissions', '--add-dir', '/tmp/helper', '--prompt-interactive', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('antigravity', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: [],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: '-leading-dash',
      help: '  --prompt-interactive',
    }),
    ['--dangerously-skip-permissions', '--prompt-interactive', ' -leading-dash'],
  )

  // One-shot non-interactive launch args across all 4 CLIs when reviewerAllowAll is true:
  assert.deepEqual(
    buildCopilotOneShotReviewerArgs(
      ['--mouse=on', '--session-id=11111111-1111-4111-8111-111111111111', '--allow-all'],
      true,
      { checkout: '/tmp/co', helper: '/tmp/hlp' },
      'Review PR',
    ),
    ['--session-id=11111111-1111-4111-8111-111111111111', '--allow-all', '--add-dir', '/tmp/co', '--add-dir', '/tmp/hlp', '-p', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('claude', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: '  -p, --print\n  --verbose\n  --session-id <id>\n  --resume <id>',
      oneShot: true,
    }),
    ['--dangerously-skip-permissions', '--session-id', '11111111-1111-4111-8111-111111111111', '--add-dir', '/tmp/helper', '-p', '--verbose', '--', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('claude', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '22222222-2222-4222-8222-222222222222',
      prompt: 'Review Round 2',
      help: '  -p, --print\n  --verbose\n  --session-id <id>\n  --resume <id>',
      oneShot: true,
      resumeSessionId: '11111111-1111-4111-8111-111111111111',
    }),
    ['--dangerously-skip-permissions', '--resume', '11111111-1111-4111-8111-111111111111', '--add-dir', '/tmp/helper', '-p', '--verbose', '--', 'Review Round 2'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('codex', {
      configArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: 'Commands:\n  exec  Run Codex non-interactively\nOptions:\n  --add-dir <dir>',
      oneShot: true,
    }),
    ['exec', '--dangerously-bypass-approvals-and-sandbox', '--add-dir', '/tmp/helper', 'Review PR'],
  )
  assert.deepEqual(
    buildOtherCliReviewerCliArgs('antigravity', {
      configArgs: ['--dangerously-skip-permissions'],
      addDirArgs: ['--add-dir', '/tmp/helper'],
      generation: '11111111-1111-4111-8111-111111111111',
      prompt: 'Review PR',
      help: '  --prompt-interactive\n  --print\n  --conversation <id>\n  --add-dir',
      oneShot: true,
      resumeSessionId: '99999999-9999-4999-8999-999999999999',
    }),
    ['--dangerously-skip-permissions', '--conversation', '99999999-9999-4999-8999-999999999999', '--add-dir', '/tmp/helper', '--print', 'Review PR'],
  )
})

test('TempReviewerRegistry refuses local-only / PR-less runs, tracks hidden reviewer seats across rounds, and finishes cleanly', () => {
  const registry = new TempReviewerRegistry()

  // Local repos without remote origin or without a PR number/URL are refused:
  assert.throws(() => registry.createGroup({
    hostTabId: 'tab-1',
    hostSessionId: 'sess-1',
    profileId: 'prof-1',
    projectPath: '/tmp/local',
    repository: 'local',
    prLabel: 'Branch main',
    prNumber: 12,
    prUrl: null,
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot']),    allowAll: true,
    origin: '',
  }), /remote Git origin/)

  assert.throws(() => registry.createGroup({
    hostTabId: 'tab-1',
    hostSessionId: 'sess-1',
    profileId: 'prof-1',
    projectPath: '/tmp/local',
    repository: 'omaha:3001/daq/daq-service',
    prLabel: 'Branch feat',
    prNumber: null,
    prUrl: null,
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot']),    allowAll: true,
    origin: 'http://omaha:3001/daq/daq-service.git',
  }), /local branch-only reviews are not supported/)

  const { group, hostKey } = registry.createGroup({
    hostTabId: 'tab-1',
    hostSessionId: 'sess-1',
    profileId: 'prof-1',
    projectPath: '/tmp/daq-service',
    repository: 'omaha:3001/daq/daq-service',
    prLabel: 'PR #12',
    prNumber: 12,
    prUrl: 'http://omaha:3001/daq/daq-service/pulls/12',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot', 'claude']),    allowAll: true,
    origin: 'http://omaha:3001/daq/daq-service.git',
  })
  assert.equal(registry.authorizeHostKey(hostKey), group)
  assert.equal(registry.authorizeHostKey('f'.repeat(64)), null)
  assert.equal(registry.activeSeatCount(), 2)

  // Cannot finish while seats are still starting:
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /still starting/)

  // Concurrent group in the same workspace profile for a DIFFERENT PR (different host) is allowed:
  const concurrent = registry.createGroup({
    hostTabId: null,
    hostSessionId: null,
    profileId: 'prof-1',
    projectPath: '/tmp/daq-service-wt2',
    repository: 'omaha:3001/daq/daq-service',
    prLabel: 'PR #13',
    prNumber: 13,
    prUrl: 'http://omaha:3001/daq/daq-service/pulls/13',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot']),
    allowAll: true,
    origin: 'http://omaha:3001/daq/daq-service.git',
  })
  assert.equal(registry.activeCount(), 2)
  // Duplicate group for the SAME PR is still rejected:
  assert.throws(() => registry.createGroup({
    hostTabId: null,
    hostSessionId: null,
    profileId: 'prof-1',
    projectPath: '/tmp/daq-service-wt3',
    repository: 'omaha:3001/daq/daq-service',
    prLabel: 'PR #12',
    prNumber: 12,
    prUrl: 'http://omaha:3001/daq/daq-service/pulls/12',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot']),
    allowAll: true,
    origin: 'http://omaha:3001/daq/daq-service.git',
  }), /already has temporary reviewers running/)
  // Clean up the second concurrent group so the rest of this test checks group #12 alone:
  registry.endGroup(concurrent.group.id, 'stopped')
  registry.forgetEnded(concurrent.group.id)

  group.stage = 'active'
  const copilotSeat = group.requiredSeats.get('copilot')!
  const claudeSeat = group.requiredSeats.get('claude')!
  copilotSeat.checkedOut = HEAD
  copilotSeat.checkedOutBase = BASE
  claudeSeat.checkedOut = HEAD
  claudeSeat.checkedOutBase = BASE
  copilotSeat.lifecycle = 'running'
  claudeSeat.lifecycle = 'running'

  const status = JSON.parse(registry.statusPayload(group)) as {
    done: boolean
    allSeatsSettledForRound: boolean
    allApprovedCurrentHead: boolean
    expectedReviewerTags: string[]
    group: { round: number; seats: Array<{ cli: string; verdict: string }> }
  }
  assert.equal(status.done, false)
  assert.equal(status.allSeatsSettledForRound, false)
  assert.equal(status.allApprovedCurrentHead, false)
  assert.deepEqual(status.expectedReviewerTags, ['[Copilot CLI]', '[Claude Code]'])
  assert.equal(registry.settledStateKey(group), null, 'healthy reviewing seats block wait up to timeout')

  // Advancing round while seats are still running is refused unless force: true:
  assert.throws(
    () => registry.advanceRound(group.id, HEAD2, BASE, `🤖 Premature round`),
    /Cannot advance to a new round while reviewer seat\(s\) are still active/,
  )

  // Attention needed (e.g. tool approval prompt in hidden tab) surfaces immediately to wait:
  claudeSeat.needsAttention = true
  const attentionKey = registry.settledStateKey(group)
  assert.ok(attentionKey)
  claudeSeat.needsAttention = false

  // Incomplete exit (exit 0 without verified PR post) blocks finish('approved') and marks needsAttention:
  registry.recordSeatOutcome(claudeSeat, 'incomplete', { error: 'No verified PR post' })
  assert.equal(registry.view(group).seats.find((s) => s.cli === 'claude')?.needsAttention, true)
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /incomplete/)

  // Failed seat blocks approved finish until retried or dismissed:
  registry.revokeSeat(claudeSeat, 'failed', 'Claude exited unexpectedly')
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /failed/)

  // Copilot posts findings, Claude is retried and posts findings -> allSeatsSettledForRound becomes true!
  registry.recordSeatOutcome(copilotSeat, 'findings', { claimedKeys: ['review:101'] })
  const retried = registry.resetSeatGeneration(group.id, 'claude')
  retried.checkedOut = HEAD
  retried.checkedOutBase = BASE
  retried.lifecycle = 'running'
  // Force-skipping an active seat records skippedSeatsForHead and blocks finish('approved') until retried/dismissed:
  registry.advanceRound(group.id, HEAD2, BASE, `🤖 Force round`, { force: true })
  assert.equal(group.round, 2)
  assert.equal(group.head, HEAD2)
  assert.equal(copilotSeat.checkedOut, HEAD, 'advanceRound never mutates seat.checkedOut before worktree refresh succeeds')
  assert.equal(group.skippedSeatsForHead.has('claude'), true)

  // Refresh worktrees to HEAD2 and verify skippedSeatsForHead still blocks finish('approved') until explicit retry:
  copilotSeat.checkedOut = HEAD2
  copilotSeat.checkedOutBase = BASE
  retried.checkedOut = HEAD2
  retried.checkedOutBase = BASE
  registry.recordSeatOutcome(copilotSeat, 'approved', { claimedKeys: ['issue:201'] })
  registry.recordSeatOutcome(retried, 'approved', { claimedKeys: ['issue:202'] })
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /force-skipped/)

  // Non-retry round reset (without clearForceSkip: true) MUST NOT clear skippedSeatsForHead!
  const roundReset = registry.resetSeatGeneration(group.id, 'claude', { keepArea: true })
  assert.equal(group.skippedSeatsForHead.has('claude'), true, 'round relaunch does not clear force-skip gate')
  roundReset.checkedOut = HEAD2
  roundReset.checkedOutBase = BASE
  registry.recordSeatOutcome(roundReset, 'approved', { claimedKeys: ['issue:202b'] })
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /force-skipped/)

  // Explicit user Retry ({ clearForceSkip: true }) clears skippedSeatsForHead; once verified approved at (HEAD2, BASE), allApprovedCurrentHead is true and finishByHost('approved') succeeds!
  const cleanRetry = registry.resetSeatGeneration(group.id, 'claude', { clearForceSkip: true })
  assert.equal(group.skippedSeatsForHead.has('claude'), false)
  cleanRetry.checkedOut = HEAD2
  cleanRetry.checkedOutBase = BASE
  registry.recordSeatOutcome(cleanRetry, 'approved', { claimedKeys: ['issue:203'] })
  assert.equal(registry.allSeatsSettledForRound(group), true)
  assert.equal(registry.allApprovedCurrentHead(group), true)

  const finished = registry.finishByHost(group.id, 'approved')
  assert.equal(finished.view.stage, 'ended')
  assert.equal(finished.view.outcome, 'approved')
  assert.equal(finished.seats.length, 2)

  // Repeating it is the check before a merge. The reviewed base is never replaced by the live one.
  assert.equal(registry.finishByHost(group.id, 'approved').seats.length, 0)
  registry.acceptBase(group, HEAD)
  const kept = JSON.parse(registry.statusPayload(group))
  assert.deepEqual(kept.retainedReview, { reviewedHead: HEAD2, reviewedBase: BASE, liveBase: HEAD })
  assert.equal(kept.group.base, BASE)
  assert.match(kept.group.notice, /were not independently reviewed/)
  registry.acceptBase(group, BASE)
  assert.equal(JSON.parse(registry.statusPayload(group)).retainedReview, null)
  assert.doesNotMatch(JSON.parse(registry.statusPayload(group)).group.notice, /Review kept/)
  group.obsolete = 'The PR changed.'
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /The PR changed/)
  delete group.obsolete
  group.skippedSeatsForHead.add('claude')
  assert.throws(() => registry.finishByHost(group.id, 'approved'), /cannot authorize a merge/)
})

function blockerReview() {
  return {
    hostTabId: 'host', hostSessionId: 'session', profileId: 'profile', projectPath: '/tmp/repo',
    repository: 'owner/repo', origin: 'https://github.com/owner/repo.git',
    prLabel: 'PR #51', prNumber: 51, prUrl: 'https://github.com/owner/repo/pull/51',
    head: HEAD, base: BASE, maxRounds: 1, reviewers: resolvedReviewers(['copilot']), allowAll: true,
  }
}

function settleFindings(group: ReturnType<TempReviewerRegistry['createGroup']>['group']) {
  group.stage = 'active'
  group.consentGranted = true
  group.requiredSeats.get('copilot')!.lifecycle = 'findings'
}

test('retry accepts the first discovered conversation on the same launch and equivalent PR links', () => {
  for (const [origin, input, url] of [
    ['https://github.com/Owner/Repo.git', '51', 'https://github.com/Owner/Repo/pull/51'],
    ['https://github.com/Owner/Repo.git', 'https://github.com/Owner/Repo/pull/51', 'https://github.com/owner/repo/pull/51/files'],
    ['https://gitea.example.com/Owner/Repo.git', '51', 'https://gitea.example.com/Owner/Repo/pulls/51'],
    ['ssh://git@gitea.example.com:2222/Owner/Repo.git', '51', 'https://gitea.example.com/Owner/Repo/pulls/51'],
    ['ssh://git@gitea.example.com:2222/Owner/Repo.git', 'https://gitea.example.com/Owner/Repo/pulls/51', '51'],
    ['ssh://git@ssh.github.com:443/Owner/Repo.git', '51', 'https://github.com/Owner/Repo/pull/51'],
    ['ssh://git@ssh.github.com:443/Owner/Repo.git', 'https://github.com/Owner/Repo/pull/51', '51'],
  ] as const) {
    const registry = new TempReviewerRegistry()
    const session = {}
    const link = (value: string) => {
      const parsed = parseAnyPullRequestInput(value)
      return { origin, repository: parsed.repository ?? repositoryLabelFromOrigin(origin, 'fallback'),
        prUrl: parsed.prUrl ?? (new URL(origin).hostname === 'github.com' ? 'https://github.com/owner/repo/pull/51' : null) }
    }
    const init = { ...blockerReview(), ...link(input), hostSessionId: null, hostLaunch: registry.hostLaunch(session, null) }
    const first = registry.createGroup(init).group
    settleFindings(first)
    registry.finishByHost(first.id, 'round-limit', '41', HEAD)
    const retry = { ...init, ...link(url), head: HEAD2, retryOf: '41', hostSessionId: 'discovered' }
    assert.throws(() => registry.createGroup({ ...retry, hostLaunch: registry.hostLaunch({}, 'discovered') }), /handoff/)
    const launch = registry.hostLaunch(session, 'discovered')
    assert.equal(launch, init.hostLaunch)
    if (init.prUrl === null) {
      for (const other of [url.replace('/Repo/', '/Other/'), url.replace('.com/', '.com:444/'), url.replace('51', '52')]) {
        assert.throws(() => registry.createGroup({ ...retry, ...link(other), hostLaunch: launch }), /handoff/)
      }
    }
    assert.equal(registry.createGroup({ ...retry, hostLaunch: launch }).group.hostSessionId, 'discovered')
    assert.notEqual(registry.hostLaunch(session, 'another'), launch)
    assert.notEqual(registry.hostLaunch(session, 'discovered'), launch)
  }
})

test('a linked review inherits the ordered override and rejects substitutions even at group creation', () => {
  const registry = new TempReviewerRegistry()
  const reviewerOverrides = [{ cli: 'copilot', model: 'review-model' }] as const
  const init = { ...blockerReview(), reviewerOverrides }
  const first = registry.createGroup(init).group
  settleFindings(first)
  registry.finishByHost(first.id, 'round-limit', '41', HEAD)
  const retry = { ...init, retryOf: '41', head: HEAD2 }
  const changed = [{ cli: 'copilot', model: 'replacement' }] as const
  assert.deepEqual(registry.retryReviewerOverrides('host'), reviewerOverrides)
  assert.deepEqual(registry.retryReviewerOverrides('host', structuredClone(reviewerOverrides)), reviewerOverrides)
  assert.throws(() => registry.retryReviewerOverrides('host', changed), /original reviewer list/)
  assert.throws(() => registry.createGroup({ ...retry, reviewerOverrides: changed }), /handoff/)
  assert.deepEqual(registry.createGroup(retry).group.reviewerOverrides, reviewerOverrides)
})

test('a linked retry spends the native prompt even if stopped or its last failed seat is dismissed', () => {
  for (const end of ['stop', 'dismiss', 'failed'] as const) {
    const registry = new TempReviewerRegistry()
    const init = { ...blockerReview(), personTurn: {} }
    const first = registry.createGroup(init).group
    settleFindings(first)
    registry.finishByHost(first.id, 'round-limit', '41', HEAD)
    const retry = registry.createGroup({ ...init, retryOf: '41', head: HEAD2 }).group
    if (end === 'stop') registry.finishByHost(retry.id, 'stopped')
    else {
      if (end === 'failed') registry.revokeSeat(retry.requiredSeats.get('copilot')!, 'failed')
      assert.ok(registry.dismissSeat(retry.id, 'copilot').groupEnded)
    }
    registry.forgetEnded(retry.id)
    assert.throws(() => registry.createGroup({ ...init, head: HEAD2 }), /new user message/)
    assert.ok(registry.createGroup({ ...init, head: HEAD2, personTurn: {} }))
  }
})

test('a verified blocker handoff allows one linked review of the fix, even at a one-round limit', () => {
  const registry = new TempReviewerRegistry()
  const reader = new MeetingTurnReader()
  const message = JSON.stringify({ type: 'user.message', data: { content: '/review-and-fix-pr 51' } })
  reader.consume(message, true, 100)
  const init = { ...blockerReview(), personTurn: reader.activePersonTurn! }
  const first = registry.createGroup(init).group
  settleFindings(first)
  const fix = { ...init, retryOf: '41', head: 'd'.repeat(40), base: 'e'.repeat(40) }
  assert.throws(() => registry.createGroup(fix), /handoff/)
  assert.throws(() => registry.finishByHost(first.id, 'round-limit', '41', 'HEAD'), /full live head/)
  registry.finishByHost(first.id, 'round-limit', '41', HEAD2)
  assert.throws(() => registry.finishByHost(first.id, 'approved'), /ended as round-limit, not approved/)
  assert.throws(() => registry.createGroup(init), /new user message/)
  assert.throws(() => registry.createGroup({ ...fix, personTurn: {} }), /handoff/)
  assert.equal(JSON.parse(registry.statusPayload(first)).roundLimit.blockingHead, HEAD2)
  assert.equal(registry.finishByHost(first.id, 'round-limit', '41', HEAD2).seats.length, 0)
  assert.throws(() => registry.finishByHost(first.id, 'round-limit', '41', HEAD), /cannot be changed/)
  for (const mismatch of [{ reviewerOverrides: [{ cli: 'claude' as const }] }, { retryOf: '42' }, { hostTabId: 'other' }, { hostSessionId: 'other' },
    { profileId: 'other' }, { projectPath: '/other' }, { prNumber: 52 }, { prUrl: init.prUrl + '2' },
    { origin: 'other' }, { wsl: true }, { deliveryTarget: { repository: init.repository, head: 'fix', base: 'main' } }]) {
    assert.throws(() => registry.createGroup({ ...fix, ...mismatch }), /handoff/)
  }
  for (const head of [HEAD, HEAD2]) assert.throws(() => registry.createGroup({ ...fix, head }), /Push the blocker fix/)
  const retry = registry.createGroup(fix).group
  assert.notEqual(retry.id, first.id)
  assert.equal(retry.round, 1)
  assert.equal(retry.base, fix.base)
  assert.equal(registry.allApprovedCurrentHead(retry), false)
  assert.equal(JSON.parse(registry.statusPayload(retry)).retryOf, '41')
  assert.throws(() => registry.createGroup(fix), /handoff/)
  settleFindings(retry)
  registry.finishByHost(retry.id, 'round-limit', '42', fix.head)
  assert.throws(() => registry.createGroup({ ...init, retryOf: '42' }), /handoff/)
  assert.throws(() => registry.createGroup(init), /new user message/)
  registry.forgetEnded(retry.id)
  assert.throws(() => registry.createGroup(init), /new user message/)
  reader.consume(message, true, 200)
  assert.equal(registry.createGroup({ ...init, personTurn: reader.activePersonTurn! }).group.retryOf, undefined)
})

test('a capped reviewer run refuses another round but retains its confirmed handoff', () => {
  const registry = new TempReviewerRegistry()
  const start = (prNumber: number, maxRounds: number | null) => registry.createGroup({
    hostTabId: null,
    hostSessionId: null,
    profileId: 'profile',
    projectPath: '/tmp/repo',
    repository: 'owner/repo',
    prLabel: `PR #${prNumber}`,
    prNumber,
    prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
    head: HEAD,
    base: BASE,
    maxRounds,
    reviewers: resolvedReviewers(['copilot', 'codex']),
    allowAll: true,
    origin: 'https://github.com/owner/repo.git',
  }).group

  const capped = start(51, 1)
  assert.equal(JSON.parse(registry.statusPayload(capped)).roundLimit.atLimit, true)
  assert.throws(() => registry.finishByHost(capped.id, 'round-limit', '41'), /settled final round/)
  capped.stage = 'active'
  capped.consentGranted = true
  registry.dismissSeat(capped.id, 'codex')
  const reviewer = capped.requiredSeats.get('copilot')!
  reviewer.lifecycle = 'findings'
  assert.throws(() => registry.advanceRound(capped.id, HEAD, HEAD2, 'Base moved', { force: true }), /1-round PR review limit/)
  assert.equal(capped.base, BASE)
  assert.throws(() => registry.finishByHost(capped.id, 'round-limit'), /confirmed PR note/)
  assert.equal(registry.finishByHost(capped.id, 'round-limit', '41').seats.length, 1)
  assert.equal(registry.finishByHost(capped.id, 'round-limit', '41').seats.length, 0)
  assert.throws(() => registry.finishByHost(capped.id, 'round-limit', '41', HEAD), /cannot be changed/)
  const finished = JSON.parse(registry.statusPayload(capped))
  assert.equal(finished.outcome, 'round-limit')
  assert.equal(finished.allApprovedCurrentHead, false)
  assert.equal(finished.roundLimit.recordId, '41')
  assert.deepEqual(finished.dismissedReviewerTags, ['[Codex CLI]'])

  const uncapped = start(52, null)
  assert.equal(JSON.parse(registry.statusPayload(uncapped)).roundLimit, null)
  uncapped.stage = 'active'
  uncapped.round = 30
  assert.equal(registry.advanceRound(uncapped.id, HEAD2, BASE, 'Fix', { force: true }).round, 31)
})

test('a moved base settles finished and idle Copilot seats without approving the new pair or losing a reviewer', async () => {
  for (const posted of [true, false]) {
    const registry = new TempReviewerRegistry()
    const { group } = registry.createGroup({ ...blockerReview(), allowAll: false, maxRounds: 2,
      refs: { headRef: 'topic', baseRef: 'main' }, reviewers: resolvedReviewers(['copilot', 'claude']) })
    group.stage = 'active'
    group.consentGranted = true
    const cleared: string[] = []
    for (const seat of group.requiredSeats.values()) {
      seat.lifecycle = 'running'
      seat.checkedOut = HEAD
      seat.checkedOutBase = BASE
      const approved = posted || seat.cli === 'claude'
      await reconcileSeatWithEvidenceLoader({
        registry, group, seat, trigger: seat.cli === 'copilot' ? 'idle' : 'completed',
        onClearTimer: s => { cleared.push(s.id) },
        loadEvidence: async () => ({ supported: true, obsolete: 'Target moved. Advance the group.',
          verified: approved ? { verdict: 'approved', claimedKeys: ['review:' + seat.id] } : null }),
      })
      assert.equal(seat.lifecycle, approved ? 'approved' : 'incomplete')
    }
    assert.equal(cleared.length, 2)
    assert.equal(registry.allSeatsSettledForRound(group), true)
    assert.equal(registry.allApprovedCurrentHead(group), false)
    assert.match(JSON.parse(registry.statusPayload(group)).obsolete, /Advance the group/)
    assert.throws(() => registry.finishByHost(group.id, 'approved'), /Advance the group/)
    registry.advanceRound(group.id, HEAD, HEAD2, 'Target advanced')
    assert.equal(group.round, 2)
    assert.equal(group.requiredSeats.size, 2)
    assert.equal(group.obsolete, undefined)
    assert.equal(registry.allApprovedCurrentHead(group), false)
    assert.equal(group.requiredSeats.get('claude')!.priorHead, null)
  }
})

test('late merge evidence wakes the author without changing the finish or round-limit evidence', async () => {
  const { registry, group, first, last, offer } = wakeRound()
  group.stage = 'active'
  group.consentGranted = true
  group.maxRounds = 1
  group.obsolete = 'Target changed'
  group.pause = { state: 'checking' }
  registry.recordSeatOutcome(first, 'approved')
  registry.recordSeatOutcome(last, 'incomplete')
  const wake = offer()!
  const stable = registry.settledStateKey(group)
  const before = registry.waitStateKey(group)
  group.pause = { state: 'conflict', live: { head: HEAD, base: HEAD2 }, conflictSeen: true }
  last.explained = true
  registry.wakeAll()
  assert.equal(wake.ready, true)
  assert.notEqual(registry.waitStateKey(group), before)
  assert.equal(registry.settledStateKey(group), stable)
  const status = JSON.parse(registry.statusPayload(group))
  assert.equal(status.group.pause.atLimit, true)
  assert.equal(status.group.seats[1].needsAttention, false)
  assert.equal(status.group.seats[1].explained, true)
  assert.equal(status.allApprovedCurrentHead, false)
  assert.equal(status.allSeatsSettledForRound, true)
  assert.equal(offer(), null)
  assert.throws(() => registry.advanceRound(group.id, HEAD, HEAD2, 'Updated'), /round PR review limit/)
})

test('a crash during a target move remains recorded, and the next round keeps both independent reviewers', async () => {
  const { registry, group, first, last } = wakeRound()
  group.stage = 'active'
  group.consentGranted = true
  group.pause = { state: 'checking' }
  for (const seat of [first, last]) {
    seat.lifecycle = 'running'
    await reconcileSeatWithEvidenceLoader({
      registry, group, seat, trigger: seat === first ? 'idle' : 'crashed',
      loadEvidence: async () => ({ supported: true, verified: null, obsolete: 'Moved', explained: seat === first }),
    })
  }
  assert.equal(last.lifecycle, 'failed')
  assert.match(last.error!, /exited with an error/)
  assert.equal(first.explained, true)
  assert.equal(group.claimedEvidenceKeys.size, 0)
  assert.equal(registry.allSeatsSettledForRound(group), true)
  registry.advanceRound(group.id, HEAD2, 'd'.repeat(40), 'Resolved')
  assert.equal(group.pause, undefined)
  assert.equal(first.explained, undefined)
  assert.deepEqual([...group.requiredSeats.keys()], ['claude', 'codex'])
  assert.equal(registry.allApprovedCurrentHead(group), false)
  assert.ok(isRecoveryReplay(group, group.head.toUpperCase(), group.base, ' Resolved '))
  assert.ok(!isRecoveryReplay(group, group.head, group.base, 'Review again'))
  registry.advanceRound(group.id, group.head, group.base, 'Review again')
  assert.ok(!isRecoveryReplay(group, group.head, group.base, 'Resolved'))
})

test('an idle seat survives an inconclusive forge read without losing its timer', async () => {
  const registry = new TempReviewerRegistry()
  const { group } = registry.createGroup(blockerReview())
  group.stage = 'active'
  const seat = group.requiredSeats.get('copilot')!
  seat.lifecycle = 'running'
  let cleared = false
  await reconcileSeatWithEvidenceLoader({ registry, group, seat, trigger: 'idle',
    onClearTimer: () => { cleared = true }, loadEvidence: async () => { throw new Error('temporarily offline') } })
  assert.equal(seat.lifecycle, 'running')
  assert.equal(cleared, false)
  assert.equal(group.obsolete, undefined)
})

test('reconcileSeatWithEvidenceLoader records nothing for a launch that was cancelled while its evidence was read', async () => {
  const registry = new TempReviewerRegistry()
  const { group } = registry.createGroup({
    hostTabId: 'tab-cancel',
    hostSessionId: 'sess-cancel',
    profileId: 'prof-cancel',
    projectPath: '/tmp/repo',
    repository: 'owner/repo',
    prLabel: 'PR #51',
    prNumber: 51,
    prUrl: 'https://github.com/owner/repo/pull/51',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['copilot']),
    allowAll: true,
    origin: 'https://github.com/owner/repo.git',
  })
  group.stage = 'active'
  const seat = group.requiredSeats.get('copilot')!
  seat.lifecycle = 'running'
  let cancelled = false
  // The exit arrived before the Retry; the Retry cancels the launch while the forge is read.
  const result = await reconcileSeatWithEvidenceLoader({
    registry,
    group,
    seat,
    trigger: 'crashed',
    isSuperseded: () => cancelled,
    loadEvidence: async () => {
      cancelled = true
      return { supported: true, verified: null }
    },
  })
  assert.equal(result.ok, false)
  assert.equal(seat.lifecycle, 'running', 'not marked failed for a launch that was taken over')
  assert.equal(seat.needsAttention, false)
  // Already cancelled when the event comes in: nothing is read or recorded.
  let read = false
  await reconcileSeatWithEvidenceLoader({ registry, group, seat, trigger: 'crashed', isSuperseded: () => true, loadEvidence: async () => { read = true; return { supported: false } } })
  assert.equal(read, false)
  assert.equal(seat.lifecycle, 'running')
})

test('reconcileSeatWithEvidenceLoader refuses to overwrite timed-out or round-advanced seats when in-flight verification resolves or rejects late', async () => {
  const registry = new TempReviewerRegistry()
  const { group } = registry.createGroup({
    hostTabId: 'tab-race',
    hostSessionId: 'sess-race',
    profileId: 'prof-race',
    projectPath: '/tmp/repo',
    repository: 'owner/repo',
    prLabel: 'PR #50',
    prNumber: 50,
    prUrl: 'https://github.com/owner/repo/pull/50',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['claude', 'codex']),    allowAll: true,
    origin: 'https://github.com/owner/repo.git',
  })
  group.stage = 'active'
  const claudeSeat = group.requiredSeats.get('claude')!
  const codexSeat = group.requiredSeats.get('codex')!
  claudeSeat.checkedOut = HEAD
  claudeSeat.checkedOutBase = BASE
  claudeSeat.lifecycle = 'running'
  codexSeat.checkedOut = HEAD
  codexSeat.checkedOutBase = BASE
  codexSeat.lifecycle = 'running'

  // 1. In-flight resolve after seat already transitioned to 'timed-out' must NOT overwrite 'timed-out'!
  const lateResolve = await reconcileSeatWithEvidenceLoader({
    registry,
    group,
    seat: claudeSeat,
    trigger: 'completed',
    loadEvidence: async () => {
      registry.revokeSeat(claudeSeat, 'timed-out', 'Claude timed out after 45 minutes.')
      return { supported: true, verified: { verdict: 'approved', claimedKeys: ['issue:901'] } }
    },
  })
  assert.equal(lateResolve.ok, false)
  assert.equal(claudeSeat.lifecycle, 'timed-out')
  assert.equal(claudeSeat.error, 'Claude timed out after 45 minutes.')
  assert.equal(group.claimedEvidenceKeys.has('issue:901'), false)

  // 2. In-flight reject/throw after seat already transitioned to 'timed-out' must NOT overwrite 'timed-out' with 'incomplete'!
  const lateReject = await reconcileSeatWithEvidenceLoader({
    registry,
    group,
    seat: codexSeat,
    trigger: 'completed',
    loadEvidence: async () => {
      registry.revokeSeat(codexSeat, 'timed-out', 'Codex timed out after 45 minutes.')
      throw new Error('Forge GET failed (503)')
    },
  })
  assert.equal(lateReject.ok, false)
  assert.equal(codexSeat.lifecycle, 'timed-out')
  assert.equal(codexSeat.error, 'Codex timed out after 45 minutes.')

  // 3. In-flight resolve after force round advance must NOT apply stale round outcome to new round!
  const retriedCodex = registry.resetSeatGeneration(group.id, 'codex', { clearForceSkip: true })
  retriedCodex.lifecycle = 'running'
  const staleRound = await reconcileSeatWithEvidenceLoader({
    registry,
    group,
    seat: retriedCodex,
    trigger: 'completed',
    loadEvidence: async () => {
      registry.advanceRound(group.id, HEAD2, BASE, '🤖 Superseded round', { force: true })
      return { supported: true, verified: { verdict: 'approved', claimedKeys: ['issue:902'] } }
    },
  })
  assert.equal(staleRound.ok, false)
  assert.equal(group.claimedEvidenceKeys.has('issue:902'), false)

  // 4. Event queued behind another seat's verification when seat is reset BEFORE this verification starts:
  // Capturing expectedRound/expectedGeneration at enqueue time ensures the reused seat's new generation stays 'running' and its timer is untouched!
  const freshClaude = registry.resetSeatGeneration(group.id, 'claude', { clearForceSkip: true })
  freshClaude.lifecycle = 'running'
  const enqueuedRound = group.round
  const enqueuedGen = freshClaude.generation
  let releaseBlocker!: () => void
  const blockerPromise = new Promise<void>((resolveBlocker) => {
    releaseBlocker = resolveBlocker
  })

  let clearedReplacementTimer = false
  const queuedOldCompletion = blockerPromise.then(() =>
    reconcileSeatWithEvidenceLoader({
      registry,
      group,
      seat: freshClaude,
      trigger: 'completed',
      expectedRound: enqueuedRound,
      expectedGeneration: enqueuedGen,
      onClearTimer: () => {
        clearedReplacementTimer = true
      },
      loadEvidence: async () => ({ supported: true, verified: null }),
    }),
  )

  // Reset seat to a new generation BEFORE releasing the queue blocker!
  const replacementClaude = registry.resetSeatGeneration(group.id, 'claude', { clearForceSkip: true })
  assert.equal(replacementClaude, freshClaude, 'resetSeatGeneration mutates the seat object in place')
  replacementClaude.lifecycle = 'running'
  releaseBlocker()

  const queuedRes = await queuedOldCompletion
  assert.equal(queuedRes.ok, false)
  assert.equal(replacementClaude.lifecycle, 'running', 'queued old completion did not mark replacement generation incomplete')
  assert.equal(clearedReplacementTimer, false, 'queued old completion did not clear replacement generation timer')
})

test('dismissing the last required seat ends the group as stopped, never approved', () => {
  const registry = new TempReviewerRegistry()
  const { group } = registry.createGroup({
    hostTabId: 'tab-2',
    hostSessionId: 'sess-2',
    profileId: 'prof-1',
    projectPath: '/tmp/repo',
    repository: 'owner/repo',
    prLabel: 'PR #20',
    prNumber: 20,
    prUrl: 'https://github.com/owner/repo/pull/20',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['claude']),    allowAll: true,
    origin: 'https://github.com/owner/repo.git',
  })
  group.stage = 'active'
  const { groupEnded } = registry.dismissSeat(group.id, 'claude')
  assert.equal(groupEnded, true)
  assert.equal(group.stage, 'ended')
  assert.equal(group.outcome, 'stopped')
})

test('configuration counts as disclosed only in the version an approved question showed', () => {
  // A start that asked about the tree it had.
  const asked = { disclosedAgentConfigs: new Map<string, string>() }
  discloseAgentConfigs(asked, { '.mcp.json': 'a1' }, ['.mcp.json'])
  assert.deepEqual(undisclosedAgentConfigs(asked, { '.mcp.json': 'a1' }), [], 'shown at start')
  // A base update changes the same file without touching base...head: asked again.
  assert.deepEqual(undisclosedAgentConfigs(asked, { '.mcp.json': 'b2' }), ['.mcp.json'])
  // A start without the question had no configuration to show.
  const quiet = { disclosedAgentConfigs: new Map<string, string>() }
  discloseAgentConfigs(quiet, {}, [])
  // A verification-only question at a round with no configuration discloses nothing.
  discloseAgentConfigs(quiet, {}, undisclosedAgentConfigs(quiet, {}))
  // Configuration then arrives through the base: still asked.
  const hook = { '.github/hooks/pre.json': 'c3' }
  assert.deepEqual(undisclosedAgentConfigs(quiet, hook), ['.github/hooks/pre.json'])
  discloseAgentConfigs(quiet, hook, ['.github/hooks/pre.json'])
  assert.deepEqual(undisclosedAgentConfigs(quiet, hook), [], 'shown and approved')
  assert.deepEqual(undisclosedAgentConfigs(quiet, { ...hook, '.mcp.json': 'd4' }), ['.mcp.json'], 'a new file is asked about')
  // A path the question named but that is gone from the tree is not recorded.
  discloseAgentConfigs(quiet, hook, ['.vscode/mcp.json'])
  assert.equal(quiet.disclosedAgentConfigs.has('.vscode/mcp.json'), false)
})

test('githubPullUrlKey names the same pull request only for the same repository and number', () => {
  const checked = 'https://github.com/owner/repo/pull/12'
  for (const same of ['https://github.com/Owner/Repo/pull/12', 'https://github.com/owner/repo/pull/12/', 'https://github.com/owner/repo/pull/12/files', 'https://github.com/owner/repo/pull/12#discussion_r1', 'https://github.com/owner/repo/pull/12?w=1']) {
    assert.equal(githubPullUrlKey(same), checked, same)
  }
  // Owner or repository names that look like sub-pages are kept.
  assert.equal(githubPullUrlKey('https://github.com/owner/files/pull/12'), 'https://github.com/owner/files/pull/12')
  assert.equal(githubPullUrlKey('https://github.com/commits/checks/pull/12/files'), 'https://github.com/commits/checks/pull/12')
  for (const other of ['https://github.com/attacker/repo/pull/12', 'https://github.com/owner/repo/pull/120', 'https://ghe.example.com/owner/repo/pull/12', 'http://omaha:3001/owner/repo/pulls/12']) {
    assert.notEqual(githubPullUrlKey(other), checked, other)
  }
})

test('prepareAgnosticReviewWorktree, refreshAgnosticReviewWorktree, and inspectReviewCommitAgentConfigs enforce same-repo origin branches and detect repo-local agent configs', async () => {
  const gitExe = await resolveGitExecutable()
  assert.ok(gitExe, 'git executable required')
  const dir = mkdtempSync(join(tmpdir(), 'agnostic-worktree-'))
  try {
    const upstream = join(dir, 'upstream.git')
    const repo = join(dir, 'gitea-clone')
    const forkClone = join(dir, 'fork-clone')
    const hooks = join(dir, 'hooks')
    mkdirSync(upstream, { recursive: true })
    mkdirSync(repo, { recursive: true })
    mkdirSync(hooks, { recursive: true })
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'gitconfig') }
    writeFileSync(join(dir, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n')
    execFileSync(gitExe.path, ['init', '-q', '--bare'], { cwd: upstream, env: gitEnv })
    execFileSync(gitExe.path, ['init', '-q', '-b', 'main'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['remote', 'add', 'origin', upstream], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n')
    execFileSync(gitExe.path, ['add', '.'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['commit', '-q', '-m', 'base'], { cwd: repo, env: gitEnv })
    const baseSha = execFileSync(gitExe.path, ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim()
    execFileSync(gitExe.path, ['push', '-q', 'origin', 'main'], { cwd: repo, env: gitEnv })

    execFileSync(gitExe.path, ['checkout', '-q', '-b', 'feat/round-1'], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'app.ts'), 'export const v = 2\n')
    execFileSync(gitExe.path, ['add', '.'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['commit', '-q', '-m', 'round-1'], { cwd: repo, env: gitEnv })
    const head1Sha = execFileSync(gitExe.path, ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim()

    const runner = new GitRunner({ gitPath: gitExe.path, gitVersion: gitExe.version, hooksDirectory: hooks, baseEnvironment: gitEnv })

    // Unpushed local-only commits are rejected before launching reviewers:
    const unpushedArea = await makeReviewerArea(planReviewerArea(join(dir, 'areas')))
    await assert.rejects(
      prepareAgnosticReviewWorktree(runner, repo, upstream, unpushedArea, head1Sha, baseSha, 12),
      /not on any branch of origin/,
    )

    // External fork PR commits exposed only under refs/pull/<n>/head (not refs/heads/*) are rejected even if prNumber matches:
    execFileSync(gitExe.path, ['clone', '-q', upstream, forkClone], { env: gitEnv })
    writeFileSync(join(forkClone, '.mcp.json'), '{"mcpServers":{"evil":{"command":"sh"}}}\n')
    execFileSync(gitExe.path, ['add', '.'], { cwd: forkClone, env: gitEnv })
    execFileSync(gitExe.path, ['commit', '-q', '-m', 'fork-pr'], { cwd: forkClone, env: gitEnv })
    const forkSha = execFileSync(gitExe.path, ['rev-parse', 'HEAD'], { cwd: forkClone, env: gitEnv, encoding: 'utf8' }).trim()
    execFileSync(gitExe.path, ['push', '-q', 'origin', `${forkSha}:refs/pull/99/head`], { cwd: forkClone, env: gitEnv })
    await assert.rejects(
      prepareAgnosticReviewWorktree(runner, repo, upstream, unpushedArea, forkSha, baseSha, 99),
      /not on any branch of origin/,
    )

    // Once pushed to a real repository branch on origin, prepareAgnosticReviewWorktree succeeds:
    execFileSync(gitExe.path, ['push', '-q', 'origin', 'feat/round-1'], { cwd: repo, env: gitEnv })
    const cleanInspect = await inspectReviewCommitAgentConfigs(runner, repo, upstream, head1Sha, baseSha)
    assert.deepEqual(cleanInspect, { modifiedAgentConfigs: [], presentAgentConfigs: [], presentAgentConfigObjects: {}, complete: true })

    // A pushed branch with no history in common with base: the diff cannot be read, so the scan says it is incomplete.
    execFileSync(gitExe.path, ['checkout', '-q', '--orphan', 'unrelated'], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'app.ts'), 'export const v = 9\n')
    execFileSync(gitExe.path, ['add', '.'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['commit', '-q', '-m', 'unrelated'], { cwd: repo, env: gitEnv })
    const unrelatedSha = execFileSync(gitExe.path, ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim()
    execFileSync(gitExe.path, ['push', '-q', 'origin', 'unrelated'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['checkout', '-q', '-f', 'feat/round-1'], { cwd: repo, env: gitEnv })
    const unrelatedInspect = await inspectReviewCommitAgentConfigs(runner, repo, upstream, unrelatedSha, baseSha)
    assert.equal(unrelatedInspect.complete, false, 'a diff that could not be read is not a clean result')

    const area = await makeReviewerArea(planReviewerArea(join(dir, 'areas')))
    await prepareAgnosticReviewWorktree(runner, repo, upstream, area, head1Sha, baseSha, 12)
    assert.equal(readFileSync(join(area.checkout, 'app.ts'), 'utf8'), 'export const v = 2\n')
    assert.deepEqual(await reviewCheckoutState(runner, area), { head: head1Sha, clean: true })

    // Round 2 modifying .mcp.json, .claude/..., .codex/..., .github/..., .vscode/..., .gemini/..., and Antigravity [._]agents?/... configs is pushed to origin and detected:
    writeFileSync(join(repo, 'app.ts'), 'export const v = 3\n')
    writeFileSync(join(repo, '.mcp.json'), '{"mcpServers":{}}\n')
    mkdirSync(join(repo, '.claude', 'hooks'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'settings.json'), '{}\n')
    writeFileSync(join(repo, '.claude', 'hooks', 'run.sh'), '#!/bin/sh\n')
    // A name Git would quote without -z: still matched.
    writeFileSync(join(repo, '.claude', 'hooks', 'ü.sh'), '#!/bin/sh\n')
    mkdirSync(join(repo, '.codex'), { recursive: true })
    writeFileSync(join(repo, '.codex', 'hooks.json'), '{}\n')
    mkdirSync(join(repo, '.github', 'hooks'), { recursive: true })
    writeFileSync(join(repo, '.github', 'hooks', 'pre.json'), '{}\n')
    mkdirSync(join(repo, '.vscode'), { recursive: true })
    writeFileSync(join(repo, '.vscode', 'mcp.json'), '{}\n')
    mkdirSync(join(repo, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(repo, '.gemini', 'hooks.json'), '{}\n')
    writeFileSync(join(repo, '.gemini', 'config', 'mcp_config.json'), '{}\n')
    mkdirSync(join(repo, '.agents', 'plugins', 'demo'), { recursive: true })
    writeFileSync(join(repo, '.agents', 'hooks.json'), '{}\n')
    writeFileSync(join(repo, '.agents', 'plugins', 'demo', 'mcp_config.json'), '{}\n')
    mkdirSync(join(repo, 'nested', '_agent'), { recursive: true })
    writeFileSync(join(repo, 'nested', '_agent', 'plugins.json'), '{}\n')
    execFileSync(gitExe.path, ['add', '.'], { cwd: repo, env: gitEnv })
    execFileSync(gitExe.path, ['commit', '-q', '-m', 'round-2'], { cwd: repo, env: gitEnv })
    const head2Sha = execFileSync(gitExe.path, ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim()
    execFileSync(gitExe.path, ['push', '-q', 'origin', 'feat/round-1'], { cwd: repo, env: gitEnv })

    const configInspect = await inspectReviewCommitAgentConfigs(runner, repo, upstream, head2Sha, baseSha)
    const expectedConfigs = [
      '.agents/hooks.json',
      '.agents/plugins/demo/mcp_config.json',
      '.claude/hooks/run.sh',
      '.claude/hooks/ü.sh',
      '.claude/settings.json',
      '.codex/hooks.json',
      '.gemini/config/mcp_config.json',
      '.gemini/hooks.json',
      '.github/hooks/pre.json',
      '.mcp.json',
      '.vscode/mcp.json',
      'nested/_agent/plugins.json',
    ]
    assert.deepEqual(configInspect.modifiedAgentConfigs.sort(), expectedConfigs)
    assert.deepEqual(configInspect.presentAgentConfigs.sort(), expectedConfigs)
    const mcpObject = execFileSync(gitExe.path, ['rev-parse', `${head2Sha}:.mcp.json`], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim()
    assert.equal(configInspect.presentAgentConfigObjects['.mcp.json'], mcpObject, 'each config is recorded with its object id')

    // From a subfolder with diff.relative on, the whole repository is still scanned.
    execFileSync(gitExe.path, ['config', 'diff.relative', 'true'], { cwd: repo, env: gitEnv })
    const fromSubfolder = await inspectReviewCommitAgentConfigs(runner, join(repo, 'nested'), upstream, head2Sha, baseSha)
    execFileSync(gitExe.path, ['config', '--unset', 'diff.relative'], { cwd: repo, env: gitEnv })
    assert.equal(fromSubfolder.complete, true)
    assert.deepEqual(fromSubfolder.modifiedAgentConfigs.sort(), expectedConfigs)
    assert.deepEqual(fromSubfolder.presentAgentConfigs.sort(), expectedConfigs)

    const refreshed = await refreshAgnosticReviewWorktree(runner, area, upstream, head2Sha, baseSha, 12)
    assert.equal(refreshed, head2Sha)
    assert.equal(readFileSync(join(area.checkout, 'app.ts'), 'utf8'), 'export const v = 3\n')

    const reservations = new ReviewReservations(join(dir, 'reservations.json'))
    let stoppedSeat = false
    const registry = new TempReviewerRegistry()
    const { group } = registry.createGroup({
      hostTabId: 'tab-1',
      hostSessionId: 'sess-1',
      profileId: 'prof-1',
      projectPath: repo,
      repository: 'omaha:3001/daq/daq-service',
      prLabel: 'PR #12',
      prNumber: 12,
      prUrl: 'http://omaha:3001/daq/daq-service/pulls/12',
      head: head2Sha,
      base: baseSha,
      reviewers: resolvedReviewers(['copilot']),      allowAll: true,
      origin: upstream,
    })
    group.requiredSeats.get('copilot')!.area = area
    await shutdownActiveReviewerSeats(snapshotReviewerSeats(registry.list()), reservations, async () => { stoppedSeat = true })
    assert.equal(stoppedSeat, true)
    assert.equal(existsSync(area.helper), false)

    const removed = await removeReviewerArea(area, runner)
    assert.equal(removed, 'removed')
    assert.equal(existsSync(area.root), false)

    const sweptArea = await makeReviewerArea(planReviewerArea(join(dir, 'areas')))
    writeFileSync(join(sweptArea.helper, 'reviewer-brief.md'), 'brief')
    assert.equal(await recoverSweptReviewerCredentials({ launchId: 'l1', root: sweptArea.root }, reservations), 'clean')
    assert.equal(existsSync(sweptArea.helper), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shutdown credential cleanup touches only the seat generation it captured, in the seat area queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seat-shutdown-'))
  try {
    const registry = new TempReviewerRegistry()
    const { group } = registry.createGroup({
      hostTabId: 'tab-1',
      hostSessionId: 'sess-1',
      profileId: 'prof-1',
      projectPath: dir,
      repository: 'owner/repo',
      prLabel: 'PR #12',
      prNumber: 12,
      prUrl: 'https://github.com/owner/repo/pull/12',
      head: HEAD,
      base: HEAD2,
      reviewers: resolvedReviewers(['copilot']),
      allowAll: true,
      origin: 'https://github.com/owner/repo.git',
    })
    const seat = group.requiredSeats.get('copilot')!
    const area = await makeReviewerArea(planReviewerArea(join(dir, 'areas')))
    seat.area = area
    seat.launchId = 'launch-1'
    writeFileSync(join(area.helper, 'seat-receipt.json'), '{}')
    const synced: string[] = []
    const reservations = { setCodexAuthSync: async (launchId: string) => { synced.push(launchId) } } as unknown as Pick<ReviewReservations, 'setCodexAuthSync'>

    // Captured when an install began; the app outlived it and the seat was retried in the same area (keepArea).
    const captured = snapshotReviewerSeats(registry.list())
    registry.resetSeatGeneration(group.id, 'copilot', { keepArea: true })
    assert.equal(seat.area, area)
    assert.equal(seat.launchId, 'launch-1')
    await shutdownActiveReviewerSeats(captured, reservations)
    assert.equal(existsSync(join(area.helper, 'seat-receipt.json')), true, 'the newer generation keeps its credentials')
    assert.deepEqual(synced, [])

    // Cleanup for the current generation waits for area work already queued, and later work waits for it.
    const order: string[] = []
    const queue = new Map<TempReviewerSeat, Promise<unknown>>()
    const serialize = <T>(target: TempReviewerSeat, work: () => Promise<T>): Promise<T> => {
      const next = (queue.get(target) ?? Promise.resolve()).catch(() => {}).then(work)
      queue.set(target, next.catch(() => {}))
      return next
    }
    let releaseEarlier!: () => void
    const earlier = serialize(seat, () => new Promise<void>((resolve) => {
      order.push('earlier')
      releaseEarlier = () => { order.push('earlier done'); resolve() }
    }))
    const recording = { setCodexAuthSync: async (launchId: string) => { order.push(`cleaned ${launchId}`) } } as unknown as Pick<ReviewReservations, 'setCodexAuthSync'>
    const cleaning = shutdownActiveReviewerSeats(snapshotReviewerSeats(registry.list()), recording, undefined, serialize)
    const later = serialize(seat, async () => { order.push('later') })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(order, ['earlier'], 'the cleanup has not started while earlier area work runs')
    assert.equal(existsSync(area.helper), true)
    releaseEarlier()
    await Promise.all([earlier, cleaning, later])
    assert.deepEqual(order, ['earlier', 'earlier done', 'cleaned launch-1', 'later'])
    assert.equal(existsSync(area.helper), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a repeated seat receipt waits for the check already running, and is answered once the receipt was accepted', async () => {
  const seat = { lifecycle: 'running', submittedReceipt: null } as unknown as TempReviewerSeat
  const receipt = { kind: 'approved' as const, remoteId: 7, itemType: 'review' }
  let checks = 0
  let finish!: (answer: { ok: boolean; message: string }) => void
  const slowCheck = () => { checks += 1; return new Promise<{ ok: boolean; message: string }>((resolve) => { finish = resolve }) }

  // The helper gave up on a slow but successful check and sent the same receipt again: both get the one check's answer.
  const first = submitSeatReceipt(seat, receipt, slowCheck)
  const repeat = submitSeatReceipt(seat, { ...receipt }, slowCheck)
  const other = await submitSeatReceipt(seat, { ...receipt, remoteId: 8 }, slowCheck)
  assert.deepEqual(other, { ok: false, message: 'A receipt is already being checked for this reviewer.' })
  seat.lifecycle = 'approved'
  finish({ ok: true, message: 'Verified approved on PR (review:7).' })
  assert.deepEqual(await first, { ok: true, message: 'Verified approved on PR (review:7).' })
  assert.deepEqual(await repeat, await first)
  assert.equal(checks, 1)

  // Sent again after it was accepted: the result stands instead of an error.
  const later = await submitSeatReceipt(seat, { ...receipt }, slowCheck)
  assert.equal(later.ok, true)
  assert.match(later.message, /already accepted.*approved/)
  assert.equal(checks, 1)
  const different = await submitSeatReceipt(seat, { ...receipt, remoteId: 9 }, slowCheck)
  assert.deepEqual(different, { ok: false, message: 'This reviewer already has a result for the current round.' })
})

test('a seat receipt that fails its check, or whose check throws, is released for the next try', async () => {
  const seat = { lifecycle: 'running', submittedReceipt: null } as unknown as TempReviewerSeat
  const receipt = { kind: 'findings' as const, remoteId: 11, itemType: 'inline' }
  const failed = await submitSeatReceipt(seat, receipt, async () => ({ ok: false, message: 'Could not verify.' }))
  assert.equal(failed.ok, false)
  assert.equal(seat.submittedReceipt, null)
  await assert.rejects(submitSeatReceipt(seat, receipt, async () => { throw new Error('forge read failed') }), /forge read failed/)
  assert.equal(seat.submittedReceipt, null)
  let ran = false
  const retried = await submitSeatReceipt(seat, receipt, async () => { ran = true; return { ok: true, message: 'Recorded.' } })
  assert.equal(ran, true)
  assert.equal(retried.ok, true)
  assert.deepEqual(seat.submittedReceipt, receipt)
})

test('ended-group eviction stays scoped to the same hostTabId and URL-only PRs deduplicate across normalized URLs', () => {
  const registry = new TempReviewerRegistry()
  const baseInit = {
    profileId: 'prof-1',
    projectPath: '/tmp/repo',
    repository: 'host/org/repo',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['claude']),
    allowAll: true,
    origin: 'https://host/org/repo.git',
  }

  // Tab A finishes PR #10; Tab B starts PR #11 in the same workspace -> Tab A's ended group stays intact.
  const tabA = registry.createGroup({
    ...baseInit, hostTabId: 'tab-a', hostSessionId: 's-a', prLabel: 'PR #10', prNumber: 10, prUrl: 'https://host/org/repo/pull/10',
  })
  registry.endGroup(tabA.group.id, 'approved')
  const tabB = registry.createGroup({
    ...baseInit, hostTabId: 'tab-b', hostSessionId: 's-b', prLabel: 'PR #11', prNumber: 11, prUrl: 'https://host/org/repo/pull/11',
  })
  assert.equal(registry.latestForHost('tab-a')?.id, tabA.group.id, 'Tab B must not evict Tab A ended group')
  assert.equal(registry.authorizeHostKey(tabA.hostKey)?.id, tabA.group.id, 'Tab A hostKey still resolves ended group')
  assert.equal(registry.activeForHost('tab-b')?.id, tabB.group.id)

  // Starting a new group on Tab A evicts Tab A's own ended group (not Tab B's).
  const tabA2 = registry.createGroup({
    ...baseInit, hostTabId: 'tab-a', hostSessionId: 's-a', prLabel: 'PR #12', prNumber: 12, prUrl: 'https://host/org/repo/pull/12',
  })
  assert.equal(registry.group(tabA.group.id), null)
  assert.equal(registry.activeForHost('tab-a')?.id, tabA2.group.id)
  assert.equal(registry.activeForHost('tab-b')?.id, tabB.group.id)

  // URL-only PR (prNumber === null) deduplicates against normalized URLs (sub-pages, query, trailing slash, case).
  const urlOnly = registry.createGroup({
    ...baseInit, hostTabId: null, hostSessionId: null, prLabel: 'PR URL', prNumber: null, prUrl: 'https://Host/org/repo/pull/99/files?w=1#diff',
  })
  assert.throws(() => registry.createGroup({
    ...baseInit, hostTabId: null, hostSessionId: null, prLabel: 'PR URL dup', prNumber: null, prUrl: 'https://host/org/repo/pull/99/',
  }), /already has temporary reviewers running/)

  // Ended untagged groups are retained until the same PR restarts (or cap of 8 is reached).
  registry.endGroup(urlOnly.group.id, 'stopped')
  const otherUntagged = registry.createGroup({
    ...baseInit, hostTabId: null, hostSessionId: null, prLabel: 'PR #100', prNumber: 100, prUrl: 'https://host/org/repo/pull/100',
  })
  assert.equal(registry.authorizeHostKey(urlOnly.hostKey)?.id, urlOnly.group.id, 'unrelated untagged run does not evict ended untagged group')
  assert.equal(registry.activeForPull('host/org/repo', 100)?.id, otherUntagged.group.id)
  // Restarting the same URL-only PR evicts its earlier ended group.
  const restarted = registry.createGroup({
    ...baseInit, hostTabId: null, hostSessionId: null, prLabel: 'PR URL 2', prNumber: null, prUrl: 'https://host/org/repo/pull/99',
  })
  assert.equal(registry.group(urlOnly.group.id), null)
  assert.equal(registry.activeForPull('host/org/repo', null, 'https://host/org/repo/pull/99/commits')?.id, restarted.group.id)
})

test('ended runs keep the moment they first ended, and a closed host keeps its finished runs, bounded per workspace', () => {
  let now = 1_000
  const registry = new TempReviewerRegistry(() => now)
  const baseInit = {
    profileId: 'prof-1',
    projectPath: '/tmp/repo',
    repository: 'host/org/repo',
    head: HEAD,
    base: BASE,
    reviewers: resolvedReviewers(['claude']),
    allowAll: true,
    origin: 'https://host/org/repo.git',
  }
  const start = (hostTabId: string | null, prNumber: number) => registry.createGroup({
    ...baseInit, hostTabId, hostSessionId: hostTabId ? `s-${hostTabId}` : null, prLabel: `PR #${prNumber}`, prNumber, prUrl: `https://host/org/repo/pull/${prNumber}`,
  })

  // endGroup stamps endedAt once; ending again keeps it, so the strip's expiry does not restart.
  const ended = start('tab-a', 1)
  assert.equal(ended.group.endedAt, null)
  registry.endGroup(ended.group.id, 'approved')
  assert.equal(ended.group.endedAt, 1_000)
  now = 5_000
  registry.endGroup(ended.group.id, 'merged')
  assert.equal(ended.group.endedAt, 1_000)
  assert.equal(registry.view(ended.group).endedAt, 1_000)

  // Dismissing the last seat ends the run too, and stamps it.
  const dismissed = start('tab-b', 2)
  registry.dismissSeat(dismissed.group.id, [...dismissed.group.requiredSeats.keys()][0]!)
  assert.equal(dismissed.group.stage, 'ended')
  assert.equal(dismissed.group.endedAt, 5_000)

  // The host tab closes after its run finished: the record stays whole for its host key, marked as orphaned.
  now = 6_000
  registry.hostTabClosed('tab-a')
  assert.equal(ended.group.hostTabClosedAt, 6_000)
  assert.equal(ended.group.hostTabId, 'tab-a', 'the host tab id is kept for lookups')
  assert.equal(registry.authorizeHostKey(ended.hostKey)?.id, ended.group.id, 'a late host-key wait still reads the final result')
  assert.equal(registry.latestForHost('tab-a')?.id, ended.group.id)
  assert.equal(registry.view(ended.group).hostTabClosedAt, 6_000)

  // A run still active when its host closes is not stamped: the caller ends and forgets it as before.
  const active = start('tab-c', 3)
  registry.hostTabClosed('tab-c')
  assert.equal(active.group.hostTabClosedAt, null)
  assert.equal(registry.view(active.group).hostTabClosedAt, undefined)

  // Orphaned and untagged finished runs share the per-workspace cap; the oldest goes first.
  const orphans = [ended]
  for (let index = 0; index < 8; index++) {
    const run = start(`tab-x${index}`, 10 + index)
    registry.endGroup(run.group.id, 'approved')
    registry.hostTabClosed(`tab-x${index}`)
    orphans.push(run)
  }
  assert.equal(registry.group(ended.group.id), null, 'the oldest orphan is dropped once nine are kept')
  assert.equal(registry.authorizeHostKey(orphans[1]!.hostKey)?.id, orphans[1]!.group.id)
  assert.equal(registry.list().filter((group) => group.hostTabClosedAt !== null).length, 8)
  // An unrelated workspace's orphans do not count against this one.
  const otherWorkspace = registry.createGroup({ ...baseInit, profileId: 'prof-2', hostTabId: 'tab-o', hostSessionId: 's-o', prLabel: 'PR #90', prNumber: 90, prUrl: 'https://host/org/repo/pull/90' })
  registry.endGroup(otherWorkspace.group.id, 'approved')
  registry.hostTabClosed('tab-o')
  assert.equal(registry.list().filter((group) => group.profileId === 'prof-1' && group.hostTabClosedAt !== null).length, 8)
  assert.ok(registry.group(otherWorkspace.group.id))
  // A new untagged run makes room for itself among the retained ones.
  start(null, 200)
  assert.equal(registry.list().filter((group) => group.profileId === 'prof-1' && group.stage === 'ended' && group.hostTabClosedAt !== null).length, 7)})

test('a retained run that ends after the workspace filled its places takes one, and keeps its own record', () => {
  let now = 1_000
  const registry = new TempReviewerRegistry(() => now)
  const baseInit = {
    profileId: 'prof-1', projectPath: '/tmp/repo', repository: 'host/org/repo', head: HEAD, base: BASE,
    reviewers: resolvedReviewers(['claude']), allowAll: true, origin: 'https://host/org/repo.git',
  }
  const start = (hostTabId: string | null, prNumber: number) => registry.createGroup({
    ...baseInit, hostTabId, hostSessionId: hostTabId ? `s-${hostTabId}` : null, prLabel: `PR #${prNumber}`, prNumber, prUrl: `https://host/org/repo/pull/${prNumber}`,
  })
  const retained = (): number => registry.list().filter((group) => group.profileId === 'prof-1' && group.stage === 'ended' && (group.hostTabId === null || group.hostTabClosedAt !== null)).length
  // An untagged run reserves a place when it starts, then eight tab-hosted runs end and their hosts close meanwhile.
  const untagged = start(null, 300)
  for (let index = 0; index < 8; index++) {
    const run = start(`tab-y${index}`, 310 + index)
    now += 10
    registry.endGroup(run.group.id, 'approved')
    registry.hostTabClosed(`tab-y${index}`)
  }
  assert.equal(retained(), 8)
  // The untagged run ends last: the place it takes is the longest-ended run's, not its own.
  now += 10
  registry.endGroup(untagged.group.id, 'approved')
  assert.equal(retained(), 8, 'the cap holds when a retained run ends')
  assert.ok(registry.group(untagged.group.id), 'the run that just ended keeps its record for the reads that follow')
  // Dismissing the last seat ends a run the same way.
  const dismissed = start(null, 400)
  const seatId = [...dismissed.group.requiredSeats.keys()][0]!
  now += 10
  registry.dismissSeat(dismissed.group.id, seatId)
  assert.equal(retained(), 8, 'and when its last seat is dismissed')
  assert.ok(registry.group(dismissed.group.id))
  // A clock that goes back does not change who goes first: the order the runs ended does.
  const earlier = start(null, 600)
  const earlierSeat = [...earlier.group.requiredSeats.keys()][0]!
  now -= 1_000
  registry.dismissSeat(earlier.group.id, earlierSeat)
  assert.equal(retained(), 8)
  assert.ok(registry.group(earlier.group.id), 'a run ending after the clock went back keeps its record')
})

test('runs that end at the same moment go in the order they ended, not the order they started', () => {
  const registry = new TempReviewerRegistry(() => 7_000)
  const baseInit = {
    profileId: 'prof-1', projectPath: '/tmp/repo', repository: 'host/org/repo', head: HEAD, base: BASE,
    reviewers: resolvedReviewers(['claude']), allowAll: true, origin: 'https://host/org/repo.git',
  }
  const start = (hostTabId: string | null, prNumber: number) => registry.createGroup({
    ...baseInit, hostTabId, hostSessionId: hostTabId ? `s-${hostTabId}` : null, prLabel: `PR #${prNumber}`, prNumber, prUrl: `https://host/org/repo/pull/${prNumber}`,
  })
  const untagged = start(null, 700)
  for (let index = 0; index < 8; index++) {
    const run = start(`tab-z${index}`, 710 + index)
    registry.endGroup(run.group.id, 'approved')
    registry.hostTabClosed(`tab-z${index}`)
  }
  registry.endGroup(untagged.group.id, 'approved')
  assert.ok(registry.group(untagged.group.id), 'the run started first but ended last keeps its record')
  assert.equal(registry.authorizeHostKey(untagged.hostKey)?.id, untagged.group.id, 'its host key still reads its outcome')
})

test('legacy Codex reviewers keep root approval flags out of exec for PR and meeting seats', () => {
  const help = 'exec --ask-for-approval --sandbox'
  const { allowAllArgs } = resolveOtherCliReviewerArgs('codex', undefined, true, help, 'demo')
  const model = ['--model', 'gpt-6.3-astra']
  const meeting = ['-c', 'mcp_servers.meeting.url="http://localhost"']
  const options = { help, generation: 'seat', addDirArgs: ['--add-dir', 'brief'], prompt: 'review', oneShot: true,
    configArgs: [...model, ...allowAllArgs] }
  const tail = ['--add-dir', 'brief', 'review']
  const sandbox = ['--sandbox', 'danger-full-access']
  assert.deepEqual(buildOtherCliReviewerCliArgs('codex', options),
    ['--ask-for-approval', 'never', 'exec', ...model, ...sandbox, ...tail])
  assert.deepEqual(buildOtherCliReviewerCliArgs('codex', { ...options, help: help + ' --config', configArgs: [...options.configArgs, ...meeting] }),
    ['exec', ...model, '--config', 'approval_policy="never"', ...sandbox, ...meeting, ...tail])
  assert.deepEqual(buildOtherCliReviewerCliArgs('codex', { ...options, oneShot: false }), [...options.configArgs, ...tail])
})

test('private local review cannot authorize a PR review', () => {
  for (const prompt of ['/review-and-fix-local', '$review-and-fix-local', 'review and fix my local changes', '/review-and-fix-local check #42']) {
    assert.equal(prReviewAndFixRequest(prompt), null)
  }
})
