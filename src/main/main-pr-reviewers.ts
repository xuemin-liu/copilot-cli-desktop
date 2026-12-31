/**
 * Temporary hidden PR reviewers: their seats, worktree areas, rounds, evidence checks and the round limit.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  requireEnabledCli,
  reviewerBlock,
} from './main-cli-policy.js'
import { randomBytes } from 'node:crypto'
import {
  githubPullUrlKey,
  inspectReviewCommitAgentConfigs,
  refreshAgnosticReviewWorktree,
  reviewTipIn,
  type ReviewerArea,
} from './pr-review-launch.js'
import { DEFAULT_PR_MARKER } from './pr-loop-rules.js'
import { githubRemoteRepository } from './workflow-github.js'
import {
  confirmReviewRevision,
  originReviewTips,
  ReviewMoved,
  reviewRefs,
  revisionChange,
  type ReviewPair,
  type ReviewRefs,
} from './pr-review-revision.js'
import {
  canReviewUpdate,
  checkedPause,
  pauseAdvice,
  pauseNextStep,
  requiresReviewStop,
  UNCHECKED_MERGE,
  type ReviewPause,
} from './pr-review-pause.js'
import {
  blockReviewRound,
  pauseReview,
  refreshReviewPause,
} from './main-review-pause.js'
import {
  exactLinuxPost,
  linuxVerdict,
  validLinuxPull,
} from './wsl-verdict.js'
import {
  confirmLivePair,
  inspectTargetAdvance,
  requireCleanAdvance,
  retentionAdvice,
  RetentionRefused,
} from './pr-review-retention.js'
import type { WslClient } from './wsl-client.js'
import {
  mkdir,
  writeFile,
} from 'node:fs/promises'
import {
  isAbsolute,
  join,
  resolve,
} from 'node:path'
import { app } from 'electron'
import { isLocalFilesystemPath } from './external-targets.js'
import { isSameFolder } from './file-view.js'
import type { GitRunner } from './git-runner.js'
import {
  type ResolvedReviewer,
  resolveReviewerEntries,
  type ReviewerOverrides,
  sameReviewerOverrides,
} from './reviewer-settings.js'
import { isReviewerCli } from './session-cli.js'
import { constantTimeTokenEqual } from '../cli/runtime-core.js'
import { killProcessTree } from './process-tree.js'
import {
  hashSeatReceiptToken,
  hasPrReviewLimitRecord,
  hasReviewExplanation,
  isVerifiedGitea,
  resolveTrustedForgeEndpoint,
  resolveVerifiedForgeKind,
  reviewOriginMatchesPull,
  type ForgePullEvidenceSnapshot,
  verifySeatOutcomeFromSnapshot,
} from './pr-forge-evidence.js'
import {
  buildReviewerBrief,
  discloseAgentConfigs,
  interactiveSeatsToReconcile,
  isRecoveryReplay,
  normalizePullUrlKey,
  parseAnyPullRequestInput,
  prReviewAndFixRequest,
  prReviewRoundLimitHeading,
  prReviewRoundLimitReached,
  reconcileSeatWithEvidenceLoader,
  repositoryLabelFromOrigin,
  shutdownActiveReviewerSeats,
  snapshotReviewerSeat,
  submitSeatReceipt,
  type TempReviewerGroup,
  type TempReviewerSeat,
  undisclosedAgentConfigs,
} from './pr-temp-reviewers.js'
import { MeetingError } from './meeting.js'
import {
  type DeliveryGrant,
  deliveryGrantMatches,
  deliveryPullUrlMatches,
  type DeliveryTarget,
} from './deliver-pr.js'
import {
  minorDeferralActive,
  minorDeferralRounds,
} from './review-deferral.js'
import {
  isPrReviewRecordId,
  type PrReviewerFinishOptions,
  type PrReviewerFinishOutcome,
  prReviewerTimeoutOverrideMs,
} from './pr-review-limit.js'
import { PR_VERIFICATION_LABELS } from './pr-verification.js'
import { startVerificationAttempt } from './pr-verification-session.js'
import type {
  MeetingRequest,
  MeetingResponse,
} from './meeting-session.js'
import {
  containsCheckout,
  localReviewFolder,
  nestedPrCheckout,
  nonGitWorkspace,
} from './pr-review-checkout.js'
import {
  resolveProjectWorktree,
  sameFolderOnDisk,
} from './git-discovery.js'
import type { DesktopSessionTab } from './types.js'
import type { TempReviewerGroupView } from './types.js'
import { realPathNative } from './real-path.js'
import { samePath } from './host-path.js'
import type { WorkspaceProfile } from './types.js'
import {
  automationCloses,
  deliveryTiming,
  broadcastState,
  bundledPrWorkflows,
  getModelCatalog,
  loadForgeEvidenceForGroup,
  meetingControl,
  meetingGitRunner,
  meetingOutbox,
  meetingReviewers,
  tempReviewers,
  wsl,
} from './main.js'
import {
  desktopConfig,
  followups,
  linuxReviews,
  tabsState,
} from './main-variables.js'
import {
  operationNotice,
  reviewReservations,
} from './main-workflow-stores.js'
import { scheduleActivityBroadcast } from './main-session-events.js'
import {
  cleanupTempReviewerAreaOnly,
  launchTempReviewerSeatNow,
} from './main-reviewer-seats.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { sendSessionTask } from './main-desktop-sends.js'
import { closeSessionTab } from './main-session-close.js'
import { meetingTabTags } from './main-other-cli.js'
import { observe } from './main-workspaces.js'
import {
  coWorkTabFolder,
  deliveryGrants,
  meetingJournalTurns,
  meetingPromptSettled,
  meetingReader,
} from './main-meeting-delivery.js'
import {
  linuxPulls,
  meetingEntries,
  type WslReviewGuard,
} from './main-wsl-meetings.js'
import {
  boundReviewHost,
  pullSeatReserved,
  resolveMeetingHostTab,
  reviewerCapacityError,
} from './main-meeting-reviewers.js'
import {
  assertReviewerStopped,
  closeLinuxReviewer,
  holdLinuxReviewer,
} from './main-reviewer-capacity.js'

const SAFE_GIT_REF_INPUT = /^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,127}$/

async function resolveGitRevisionsForReview(
  runner: GitRunner,
  folder: string,
  headInput?: string,
  baseInput?: string,
): Promise<{ ok: true; head: string; base: string } | { ok: false; message: string }> {
  const readGit = async (args: string[]): Promise<string | null> => {
    const res = await runner.run({ cwd: folder, args, kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 }).catch(() => null)
    return res && res.exitCode === 0 ? res.stdout.toString('utf8').trim() : null
  }
  const headRef = headInput?.trim() || 'HEAD'
  if (!SAFE_GIT_REF_INPUT.test(headRef)) {
    return { ok: false, message: 'Invalid head revision.' }
  }
  const head = await readGit(['rev-parse', '--verify', `${headRef}^{commit}`])
  if (!head || !/^[a-f0-9]{40,64}$/.test(head)) {
    return { ok: false, message: `Could not resolve head commit "${headRef}" in ${folder}.` }
  }

  if (baseInput && baseInput.trim()) {
    const baseRef = baseInput.trim()
    if (!SAFE_GIT_REF_INPUT.test(baseRef)) {
      return { ok: false, message: 'Invalid base revision.' }
    }
    const resolvedBase = await readGit(['rev-parse', '--verify', `${baseRef}^{commit}`])
    if (!resolvedBase || !/^[a-f0-9]{40,64}$/.test(resolvedBase)) {
      return { ok: false, message: `Could not resolve base revision "${baseRef}" in ${folder}. Fetch the target branch first or pass a full commit SHA.` }
    }
    return { ok: true, head, base: resolvedBase }
  }

  for (const candidate of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'main', 'master']) {
    const targetTip = await readGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
    if (!targetTip || !/^[a-f0-9]{40,64}$/.test(targetTip)) continue
    if (targetTip !== head) return { ok: true, head, base: targetTip }
  }
  const parent = await readGit(['rev-parse', '--verify', '--quiet', `${head}~1^{commit}`])
  if (parent && /^[a-f0-9]{40,64}$/.test(parent) && parent !== head) {
    return { ok: true, head, base: parent }
  }
  return {
    ok: false,
    message: 'Could not infer a distinct base commit for HEAD; pass the target branch or base SHA explicitly (e.g. -Base origin/main or base: "origin/main").',
  }
}

const tempSeatTimers = new Map<string, { timer: NodeJS.Timeout; finished: Promise<void>; finish: () => void }>()
const tempGroupVerifyQueues = new Map<string, Promise<void>>()

function tempSeatTimerKey(seat: Pick<TempReviewerSeat, 'groupId' | 'id' | 'generation'>): string {
  return `${seat.groupId}:${seat.id}:${seat.generation}`
}

export function clearTempSeatTimer(seat: Pick<TempReviewerSeat, 'groupId' | 'id' | 'generation'>): void {
  clearTempSeatTimerByKey(tempSeatTimerKey(seat))
}

function clearTempSeatTimerByKey(key: string): void {
  const existing = tempSeatTimers.get(key)
  if (existing) {
    clearTimeout(existing.timer)
    tempSeatTimers.delete(key)
    existing.finish()
  }
}

export function reviewerTimeoutOverrideMs(): number | null {
  return prReviewerTimeoutOverrideMs(process.env.COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS)
}

const tempSeatTabCloses = new Map<string, Promise<void>>()

export function stopAndCloseTempReviewerTabOnly(seat: TempReviewerSeat): Promise<void> {
  clearTempSeatTimer(seat)
  const key = `${seat.groupId}:${seat.id}`
  const tabId = seat.tabId
  seat.tabId = null
  const previous = tempSeatTabCloses.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => {
    if (!tabId) return
    const managed = managedTabs.get(tabId)
    if (managed?.session.lastSessionId) {
      seat.lastSessionId = managed.session.lastSessionId
    }
    const pid = managed?.session.processId ?? tabsState.tabs.find((t) => t.id === tabId)?.processId ?? null
    if (process.platform === 'win32') await managed?.session.stop().catch(() => {})
    else if (pid && pid > 1) {
      await killProcessTree(pid).catch(() => {})
    }
    if (tabsState.tabs.some((tab) => tab.id === tabId)) {
      await closeSessionTab(tabId).catch(() => {})
    }
  })
  tempSeatTabCloses.set(key, next)
  void next.finally(() => {
    if (tempSeatTabCloses.get(key) === next) tempSeatTabCloses.delete(key)
  })
  return next
}

export async function cleanupTempReviewerSeat(seat: TempReviewerSeat): Promise<void> {
  const pendingLaunch = cancelTempSeatLaunch(seat)
  await stopAndCloseTempReviewerTabOnly(seat)
  if (pendingLaunch) await pendingLaunch
  await stopAndCloseTempReviewerTabOnly(seat)
  await withTempSeatArea(seat, () => cleanupTempReviewerAreaOnly(seat))
}

export async function teardownTempReviewerSeats(seats: readonly TempReviewerSeat[]): Promise<void> {
  for (const seat of seats) {
    await cleanupTempReviewerSeat(seat)
  }
  broadcastState()
}

export function explicitHttpOriginFromGitOrigin(rawOrigin: string): string | null {
  if (!/^http:\/\//i.test(rawOrigin.trim())) return null
  try {
    return new URL(rawOrigin.trim()).origin.toLowerCase()
  } catch {
    return null
  }
}

type ReviewSubject = Pick<TempReviewerGroup, 'hostTabId' | 'origin' | 'prNumber' | 'prUrl' | 'repository' | 'projectPath' | 'deliveryTarget' | 'refs' | 'pause'> & { base?: string }

export async function currentOriginTips(subject: ReviewSubject, runner: GitRunner, refs: ReviewRefs) {
  const { projectPath: cwd, origin } = subject
  const result = await runner.run({ cwd, args: ['remote', 'get-url', 'origin'], kind: 'read', disableHooks: true,
    timeoutMs: 30_000, maxStdoutBytes: 64_000 })
  if (result.exitCode !== 0 || result.stdoutTruncated || result.stdout.toString('utf8').trim() !== origin) {
    throw new Error('Git origin changed or could not be verified. Check the review checkout.')
  }
  return originReviewTips(runner, cwd, origin, refs)
}

async function prepareReviewRevision(
  subject: ReviewSubject, runner: GitRunner | null, headInput?: string, baseInput?: string, linux?: WslReviewGuard,
) {
  // This check precedes the last live ref read. Nothing in a background observation admits a round.
  const checkUpdate = async (pair: ReviewPair): Promise<ReviewPause | undefined> => {
    if (!subject.base || (pair.base === subject.base && !subject.pause?.conflictSeen)) return
    if (linux) {
      const { snapshot, advance } = await refreshLinuxPull(linux, true, true, subject.base, true)
      const moved = revisionChange(pair, snapshot)
      if (moved) throw new ReviewMoved(moved, 'advance', { head: snapshot.head, base: snapshot.base })
      return checkedPause(pair, advance, subject.pause)
    }
    if (!runner || (!subject.refs && !subject.deliveryTarget)) return
    return checkedPause(pair, await inspectTargetAdvance(runner, subject.projectPath, subject.base, pair), subject.pause)
  }
  if (linux) {
    if (subject.prUrl !== linux.pull.url || !linux.current() || !linux.checked.inspection) throw new Error('The Linux PR changed.')
    const update = await checkUpdate(linux.pull)
    const { snapshot } = await refreshLinuxPull(linux, true, true)
    const moved = revisionChange(linux.pull, snapshot)
    if (moved) throw new ReviewMoved(moved, 'advance', { head: snapshot.head, base: snapshot.base })
    deliveryTiming?.revision(subject.hostTabId, subject.prNumber, linux.pull, snapshot)
    const refs = reviewRefs(subject, { supported: true, snapshot })
    return { revisions: linux.pull, configInspection: linux.checked.inspection, refs, update }
  }
  if (!runner) throw new Error('Git is not available.')
  const read = () => loadForgeEvidenceForGroup(subject, { liveBranchTips: true, metadataOnly: true })
  let pin = subject
  if (!baseInput?.trim()) {
    const initial = await read()
    const refs = reviewRefs(subject, initial)
    if (refs && initial.supported) {
      pin = { ...subject, refs }
      baseInput = initial.snapshot.base
    } else if (!initial.supported) {
      // A manual host has no branch API. Only the first round may infer a default.
      baseInput = subject.base
    }
  }
  const revisions = await resolveGitRevisionsForReview(runner, subject.projectPath, headInput, baseInput)
  if (!revisions.ok) throw new Error(revisions.message)
  const configInspection = await inspectReviewCommitAgentConfigs(runner, subject.projectPath, subject.origin, revisions.head, revisions.base)
  const update = await checkUpdate(revisions)
  const refs = await confirmReviewRevision(pin, revisions, async () => {
    const live = await read()
    if (live.supported) deliveryTiming?.revision(subject.hostTabId, subject.prNumber, revisions, live.snapshot)
    return live
  }, names => currentOriginTips(subject, runner, names))
  if (refs) {
    for (const [input, ref] of [[headInput, refs.headRef], [baseInput, refs.baseRef]] as const) {
      const named = /^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)(.+)$/.exec(input?.trim() ?? '')
      if (named && named[1] !== ref) throw new ReviewMoved('Requested branch does not match the live PR. Check the source and target refs.')
    }
  }
  return { revisions, configInspection, refs, update }
}

function obsoleteMessage(group: TempReviewerGroup, reason: string | ReviewMoved): string {
  const change = typeof reason === 'string' ? new ReviewMoved(reason) : reason
  return change.notice(prReviewRoundLimitReached(group))
}

/** Never replace a seat or its checkout on the strength of an old round pin. */
export async function requireCurrentReview(group: TempReviewerGroup): Promise<void> {
  if (group.obsolete) throw new ReviewMoved(group.obsolete)
  if (!group.refs && !group.deliveryTarget) return
  const { round, head, base } = group
  const current = () => group.round === round && group.stage !== 'ended'
  try {
    const read = () => loadForgeEvidenceForGroup(group, { metadataOnly: true, liveBranchTips: true })
    const linux = linuxPulls.get(group)
    // The Linux worker checks the actual Git remote on each read.
    await confirmReviewRevision(group, { head, base }, read, linux ? null : async refs => {
      const runner = await meetingGitRunner()
      if (!runner) throw new Error('Git is not available.')
      return currentOriginTips(group, runner, refs)
    })
    if (!current()) throw new Error('The review round changed.')
    if (group.obsolete) throw new ReviewMoved(group.obsolete)
  } catch (error) {
    if (error instanceof ReviewMoved && current()) pauseReview(group, error)
    throw error
  }
}

