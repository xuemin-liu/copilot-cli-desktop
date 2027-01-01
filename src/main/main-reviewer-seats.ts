/**
 * Reviewer seats: starting a temporary PR reviewer, a meeting reviewer or a meeting Copilot seat, reviewer
 * decisions, the meeting pump and follow-up confirmation.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { chatImageDirectory } from './session-chat-image.js'
import {
  makeReviewerArea,
  planReviewerArea,
  prepareAgnosticReviewWorktree,
  prepareMeetingReviewWorktree,
  removeReviewerAreaDetailed,
  type ReviewerArea,
  type ReviewerAreaRemovalResult,
} from './pr-review-launch.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  mkdir,
  writeFile,
} from 'node:fs/promises'
import {
  basename,
  join,
  resolve,
} from 'node:path'
import { dialog } from 'electron'
import { reviewerPty } from './main-reviewer-capacity.js'
import {
  permissionCompatibilityWarning,
  type PermissionPreset,
} from './permission-presets.js'
import { PtySession } from './pty-session.js'
import {
  antigravityDataRoot,
  AntigravitySessionDiscovery,
  antigravitySessionStored,
  claudeProjectTrusted,
  claudeSessionStored,
  CodexSessionDiscovery,
  codexSessionsRoot,
} from './agent-cli.js'
import { sessionCliLabel } from './session-cli.js'
import { formatMeetingSeatTimeout } from './meeting-settings.js'
import { withNativeCliUpdatePreference } from './cli-update-preferences.js'
import { killProcessTree } from './process-tree.js'
import {
  buildCopilotOneShotReviewerArgs,
  buildOtherCliReviewerCliArgs,
  CLAUDE_REVIEWER_SETTINGS_FILE,
  claudeBypassesPermissions,
  claudeTrustFolderForCheckout,
  cleanupReviewerSeatCredentials,
  codexReviewerUsesExec,
  otherCliReviewerOneShot,
  resolveCopilotReviewerPreset,
  resolveOtherCliReviewerArgs,
  reviewerHelperDirAccess,
  reviewerPromptLine,
  type TempReviewerGroup,
  type TempReviewerSeat,
} from './pr-temp-reviewers.js'
import {
  MEETING_REVIEWER_BRIEF_FILE,
  meetingReviewerBrief,
  type MeetingReviewerGroup,
  meetingReviewerPromptLine,
  type MeetingReviewerSeat,
} from './meeting-reviewers.js'
import { cleanTopic } from './meeting-messages.js'
import {
  cleanGuestName,
  GUEST_ENDPOINT_FILE,
  GUEST_HELPER,
  GUEST_HELPER_SH,
  GUEST_MCP_SERVER_NAME,
  guestSeatFolder,
} from './meeting-guests.js'
import {
  type MeetingRequest,
  prepareMeetingSessionEnvironment,
} from './meeting-session.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import type { ResumeMode } from './resume-args.js'
import {
  closeTab,
  createBackgroundTab,
} from './session-tab-machine.js'
import type { WorkspaceProfile } from './types.js'
import {
  meetingParty,
  meetingPromptSettled,
  pumpMeetingOutbox,
} from './main-meeting-delivery.js'
import { guestRoot } from './main-wsl-meetings.js'
import {
  clearTempSeatTimer,
  explicitHttpOriginFromGitOrigin,
  requireCurrentReview,
  startTempSeatRoundTimer,
  type TempSeatLaunchControl,
  writeTempReviewerBrief,
} from './main-pr-reviewers.js'
import {
  discardMeetingReviewerArea,
  joinMeetingCopilotSeat,
  launchLinuxReviewer,
  meetingSeatJoinMs,
  meetingSeatJoinTimers,
  MeetingTrustDeclined,
  releaseMeetingReviewerSeat,
  settleMeetingReviewerGate,
  trustReviewerFolderOnce,
  withMeetingSeatArea,
} from './main-meeting-reviewers.js'
import { sessionWindows } from './main-tool-windows.js'
import { refreshMenus } from './main-window-tray.js'
import {
  claimOtherCliSession,
  newMeetingTabTag,
  otherCliLaunchArgs,
} from './main-other-cli.js'
import {
  managedTabs,
  queueTabTransition,
  shuttingDown,
} from './main-state.js'
import {
  clearDetachedReviewHold,
  reviewerAreaBase,
  reviewLaunches,
} from './main-reviewer-tasks.js'
import { syncTabState } from './main-session-windows.js'
import {
  finalizeSessionArgs,
  type SessionSpawnPlan,
} from './main-session-launch.js'
import {
  assertWorkspaceListed,
  registerNewProfileTab,
  reportOtherCliFolder,
} from './main-session-start.js'
import { forgetSessionName } from './main-session-names.js'
import { sendSessionTask } from './main-desktop-sends.js'
import {
  broadcastState,
  buildSessionSpawnPlan,
  copilotSessionStored,
  guestMailbox,
  guestMcp,
  meetingControl,
  meetingGitRunner,
  meetingHub,
  meetingReviewers,
  otherCliHelp,
  otherCliLaunchResolution,
  otherCliMeetingArgs,
  takeNextTabSequence,
  tempReviewers,
  writeAppLog,
} from './main.js'
import {
  copilotCapabilities,
  desktopConfig,
  guestEndpointWrite,
  mainWindow,
  setGuestEndpointWrite,
  setTabsState,
  setTempReviewerConsentChain,
  setWorkflowNotice,
  tabsState,
  tempReviewerConsentChain,
  usageService,
} from './main-variables.js'
import { reviewReservations } from './main-workflow-stores.js'
import { wireSessionEvents } from './main-session-events.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
} from './main-session-spawn.js'
import { trackSessionName } from './main-tab-selection.js'

export let meetingPumpTimer: NodeJS.Timeout | null = null

/** The helper and the endpoint file, written each time the endpoint starts: its port changes with every app start. */
export function writeGuestEndpoint(port: number): void {
  const windows = process.platform === 'win32'
  setGuestEndpointWrite(guestEndpointWrite.then(async () => {
    await mkdir(guestRoot(), { recursive: true })
    await writeFileAtomic(join(guestRoot(), windows ? 'meeting-guest.ps1' : 'meeting-guest.sh'), windows ? GUEST_HELPER : GUEST_HELPER_SH)
    await writeFileAtomic(join(guestRoot(), GUEST_ENDPOINT_FILE), JSON.stringify({ pid: process.pid, port }))
  }).catch((error) => writeAppLog(`Could not write the meeting guest endpoint: ${String(error)}`).catch(() => {})))
}

