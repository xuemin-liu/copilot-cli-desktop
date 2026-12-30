/**
 * IPC registrations for reviews and automation: PR test evidence, temporary reviewers, PR and tiered reviews,
 * follow-up approvals, and automation rules.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { validateReviewerChoices } from './session-cli.js'
import { projectOrigin } from './pr-review-launch.js'
import { parseGithubPullUrl } from './workflow-github.js'
import { localFolder } from './wsl-location.js'
import {
  invalidTieredModel,
  TIERED_REVIEW_CLIS,
  tieredReviewPlan,
  type TieredReviewSettings,
  validateTierCapacity,
  validateTieredReview,
} from './tiered-review-settings.js'
import {
  validDelivery,
  validPullReview,
} from './automation-delivery.js'
import {
  AUTOMATION_TEMPLATES,
  type AutomationTemplate,
} from './workflow-automation-source.js'
import { ipcMain } from 'electron'
import {
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import type { TempReviewerSeat } from './pr-temp-reviewers.js'
import { ReviewMoved } from './pr-review-revision.js'
import { refreshReviewPause } from './main-review-pause.js'
import { isValidSessionId } from './session-id.js'
import type { DesktopState } from './types.js'
import {
  cancelTempSeatLaunch,
  cleanupTempReviewerSeat,
  launchTempReviewerSeat,
  requireCurrentReview,
  settleTempSeatLaunch,
  stopAndCloseTempReviewerTabOnly,
  teardownTempReviewerSeats,
  withTempSeatArea,
} from './main-pr-reviewers.js'
import {
  meetingReviewerAction,
  pullSeatReserved,
  reviewerCapacityError,
} from './main-meeting-reviewers.js'
import { assertReviewerStopped } from './main-reviewer-capacity.js'
import { persistReviewerSettings } from './main-other-cli.js'
import {
  type DesktopSettingsSnapshot,
  settingsSnapshot,
} from './main-settings-windows.js'
import {
  assertTrustedIpcSender,
  assertTrustedSettingsSender,
} from './main-paths.js'
import {
  checkIssueDelivery,
  checkPullReview,
  checkRuleCli,
} from './main-automation.js'
import {
  startPrReview,
  startTieredPrReview,
} from './main-review-launch.js'
import {
  sessionWindowId,
  snapshot,
  syncWorkspaceState,
} from './main-session-windows.js'
import { assertWorkspaceListed } from './main-session-start.js'
import { canControlSessionChat } from './main-side-chats.js'
import { assertRunWindow } from './main-meeting-windows.js'
import {
  broadcastState,
  deliveryTiming,
  getModelCatalog,
  meetingGitRunner,
  meetingReviewers,
  readReviewEvidence,
  tempReviewers,
  tieredReviews,
  wsl,
} from './main.js'
import {
  desktopConfig,
  followups,
  linuxReviews,
  prPosts,
} from './main-variables.js'
import { openAutomations } from './main-automation-launch.js'
import { cleanupTempReviewerAreaOnly } from './main-reviewer-seats.js'

let automaticPauseRequest=0

export function registerReviewIpc(): void {
  ipcMain.handle('desktop:pr-test-evidence', async (event, id: unknown, head: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || typeof head !== 'string' || meetingReviewers.group(id)) return null
    return readReviewEvidence(id, head)
  })

  ipcMain.handle('desktop:temp-reviewer-action', async (event, groupId: unknown, action: unknown, payload?: unknown, expectedRound?: unknown): Promise<DesktopState> => {
    assertTrustedIpcSender(event)
    if (typeof groupId !== 'string' || !isValidSessionId(groupId)) throw new Error('Unknown temporary review group')
    const meetingGroup = meetingReviewers.group(groupId)
    if (meetingGroup?.chat && (!meetingGroup.hostTabId || !canControlSessionChat(event, meetingGroup.hostTabId))) {
      throw new Error('Chat controls belong to the host session window.')
    }
    const windowId = sessionWindowId(event.sender)
    if (meetingGroup) {
      assertRunWindow(event, meetingGroup)
      return meetingReviewerAction(meetingGroup, action, payload, windowId)
    }
    const group = tempReviewers.group(groupId)
    if (!group) throw new Error('This temporary review group is no longer listed')
    assertRunWindow(event, group)
    if (action === 'dismiss-ended') {
      tempReviewers.forgetEnded(groupId)
      broadcastState()
      return snapshot(windowId)
    }
    if (action === 'stop') {
      const seats = tempReviewers.endGroup(groupId, 'stopped', 'Stopped by user.')
      broadcastState() // A slow stop keeps its reservation visible until confirmed exit.
      await teardownTempReviewerSeats(seats)
      broadcastState()
      return snapshot(windowId)
    }
    // A click from a superseded strip must not restart or remove a seat in its successor.
    if (action === 'check-revision' || action === 'dismiss' || action === 'retry') {
      if (expectedRound !== undefined && expectedRound !== group.round) return snapshot(windowId)
      if (group.obsolete || action === 'check-revision') {
        void refreshReviewPause(group, action === 'check-revision')
        return snapshot(windowId)
      }
    }
    if (action === 'dismiss') {
      if (typeof payload !== 'string') throw new Error('Invalid reviewer seat')
      const { removed } = tempReviewers.dismissSeat(groupId, payload)
      broadcastState()
      await cleanupTempReviewerSeat(removed)
      broadcastState()
      return snapshot(windowId)
    }
    if (action === 'retry') {
      if (typeof payload !== 'string') throw new Error('Invalid reviewer seat')
      if (!group.consentGranted) throw new Error('Wait until the reviewers have started.')
      const previous = group.requiredSeats.get(payload)
      const retryRound = group.round
      if (!previous) throw new Error('That reviewer seat is not in this group')
      if (group.stage === 'ended') {
        broadcastState()
        return snapshot(windowId)
      }
      // A round still starting its seats (its confirmation perhaps still open) launches them itself: a Retry now would
      // start a reviewer on a revision nobody has confirmed yet.
      if (group.stage === 'starting' || !group.consentGranted) throw new Error('This run is still starting its reviewers. Retry once it has.')
      if (group.refs || group.deliveryTarget) {
        const { generation, lifecycle } = previous
        try {
          await requireCurrentReview(group)
        } catch (error) {
          if (error instanceof ReviewMoved || group.obsolete || group.round !== retryRound) return snapshot(windowId)
          throw error
        }
        if (group.obsolete || group.round !== retryRound) return snapshot(windowId)
        if (group.stage !== 'active' || !group.consentGranted
          || group.requiredSeats.get(payload) !== previous || previous.generation !== generation || previous.lifecycle !== lifecycle) {
          throw new Error('Reviewer status changed while checking the PR. Read the latest status before retrying.')
        }
      }
      const profile = desktopConfig.profiles.find((p) => p.id === group.profileId)
      if (!profile) throw new Error('Workspace profile is no longer available')
      // A retained Peek tab may have released its slot to a different meeting or PR.
      if (previous.lifecycle === 'starting') {
        throw new Error('That reviewer seat is already starting.')
      }
      const capacity = reviewerCapacityError(pullSeatReserved(group, previous) ? 0 : 1)
      if (capacity) {
        if (group.prNumber) deliveryTiming?.mark(group.hostTabId, 'pr-wait', { pr: group.prNumber, round: group.round, reason: 'retry' })
        throw new Error(capacity)
      }
      // Reserve the slot synchronously before awaiting tab/area cleanup so a concurrent start cannot claim it mid-retry.
      requireEnabledCli(previous.cli)
      previous.lifecycle = 'starting'
      if (group.prNumber) deliveryTiming?.mark(group.hostTabId, 'pr-retry', { pr: group.prNumber, round: group.round, reason: 'retry' })
      previous.needsAttention = false
      previous.error = null
      broadcastState()
      // In the seat's queue, like a round's handover: an earlier launch is cancelled and settled, and a refresh in
      // progress finishes, before the area goes and the generation moves on.
      // A round that began while this Retry waited owns the seat now: it relaunches it at its own revision.
      const overtaken = (): boolean => group.stage === 'ended' || group.stage === 'starting' || !group.consentGranted || group.round !== retryRound || group.requiredSeats.get(payload) !== previous
      let reset: TempReviewerSeat | null
      try {
        if (overtaken()) {
          broadcastState()
          return snapshot(windowId)
        }
        const pendingLaunch = cancelTempSeatLaunch(previous)
        await stopAndCloseTempReviewerTabOnly(previous)
        if (pendingLaunch) await pendingLaunch
        if (overtaken()) {
          broadcastState()
          return snapshot(windowId)
        }
        await stopAndCloseTempReviewerTabOnly(previous)
        reset = await withTempSeatArea(previous, async () => {
          if (overtaken()) return null
          await settleTempSeatLaunch(previous)
          if (overtaken()) return null
          assertReviewerStopped(previous)
          await cleanupTempReviewerAreaOnly(previous)
          if (overtaken()) return null
          return tempReviewers.resetSeatGeneration(groupId, payload, { clearForceSkip: true })
        })
      } catch (error) {
        if (!overtaken() && group.requiredSeats.get(payload) === previous) {
          tempReviewers.revokeSeat(previous, 'failed', error instanceof Error ? error.message : 'Retry failed during cleanup')
          broadcastState()
        }
        throw error
      }
      if (!reset) {
        broadcastState()
        return snapshot(windowId)
      }
      broadcastState()
      const launchedGeneration = reset.generation
      try {
        await launchTempReviewerSeat(group, reset, profile)
      } catch (error) {
        // A round that began during the launch cancelled it and owns the seat now: nothing failed that is this Retry's.
        if (overtaken() || group.requiredSeats.get(payload) !== reset || reset.generation !== launchedGeneration) {
          broadcastState()
          return snapshot(windowId)
        }
        tempReviewers.revokeSeat(reset, 'failed', error instanceof Error ? error.message : String(error))
        broadcastState()
        throw error
      }
      return snapshot(windowId)
    }
    throw new Error('Invalid temporary reviewer action')
  })
  ipcMain.handle('desktop:pr-review-start',async(event,url:unknown,consent:unknown,profileId?:unknown,expectedTier?:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if (typeof url !== 'string' || url.length > 300 || consent !== true) throw new Error('Confirm the review before starting')
    const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId && !candidate.general)
    if (profileId !== undefined && !profile) throw new Error('Choose an open repository workspace')
    const settings = profile?.tieredReview ?? desktopConfig.tieredReview
    if ((expectedTier ?? 'existing') !== settings.tier) throw new Error('The review settings changed. Check the displayed tier and confirm again.')
    if (settings.tier !== 'existing') {
      if (!profile) throw new Error('Choose a workspace for the tiered review')
      await startTieredPrReview(url, profile, settings)
      return
    }
    if (!profile?.wsl) requireEnabledCli()
    if (profile && !profile.wsl) {
      const runner = await meetingGitRunner()
      if (!runner) throw new Error('Git is unavailable')
      await projectOrigin(runner, localFolder(profile), parseGithubPullUrl(url).repository)
    }
    await startPrReview(url, profile?.id)
  })
  ipcMain.handle('desktop:tiered-review-cancel', (event, id: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || id.length !== 36) throw new Error('Invalid review')
    tieredReviews.cancel(id)
  })
  ipcMain.handle('desktop-settings:save-tiered-review', async (event, profileId: unknown, value: unknown): Promise<DesktopSettingsSnapshot> => {
    assertTrustedSettingsSender(event)
    const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId && !candidate.general)
    if (profileId !== null && !profile) throw new Error('Choose an open repository workspace')
    const settings = value === null && profile ? undefined : validateTieredReview(value)
    if (settings && settings.tier !== 'existing') {
      const plan = tieredReviewPlan(settings)
      const seats = [...plan.reviewers, ...(plan.checker ? [plan.checker] : [])]
      await Promise.all(seats.map(async (entry, index) => {
        const label = index === plan.reviewers.length ? 'Checker' : `Reviewer ${index + 1}`
        const cli = TIERED_REVIEW_CLIS.find(cli => cli === entry.cli)
        if (!cli) throw new Error(`${label} needs a supported CLI for tiered review`)
        const problem = invalidTieredModel(entry, profile?.wsl ? await wsl.forProfile(profile.id).call({op:'tier-catalog',cli}) : await getModelCatalog(cli))
        if (problem) throw new Error(`${label}. ${problem}`)
      }))
    }
    let previous: TieredReviewSettings | undefined
    let applied = false
    await persistReviewerSettings(null, () => {
      if (settings) {
        const saved = profile?.tieredReview ?? desktopConfig.tieredReview
        validateReviewerChoices(desktopConfig.disabledClis, settings.reviewers, saved.reviewers)
        validateReviewerChoices(desktopConfig.disabledClis, settings.checker ? [settings.checker] : [], saved.checker ? [saved.checker] : [])
      }
      if (settings) validateTierCapacity(settings, desktopConfig, profile ? `Tiered review for "${profile.name}"` : 'Desktop tiered review')
      if (profile) {
        assertWorkspaceListed(profile)
        previous = profile.tieredReview
        applied = true
        if (settings) profile.tieredReview = settings
        else delete profile.tieredReview
        syncWorkspaceState()
      } else {
        previous = desktopConfig.tieredReview
        applied = true
        desktopConfig.tieredReview = settings!
      }
    }, () => {
      if (!applied) return
      if (profile) {
        if (previous) profile.tieredReview = previous
        else delete profile.tieredReview
        syncWorkspaceState()
      } else if (previous) desktopConfig.tieredReview = previous
    })
    broadcastState()
    return settingsSnapshot()
  })
}

export function registerAutomationIpc(): void {
  ipcMain.handle('desktop:followup-confirm-approval',async(event,id:unknown,shown:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    const value=shown&&typeof shown==='object'&&!Array.isArray(shown)?shown as Record<string,unknown>:null
    if(!value||(value.kind!=='review'&&value.kind!=='text')||typeof value.head!=='string'||typeof value.base!=='string'||typeof value.ref!=='string'||typeof value.at!=='number')throw new Error('Show the approval again before confirming it')
    await followups.confirmApproval(id,{kind:value.kind,head:value.head,base:value.base,ref:value.ref,at:value.at});broadcastState()
  })
  ipcMain.handle('desktop:followup-extend',(event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if (typeof id==='string' && id.startsWith('linux-review:')) {
      if (!linuxReviews) throw new Error('Unknown Linux review')
      linuxReviews.extendLimit(id)
      return
    }
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    followups.extendLimit(id);broadcastState()
  })
  ipcMain.handle('desktop:pr-post-dismiss',(event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!prPosts)throw new Error('Unknown reply')
    prPosts.dismiss(id);broadcastState()
  })
  ipcMain.handle('desktop:followup-pause', (event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    followups.pause(id);broadcastState()
  })
  ipcMain.handle('desktop:automation-models', (event, cli:unknown) => {
    assertTrustedIpcSender(event)
    if (!SESSION_CLIS.includes(cli as SessionCli)) throw new Error('Unknown CLI')
    return getModelCatalog(cli as SessionCli)
  })
  ipcMain.handle('desktop:automation-configure',async(event,projectId:unknown,repository:unknown,template:unknown,names:unknown,id:unknown,delivery:unknown,pullReview:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||typeof repository!=='string'||!AUTOMATION_TEMPLATES.includes(template as AutomationTemplate)||!Array.isArray(names)||!names.every(n=>typeof n==='string')||(id!==undefined&&typeof id!=='string'))throw new Error('Invalid automation settings')
    if (delivery !== undefined) {
      if (!validDelivery(delivery) || template !== 'assigned-issue') throw new Error('Invalid issue delivery settings')
      await checkRuleCli(delivery, run => checkIssueDelivery(projectId, run))
    }
    if (pullReview !== undefined) {
      if (!validPullReview(pullReview) || template !== 'opened-pr') throw new Error('Invalid pull request review settings')
      await checkRuleCli(pullReview, run => checkPullReview(projectId, run))
    }
    await openAutomations().configure(projectId,repository,template as AutomationTemplate,names,id as string|undefined,delivery,pullReview);broadcastState()
  })
  ipcMain.handle('desktop:automation-limits',(event,id:unknown,revision:unknown,version:unknown,daily:unknown,concurrency:unknown,confirmed:unknown)=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||typeof revision!=='string'||typeof version!=='string')
      throw new Error('Invalid automation limits')
    openAutomations().setLimits(id,revision,version,daily,concurrency,confirmed)
  })
  ipcMain.handle('desktop:inspect-issue-launch',(event,id:unknown)=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id))throw new Error('Invalid issue launch')
    return openAutomations().inspectIssue(id)
  })
  ipcMain.handle('desktop:retry-issue-launch',async(event,id:unknown,confirmation:unknown)=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||typeof confirmation!=='string'||!/^[a-f0-9]{64}$/.test(confirmation))
      throw new Error('Inspect the issue launch before retrying')
    await openAutomations().retryIssue(id,confirmation)
    broadcastState()
  })
  ipcMain.handle('desktop:automation-action',async(event,id:unknown,action:unknown,revision:unknown,version:unknown,confirmed:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!['off','preview','automatic','start','delete'].includes(String(action)))throw new Error('Invalid automation action')
    const controller=openAutomations()
    if(action==='start')await controller.startPreview(id)
    else if(action==='delete')await controller.remove(id)
    else {
      if (typeof revision !== 'string') throw new Error('Review the current rule before changing its mode')
      if(version!==undefined&&typeof version!=='string')throw new Error('Invalid limit version')
      await controller.setMode(id,action as 'off'|'preview'|'automatic',revision,version,confirmed===true)
    }
    broadcastState()
  })
  ipcMain.handle('desktop:automation-pause',async(event,paused:unknown,projectId:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof paused!=='boolean'||(projectId!==undefined&&(typeof projectId!=='string'||!desktopConfig.profiles.some(p=>p.id===projectId))))throw new Error('Invalid pause control')
    const request=++automaticPauseRequest,controller=openAutomations(paused),project=projectId as string|undefined
    if(paused)followups?.hold(project)
    else await followups?.rebaseline(project)
    if(request!==automaticPauseRequest)throw new Error('Pause changed while resuming; try again')
    await controller.setPaused(paused,project);broadcastState()
  })
}