export async function reconcileTempReviewerSeatEvidence(
  group: TempReviewerGroup,
  seat: TempReviewerSeat,
  trigger: 'completed' | 'crashed' | 'receipt' | 'idle',
  eventContext?: { expectedRound: number; expectedGeneration: string },
): Promise<MeetingResponse> {
  // Snapshot the originating round & seat generation BEFORE waiting on the per-group verification queue!
  const expectedRound = eventContext?.expectedRound ?? group.round
  const expectedGeneration = eventContext?.expectedGeneration ?? seat.generation
  const deadline = tempSeatTimers.get(tempSeatTimerKey(seat))
  const prev = tempGroupVerifyQueues.get(group.id) ?? Promise.resolve()
  let result: MeetingResponse = { ok: false, message: 'Verification skipped.' }
  const next = prev.catch(() => {}).then(async () => {
    let change: ReviewMoved | undefined
    result = await reconcileSeatWithEvidenceLoader({
      registry: tempReviewers,
      group,
      seat,
      trigger,
      expectedRound,
      expectedGeneration,
      isShuttingDown: shuttingDown,
      // Rechecked after the forge read too: a Retry can cancel the launch while this event is being reconciled.
      isSuperseded: () => tempSeatLaunchCancelled(seat),
      onClearTimer: clearTempSeatTimer,
      onBroadcast: broadcastState,
      loadEvidence: async () => {
        // A stalled read must release the verification queue when its seat times out or is replaced.
        const read = loadForgeEvidenceForGroup(group, { liveBranchTips: true })
        const loaded = deadline ? await Promise.race([read, deadline.finished]) : await read
        if (!loaded) throw new Error('Reviewer verification ended.')
        try {
          reviewRefs(group, loaded)
        } catch (error) {
          if (error instanceof ReviewMoved) {
            change = error
            return { supported: true, verified: null, obsolete: obsoleteMessage(group, error) }
          }
          throw error
        }
        if (!loaded.supported) return { supported: false }
        const verified = verifySeatOutcomeFromSnapshot({
          snapshot: loaded.snapshot,
          tag: seat.tag,
          requireExactReviewerTags: group.requireExactReviewerTags,
          head: group.head,
          base: group.base,
          baseMovedInGroup: group.baseMovedInGroup,
          roundStartedAtMs: seat.roundStartedAt,
          marker: group.marker,
          claimedEvidenceKeys: group.claimedEvidenceKeys,
          receipt: seat.submittedReceipt,
        })
        // The named branch (not the PR's cached base SHA) changed after admission.
        // A later return to the original tip cannot restore this round's approvals.
        const moved = revisionChange(group, loaded.snapshot)
        const { head, base } = loaded.snapshot
        if (moved) change = new ReviewMoved(moved, 'advance', { head, base })
        return { supported: true, verified, ...(moved && { obsolete: obsoleteMessage(group, moved) }),
          explained: !!(moved || group.obsolete) && !verified && hasReviewExplanation(loaded.snapshot, group, seat) }
      },
    })
    if (change && group.obsolete && group.round === expectedRound && seat.generation === expectedGeneration
      && group.requiredSeats.get(seat.id) === seat) pauseReview(group, change)
  })
  tempGroupVerifyQueues.set(group.id, next)
  void next.finally(() => {
    if (tempGroupVerifyQueues.get(group.id) === next) tempGroupVerifyQueues.delete(group.id)
  })
  await next
  return result
}

export async function handleTempSeatRequest(payload: Record<string, unknown>, channel: 'receipt' | 'progress'): Promise<MeetingResponse> {
  const groupId = typeof payload.groupId === 'string' ? payload.groupId : ''
  const cli = payload.cli
  const seatId = typeof payload.seatId === 'string' ? payload.seatId : ''
  const generation = typeof payload.generation === 'string' ? payload.generation : ''
  const seatToken = typeof payload.seatToken === 'string' ? payload.seatToken : ''
  const round = Number(payload.round)
  const head = typeof payload.head === 'string' ? payload.head.toLowerCase() : ''
  const base = typeof payload.base === 'string' ? payload.base.toLowerCase() : ''
  if (!groupId || !seatId || !isReviewerCli(cli) || !/^[a-f0-9]{64}$/.test(seatToken)) {
    return { ok: false, message: 'Invalid seat receipt parameters.' }
  }
  const group = tempReviewers.group(groupId)
  const seat = group?.requiredSeats.get(seatId)
  if (!group || group.stage === 'ended' || !seat || seat.cli !== cli || !seat.seatReceiptTokenHash) {
    return { ok: false, message: 'This temporary reviewer seat is no longer active.' }
  }
  const candidateHash = hashSeatReceiptToken(seatToken)
  if (!constantTimeTokenEqual(candidateHash, seat.seatReceiptTokenHash)) {
    return { ok: false, message: 'Seat receipt token did not match.' }
  }
  if (seat.generation !== generation || group.round !== round || group.head !== head || group.base !== base) {
    return { ok: false, message: 'Stale seat receipt for an earlier round or revision.' }
  }
  if (channel === 'progress') {
    const fields = ['groupId', 'seatId', 'cli', 'generation', 'round', 'head', 'base', 'seatToken', 'attempt', 'report']
    if (payload.round !== round || Object.keys(payload).some(key => !fields.includes(key))
      || tempSeatLaunchCancelled(seat) || !tempReviewers.recordProgress(seat, payload.attempt, payload.report)) {
      return { ok: false, message: 'Invalid or stale verification progress.' }
    }
    scheduleActivityBroadcast()
    return { ok: true, message: 'Recorded verification progress.' }
  }
  const kind = payload.kind
  const remoteId = Number(payload.remoteId)
  const itemType = typeof payload.itemType === 'string' ? payload.itemType : undefined
  if ((itemType !== undefined && !['review', 'inline', 'issue', 'any'].includes(itemType))
    || (kind !== 'approved' && kind !== 'findings') || !Number.isSafeInteger(remoteId) || remoteId < 1) {
    return { ok: false, message: 'Invalid seat receipt parameters.' }
  }
  const receipt = { kind, remoteId, ...(itemType ? { itemType } : {}) } as const
  return submitSeatReceipt(seat, receipt, () => reconcileTempReviewerSeatEvidence(group, seat, 'receipt', {
    expectedRound: round,
    expectedGeneration: generation,
  }))
}

let interactiveSeatReconciler: NodeJS.Timeout | null = null
let reconcilingInteractiveSeats = false
/** Non-Copilot interactive sessions do not report idle. A normal poll without
 * evidence keeps them running. A confirmed move ends work on the old pair. */
function ensureInteractiveSeatReconciler(): void {
  if (interactiveSeatReconciler) return
  interactiveSeatReconciler = setInterval(() => {
    if (reconcilingInteractiveSeats || shuttingDown()) return
    reconcilingInteractiveSeats = true
    void (async () => {
      try {
        for (const { group, seat } of interactiveSeatsToReconcile(tempReviewers.list())) {
          await reconcileTempReviewerSeatEvidence(group, seat, 'idle', { expectedRound: group.round, expectedGeneration: seat.generation }).catch(() => {})
        }
      } finally { reconcilingInteractiveSeats = false }
    })()
  }, 60_000)
  interactiveSeatReconciler.unref?.()
}