export async function cleanupTempReviewerAreaOnly(seat: TempReviewerSeat): Promise<void> {
  const area = seat.area
  seat.area = null
  const store = reviewReservations()
  await cleanupReviewerSeatCredentials(area)
  if (seat.launchId) await store?.setCodexAuthSync(seat.launchId, null).catch(() => {})
  if (!area) return
  const runner = await meetingGitRunner().catch(() => null)
  const removal = await removeReviewerAreaDetailed(area, runner).catch(
    (error): Awaited<ReturnType<typeof removeReviewerAreaDetailed>> => ({
      outcome: 'kept',
      reason: 'git-failed',
      detail: error instanceof Error ? error.message : String(error),
    }),
  )
  if (removal.outcome === 'removed') {
    await store?.release(seat.launchId).catch(() => {})
  } else if (seat.launchId) {
    await store?.keep(seat.launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
    seat.keptCheckoutPath = area.checkout
    const group = tempReviewers.group(seat.groupId)
    const msg = removal.reason === 'dirty'
      ? `The ${seat.label} review worktree for ${group?.prLabel ?? 'this PR'} has local changes and was kept at ${area.checkout}.`
      : `The ${seat.label} review worktree for ${group?.prLabel ?? 'this PR'} could not be removed (${removal.detail ?? removal.reason}) and was kept at ${area.checkout}.`
    if (group) group.notice = group.notice ? `${group.notice} ${msg}` : msg
    setWorkflowNotice(msg)
  }
}

export async function launchTempReviewerSeatNow(
  group: TempReviewerGroup,
  seat: TempReviewerSeat,
  profile: WorkspaceProfile,
  cancel: Readonly<TempSeatLaunchControl>,
  options?: { reuseArea?: boolean },
): Promise<void> {
  const expectedGeneration = seat.generation
  const expectedRound = group.round
  const isSeatCancelled = (): boolean => (
    shuttingDown()
    || group.stage === 'ended'
    || !group.consentGranted
    || group.round !== expectedRound
    || group.requiredSeats.get(seat.id) !== seat
    || seat.generation !== expectedGeneration
    || seat.lifecycle === 'stopped'
    || cancel.timedOut === true
    || cancel.cancelled
  )
  if (isSeatCancelled()) throw new Error('Temporary review stopped')
  const runner = await meetingGitRunner()
  const store = reviewReservations()
  if (!runner) throw new Error('Git is not available')
  if (!store) throw new Error('Review reservations are unavailable')
  if (isSeatCancelled()) throw new Error('Temporary review stopped')
  // The revision this launch was asked for. A round that replaces it cancels this launch (the round check above).
  const head = group.head, base = group.base
  const reusingExistingArea = Boolean(options?.reuseArea && seat.area && seat.launchId)
  const area = reusingExistingArea ? seat.area! : planReviewerArea(reviewerAreaBase())
  const launchId = reusingExistingArea ? seat.launchId : basename(area.root)
  seat.launchId = launchId
  seat.area = area
  if (!reusingExistingArea) {
    await clearDetachedReviewHold(store, group.repository, group.prNumber ?? 1, `temp:${group.id}:${seat.id}`)
    await store.reserve({
      launchId,
      repository: group.repository,
      number: group.prNumber ?? 1,
      reviewer: `temp:${group.id}:${seat.id}`,
      project: resolve(group.projectPath),
      root: area.root,
      checkout: area.checkout,
      ref: area.ref,
    })
  }
  reviewLaunches.add(launchId)
  let allocatedTabId: string | null = null
  let handedOff = false
  try {
    await makeReviewerArea(area)
    if (!reusingExistingArea) {
      await prepareAgnosticReviewWorktree(runner, group.projectPath, seat.origin, area, head, base, group.prNumber, {
        signal: cancel.controller.signal,
        isCancelled: isSeatCancelled,
      })
      seat.checkedOut = head
      seat.checkedOutBase = base
    }
    const { tools, seatStateDir, seatReceiptPath, briefPath, timeoutMs } = await writeTempReviewerBrief(group, seat, area, expectedRound)
    await requireCurrentReview(group)
    if (isSeatCancelled()) throw new Error('Temporary review stopped')
    const allowHttpOrigin = explicitHttpOriginFromGitOrigin(seat.origin)
    const prompt = reviewerPromptLine(group.prUrl ?? `${group.repository} ${group.prLabel}`, briefPath)
    const tempMeta = {
      groupId: group.id,
      hostTabId: group.hostTabId,
      seatId: seat.id,
      cli: seat.cli,
      prLabel: group.prLabel,
      prNumber: group.prNumber,
      repository: group.repository,
      prUrl: group.prUrl,
    }
    const title = `Review ${group.prLabel} · ${seat.label}`

    const allowAll = group.allowAll

    if (seat.cli === 'copilot') {
      const reviewerPreset: PermissionPreset = resolveCopilotReviewerPreset(seat.permissionPreset, allowAll, profile.name)
      const launchProfile: WorkspaceProfile = { ...profile, permissionPreset: reviewerPreset, launch: seat.launch }
      const id = `tab-${takeNextTabSequence()}`
      allocatedTabId = id
      const canResumeCopilot = seat.lastSessionId && await copilotSessionStored(seat.lastSessionId)
      const copilotResumeMode: ResumeMode = canResumeCopilot ? 'auto-resume' : 'new'
      const copilotResumeId = canResumeCopilot ? seat.lastSessionId : null
      setPendingSessionCreations(pendingSessionCreations + 1)
      let plan: SessionSpawnPlan
      try {
        plan = await buildSessionSpawnPlan(launchProfile, copilotResumeMode, copilotResumeId, [], null, title, area.checkout)
        plan.nameSession = true
        if (!canResumeCopilot) plan.sessionId = seat.generation
        plan.env = await prepareMeetingSessionEnvironment(
          area.helper,
          await meetingControl.register(id),
          plan.env,
          { version: plan.cliVersion, sideChat: false, remote: false, preset: reviewerPreset, tempReviewer: true },
          { tools, state: seatStateDir },
        )
        plan.env = {
          ...plan.env,
          COPILOT_DESKTOP_SEAT_RECEIPT: seatReceiptPath,
          ...(allowHttpOrigin ? { COPILOT_DESKTOP_ALLOW_HTTP_ORIGIN: allowHttpOrigin } : {}),
        }
      } finally {
        setPendingSessionCreations(pendingSessionCreations - 1)
      }
      if (isSeatCancelled()) throw new Error('Temporary review stopped while launching')
      assertWorkspaceListed(profile)
      const finalized = finalizeSessionArgs(plan, copilotResumeMode, copilotResumeId)
      const addDirSupported = copilotCapabilities.supportedOptions.includes('--add-dir')
      const useOneShotCopilot = allowAll && copilotCapabilities.supportedOptions.includes('--prompt')
      const args = useOneShotCopilot
        ? buildCopilotOneShotReviewerArgs(finalized.args, addDirSupported, area, prompt)
        : [
            ...finalized.args,
            ...(addDirSupported ? ['--add-dir', area.checkout, '--add-dir', area.helper] : []),
          ]
      const deterministicSessionId = finalized.deterministicSessionId
      const session = new PtySession({
        file: plan.file,
        args,
        cwd: plan.cwd,
        env: plan.env,
        spawnPty: reviewerPty(id),
        worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        sessionId: deterministicSessionId,
        discoverSessionIdFromOutput: deterministicSessionId === null,
        cols: Math.min(512, Math.max(160, area.checkout.length + 16)),
        rows: 42,
        watchMeetingTrust: !useOneShotCopilot,
        monitorSessionPermissions: !useOneShotCopilot,
      })
      managedTabs.set(id, { session })
      trackSessionName(id, { ...process.env, ...plan.env }, false)
      registerNewProfileTab(profile.id)
      if (deterministicSessionId) {
        seat.lastSessionId = deterministicSessionId
        usageService?.associate(deterministicSessionId, false)
      }
      setTabsState(createBackgroundTab(tabsState, {
        id,
        title,
        workspaceProfileId: profile.id,
        sessionPermissionPreset: reviewerPreset,
        sessionPermissionMode: null,
        permissionWarning: permissionCompatibilityWarning(reviewerPreset, copilotCapabilities),
        remote: false,
        cliVersion: plan.cliVersion,
        lastSessionId: deterministicSessionId,
        privateOverrides: true,
        canFork: false,
        launchWorktree: false,
        autoTitle: false,
        tempReviewer: tempMeta,
      }))
      seat.tabId = id
      seat.lifecycle = 'running'
      startTempSeatRoundTimer(group, seat, timeoutMs)
      syncTabState()
      broadcastState()
      refreshMenus()
      wireSessionEvents(id, session)
      await queueTabTransition(id, async () => {
        if (isSeatCancelled()) throw new Error('Temporary review stopped')
        await session.start(async () => requireEnabledCli(seat.cli))
      })
      if (useOneShotCopilot) {
        if (isSeatCancelled()) throw new Error('Temporary review stopped')
        broadcastState()
        return
      }
      const deadline = Date.now() + 60_000
      let sent = false
      while (Date.now() < deadline && !isSeatCancelled() && !sent) {
        const current = tabsState.tabs.find((t) => t.id === id)
        if (!current || managedTabs.get(id)?.session !== session || current.status === 'crashed' || current.status === 'completed') {
          throw new Error('The Copilot reviewer session exited before starting its review')
        }
        if (session.meetingFolderTrust) {
          await trustReviewerFolderOnce(session, () => !isSeatCancelled() && managedTabs.get(id)?.session === session && session.acceptsInput
            && (deterministicSessionId === null || session.lastSessionId === deterministicSessionId))
        } else if (current.lastSessionId && meetingPromptSettled(id)) {
          const res = sendSessionTask(id, prompt, false)
          if (res.result === 'sent') sent = true
        }
        if (!sent) await new Promise((resolveWait) => setTimeout(resolveWait, 250))
      }
      if (isSeatCancelled()) throw new Error('Temporary review stopped')
      session.stopWatchingMeetingTrust()
      if (!sent) throw new Error('The Copilot reviewer session did not reach an interactive prompt in time')
      broadcastState()
      return
    }

    const cli = seat.cli
    const savedConfig = seat.config
    const resolution = await otherCliLaunchResolution(cli)
    if (resolution.version === null) throw new Error(resolution.error ?? `${sessionCliLabel(cli)} is not installed`)
    const help = await otherCliHelp(resolution)
    const { configForLaunch, allowAllArgs } = resolveOtherCliReviewerArgs(cli, savedConfig, allowAll, help, profile.name)
    const codexExec = cli === 'codex' && codexReviewerUsesExec(allowAll, help)
    const configArgs = [...await otherCliLaunchArgs(cli, resolution, configForLaunch, codexExec), ...allowAllArgs]
    const claudeSettingsPath = join(area.helper, CLAUDE_REVIEWER_SETTINGS_FILE)
    // Claude Code runs interactively (its work shows in the tab) only where it will not stop at its workspace trust
    // question: the reviewer checkout is a worktree, which takes its trust from the project's main repository folder,
    // also when the project itself is a linked worktree with a trust record of its own.
    const claudeTrustsProject = cli === 'claude' && allowAll && await claudeProjectTrusted([claudeTrustFolderForCheckout(area.commonDir)])
    const helperAccess = reviewerHelperDirAccess(cli, help, area.helper, claudeSettingsPath, cli === 'claude' && claudeBypassesPermissions(configArgs))
    if (helperAccess.settings !== null) {
      await writeFile(claudeSettingsPath, helperAccess.settings, { encoding: 'utf8', mode: 0o600 })
    }
    const addDirArgs = helperAccess.args
    const env = withNativeCliUpdatePreference(cli, desktopConfig, {
      ...withCopilotPathAdditions(process.env, resolution.pathAdditions),
      COPILOT_DESKTOP_PR_TOOLS: tools,
      COPILOT_DESKTOP_PR_STATE: seatStateDir,
      COPILOT_DESKTOP_SEAT_RECEIPT: seatReceiptPath,
      ...(allowHttpOrigin ? { COPILOT_DESKTOP_ALLOW_HTTP_ORIGIN: allowHttpOrigin } : {}),
    })
    delete env.COPILOT_HOME
    let verifiedResumeId: string | null = null
    if (seat.lastSessionId) {
      if (cli === 'claude' && await claudeSessionStored(seat.lastSessionId, env)) {
        verifiedResumeId = seat.lastSessionId
      } else if (cli === 'antigravity' && await antigravitySessionStored(seat.lastSessionId, env)) {
        verifiedResumeId = seat.lastSessionId
      }
    }
    const cliArgs = buildOtherCliReviewerCliArgs(cli, {
      configArgs,
      addDirArgs,
      generation: seat.generation,
      prompt,
      help,
      oneShot: otherCliReviewerOneShot(cli, allowAll, claudeTrustsProject),
      resumeSessionId: verifiedResumeId,
    })
    if (isSeatCancelled()) throw new Error('Temporary review stopped while launching')
    assertWorkspaceListed(profile)
    const id = `tab-${takeNextTabSequence()}`
    allocatedTabId = id
    const knownSessionId = cli === 'claude' ? (verifiedResumeId ?? seat.generation) : verifiedResumeId
    const session = new PtySession({
      file: resolution.command,
      args: [...resolution.prefixArgs, ...cliArgs],
      cwd: area.checkout,
      env,
      spawnPty: reviewerPty(id),
      sessionId: knownSessionId,
      discoverSessionIdFromOutput: false,
      monitorSessionPermissions: false,
      detectApprovals: false,
      processLabel: sessionCliLabel(cli),
      ...(cli === 'codex' ? { sessionIdDiscovery: new CodexSessionDiscovery({ root: codexSessionsRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
      ...(cli === 'antigravity' && !knownSessionId ? { sessionIdDiscovery: new AntigravitySessionDiscovery({ root: antigravityDataRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
    })
    if (knownSessionId) seat.lastSessionId = knownSessionId
    managedTabs.set(id, { session })
    registerNewProfileTab(profile.id)
    setTabsState(createBackgroundTab(tabsState, {
      id,
      title,
      cli,
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: true,
      canFork: false,
      launchWorktree: false,
      autoTitle: false,
      tempReviewer: tempMeta,
    }))
    seat.tabId = id
    seat.lifecycle = 'running'
    startTempSeatRoundTimer(group, seat, timeoutMs)
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(id, session)
    reportOtherCliFolder(id, session, area.checkout)
    await queueTabTransition(id, async () => {
      if (isSeatCancelled()) throw new Error('Temporary review stopped')
      await session.start(async () => requireEnabledCli(seat.cli))
    })
    if (isSeatCancelled()) throw new Error('Temporary review stopped')
    broadcastState()
  } catch (error) {
    // Expiry already detached the tab and owns cleanup. Keep the timed-out verdict and checkout for Retry.
    if (cancel.timedOut) return
    // A newer generation's round timer is not this launch's to clear.
    if (seat.generation === expectedGeneration) clearTempSeatTimer(seat)
    if (allocatedTabId) {
      // Detach the seat from this tab first: its process may report an exit while it is stopped, and that exit is not
      // a verdict on the seat whoever cancelled this launch now owns.
      if (seat.generation === expectedGeneration && seat.tabId === allocatedTabId) seat.tabId = null
      const managed = managedTabs.get(allocatedTabId)
      const pid = managed?.session.processId ?? null
      if (process.platform !== 'win32' && pid && pid > 1) await killProcessTree(pid).catch(() => {})
      if (managed) {
        await managed.session.stop().catch(() => {})
        managed.session.removeAllListeners()
        managedTabs.delete(allocatedTabId)
      }
      forgetSessionName(allocatedTabId)
      meetingControl.forget(allocatedTabId)
      if (tabsState.tabs.some((t) => t.id === allocatedTabId)) {
        setTabsState(closeTab(tabsState, allocatedTabId))
      }
      if (seat.generation === expectedGeneration) seat.tabId = null
      syncTabState()
      broadcastState()
      refreshMenus()
    }
    // A newer generation of this seat that kept this area owns it now: leave its checkout, helper files and reservation.
    handedOff = seat.area === area && seat.generation !== expectedGeneration
    if (!handedOff) {
      await cleanupReviewerSeatCredentials(area)
      await store.setCodexAuthSync(launchId, null).catch(() => {})
      const removal = await removeReviewerAreaDetailed(area, runner).catch((): ReviewerAreaRemovalResult => ({ outcome: 'kept', reason: 'git-failed' }))
      if (removal.outcome === 'removed') await store.release(launchId).catch(() => {})
      else await store.keep(launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
      if (seat.generation === expectedGeneration) seat.area = null
    }
    throw error
  } finally {
    if (!handedOff) reviewLaunches.delete(launchId)
  }
}

export function queueReviewerDecision<T>(ask: () => Promise<T>): Promise<T> {
  const answer = tempReviewerConsentChain.then(ask)
  setTempReviewerConsentChain(answer.then(() => {}, () => {}))
  return answer
}

export async function launchMeetingReviewerSeatNow(
  group: MeetingReviewerGroup,
  seat: MeetingReviewerSeat,
  profile: WorkspaceProfile,
  signal: AbortSignal,
): Promise<void> {
  const generation = seat.generation
  const cancelled = (): boolean => (
    signal.aborted || shuttingDown() || group.stage === 'ended' || group.seats.get(seat.id) !== seat || seat.generation !== generation
    || seat.lifecycle !== 'starting' || !meetingHub.isOpen(group.meetingId) || group.wslReviewCurrent?.() === false
  )
  const cli = seat.cli
  if (group.linuxMeeting) return launchLinuxReviewer(group, seat, profile, group.linuxMeeting, cancelled)
  if (group.linuxReview) return launchLinuxReviewer(group, seat, profile, group.linuxReview, cancelled)
  if (cli !== 'copilot' && guestMcp.url() === null) throw new Error('The meeting tools are not served on this computer, so this reviewer could not join.')
  const store = reviewReservations()
  if (!store) throw new Error('Review reservations are unavailable')
  const runner = await meetingGitRunner().catch(() => null)
  if (cancelled()) throw new Error('The meeting reviewer was stopped before it started')
  const area = planReviewerArea(reviewerAreaBase())
  const launchId = basename(area.root)
  seat.launchId = launchId
  seat.area = area
  // Recorded before anything is made: a crash leaves nothing the next start cannot account for.
  // A plan-only launch makes no worktree: recorded without a project, so the sweep after a crash removes the folder
  // itself instead of asking Git about a folder that may be no repository.
  const project = group.commit ? resolve(group.projectPath) : ''
  await store.reserve({ launchId, repository: `meeting/${group.meetingId}`, number: 1, reviewer: `meeting:${group.id}:${seat.id}:${generation}`, project, root: area.root, checkout: area.checkout, ref: area.ref })
  reviewLaunches.add(launchId)
  try {
    await makeReviewerArea(area)
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    if (group.commit) {
      if (!runner) throw new Error('Git is not available')
      await prepareMeetingReviewWorktree(runner, group.projectPath, area, group.commit, { signal, isCancelled: cancelled })
    } else {
      // Plan-only: there is nothing to check out, so the reviewer starts in an empty folder of its own.
      await mkdir(area.checkout, { recursive: true, mode: 0o700 })
    }
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    if (cli === 'copilot') {
      await launchMeetingCopilotSeat(group, seat, profile, area, cancelled)
      return
    }
    const label = seat.label
    const taken = new Set(guestMailbox.seatsOf(group.meetingId).map((guest) => guest.name))
    for (const sibling of group.seats.values()) {
      if (sibling !== seat && sibling.guestName) taken.add(sibling.guestName)
    }
    if (!seat.guestName) {
      const preferred = cleanGuestName(label)
      seat.guestName = preferred
      for (let count = 2; taken.has(seat.guestName); count++) {
        seat.guestName = cleanGuestName(`${seat.name} guest ${count}`)
      }
    }
    // A seat the desktop makes for the person who allowed this run: granted, as an invitation the person makes is.
    const { seat: guest, token } = guestMailbox.invite(group.meetingId, seat.guestName, null, { managed: true })
    seat.guestSeatId = guest.id
    await mkdir(guestSeatFolder(guestRoot(), guest.id), { recursive: true })
    const briefPath = join(area.helper, MEETING_REVIEWER_BRIEF_FILE)
    await writeFile(briefPath, meetingReviewerBrief({ name: guest.name, meetingId: group.meetingId, token, checkout: area.checkout, commit: group.commit, serverName: GUEST_MCP_SERVER_NAME, chat: group.chat === true }), { encoding: 'utf8', mode: 0o600 })
    const prompt = meetingReviewerPromptLine(group.meetingId, briefPath, group.chat === true)

    // The mode the person allowed for this run, not the setting as it is now.
    const allowAll = group.allowAll
    const resolution = await otherCliLaunchResolution(cli)
    if (resolution.version === null) throw new Error(resolution.error ?? `${label} is not installed`)
    const help = await otherCliHelp(resolution)
    // A meeting's reviewer talks to this computer only, so the check a pull request reviewer needs (a sandbox that
    // can reach the pull request host) is not applied.
    const { configForLaunch, allowAllArgs } = resolveOtherCliReviewerArgs(cli, seat.config, allowAll, help, profile.name, false)
    // Its own address for the meeting tools, as a tab that runs this CLI gets. Antigravity reads the one shared file.
    const meetingArgs = await otherCliMeetingArgs(cli, newMeetingTabTag(), resolution, area.checkout)
    const codexExec = cli === 'codex' && codexReviewerUsesExec(allowAll, help)
    const configArgs = [...await otherCliLaunchArgs(cli, resolution, configForLaunch, codexExec), ...allowAllArgs, ...meetingArgs]
    const claudeSettingsPath = join(area.helper, CLAUDE_REVIEWER_SETTINGS_FILE)
    const claudeTrustsProject = cli === 'claude' && allowAll && await claudeProjectTrusted([claudeTrustFolderForCheckout(area.commonDir)])
    const chatFolder = group.chat && meetingHub.folderOf(group.meetingId)
    const helperAccess = reviewerHelperDirAccess(cli, help, area.helper, claudeSettingsPath, cli === 'claude' && claudeBypassesPermissions(configArgs),
      chatFolder ? chatImageDirectory(chatFolder) : undefined)
    if (helperAccess.settings !== null) await writeFile(claudeSettingsPath, helperAccess.settings, { encoding: 'utf8', mode: 0o600 })
    const env = withNativeCliUpdatePreference(cli, desktopConfig, { ...withCopilotPathAdditions(process.env, resolution.pathAdditions) })
    delete env.COPILOT_HOME
    const cliArgs = buildOtherCliReviewerCliArgs(cli, {
      configArgs,
      addDirArgs: helperAccess.args,
      generation,
      prompt,
      help,
      // One turn serves the whole meeting: the agent stays in it, calling meeting_next, until the meeting closes.
      oneShot: otherCliReviewerOneShot(cli, allowAll, claudeTrustsProject),
      resumeSessionId: null,
    })
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    assertWorkspaceListed(profile)
    const id = `tab-${takeNextTabSequence()}`
    const session = new PtySession({
      file: resolution.command,
      args: [...resolution.prefixArgs, ...cliArgs],
      cwd: area.checkout,
      env,
      spawnPty: reviewerPty(id),
      sessionId: cli === 'claude' ? generation : null,
      discoverSessionIdFromOutput: false,
      monitorSessionPermissions: false,
      detectApprovals: false,
      processLabel: label,
      ...(cli === 'codex' ? { sessionIdDiscovery: new CodexSessionDiscovery({ root: codexSessionsRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
      ...(cli === 'antigravity' ? { sessionIdDiscovery: new AntigravitySessionDiscovery({ root: antigravityDataRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
    })
    // The tab first: when no hidden slot is free this throws, and nothing was registered for a tab that does not exist.
    setTabsState(createBackgroundTab(tabsState, {
      id,
      title: `Meeting ${group.meetingId} · ${label}`,
      cli,
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: true,
      canFork: false,
      launchWorktree: false,
      autoTitle: false,
      tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: group.hostTabId, cli, repository: profile.name, prLabel: `Meeting ${group.meetingId}`, prNumber: null, prUrl: null, meetingId: group.meetingId },
    }))
    managedTabs.set(id, { session })
    registerNewProfileTab(profile.id)
    seat.tabId = id
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(id, session)
    reportOtherCliFolder(id, session, area.checkout)
    await queueTabTransition(id, async () => {
      if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
      await session.start(async () => requireEnabledCli(seat.cli))
    })
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    // Running is not joined: the seat fails unless its agent takes it in time.
    const joinMs = meetingSeatJoinMs()
    const timer = setTimeout(() => {
      meetingSeatJoinTimers.delete(generation)
      if (!meetingReviewers.failSeat(seat, generation, `It did not join the meeting within ${formatMeetingSeatTimeout(joinMs)}. Look at its tab with Peek, then Retry or Dismiss.`)) return
      void releaseMeetingReviewerSeat(seat, 'This reviewer did not join in time.', { keepTab: true }).then(() => { settleMeetingReviewerGate(group); broadcastState() })
    }, joinMs)
    timer.unref?.()
    meetingSeatJoinTimers.set(generation, timer)
    broadcastState()
  } catch (error) {
    // The seat was released while this launch was still going (the meeting closed, or the seat was let go, during the
    // checkout): that release ran before the worktree, the meeting seat or the tab of this launch existed. What this
    // launch made since is its own to take back, or it would stay with nothing to account for it. The seat's fields
    // hold what was made after the release; the folder is no longer on the seat, so it is taken by its own name.
    if (seat.area !== area) {
      await releaseMeetingReviewerSeat(seat, 'This reviewer was stopped while starting.', { fromLaunchCatch: true }).catch(() => {})
      await withMeetingSeatArea(seat, () => discardMeetingReviewerArea(area, launchId)).catch(() => {})
    }
    throw error
  } finally {
    reviewLaunches.delete(launchId)
  }
}


/**
 * A hidden Copilot reviewer: an interactive session (a one-shot one could take no second message) in the seat's checkout.
 * It is given one first prompt, which makes it a stored session the desktop can type into, and is joined to the meeting
 * by the desktop once the delivery pump would accept it. Starting returns as soon as the session runs, so the other
 * seats are not kept waiting; joining goes on, and fails the seat with its reason when it does not get there in time.
 */
async function launchMeetingCopilotSeat(group: MeetingReviewerGroup, seat: Extract<MeetingReviewerSeat, { cli: 'copilot' }>, profile: WorkspaceProfile, area: ReviewerArea, cancelled: () => boolean): Promise<void> {
  const generation = seat.generation
  const preset: PermissionPreset = group.allowAll ? 'full-access' : seat.permissionPreset
  const launchProfile: WorkspaceProfile = { ...profile, permissionPreset: preset, launch: seat.launch }
  const id = `tab-${takeNextTabSequence()}`
  const title = `Meeting ${group.meetingId} · ${seat.label}`
  setPendingSessionCreations(pendingSessionCreations + 1)
  let plan: SessionSpawnPlan
  try {
    plan = await buildSessionSpawnPlan(launchProfile, 'new', null, [], null, title, area.checkout)
    plan.nameSession = true
    plan.sessionId = generation
    plan.env = await prepareMeetingSessionEnvironment(area.helper, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: false, remote: false, preset, tempReviewer: true })
  } catch (error) {
    meetingControl.forget(id)
    throw error
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
  }
  if (cancelled()) { meetingControl.forget(id); throw new Error('The meeting reviewer was stopped while starting') }
  assertWorkspaceListed(profile)
  const finalized = finalizeSessionArgs(plan, 'new', null)
  const addDirs = copilotCapabilities.supportedOptions.includes('--add-dir') ? ['--add-dir', area.checkout, '--add-dir', area.helper] : []
  const deterministicSessionId = finalized.deterministicSessionId
  const session = new PtySession({
    file: plan.file,
    args: [...finalized.args, ...addDirs],
    cwd: plan.cwd,
    env: plan.env,
    // Leave room for Copilot to display the complete temporary path before a Peek resize.
    cols: Math.min(512, Math.max(160, area.checkout.length + 16)),
    rows: 42,
    watchMeetingTrust: true,
    spawnPty: reviewerPty(id),
    worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
    sessionId: deterministicSessionId,
    discoverSessionIdFromOutput: deterministicSessionId === null,
    monitorSessionPermissions: true,
  })
  // The tab first: when no hidden slot is free this throws, and nothing was registered for a tab that does not exist.
  try {
    setTabsState(createBackgroundTab(tabsState, {
    id,
    title,
    workspaceProfileId: profile.id,
    sessionPermissionPreset: preset,
    sessionPermissionMode: null,
    permissionWarning: permissionCompatibilityWarning(preset, copilotCapabilities),
    remote: false,
    cliVersion: plan.cliVersion,
    lastSessionId: deterministicSessionId,
    privateOverrides: true,
    canFork: false,
    launchWorktree: false,
    autoTitle: false,
    tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: group.hostTabId, cli: 'copilot', repository: profile.name, prLabel: `Meeting ${group.meetingId}`, prNumber: null, prUrl: null, meetingId: group.meetingId },
    }))
  } catch (error) {
    meetingControl.forget(id)
    throw error
  }
  managedTabs.set(id, { session })
  trackSessionName(id, { ...process.env, ...plan.env }, false)
  registerNewProfileTab(profile.id)
  if (deterministicSessionId) usageService?.associate(deterministicSessionId, false)
  seat.tabId = id
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session)
  await queueTabTransition(id, async () => {
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    await session.start(async () => requireEnabledCli(seat.cli))
  })
  if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
  void joinMeetingCopilotSeat(group, seat, id, session, area, deterministicSessionId, cancelled).catch(async (error) => {
    if (meetingReviewers.failSeat(seat, generation, error instanceof Error ? error.message : String(error))) {
      await releaseMeetingReviewerSeat(seat, 'This reviewer could not join the meeting.', { keepTab: !(error instanceof MeetingTrustDeclined) })
    }
    settleMeetingReviewerGate(group)
    broadcastState()
  }).finally(() => session.stopWatchingMeetingTrust())
}

export function scheduleMeetingPump(delayMs = 1_000): void {
  if (meetingPumpTimer) {
    if (delayMs > 0) return
    clearTimeout(meetingPumpTimer)
  }
  meetingPumpTimer = setTimeout(() => {
    meetingPumpTimer = null
    void pumpMeetingOutbox().catch(error => { void writeAppLog(`Meeting delivery verification failed: ${String(error)}`).catch(() => {}) })
  }, delayMs)
  meetingPumpTimer.unref()
}

export async function askFollowUpConfirmation(tabId: string, meetingId: string, checkout: string | null, request: MeetingRequest, signal: AbortSignal, stillCurrent: () => boolean): Promise<boolean> {
  if (signal.aborted) return false
  const answer = tempReviewerConsentChain.then(async () => {
    const owner = sessionWindows.get(tabId) ?? mainWindow
    if (!owner || owner.isDestroyed() || signal.aborted || !stillCurrent()) return false
    if (owner.isMinimized()) owner.restore()
    if (!owner.isVisible()) owner.show()
    owner.focus()
    if (!owner.isFocused()) owner.flashFrame(true)
    const display = (value: string): string => cleanTopic(value.replace(/\p{Bidi_Control}/gu, ''))
    // Keep valid paths intact. Quote and escape a path if it contains characters that can alter the dialog layout.
    const pathControls = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u
    const displayedCheckout = checkout && pathControls.test(checkout)
      ? JSON.stringify(checkout).replaceAll(new RegExp(pathControls, 'gu'), (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : checkout
    const { response } = await dialog.showMessageBox(owner, {
      type: 'question',
      title: 'Follow-up review meeting',
      message: `Start a follow-up to meeting ${meetingId}?`,
      detail: [
        `Session: ${display(meetingParty(tabId).title) || 'Untitled session'}`,
        `Workspace: ${displayedCheckout ?? 'No workspace folder'}`,
        `Topic proposed by the agent: ${display(request.topic) || 'Untitled meeting'}`,
        request.reviewerOverrides
          ? 'Hidden reviewers for this meeting only (omitted choices follow the workspace):\n' + request.reviewerOverrides
            .map(({ cli, model, reasoningEffort }) => [cli, model && display(model), reasoningEffort && reasoningEffort + ' effort'].filter(Boolean).join(' · ')).join('\n')
          : request.reviewers ? 'This request starts the configured hidden reviewers.' : 'No hidden reviewers requested.',
        request.changes?.trim()
          ? 'The attached patch will be shared with meeting reviewers, including agents who join with the meeting ID.'
          : 'No patch attached.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Start follow-up'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    })
    return response === 1
  })
  setTempReviewerConsentChain(answer.then(() => {}, () => {}))
  let cancel!: () => void
  const canceled = new Promise<boolean>((resolveCanceled) => { cancel = () => resolveCanceled(false) })
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([answer, canceled]) }
  finally { signal.removeEventListener('abort', cancel) }
}