export function startTempSeatRoundTimer(group: TempReviewerGroup, seat: TempReviewerSeat, timeoutMs: number): void {
  clearTempSeatTimer(seat)
  ensureInteractiveSeatReconciler()
  const expectedGen = seat.generation
  const expectedRound = group.round
  const key = tempSeatTimerKey(seat)
  let finish!: () => void
  const finished = new Promise<void>(resolve => { finish = resolve })
  const deadline = { timer: setTimeout(checkAtDeadline, timeoutMs), finished, finish }
  deadline.timer.unref?.()
  tempSeatTimers.set(key, deadline)

  function stillActive(): boolean {
    return tempSeatTimers.get(key) === deadline
      && !shuttingDown()
      && group.stage !== 'ended'
      && group.round === expectedRound
      && group.requiredSeats.get(seat.id) === seat
      && seat.generation === expectedGen
      && (seat.lifecycle === 'starting' || seat.lifecycle === 'running')
      && !tempSeatLaunchCancelled(seat)
  }

  function checkAtDeadline(): void {
    if (!stillActive()) return expire()
    // Allow a last-minute post to count, but never wait indefinitely behind another seat or a slow forge.
    deadline.timer = setTimeout(expire, Math.min(5_000, timeoutMs))
    deadline.timer.unref?.()
    void reconcileTempReviewerSeatEvidence(group, seat, 'idle', {
      expectedRound, expectedGeneration: expectedGen,
    }).then(expire, expire)
  }

  function expire(): void {
    if (tempSeatTimers.get(key) !== deadline) return
    const active = stillActive()
    clearTempSeatTimerByKey(key)
    if (!active) return
    tempReviewers.recordSeatOutcome(seat, 'timed-out', {
      error: `Reviewer timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s without completing its PR review; click Retry or Dismiss.`,
    })
    const launch = tempSeatLaunchesInFlight.get(seat)
    if (launch) launch.cancel.timedOut = true
    const snapshot = snapshotReviewerSeat(seat)
    const closing = stopAndCloseTempReviewerTabOnly(seat)
    broadcastState()
    observe(closing.then(async () => {
      await shutdownActiveReviewerSeats([snapshot], reviewReservations(), undefined, withTempSeatArea)
      broadcastState()
    }), 'Could not clean up a timed-out PR reviewer')
  }
}

/**
 * Each seat's launch still in flight, settled either way, with the token that cancels it: a round that reuses or
 * replaces the seat cancels it and waits for it first.
 */
export interface TempSeatLaunchControl {
  cancelled: boolean
  timedOut?: boolean
  controller: AbortController
}

const tempSeatLaunchesInFlight = new WeakMap<TempReviewerSeat, { settled: Promise<void>; cancel: TempSeatLaunchControl }>()

/**
 * The generation of each seat whose takeover (by a round or a Retry) has begun. It stays recorded through the teardown
 * until the seat gets a new generation, so nothing its old tab does in between is taken as a verdict.
 */
const supersededTempSeatGenerations = new WeakMap<TempReviewerSeat, string>()

/** The seat's current launch has been cancelled or its takeover has begun, and it has no new generation yet. */
export function tempSeatLaunchCancelled(seat: TempReviewerSeat): boolean {
  return tempSeatLaunchesInFlight.get(seat)?.cancel.cancelled === true || supersededTempSeatGenerations.get(seat) === seat.generation
}

/** A launch and an in-place Copilot refresh must rotate the receipt, disposable folder and brief together. */
export async function writeTempReviewerBrief(group: TempReviewerGroup, seat: TempReviewerSeat, area: ReviewerArea, round: number) {
  const generation = seat.generation
  const assertCurrent = () => {
    if (group.round !== round || group.stage === 'ended' || !group.consentGranted || group.requiredSeats.get(seat.id) !== seat
      || seat.generation !== generation || seat.area !== area || tempSeatLaunchCancelled(seat)) {
      throw new Error('Temporary review changed during preparation.')
    }
  }
  const { tools } = bundledPrWorkflows()
  const seatStateDir = join(area.helper, 'pr-state')
  const seatReceiptPath = join(area.helper, 'seat-receipt.json')
  const briefPath = join(area.helper, 'reviewer-brief.md')
  await mkdir(seatStateDir, { recursive: true, mode: 0o700 })
  const port = await meetingControl.port()
  assertCurrent()
  const verification = await startVerificationAttempt(area.root, group.verificationMode)
  assertCurrent()
  const seatToken = randomBytes(32).toString('hex')
  seat.verification = verification
  seat.seatReceiptTokenHash = hashSeatReceiptToken(seatToken)
  seat.submittedReceipt = null
  seat.roundStartedAt = Date.now()
  await writeFile(seatReceiptPath, JSON.stringify({
    port,
    seatToken,
    attempt: verification.id,
    verificationMode: group.verificationMode,
    groupId: group.id,
    seatId: seat.id,
    cli: seat.cli,
    generation: seat.generation,
    round: group.round,
    head: group.head,
    base: group.base,
    refs: group.refs,
  }), { encoding: 'utf8', mode: 0o600 })
  assertCurrent()
  const deferral = rememberMinorDeferral(group, round)
  // Keep this round's budget and timer in sync even if Settings changes during launch.
  const timeoutMs = reviewerTimeoutOverrideMs() ?? desktopConfig.prReviewerTimeoutMinutes * 60_000
  const runner = await meetingGitRunner()
  if (!runner) throw new Error('Git is not available')
  // Worked out for each brief: a reused worktree can be at another head or base than when it was made.
  const tip = await reviewTipIn(runner, resolve(group.projectPath), [], group.head, group.base)
  assertCurrent()
  await writeFile(briefPath, buildReviewerBrief({
    tag: seat.tag,
    repository: group.repository,
    prLabel: group.prLabel,
    prNumber: group.prNumber,
    prUrl: group.prUrl,
    round,
    head: group.head,
    base: group.base,
    marker: group.marker,
    reviewPrSkillPath: join(tools, 'skills', 'review-pr', 'SKILL.md'),
    prToolsDir: tools,
    seatStateDir,
    checkoutPath: area.checkout,
    tip,
    roundHistory: group.roundHistory,
    priorHead: seat.priorHead ?? null,
    forceFullDiff: group.baseMovedInGroup || group.skippedSeatsForHead.has(seat.id),
    seatReceiptConfigPath: seatReceiptPath,
    verificationAttempt: verification.id,
    verificationMode: group.verificationMode,
    ...(verification.warning ? { verificationWarning: verification.warning } : {}),
    timeoutMs,
    ...deferral,
  }), { encoding: 'utf8', mode: 0o600 })
  assertCurrent()
  return { tools, seatStateDir, seatReceiptPath, briefPath, timeoutMs, deferralRounds: deferral.minorDeferralRounds }
}

const linuxPosts = new WeakMap<TempReviewerSeat, { body: string; generation: string; round: number; followUps: string[] }>()

async function runLinuxPullSeat(group: TempReviewerGroup, seat: TempReviewerSeat, profile: WorkspaceProfile,
  guard: WslReviewGuard, cancel: TempSeatLaunchControl) {
  const { generation, tag } = seat
  const { round, head, base } = group
  const { signal } = cancel.controller
  const current = () => !signal.aborted && !shuttingDown() && group.stage !== 'ended' && group.round === round
    && linuxPulls.get(group) === guard && group.requiredSeats.get(seat.id) === seat && seat.generation === generation
    && (seat.lifecycle === 'starting' || seat.lifecycle === 'running')
  const check = () => { if (!current()) throw new Error('Linux review cancelled.') }
  let client: WslClient | undefined
  let closing: Promise<void> | undefined
  let release: ((confirmed: boolean) => void) | undefined
  let sent = false
  const close = () => closing ??= client
    ? closeLinuxReviewer(client, sent, release, () => {
      operationNotice('Could not confirm Linux PR reviewer cleanup. Inspect /tmp/copilot-local-review-* in the distribution.')
    })
    : Promise.resolve()
  const stop = () => { void close() }
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(() => {
    if (!current()) return
    cancel.timedOut = true
    cancel.controller.abort()
    tempReviewers.revokeSeat(seat, 'timed-out', 'Linux reviewer timed out. Check the PR and Retry.')
    broadcastState()
  }, reviewerTimeoutOverrideMs() ?? desktopConfig.prReviewerTimeoutMinutes * 60_000)
  try {
    if (!profile.wsl) throw new Error('The Linux workspace changed.')
    if (group.obsolete) throw new ReviewMoved(group.obsolete)
    const { snapshot, pin } = await refreshLinuxPull(guard, false, true)
    const moved = revisionChange({ head, base }, snapshot)
    if (moved) throw new ReviewMoved(moved, 'advance', { head: snapshot.head, base: snapshot.base })
    check()
    client = wsl.reviewer({ ...profile.wsl, root: group.projectPath }, () => {})
    release = holdLinuxReviewer(group, seat)
    const { model, reasoningEffort } = seat.cli === 'copilot' ? seat.launch : seat.config
    const reviewer = { id: seat.id, cli: seat.cli, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }
    const path = await client.call({ op: 'reviewer-open', code: pin, reviewer }, () => { check(); requireEnabledCli(seat.cli); sent = true })
    sent = true
    check()
    if (typeof path !== 'string' || !/^\/tmp\/copilot-local-review-[a-zA-Z0-9]{6}$/.test(path)) throw new Error('Invalid Linux reviewer checkout.')
    seat.checkedOut = head
    seat.checkedOutBase = base
    seat.lifecycle = 'running'
    seat.roundStartedAt = Date.now()
    broadcastState()
    const deferred = minorDeferralActive(rememberMinorDeferral(group, round).minorDeferralRounds, round)
    // Trust only this seat's previous verified publication, never host-supplied PR text.
    const pendingFollowUps = linuxPosts.get(seat)?.followUps ?? []
    const reply = await client.call({ op: 'reviewer-turn', turn: {
      deferral: deferred, pendingFollowUps,
      mode: 'pr', kind: 'post', round, verification: group.verificationMode, snapshot: '', changes: '',
      post: JSON.stringify({ url: group.prUrl, head, base, reviewContext: snapshot.reviewContext,
        history: group.roundHistory, allowMinorFollowUps: deferred }),
      replies: JSON.stringify(snapshot.items),
    } }, check)
    check()
    const { body, kind, followUps } = linuxVerdict(reply, tag, head, base, generation, deferred, pendingFollowUps)
    const workspace = await guard.client()
    const remoteId = await workspace.call({ op: 'pull-publish', pull: guard.pull, body, actor: String(snapshot.actorId) },
      check, async () => current() && await guard.client() === workspace && current())
    check()
    const live = await refreshLinuxPull(guard, false, true)
    check()
    const changed = revisionChange({ head, base }, live.snapshot)
    if (changed) pauseReview(group, new ReviewMoved(changed, 'advance', { head: live.snapshot.head, base: live.snapshot.base }))
    if (!exactLinuxPost(live.snapshot, remoteId, body)) throw new Error('The PR verdict was changed or removed.')
    const receipt = { kind, remoteId, itemType: 'issue' }
    const verified = verifySeatOutcomeFromSnapshot({ snapshot: live.snapshot, head, base, tag, receipt,
      requireExactReviewerTags: true, baseMovedInGroup: group.baseMovedInGroup, marker: group.marker,
      claimedEvidenceKeys: group.claimedEvidenceKeys, roundStartedAtMs: seat.roundStartedAt })
    if (verified?.verdict !== kind) throw new Error('Could not verify the reviewer verdict against the live PR.')
    seat.submittedReceipt = receipt
    linuxPosts.set(seat, { body, generation, round, followUps })
    tempReviewers.recordSeatOutcome(seat, kind, { claimedKeys: verified.claimedKeys })
  } catch (error) {
    if (current() && error instanceof ReviewMoved) pauseReview(group, error)
    if (current() && !group.obsolete && seat.lifecycle === 'running') {
      // The worker may have refused to publish because a tip changed during the turn.
      await requireCurrentReview(group).catch(() => {})
    }
    if (current()) tempReviewers.revokeSeat(seat, group.obsolete ? 'incomplete' : 'failed',
      group.obsolete ? null : error instanceof Error ? error.message : 'Linux PR review failed.')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    // Publish the outcome while the worker still owns its slot, including a slow close.
    broadcastState()
    await close()
  }
}

export async function launchTempReviewerSeat(
  group: TempReviewerGroup,
  seat: TempReviewerSeat,
  profile: WorkspaceProfile,
  options?: { reuseArea?: boolean },
): Promise<void> {
  requireEnabledCli(seat.cli)
  assertReviewerStopped(seat)
  const { generation } = seat
  const { round } = group
  const cancel: TempSeatLaunchControl = { cancelled: false, controller: new AbortController() }
  const linux = linuxPulls.get(group)
  const run = linux ? runLinuxPullSeat(group, seat, profile, linux, cancel)
    : launchTempReviewerSeatNow(group, seat, profile, cancel, options)
  const entry = { settled: run.then(() => {}, () => {}), cancel }
  tempSeatLaunchesInFlight.set(seat, entry)
  if (linux) {
    void entry.settled.then(() => {
      if (tempSeatLaunchesInFlight.get(seat) === entry) tempSeatLaunchesInFlight.delete(seat)
    })
    return
  }
  try {
    await run
  } catch (error) {
    // Cancelled by whoever is taking the seat over (a round or a Retry): its own cleanup has run, and the seat is
    // theirs to report on, so this is no failure.
    if (cancel.cancelled) return
    if (error instanceof ReviewMoved && group.obsolete) {
      if (group.stage === 'ended' || group.round !== round || group.requiredSeats.get(seat.id) !== seat || seat.generation !== generation) return
      tempReviewers.revokeSeat(seat, 'incomplete')
      broadcastState()
      return
    }
    throw error
  } finally {
    if (tempSeatLaunchesInFlight.get(seat) === entry) tempSeatLaunchesInFlight.delete(seat)
  }
}

/** Per seat, the teardown or area handover in progress: the next one waits for it, so no two touch one area at once. */
const tempSeatAreaWork = new WeakMap<TempReviewerSeat, Promise<unknown>>()

export function withTempSeatArea<T>(seat: TempReviewerSeat, work: () => Promise<T>): Promise<T> {
  const previous = tempSeatAreaWork.get(seat) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(work)
  const tail = next.catch(() => {})
  tempSeatAreaWork.set(seat, tail)
  void tail.then(() => { if (tempSeatAreaWork.get(seat) === tail) tempSeatAreaWork.delete(seat) })
  return next
}

export function cancelTempSeatLaunch(seat: TempReviewerSeat): Promise<void> | null {
  supersededTempSeatGenerations.set(seat, seat.generation)
  const inFlight = tempSeatLaunchesInFlight.get(seat)
  if (!inFlight) return null
  inFlight.cancel.cancelled = true
  inFlight.cancel.controller.abort()
  return inFlight.settled
}

/**
 * Cancel a seat's earlier launch and wait for it, cleanup and reservation release included, to finish. It stops at its
 * next cancellation check; every wait before that is bounded (Git runs time out), so this ends.
 */
export async function settleTempSeatLaunch(seat: TempReviewerSeat): Promise<void> {
  await cancelTempSeatLaunch(seat)
}

/**
 * The deferral setting for a brief of this review's round, read once. A round that allows it is remembered, so later
 * rounds keep carrying the follow-ups already recorded even after the setting is turned off or its round raised.
 */
function rememberMinorDeferral(group: TempReviewerGroup, round: number): { minorDeferralRounds: number | null; minorDeferralSeen: boolean } {
  const rounds = minorDeferralRounds(desktopConfig)
  if (minorDeferralActive(rounds, round)) group.minorDeferralSeen = true
  return { minorDeferralRounds: rounds, minorDeferralSeen: group.minorDeferralSeen === true }
}

export function tempGroupStatusPayload(group: TempReviewerGroup, hostKey?: string): string {
  void refreshReviewPause(group)
  const parsed = JSON.parse(tempReviewers.statusPayload(group)) as { group: TempReviewerGroupView }
  const pause = parsed.group.pause
  if (pause) Object.assign(pause, { advice: pauseAdvice(pause), nextStep: pauseNextStep(pause) })
  // The author's view of the minor-finding deferral: null while the setting is off.
  const afterRounds = minorDeferralRounds(desktopConfig)
  const minorDeferral = afterRounds === null ? null : { afterRounds, active: minorDeferralActive(afterRounds, group.round) }
  return JSON.stringify({ ...parsed, minorDeferral, rereviewOnTargetAdvance: desktopConfig.rereviewOnTargetAdvance, ...(hostKey ? { hostKey } : {}) })
}

export async function refreshLinuxPull(guard: WslReviewGuard, metadata = false, handoff = false, advancedFrom?: string, checkMerge = false) {
  const result = await (await guard.client()).call({ op: 'pull-check', pull: guard.pull, metadata, handoff,
    ...(advancedFrom ? { advancedFrom } : {}), ...(checkMerge && { checkMerge: true }) })
  // Status and handoff can observe movement. The worker still checks bound refs, origin and identity.
  const expected = handoff ? { ...guard.pull, head: result.snapshot.head, base: result.snapshot.base } : guard.pull
  if (!validLinuxPull(expected, result, guard.checked.snapshot)) throw new Error('The Linux pull request or account changed.')
  return result
}

// Source access is automatic. Launching new repository-supplied CLI hooks would execute
// PR code before a reviewer can inspect it. Reject that revision before mutating any seat.
function reviewerConfigProblem(inspection: Awaited<ReturnType<typeof inspectReviewCommitAgentConfigs>>, group?: TempReviewerGroup): string | null {
  if (!inspection.complete) return 'Could not inspect the review revision for CLI/MCP startup configuration.'
  const changed = new Set(inspection.modifiedAgentConfigs)
  if (group) for (const path of undisclosedAgentConfigs(group, inspection.presentAgentConfigObjects)) changed.add(path)
  return changed.size ? 'Cannot launch hidden reviewers with changed CLI/MCP startup configuration: ' + [...changed].join(', ') : null
}

export async function startTempReviewersFlow(options: {
  wsl?: WslReviewGuard & { bind(group: TempReviewerGroup): void }
  profile: WorkspaceProfile
  hostTabId: string | null
  hostSessionId: string | null
  checkoutFolder: string
  nestedCheckout?: boolean
  prInput?: string | undefined
  prUrlInput?: string | undefined
  retryOf?: string | undefined
  reviewerOverrides?: ReviewerOverrides | undefined
  personTurn?: object | undefined
  headInput?: string | undefined
  baseInput?: string | undefined
  context?: string | undefined
  hostCurrent?: () => boolean
  includeHostKey: boolean
  askedFromPrompt?: { number: number | null; repository: string | null; prUrl?: string | null } | null
  delivery?: { grant: DeliveryGrant; current: () => boolean }
}): Promise<{ ok: boolean; message: string; hostKey?: string }> {
  const session = options.hostTabId ? managedTabs.get(options.hostTabId)?.session : undefined
  const hostLaunch = session && tempReviewers.hostLaunch(session, options.hostSessionId)
  const runner = options.wsl ? null : await meetingGitRunner()
  if ((!runner && !options.wsl) || options.profile.general) {
    return { ok: false, message: 'Start temporary PR reviewers in a Git workspace project.' }
  }
  // Select the linked list before checking for an empty workspace list or disabled CLI.
  let reviewerOverrides = options.reviewerOverrides
  if (options.retryOf !== undefined && options.hostTabId) {
    try { reviewerOverrides = tempReviewers.retryReviewerOverrides(options.hostTabId, reviewerOverrides) }
    catch (error) { return { ok: false, message: (error as Error).message } }
  }
  const initial = meetingEntries(options.profile, reviewerOverrides)
  if (typeof initial === 'string' && !(options.hostTabId && tempReviewers.activeForHost(options.hostTabId))) return { ok: false, message: initial }
  let parsedPr: ReturnType<typeof parseAnyPullRequestInput> | null = null
  const rawPr = options.prInput?.trim() || options.prUrlInput?.trim() || options.askedFromPrompt?.prUrl || (options.askedFromPrompt?.number !== null && options.askedFromPrompt?.number !== undefined ? String(options.askedFromPrompt.number) : '')
  if (rawPr) {
    try {
      parsedPr = parseAnyPullRequestInput(rawPr)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Invalid pull request identifier.' }
    }
  }
  if (options.prUrlInput && options.prUrlInput.trim() && (!parsedPr || !parsedPr.prUrl)) {
    try {
      const parsedUrl = parseAnyPullRequestInput(options.prUrlInput.trim())
      if (parsedPr && parsedPr.number !== null && parsedUrl.number !== null && parsedPr.number !== parsedUrl.number) {
        return { ok: false, message: `Conflicting PR numbers: ${parsedPr.number} vs ${parsedUrl.number}.` }
      }
      parsedPr = {
        number: parsedPr?.number ?? parsedUrl.number,
        prLabel: parsedPr?.prLabel ?? parsedUrl.prLabel,
        prUrl: parsedUrl.prUrl,
        repository: parsedUrl.repository ?? parsedPr?.repository ?? null,
      }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Invalid pr_url.' }
    }
  }
  if (options.askedFromPrompt) {
    if (options.askedFromPrompt.number !== null && parsedPr?.number !== null && parsedPr?.number !== undefined && options.askedFromPrompt.number !== parsedPr.number) {
      return { ok: false, message: `The prompt asked for #${options.askedFromPrompt.number}, not #${parsedPr.number}.` }
    }
    if (options.askedFromPrompt.repository && parsedPr?.repository && options.askedFromPrompt.repository.toLowerCase() !== parsedPr.repository.toLowerCase()) {
      return { ok: false, message: `The prompt asked for ${options.askedFromPrompt.repository}, not ${parsedPr.repository}.` }
    }
  }

  const topLevelRes = await runner?.run({ cwd: options.checkoutFolder, args: ['rev-parse', '--show-toplevel'], kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 }).catch(() => null)
  const topLevel = topLevelRes?.exitCode === 0 ? topLevelRes.stdout.toString('utf8').trim() : ''
  const checkoutRoot = options.wsl ? options.checkoutFolder : resolve(topLevel || options.checkoutFolder)
  if (!options.wsl && options.nestedCheckout && (!topLevel || !isLocalFilesystemPath(topLevel)
    || !await isSameFolder(checkoutRoot, options.checkoutFolder))) {
    return { ok: false, message: 'Pass the exact Git checkout root inside this workspace.' }
  }

  const originRes = await runner?.run({ cwd: checkoutRoot, args: ['remote', 'get-url', 'origin'], kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 }).catch(() => null)
  const origin = options.wsl?.origin ?? (originRes && originRes.exitCode === 0 ? originRes.stdout.toString('utf8').trim() : '')
  if (!origin) {
    return { ok: false, message: 'This workspace has no Git remote "origin". Push your branch and open a pull request on your Git host first.' }
  }
  const repository = parsedPr?.repository ?? options.askedFromPrompt?.repository ?? repositoryLabelFromOrigin(origin, options.profile.name)
  if (options.wsl && (origin !== options.wsl.origin || !options.wsl.current())) return { ok: false, message: 'The WSL checkout changed.' }

  const prNumber = parsedPr?.number ?? options.askedFromPrompt?.number ?? null
  const ghRepo = githubRemoteRepository(origin)
  const prUrl = parsedPr?.prUrl ?? options.askedFromPrompt?.prUrl ?? (prNumber !== null && ghRepo ? `https://github.com/${ghRepo}/pull/${prNumber}` : null)
  if (prNumber === null && !prUrl) {
    return {
      ok: false,
      message: 'Pass the pull request number or URL (for example -Pr 12 or pr: "http://omaha:3001/org/repo/pulls/12"). Local branch-only reviews are not supported.',
    }
  }
  if (options.nestedCheckout && (!prUrl || prNumber === null || !reviewOriginMatchesPull(origin, prUrl, prNumber))) {
    return { ok: false, message: 'Pass a pull request URL matching the selected checkout’s Git remote "origin".' }
  }
  // A metadata outage cannot make a different repository's URL match this checkout.
  if (ghRepo && prNumber !== null && prUrl && githubPullUrlKey(prUrl) !== `https://github.com/${ghRepo}/pull/${prNumber}`.toLowerCase()) {
    return { ok: false, message: 'The reviewer URL does not match the GitHub pull request.' }
  }
  if (!ghRepo && !options.nestedCheckout && prNumber !== null && prUrl && !reviewOriginMatchesPull(origin, prUrl, prNumber, 'allow-custom-path')) {
    return { ok: false, message: 'The pull request URL does not match this checkout’s Git remote "origin".' }
  }
  const prLabel = parsedPr?.prLabel ?? (prNumber !== null ? `PR #${prNumber}` : 'PR')
  const deliveryTarget = options.delivery?.grant.target

  if (options.delivery && deliveryTarget) {
    const { grant } = options.delivery
    if (origin !== grant.origin || prNumber === null || !prUrl
      || !deliveryPullUrlMatches(origin, prUrl, prNumber, deliveryTarget)) {
      return { ok: false, message: 'The PR or Git origin does not match the agreed delivery.' }
    }
  }

  if (options.hostTabId) {
    const existingForHost = tempReviewers.activeForHost(options.hostTabId)
    if (existingForHost && options.wsl) return { ok: false, message: 'Another review is already active.' }
    const samePull = existingForHost !== null && (
      (prNumber !== null && existingForHost.prNumber !== null && existingForHost.repository.toLowerCase() === repository.toLowerCase() && existingForHost.prNumber === prNumber)
      || (prUrl !== null && existingForHost.prUrl !== null && normalizePullUrlKey(existingForHost.prUrl) === normalizePullUrlKey(prUrl))
    )
    if (existingForHost && samePull) {
      if (options.retryOf !== undefined) return { ok: false, message: 'A review is already active. Check status or wait to recover the running review.' }
      if (!sameReviewerOverrides(existingForHost.reviewerOverrides, reviewerOverrides)) {
        return { ok: false, message: 'This PR already has a different reviewer list. Check status or wait for that review.' }
      }
      if (deliveryTarget) return { ok: false, message: 'Stop the existing PR review before starting the agreed delivery review.' }
      if (options.nestedCheckout && !await isSameFolder(existingForHost.projectPath, checkoutRoot)) {
        return { ok: false, message: 'This tab is already reviewing the pull request from a different checkout.' }
      }
      return { ok: true, message: tempGroupStatusPayload(existingForHost) }
    }
  }
  if (prNumber !== null && (linuxReviews?.has(repository,prNumber) || followups?.list().some((g) => g.enabled && g.role === 'reviewer' && g.repository.toLowerCase() === repository.toLowerCase() && g.number === prNumber))) {
    return { ok: false, message: `${repository} ${prLabel} already has an active standalone review loop.` }
  }

  // Checked again with the list it guards: Settings can have changed while the revisions above were looked up.
  const entries = meetingEntries(options.profile, reviewerOverrides)
  if (typeof entries === 'string') return { ok: false, message: entries }
  const clis = entries.map((entry) => entry.cli)
  const allowAll = !options.wsl && desktopConfig.reviewerAllowAll
  if (!options.wsl && !allowAll && clis.includes('copilot') && options.profile.permissionPreset === 'read-only') {
    return {
      ok: false,
      message: `${options.profile.name} uses the Restricted (read-only) Copilot permission preset, which disables shell tools needed to access the pull request host. Enable "Allow all permissions in hidden reviewer sessions" in Settings → Reviewers, change the workspace permission preset, or remove Copilot CLI from Reviewers.`,
    }
  }
  if (!options.wsl && !allowAll && clis.includes('codex') && options.profile.otherCli?.codex?.sandbox === 'read-only' && options.profile.otherCli?.codex?.approval !== 'allow-all') {
    return {
      ok: false,
      message: `${options.profile.name} configures Codex CLI sandbox as Read only, which blocks network access to the pull request host. Enable "Allow all permissions in hidden reviewer sessions" in Settings → Reviewers, change Codex settings in Workspace Settings, or remove Codex CLI from Reviewers.`,
    }
  }
  const onSlotWait = () => {
    if (prNumber) deliveryTiming?.mark(options.hostTabId, 'pr-wait', { pr: prNumber, round: 1 })
  }
  const initialCapacity = reviewerCapacityError(clis.length, clis.length, onSlotWait)
  if (initialCapacity) return { ok: false, message: initialCapacity }

  let reviewers: ResolvedReviewer[]
  try {
    reviewers = await resolveReviewerEntries(entries, options.profile, options.wsl ? async () => [] : getModelCatalog)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  let prepared: Awaited<ReturnType<typeof prepareReviewRevision>>
  try {
    prepared = await prepareReviewRevision({ hostTabId: options.hostTabId, origin, prNumber, prUrl, repository, projectPath: checkoutRoot, ...(deliveryTarget ? { deliveryTarget } : {}) },
      runner, options.headInput, options.baseInput, options.wsl)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Could not verify pull request revisions on origin.' }
  }
  const { revisions, configInspection, refs } = prepared
  const issue = reviewerConfigProblem(configInspection)
  if (issue) return { ok: false, message: issue }
  // Checked again here, with nothing awaited before the group is recorded: another run may have taken the last free slots
  // while the pull request was being read.
  const disabled = reviewerBlock(reviewers)
  if (disabled) return { ok: false, message: disabled }
  const capacity = reviewerCapacityError(reviewers.length, reviewers.length, onSlotWait)
  if (capacity) return { ok: false, message: capacity }
  if (options.hostCurrent && !options.hostCurrent()) return { ok: false, message: 'The review host changed.' }
  if (session && options.hostTabId) {
    const live = tabsState.tabs.find(tab => tab.id === options.hostTabId)
    if (managedTabs.get(options.hostTabId)?.session !== session || !live || tempReviewers.hostLaunch(session, live.lastSessionId) !== hostLaunch) {
      return { ok: false, message: 'The review host changed.' }
    }
  }
  if ((options.delivery && !options.delivery.current()) || (options.wsl && !options.wsl.current())) {
    return { ok: false, message: 'The authorized delivery turn is no longer active.' }
  }
  let created: { group: TempReviewerGroup; hostKey: string }
  try {
    if (shuttingDown()) return { ok: false, message: 'Desktop is closing.' }
    created = tempReviewers.createGroup({
      hostTabId: options.hostTabId,
      hostSessionId: options.hostSessionId,
      hostLaunch,
      personTurn: options.personTurn,
      profileId: options.profile.id,
      projectPath: checkoutRoot,
      wsl: !!options.wsl,
      repository,
      prLabel,
      prNumber,
      prUrl,
      marker: DEFAULT_PR_MARKER,
      head: revisions.head,
      base: revisions.base,
      maxRounds: desktopConfig.prReviewRoundLimit ? desktopConfig.prReviewMaxRounds : null,
      retryOf: options.retryOf,
      reviewerOverrides,
      verificationMode: options.profile.prVerificationMode ?? desktopConfig.prVerificationMode,
      reviewers,
      allowAll,
      origin,
      ...(refs ? { refs } : {}),
      ...(deliveryTarget ? { deliveryTarget } : {}),
    })
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Could not create temporary reviewer group.' }
  }

  const { group, hostKey } = created
  // The GitHub URL and number were checked against origin above. The display label may differ.
  if (session) automationCloses.bindDeliveryPull(session, group, ghRepo)
  deliveryTiming?.begin(group)
  if (options.delivery) options.delivery.grant.review = group
  options.wsl?.bind(group)
  broadcastState()

  const firstRound = group.round
  void (async () => {
    const isOver = (): boolean => group.stage === 'ended' || group.round !== firstRound
    try {
      group.consentGranted = true
      discloseAgentConfigs(group, configInspection.presentAgentConfigObjects, configInspection.presentAgentConfigs)
      for (const seat of [...group.requiredSeats.values()]) {
        if (isOver()) break
        if (group.requiredSeats.get(seat.id) !== seat || seat.lifecycle !== 'starting') continue
        try {
          await launchTempReviewerSeat(group, seat, options.profile)
        } catch (error) {
          if (isOver() || group.requiredSeats.get(seat.id) !== seat) continue
          tempReviewers.revokeSeat(seat, 'failed', error instanceof Error ? error.message : String(error))
          broadcastState()
        }
      }
      if (!isOver() && group.stage === 'starting') {
        group.stage = 'active'
        tempReviewers.wakeAll()
        broadcastState()
      }
    } catch (error) {
      if (!isOver()) {
        const seats = tempReviewers.endGroup(group.id, 'stopped', error instanceof Error ? error.message : 'Temporary PR reviewers failed to start.')
        await teardownTempReviewerSeats(seats)
        broadcastState()
      }
    }
  })()

  return { ok: true, message: tempGroupStatusPayload(group, options.includeHostKey ? hostKey : undefined), hostKey }
}

export async function startTempReviewersCommand(
  tab: DesktopSessionTab,
  sessionId: string | undefined,
  request: Pick<MeetingRequest, 'pr' | 'head' | 'base' | 'text' | 'retryOf' | 'reviewerOverrides'>,
): Promise<MeetingResponse> {
  if (tab.remote || tab.sideChat || tab.tempReviewer || tab.reviewer) {
    return { ok: false, message: 'Start temporary PR reviewers from a local foreground session.' }
  }
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId)
  if (!profile || profile.wsl || profile.general) {
    return { ok: false, message: 'Start temporary PR reviewers from a project workspace.' }
  }
  const host = managedTabs.get(tab.id)?.session
  const folder = host?.sessionCwd ?? tab.worktree?.path ?? tab.launchWorktreePath ?? profile.path
  const conversation = sessionId ?? tab.lastSessionId ?? null
  const personTurn = !tab.cli ? meetingReader(tab.id).activePersonTurn ?? undefined : undefined
  const hostCurrent = () => {
    if (personTurn && meetingReader(tab.id).activePersonTurn !== personTurn) return false
    const live = resolveMeetingHostTab(tab.id)
    if (!host || managedTabs.get(tab.id)?.session !== host || host.status !== 'running' || !live.ok
      || live.profile.id !== profile.id || live.checkoutFolder !== folder) return false
    if (tab.cli) return !conversation || live.hostTab?.lastSessionId === conversation
    const binding = host.bindingDiagnostic
    return host.sessionBindingReady && binding.kind === 'bound' && binding.sessionId === conversation
  }
  let asked: ReturnType<typeof prReviewAndFixRequest> = null
  let delivery: Parameters<typeof startTempReviewersFlow>[0]['delivery']
  if (!tab.cli) {
    const reader = meetingReader(tab.id)
    const prompt = reader.activePersonPrompt
    asked = prompt === null ? null : prReviewAndFixRequest(prompt)
    if (!asked) {
      const grant = deliveryGrants.get(tab.id)
      const current = (): boolean => {
        const journal = meetingJournalTurns.get(tab.id)
        const session = managedTabs.get(tab.id)?.session
        const cwd = session?.sessionCwd
        return grant !== undefined && deliveryGrants.get(tab.id) === grant && session?.sessionBindingReady === true && cwd != null
          && journal?.session === session && journal.sessionId === sessionId && !journal.stopping
          && journal.promptsBefore !== undefined && reader.desktopPromptCount > journal.promptsBefore
          && reader.activePersonPrompt === null
          && deliveryGrantMatches({
            grant, sessionId, profileId: tab.workspaceProfileId, checkout: resolve(cwd), retryOf: request.retryOf,
            wake: meetingOutbox.inTurn(tab.id), agreedPost: grant.agreedPost ?? null, now: Date.now(),
          })
      }
      if (!grant || !current()) {
        return { ok: false, message: 'Start reviewers from the agreed delivery turn, or ask in a new message of your own, for example "review and fix PR 42".' }
      }
      // The delivery validates the canonical forge URL itself, including SSH origins on a custom SSH port.
      delivery = { grant, current }
    }
  }
  const res = await startTempReviewersFlow({
    profile,
    hostTabId: tab.id,
    hostSessionId: conversation,
    personTurn,
    hostCurrent,
    checkoutFolder: folder,
    prInput: request.pr,
    retryOf: request.retryOf,
    reviewerOverrides: request.reviewerOverrides,
    headInput: request.head,
    baseInput: request.base,
    context: request.text,
    includeHostKey: Boolean(tab.cli),
    askedFromPrompt: asked,
    ...(delivery ? { delivery } : {}),
  })
  if (res.ok && request.retryOf && delivery && deliveryGrants.get(tab.id) === delivery.grant) deliveryGrants.delete(tab.id)
  return { ok: res.ok, message: res.message }
}

export async function prepareNativeDelivery(
  checkout: string,
  profileId: string,
  sessionId: string,
  target: DeliveryTarget,
): Promise<Omit<DeliveryGrant, 'meetingId' | 'expiresAt' | 'agreedPost'>> {
  const runner = await meetingGitRunner()
  if (!runner) throw new MeetingError('Git is unavailable for the delivery preflight.')
  const git = async (args: string[]): Promise<string[]> => {
    const result = await runner.run({ cwd: checkout, args, kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 })
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new MeetingError('Could not verify the Git workspace, origin or delivery refs.')
    return result.stdout.toString('utf8').trim().split(/\r?\n/).filter(Boolean)
  }
  const [[root], fetchUrls, pushUrls] = await Promise.all([
    git(['rev-parse', '--show-toplevel']),
    git(['remote', 'get-url', '--all', 'origin']),
    git(['remote', 'get-url', '--push', '--all', 'origin']),
  ])
  const origin = fetchUrls[0]
  const pushUrl = pushUrls[0]
  // Git prints the root as it is spelled on disk; the session's folder may be spelled otherwise (case, on Windows).
  const atRoot = !!root && (samePath(resolve(root), checkout) || await sameFolderOnDisk(root, checkout))
  if (!atRoot || fetchUrls.length !== 1 || pushUrls.length !== 1 || !origin || !pushUrl) {
    throw new MeetingError('Delivery requires the repository root and one fetch and push destination on origin.')
  }
  const endpoint = resolveTrustedForgeEndpoint({ origin, prNumber: 1, prUrl: null })
  const pushEndpoint = resolveTrustedForgeEndpoint({ origin: pushUrl, prNumber: 1, prUrl: null })
  if (!endpoint || !pushEndpoint || endpoint.httpOrigin !== pushEndpoint.httpOrigin
    || endpoint.repoPath.toLowerCase() !== target.repository || pushEndpoint.repoPath.toLowerCase() !== target.repository) {
    throw new MeetingError('Delivery requires the same agreed repository for fetch and push.')
  }
  const verified = await resolveVerifiedForgeKind({ endpoint, projectCwd: checkout, runner }).catch(() => null)
  if (!verified || verified.forge === 'gitlab' || (verified.forge === 'gitea' && !await isVerifiedGitea(verified, checkout, runner).catch(() => false))) {
    throw new MeetingError('Could not verify GitHub, Gitee or Gitea as the delivery provider.')
  }
  const baseRef = `refs/heads/${target.base}`
  const headRef = `refs/heads/${target.head}`
  const [remoteRefs, localTaskRefs] = await Promise.all([
    git(['ls-remote', '--heads', 'origin', baseRef, headRef]),
    git(['for-each-ref', '--format=%(refname)', headRef]),
  ])
  if (!remoteRefs.some(ref => ref.split('\t')[1] === baseRef)
    || remoteRefs.some(ref => ref.split('\t')[1] === headRef) || localTaskRefs.includes(headRef)) {
    throw new MeetingError('Delivery requires an existing remote target and a new task branch.')
  }
  return { sessionId, profileId, checkout, origin, target }
}

const checkoutRequired = { ok: false, message: 'Pass folder as the exact Git repository or linked worktree root inside this workspace.' } as const

export async function resolveMcpWorkspaceAndTab(desktopTag: string | null, folderInput?: string, purpose: 'meeting' | 'pr' = 'meeting'): Promise<
  | { ok: true; profile: WorkspaceProfile; hostTab: DesktopSessionTab | null; checkoutFolder: string; nestedCheckout?: true }
  | { ok: false; message: string }
> {
  const taggedTabId = desktopTag ? meetingTabTags.get(desktopTag) : undefined
  const taggedTab = taggedTabId ? tabsState.tabs.find((t) => t.id === taggedTabId && !t.remote && !t.sideChat && !t.tempReviewer && !t.reviewer) ?? null : null
  if (taggedTab) {
    const profile = desktopConfig.profiles.find((p) => p.id === taggedTab.workspaceProfileId && !p.general)
    if (!profile || profile.wsl) return { ok: false, message: 'This tab is not in a Git project workspace.' }
    if (purpose === 'pr' && await nonGitWorkspace(profile.path)) {
      const workspace = await localReviewFolder(profile.path)
      const checkout = folderInput && await localReviewFolder(folderInput)
      if (!workspace || !checkout || !await nestedPrCheckout(workspace, checkout)) return checkoutRequired
      return { ok: true, profile, hostTab: taggedTab, checkoutFolder: checkout, nestedCheckout: true }
    }
    let checkoutFolder = managedTabs.get(taggedTab.id)?.session.sessionCwd ?? taggedTab.worktree?.path ?? taggedTab.launchWorktreePath ?? profile.path
    if (folderInput && folderInput.trim()) {
      if (!isAbsolute(folderInput) || folderInput.length > 4096 || !isLocalFilesystemPath(folderInput)) {
        return { ok: false, message: 'Pass folder as a local absolute path.' }
      }
      const sameMain = await isSameFolder(folderInput, profile.path)
      const linked = sameMain ? null : await resolveProjectWorktree(profile.path, folderInput).catch(() => null)
      if (!sameMain && !linked) {
        return { ok: false, message: `Folder ${folderInput} does not belong to this tab's workspace (${profile.path}).` }
      }
      checkoutFolder = linked?.root ?? profile.path
    }
    return { ok: true, profile, hostTab: taggedTab, checkoutFolder }
  }

  if (!folderInput || !folderInput.trim()) {
    return { ok: false, message: 'Pass folder (absolute path to your workspace repository) when calling pr_reviewers_start.' }
  }
  if (!isAbsolute(folderInput) || folderInput.length > 4096 || !isLocalFilesystemPath(folderInput)) {
    return { ok: false, message: 'Pass folder as a local absolute path.' }
  }
  let canonical: string
  try {
    canonical = await realPathNative(folderInput)
  } catch {
    return { ok: false, message: `${folderInput} does not exist.` }
  }
  if (!isLocalFilesystemPath(canonical)) return { ok: false, message: 'Pass folder as a local absolute path.' }
  const resolveUntaggedAntigravityTab = async (profileId: string, targetCheckout: string): Promise<DesktopSessionTab | null> => {
    const candidates = tabsState.tabs.filter((t) => (
      t.workspaceProfileId === profileId
      && t.cli === 'antigravity'
      && !t.remote
      && !t.sideChat
      && !t.tempReviewer
      && !t.reviewer
      && tempReviewers.activeForHost(t.id) === null
      && !meetingReviewers.list().some((g) => g.stage !== 'ended' && g.hostTabId === t.id)
    ))
    const matching: DesktopSessionTab[] = []
    for (const tab of candidates) {
      const folder = coWorkTabFolder(tab.id)
      if (folder !== null && await isSameFolder(folder, targetCheckout)) matching.push(tab)
    }
    const activeAg = matching.find((t) => t.id === tabsState.activeTabId)
    if (activeAg) return activeAg
    return matching.length === 1 ? matching[0]! : null
  }
  for (const profile of desktopConfig.profiles) {
    if (profile.general || profile.wsl) continue
    if (await isSameFolder(canonical, profile.path)) {
      if (purpose === 'pr' && await nonGitWorkspace(profile.path)) return checkoutRequired
      return { ok: true, profile, hostTab: await resolveUntaggedAntigravityTab(profile.id, canonical), checkoutFolder: canonical }
    }
    const linked = await resolveProjectWorktree(profile.path, canonical).catch(() => null)
    if (linked) {
      return { ok: true, profile, hostTab: await resolveUntaggedAntigravityTab(profile.id, linked.root), checkoutFolder: linked.root }
    }
  }
  // A containing workspace must never shadow an explicitly opened repository or its registered worktrees.
  if (purpose === 'pr') {
    let owner: { profile: WorkspaceProfile; workspace: string } | undefined
    for (const profile of desktopConfig.profiles) {
      if (profile.general || profile.wsl) continue
      const workspace = await localReviewFolder(profile.path)
      if (!workspace || !await containsCheckout(workspace, canonical)) continue
      if (owner) return { ok: false, message: 'Several workspaces contain this checkout. Open the repository as a workspace to select it directly.' }
      owner = { profile, workspace }
    }
    if (owner) {
      const { profile, workspace } = owner
      if (!await nonGitWorkspace(workspace) || !await nestedPrCheckout(workspace, canonical)) return checkoutRequired
      return { ok: true, profile, hostTab: await resolveUntaggedAntigravityTab(profile.id, canonical), checkoutFolder: canonical, nestedCheckout: true }
    }
  }
  return { ok: false, message: `Open ${canonical} as a workspace in Copilot CLI Desktop first, then call pr_reviewers_start.` }
}

function resolveMcpHostGroup(hostKey: string | null, desktopTag: string | null): TempReviewerGroup | null {
  if (hostKey !== null) {
    return tempReviewers.authorizeHostKey(hostKey)
  }
  const taggedTabId = desktopTag ? meetingTabTags.get(desktopTag) : undefined
  if (taggedTabId) {
    return tempReviewers.latestForHost(taggedTabId)
  }
  return null
}

export async function startTempReviewersMcp(options: {
  retryOf?: string
  reviewerOverrides?: ReviewerOverrides
  desktopTag: string | null
  folder?: string
  pr?: string
  prUrl?: string
  head?: string
  base?: string
  context?: string
}): Promise<{ ok: boolean; message: string; hostKey?: string }> {
  if (!app.isReady() || shuttingDown()) return { ok: false, message: 'Copilot CLI Desktop is still starting or shutting down; retry in a moment.' }
  const host = boundReviewHost(options.desktopTag)
  if (!host) return { ok: false, message: 'Start reviewers from a running Desktop project tab.' }
  const resolved = await resolveMcpWorkspaceAndTab(options.desktopTag, options.folder, 'pr')
  if (!resolved.ok) return resolved
  if ((!resolved.nestedCheckout && !await isSameFolder(host.folder, resolved.checkoutFolder)) || !host.current()) {
    return { ok: false, message: 'Use the checkout of the current Desktop tab.' }
  }
  return startTempReviewersFlow({
    hostCurrent: host.current,
    profile: resolved.profile,
    hostTabId: resolved.hostTab?.id ?? null,
    hostSessionId: resolved.hostTab?.lastSessionId ?? null,
    checkoutFolder: resolved.checkoutFolder,
    nestedCheckout: resolved.nestedCheckout === true,
    prInput: options.pr,
    prUrlInput: options.prUrl,
    retryOf: options.retryOf,
    reviewerOverrides: options.reviewerOverrides,
    headInput: options.head,
    baseInput: options.base,
    context: options.context,
    includeHostKey: true,
  })
}

export async function waitGroupTempReviewers(group: TempReviewerGroup, waitSeconds: number, signal?: AbortSignal): Promise<MeetingResponse> {
  void refreshReviewPause(group)
  const isEnded = (): boolean => group.stage === 'ended'
  if (isEnded()) return { ok: true, message: tempGroupStatusPayload(group) }
  const baselineSettledKey = group.lastObservedHostSettledKey
  const deadline = Date.now() + Math.min(60, Math.max(1, waitSeconds)) * 1000
  while (!signal?.aborted) {
    if (isEnded()) return { ok: true, message: tempGroupStatusPayload(group) }
    const settledKey = tempReviewers.waitStateKey(group)
    if (settledKey !== null && settledKey !== baselineSettledKey) {
      group.lastObservedHostSettledKey = settledKey
      return { ok: true, message: tempGroupStatusPayload(group) }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      if (settledKey !== null) group.lastObservedHostSettledKey = settledKey
      return { ok: true, message: tempGroupStatusPayload(group) }
    }
    const woken = await tempReviewers.waitForChange(Math.min(15_000, remaining), signal)
    if (woken === 'aborted') return { ok: true, message: tempGroupStatusPayload(group) }
  }
  return { ok: true, message: tempGroupStatusPayload(group) }
}

export async function waitHostTempReviewers(tabId: string, waitSeconds: number, signal?: AbortSignal): Promise<MeetingResponse> {
  const group = tempReviewers.latestForHost(tabId)
  if (!group) return { ok: false, message: 'No temporary PR reviewers have been started for this session.' }
  return waitGroupTempReviewers(group, waitSeconds, signal)
}

export async function waitMcpTempReviewers(hostKey: string | null, desktopTag: string | null, waitSeconds: number, signal?: AbortSignal): Promise<MeetingResponse> {
  const group = resolveMcpHostGroup(hostKey, desktopTag)
  if (!group) return { ok: false, message: 'No temporary PR reviewers are bound to this session; call pr_reviewers_start first (or pass host_key).' }
  return waitGroupTempReviewers(group, waitSeconds, signal)
}

function roundCapacityError(group: TempReviewerGroup): MeetingResponse | null {
  const blocked = reviewerBlock(group.requiredSeats.values())
  if (blocked) return { ok: false, message: blocked }
  const additionalSlotsNeeded = [...group.requiredSeats.values()].filter(seat => !pullSeatReserved(group, seat)).length
  const capacity = reviewerCapacityError(additionalSlotsNeeded)
  if (!capacity) return null
  if (group.prNumber) deliveryTiming?.mark(group.hostTabId, 'pr-wait', { pr: group.prNumber, round: group.round + 1 })
  blockReviewRound(group, 'capacity')
  return { ok: false, message: `Cannot advance to round ${group.round + 1}. ${capacity}`, reason: 'Wait for reviewer slots, then verify both branches and try again.' }
}

function refuseRound(message: string): MeetingResponse {
  return { ok: false, message, reason: message }
}

const REPLAY = 'This request matches the current round. No new round started. Check reviewer status or supply a different summary for an intentional repeat.'

export async function advanceGroupTempReviewers(
  group: TempReviewerGroup,
  checkoutFolder: string,
  headInput: string,
  baseInput: string | undefined,
  summary: string,
  options?: { force?: boolean; wsl?: WslReviewGuard },
): Promise<MeetingResponse> {
  const authorized = () => group.consentGranted && group.stage !== 'ended'
  if (!authorized()) return refuseRound('Use the original active review after reviewers have started.')
  if (group.pause && requiresReviewStop(group.pause)) return refuseRound(pauseAdvice(group.pause))
  if (baseInput && isRecoveryReplay(group, headInput, baseInput, summary)) return refuseRound(REPLAY)
  if (prReviewRoundLimitReached(group)) return refuseRound(`The ${group.maxRounds}-round PR review limit has been reached. Record the remaining findings on the PR before finishing at the limit.`)
  const previousRound = group.round
  if (!!options?.wsl !== linuxPulls.has(group)) return refuseRound('Use the original PR review session.')
  const busy = roundCapacityError(group)
  if (busy) return busy
  const runner = options?.wsl ? null : await meetingGitRunner()
  if (!runner && !options?.wsl) return { ok: false, message: 'Git is not available.' }
  try {
    const { revisions, configInspection, refs, update } = await prepareReviewRevision(
      { ...group, projectPath: checkoutFolder }, runner, headInput, baseInput, options?.wsl)
    if (!authorized() || group.round !== previousRound) {
      return refuseRound('The review round changed while preparing this revision. Check the current round before trying again.')
    }
    if (options?.wsl && !options.wsl.current()) {
      blockReviewRound(group, 'authorization')
      return refuseRound('The WSL session ended. Use the original authorized session.')
    }
    if (group.pause && requiresReviewStop(group.pause)) return refuseRound(pauseAdvice(group.pause))
    if (isRecoveryReplay(group, revisions.head, revisions.base, summary)) return refuseRound(REPLAY)
    if (group.pause?.conflictSeen && (!update || update.state === 'old-git')) {
      return refuseRound('The author must verify a clean resolution using Git 2.38 or later before starting a fresh round.')
    }
    if (update && !canReviewUpdate(update)) {
      const message = pauseAdvice(update)
      pauseReview(group, new ReviewMoved(revisionChange(group, revisions) ?? message, 'advance', update.live), update)
      return refuseRound(message)
    }
    // Only an explicit supersession may skip unfinished seats. advanceRound records each skip and blocks approval.
    if (options?.force !== true && (group.obsolete || update) && !tempReviewers.allSeatsSettledForRound(group)) {
      return refuseRound('Wait for all reviewers to settle before starting a fresh round on the updated revision.')
    }
    const issue = reviewerConfigProblem(configInspection, group)
    if (issue) {
      blockReviewRound(group, 'configuration')
      return { ok: false, message: issue, reason: 'Check the checkout and CLI startup configuration before requesting a new round.' }
    }
    // Keep reservation and admission synchronous after the final live read.
    const capacity = roundCapacityError(group)
    if (capacity) return capacity
    const previous = deliveryTiming && { head: group.head, base: group.base }
    tempReviewers.advanceRound(group.id, revisions.head, revisions.base, summary, options)
    group.notice = update?.state === 'old-git' ? UNCHECKED_MERGE : null
    deliveryTiming?.begin(group, previous)
    if (refs) group.refs = refs
    if (options?.wsl) linuxPulls.set(group, options.wsl)
    const targetRound = group.round
    // Each seat's generation as this round found it: a same-round Retry that moves one on owns that seat from then.
    const plannedGenerations = new Map([...group.requiredSeats.values()].map((seat) => [seat.id, seat.generation]))
    const plannedRelaunches = new Set<string>()
    for (const seat of group.requiredSeats.values()) {
      const canReuseInteractiveCopilot = !group.allowAll
        && seat.cli === 'copilot'
        && seat.lifecycle === 'running'
        && Boolean(seat.tabId && seat.area && managedTabs.get(seat.tabId)?.session.acceptsInput)
        && pullSeatReserved(group, seat)
      if (!canReuseInteractiveCopilot) {
        plannedRelaunches.add(seat.id)
        seat.lifecycle = 'starting'
        seat.needsAttention = false
        seat.error = null
      }
    }
    tempReviewers.wakeAll()
    broadcastState()

    void (async () => {
      const isStaleOrEnded = (): boolean => group.stage === 'ended' || group.round !== targetRound
      try {
        const profile = desktopConfig.profiles.find((p) => p.id === group.profileId) ?? null
        const relaunchSeatAtNewHead = async (seat: TempReviewerSeat, expectedGeneration?: string): Promise<void> => {
          // A newer round (or a manual Retry, which moves the generation on) may take the seat over during any wait
          // below: after each one, this round stops before it cancels or closes anything they started.
          const superseded = (): boolean => isStaleOrEnded() || group.requiredSeats.get(seat.id) !== seat
            || (expectedGeneration !== undefined && seat.generation !== expectedGeneration)
          // Close tabs outside the per-seat area queue (`queueTabTransition` -> `withTempSeatArea` one-way order),
          // then serialize area refresh/removal per seat before launching the next generation.
          if (superseded()) return
          // An interactive Copilot seat planned for reuse may have lost its tab during refresh.
          if (!pullSeatReserved(group, seat)) {
            const error = reviewerCapacityError(1)
            if (error) {
              if (group.prNumber) deliveryTiming?.mark(group.hostTabId, 'pr-wait', { pr: group.prNumber, round: group.round, reason: 'retry' })
              tempReviewers.revokeSeat(seat, 'failed', error)
              broadcastState()
              return
            }
          }
          seat.lifecycle = 'starting'
          const pendingLaunch = cancelTempSeatLaunch(seat)
          await stopAndCloseTempReviewerTabOnly(seat)
          if (pendingLaunch) await pendingLaunch
          if (superseded()) return
          await stopAndCloseTempReviewerTabOnly(seat)
          const prepared = await withTempSeatArea(seat, async (): Promise<{ reset: TempReviewerSeat; canReuseWorktree: boolean } | null> => {
            if (superseded()) return null
            await settleTempSeatLaunch(seat)
            if (superseded()) return null
            try { assertReviewerStopped(seat) } catch (error) {
              tempReviewers.revokeSeat(seat, 'failed', error instanceof Error ? error.message : String(error))
              broadcastState()
              return null
            }
            if (!profile) {
              tempReviewers.revokeSeat(seat, 'failed', 'Workspace profile is no longer available.')
              broadcastState()
              return null
            }
            let canReuseWorktree = false
            if (runner && seat.area && seat.launchId) {
              const refreshed = await refreshAgnosticReviewWorktree(
                runner,
                seat.area,
                seat.origin,
                revisions.head,
                revisions.base,
                group.prNumber,
              ).catch(() => null)
              if (refreshed) {
                seat.checkedOut = refreshed
                seat.checkedOutBase = revisions.base
                canReuseWorktree = true
              } else {
                await cleanupTempReviewerAreaOnly(seat)
              }
            } else {
              await cleanupTempReviewerAreaOnly(seat)
            }
            if (superseded()) return null
            const reset = tempReviewers.resetSeatGeneration(group.id, seat.id, { keepArea: canReuseWorktree })
            broadcastState()
            return { reset, canReuseWorktree }
          })
          if (!prepared || !profile) return
          await stopAndCloseTempReviewerTabOnly(seat)
          const { reset, canReuseWorktree } = prepared
          const launchedGeneration = reset.generation
          try {
            await launchTempReviewerSeat(group, reset, profile, { reuseArea: canReuseWorktree })
          } catch (error) {
            // A launch a newer round superseded leaves that round's seat alone.
            if (isStaleOrEnded() || group.requiredSeats.get(reset.id) !== reset || reset.generation !== launchedGeneration) return
            tempReviewers.revokeSeat(reset, 'failed', error instanceof Error ? error.message : String(error))
            broadcastState()
          }
        }

        for (const seat of [...group.requiredSeats.values()]) {
          if (isStaleOrEnded()) break
          if (!group.requiredSeats.has(seat.id)) continue
          if (plannedRelaunches.has(seat.id)) {
            await relaunchSeatAtNewHead(seat, plannedGenerations.get(seat.id))
            continue
          }
          if (seat.cli === 'copilot' && seat.tabId && seat.area) {
            const managed = managedTabs.get(seat.tabId)
            if (managed && managed.session.activity === 'idle' && meetingPromptSettled(seat.tabId)) {
              // Refreshed in the seat's queue like any other handover, and only while this round still owns the seat
              // and its area; a relaunch, if needed, runs after (it takes the queue itself).
              const refreshGeneration = plannedGenerations.get(seat.id) ?? seat.generation
              await tempSeatTabCloses.get(`${seat.groupId}:${seat.id}`)?.catch(() => {})
              const outcome = await withTempSeatArea(seat, async (): Promise<'done' | 'relaunch' | 'stale'> => {
                // The generation too: a manual Retry moves it on and owns the seat from then.
                const owned = (): boolean => !isStaleOrEnded() && group.requiredSeats.get(seat.id) === seat && seat.generation === refreshGeneration
                const area = seat.area
                if (!owned()) return 'stale'
                const live = () => !!seat.tabId && managedTabs.get(seat.tabId)?.session === managed.session
                  && managed.session.acceptsInput && pullSeatReserved(group, seat)
                if (!area || !live()) return 'relaunch'
                // Its launch is still in flight: the relaunch path cancels it and waits for its cleanup first.
                if (tempSeatLaunchesInFlight.has(seat)) return 'relaunch'
                const refreshed = await refreshAgnosticReviewWorktree(runner!, area, seat.origin, revisions.head, revisions.base, group.prNumber).catch(() => null)
                if (!owned()) return 'stale'
                if (!refreshed || seat.area !== area || !live()) return 'relaunch'
                seat.checkedOut = refreshed
                seat.checkedOutBase = revisions.base
                // Never send a new task pointing at a previous round's brief or receipt.
                const brief = await writeTempReviewerBrief(group, seat, area, targetRound).catch(() => null)
                if (!owned()) return 'stale'
                if (!brief || seat.area !== area || !seat.tabId || !live()) return 'relaunch'
                const { deferralRounds } = brief
                const tabId = seat.tabId
                try {
                  await requireCurrentReview(group)
                } catch (error) {
                  if (owned()) {
                    clearTempSeatTimer(seat)
                    tempReviewers.revokeSeat(seat, 'incomplete', error instanceof ReviewMoved ? null : error instanceof Error ? error.message : 'Could not verify this revision.')
                  }
                  return 'stale'
                }
                if (!owned()) return 'stale'
                if (seat.area !== area || seat.tabId !== tabId || !live()) return 'relaunch'
                startTempSeatRoundTimer(group, seat, brief.timeoutMs)
                // A session reused from an earlier round read its brief then: point it at the rewritten one, and say when
                // the minor-finding deferral it describes now applies.
                const deferralNote = minorDeferralActive(deferralRounds, targetRound)
                  ? ' Deferring minor findings is active in this round: follow its section in the brief.'
                  : ''
                const sent = sendSessionTask(
                  seat.tabId,
                  `Round ${targetRound} is ready on ${group.prUrl ?? `${group.repository} ${group.prLabel}`} at head ${revisions.head} (base ${revisions.base}). Re-read the updated reviewer brief at ${join(area.helper, 'reviewer-brief.md')} first. Follow its ${PR_VERIFICATION_LABELS[group.verificationMode]} Review instructions for diffs, progress and receipts. Check 🤖 replies on the PR. Post your updated review or eligible approval starting with "Approved at ${revisions.head}" (with "Reviewed base: ${revisions.base}") and including "${seat.tag}" on its own line directly on the PR. On GitHub put the final verdict in a submitted review summary as specified in the brief.${deferralNote}`,
                  false,
                )
                return sent.result === 'sent' ? 'done' : 'relaunch'
              })
              if (outcome === 'relaunch') await relaunchSeatAtNewHead(seat, refreshGeneration)
            } else {
              await relaunchSeatAtNewHead(seat, plannedGenerations.get(seat.id))
            }
          } else {
            // Planned for reuse, but its tab or area went while earlier seats were handled (its old launch cleaned up):
            // start it again rather than leave it running with no tab or timer.
            await relaunchSeatAtNewHead(seat, plannedGenerations.get(seat.id))
          }
        }
        if (!isStaleOrEnded() && group.stage === 'starting') {
          group.stage = 'active'
          tempReviewers.wakeAll()
        }
        broadcastState()
      } catch (error) {
        // Only the current round ends the run: a superseded round's failure is not about the seats running now.
        if (!isStaleOrEnded()) {
          const seats = tempReviewers.endGroup(group.id, 'stopped', error instanceof Error ? error.message : 'Could not advance temporary PR reviewers.')
          await teardownTempReviewerSeats(seats)
          broadcastState()
        }
      }
    })()

    return { ok: true, message: tempGroupStatusPayload(group) }
  } catch (error) {
    if (group.round === previousRound && group.stage === 'active') {
      if (error instanceof ReviewMoved && (error.action !== 'advance' || (error.live && revisionChange(group, error.live)))) {
        pauseReview(group, error)
      } else void refreshReviewPause(group, true)
    }
    return { ok: false, message: error instanceof Error ? error.message : 'Could not advance review round.' }
  }
}

export async function roundMcpTempReviewers(
  hostKey: string | null,
  desktopTag: string | null,
  options: { head: string; base?: string; summary: string; force?: boolean },
): Promise<MeetingResponse> {
  const group = resolveMcpHostGroup(hostKey, desktopTag)
  if (!group) return { ok: false, message: 'No temporary PR reviewers are bound to this session; call pr_reviewers_start first (or pass host_key).' }
  // The tab can stay in a non-Git parent or change directory between rounds.
  return advanceGroupTempReviewers(group, group.projectPath, options.head, options.base, options.summary, options.force ? { force: true } : undefined)
}

async function verifyTempReviewerRoundLimitRecord(group: TempReviewerGroup, options: PrReviewerFinishOptions): Promise<void> {
  const { recordId, confirmedRemoteRecord } = options
  if (!group.consentGranted || !prReviewRoundLimitReached(group) || !tempReviewers.allSeatsSettledForRound(group)) {
    throw new Error('Finish at the PR review round limit after all seats in the final round have settled.')
  }
  if (!isPrReviewRecordId(recordId)) {
    throw new Error('Pass the PR conversation note ID after recording and reading back the remaining findings.')
  }
  const loaded = await loadForgeEvidenceForGroup(group, { liveBranchTips: true })
  if (group.stage === 'ended') return
  if (loaded.supported) {
    const { snapshot } = loaded
    if (!snapshot.open || snapshot.merged) throw new Error('The PR is no longer open. Stop reviewers and report the PR status.')
    // A moved revision still needs a handoff, but the PR's agreed repository, refs and author must match.
    reviewRefs(group, loaded)
    if ((options.blockingHead !== undefined && options.blockingHead !== snapshot.head)
      || !hasPrReviewLimitRecord(snapshot, recordId, prReviewRoundLimitHeading(group))) {
      throw new Error('The PR host did not confirm that note for this review and live PR revision. Check the note and retry.')
    }
    // Comment pagination can outlast the first metadata read. Recheck before accepting the note.
    const live = await loadForgeEvidenceForGroup(group, { metadataOnly: true, liveBranchTips: true })
    if (!live.supported || !live.snapshot.open || live.snapshot.merged
      || live.snapshot.head !== snapshot.head || live.snapshot.base !== snapshot.base) {
      throw new Error('The live PR state or revision changed while reading the round-limit note. Check the PR and retry.')
    }
    reviewRefs(group, live)
  } else {
    reviewRefs(group, loaded)
    if (!confirmedRemoteRecord) {
      throw new Error('Desktop cannot verify notes on this forge. Read back the PR note first, then confirm the remote record.')
    }
  }
}

/** Everything the PR host must still show for each required seat's approval of the pair it reviewed. */
function requireLiveApprovals(group: TempReviewerGroup, snapshot: ForgePullEvidenceSnapshot): void {
  const liveClaimed = new Set<string>(group.priorRoundClaimedKeys)
  for (const seat of group.requiredSeats.values()) {
    if (linuxPulls.has(group)) {
      const post = linuxPosts.get(seat)
      if (!post || post.generation !== seat.generation || post.round !== group.round || !seat.submittedReceipt
        || !exactLinuxPost(snapshot, seat.submittedReceipt.remoteId, post.body)) {
        throw new Error('Linux reviewer evidence was changed or removed.')
      }
    }
    const verified = verifySeatOutcomeFromSnapshot({
      snapshot,
      tag: seat.tag,
      requireExactReviewerTags: group.requireExactReviewerTags,
      head: group.head,
      base: group.base,
      baseMovedInGroup: group.baseMovedInGroup,
      roundStartedAtMs: seat.roundStartedAt,
      marker: group.marker,
      claimedEvidenceKeys: liveClaimed,
      receipt: seat.submittedReceipt,
    })
    if (!verified || verified.verdict !== 'approved') {
      throw new Error(`Live verification on the PR host could not confirm a current-head approval from ${seat.label} at ${group.head.slice(0, 12)} (with zero open findings in this round).`)
    }
    for (const k of verified.claimedKeys) liveClaimed.add(k)
  }
}

/**
 * Verify an approval against the live PR, either to finish the run or, for a run that already ended as approved, right
 * before the merge. Returns the target tip it was accepted for, or null on a host Desktop cannot verify.
 */
async function verifyApprovedReview(group: TempReviewerGroup, options: PrReviewerFinishOptions, wsl: boolean): Promise<string | null> {
  const ended = group.stage === 'ended'
  if (group.obsolete) throw new ReviewMoved(group.obsolete)
  // Throws the exact refusal without tearing down seats.
  if (ended ? !tempReviewers.approvalHeld(group) : !tempReviewers.allApprovedCurrentHead(group)) tempReviewers.finishByHost(group.id, 'approved')
  const settled = tempReviewers.settledStateKey(group)
  const requireSameState = () => {
    if (tempReviewers.settledStateKey(group) !== settled) throw new Error('The review state changed. Read the latest verdicts and retry.')
  }
  const from = group.acceptedBase ?? group.base
  const linux = linuxPulls.has(group)
  const loaded = await loadForgeEvidenceForGroup(group, { liveBranchTips: true, advancedFrom: from })
  requireSameState()
  const refs = reviewRefs(group, loaded)
  if (wsl && (!loaded.supported || !loaded.snapshot.sameRepo || loaded.snapshot.merged)) {
    throw new Error('Could not verify this WSL pull request.')
  }
  if (!loaded.supported) {
    if (group.requireExactReviewerTags && !options.confirmedRemoteTags) {
      throw new Error('Desktop only has receipts for this PR host. Verify every required reviewer tag on the PR host, then confirm with confirmed_remote_tags: true.')
    }
    return null
  }
  const { snapshot } = loaded
  const live = { head: snapshot.head, base: snapshot.base }
  if (live.head !== group.head) throw new ReviewMoved(revisionChange(group, live)!, 'advance', live)
  const advanced = live.base !== group.base || from !== group.base
  const strict = desktopConfig.rereviewOnTargetAdvance
  if (advanced && strict) {
    const moved = revisionChange(group, live) ?? 'The target branch moved and came back.'
    // An ended run stays usable: the setting is read again at the next check.
    if (ended) throw new RetentionRefused(moved + ' Settings require a fresh review when the target branch advances.', 'setting')
    throw new ReviewMoved(moved, 'advance', live)
  }
  requireLiveApprovals(group, snapshot)
  const runner = linux ? null : await meetingGitRunner()
  if (!linux && !runner) throw new Error('Git is not available.')
  if (advanced) {
    const advance = runner ? await inspectTargetAdvance(runner, group.projectPath, from, live) : loaded.advance
    // A refused finish can immediately display a conflict or require a restart. Check that its proof still applies.
    if (!ended && runner && refs && (advance?.merge === 'conflict' || advance?.ancestry === 'rewritten')) {
      const tips = await currentOriginTips(group, runner, refs).catch(() => null)
      if (!tips || revisionChange(live, tips)) throw new ReviewMoved(revisionChange(group, live)!, 'advance', live)
    }
    requireCleanAdvance(advance, from, live)
  }
  if (strict && !ended) await requireCurrentReview(group)
  else {
    await confirmLivePair({ target: group, pair: live, mergeable: advanced,
      read: () => loadForgeEvidenceForGroup(group, { metadataOnly: true, liveBranchTips: true }),
      // The Linux worker checks the actual Git remote on each read.
      origin: runner ? refs => currentOriginTips(group, runner, refs) : null })
  }
  requireSameState()
  // The setting may have been turned on while the checks ran.
  if (advanced && desktopConfig.rereviewOnTargetAdvance) throw new RetentionRefused('The re-review setting changed during this check.', 'retry')
  return live.base
}

/** Turn a refused approval into the author's answer, and make a proven change of the PR stick. */
function refuseApproval(group: TempReviewerGroup, error: unknown): MeetingResponse {
  const ended = group.stage === 'ended'
  // A merged or closed PR says nothing against the review that ended before it.
  const closed = error instanceof ReviewMoved && error.action === 'stop'
  if (ended && closed) return { ok: false, message: error.message, reason: error.message }
  delete group.retainedReview
  if (!(error instanceof ReviewMoved || error instanceof RetentionRefused)) {
    return { ok: false, message: error instanceof Error ? error.message : 'Could not finish temporary review group.' }
  }
  let message = retentionAdvice(error, ended)
  if (error instanceof ReviewMoved || error.needs === 'review') {
    if (ended) group.notice = group.obsolete ??= message
    else if (error instanceof ReviewMoved) pauseReview(group, error)
    else {
      const proof = error.causeOfMove
      pauseReview(group, new ReviewMoved(error.message, 'advance', proof?.live),
        proof?.state === 'conflict' ? { ...proof, conflictSeen: true } : proof)
    }
    message = group.obsolete ?? message
    tempReviewers.wakeAll()
  }
  broadcastState()
  return { ok: false, message, reason: message }
}

const finishQueues = new WeakMap<TempReviewerGroup, Promise<unknown>>()

/** Finishes of one run never overlap: a slow check must not overwrite what a later one found. Stopping never waits. */
export function finishGroupTempReviewers(group: TempReviewerGroup, outcome: PrReviewerFinishOutcome, options: PrReviewerFinishOptions = {}, wslCurrent?: () => boolean): Promise<MeetingResponse> {
  if (outcome === 'stopped') return finishGroupNow(group, outcome, options, wslCurrent)
  const next = (finishQueues.get(group) ?? Promise.resolve()).then(() => finishGroupNow(group, outcome, options, wslCurrent))
  finishQueues.set(group, next)
  return next
}

async function finishGroupNow(group: TempReviewerGroup, outcome: PrReviewerFinishOutcome, options: PrReviewerFinishOptions, wslCurrent?: () => boolean): Promise<MeetingResponse> {
  try {
    let acceptedBase: string | null = null
    if (outcome === 'approved') {
      const { round, stage } = group
      try {
        acceptedBase = await verifyApprovedReview(group, options, wslCurrent !== undefined)
        if (group.round !== round || group.stage !== stage) return { ok: false, message: 'The review state changed. Read the latest verdicts and retry.' }
      } catch (error) {
        // A round or stop that got in first owns the review now. What this check found is about the old one.
        if (group.round !== round || group.stage !== stage) return { ok: false, message: 'The review state changed. Read the latest verdicts and retry.' }
        return refuseApproval(group, error)
      }
    }
    if (outcome === 'round-limit' && group.stage !== 'ended') {
      const settled = tempReviewers.settledStateKey(group)
      await verifyTempReviewerRoundLimitRecord(group, options)
      if (group.endedAt === null && tempReviewers.settledStateKey(group) !== settled) {
        throw new Error('Reviewer status changed while verifying the PR note. Read the latest findings and retry.')
      }
    }
    if (wslCurrent && !wslCurrent()) return { ok: false, message: 'The WSL session ended.' }
    // Nothing runs between accepting the live target and finishing on it.
    if (acceptedBase !== null) tempReviewers.acceptBase(group, acceptedBase)
    const { seats } = tempReviewers.finishByHost(group.id, outcome, options.recordId, options.blockingHead)
    await teardownTempReviewerSeats(seats)
    if (seats.length && group.prNumber) deliveryTiming?.mark(group.hostTabId, 'pr-release', { pr: group.prNumber, round: group.round })
    const payload = tempGroupStatusPayload(group)
    if (outcome === 'stopped') {
      tempReviewers.forgetEnded(group.id)
    }
    broadcastState()
    return { ok: true, message: payload }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Could not finish temporary review group.' }
  }
}

export async function finishMcpTempReviewers(hostKey: string | null, desktopTag: string | null, outcome: PrReviewerFinishOutcome, options: PrReviewerFinishOptions): Promise<MeetingResponse> {
  const group = resolveMcpHostGroup(hostKey, desktopTag)
  if (!group) return { ok: false, message: 'No temporary PR reviewers are bound to this session; call pr_reviewers_start first (or pass host_key).' }
  return finishGroupTempReviewers(group, outcome, options)
}
