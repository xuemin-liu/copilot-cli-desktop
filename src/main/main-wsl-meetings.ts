/**
 * Meetings and PR reviews hosted from WSL sessions: the questions put to the person, the tools a Linux session gets,
 * the host object each WSL meeting or pull request runs through, and invitations sent to WSL sessions.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { reviewerBlock } from './main-cli-policy.js'
import { desktopSendVersionRefusal } from './workflow-capabilities.js'
import {
  createHash,
  randomUUID,
} from 'node:crypto'
import type { WslPromptRelay } from './wsl-desktop-send.js'
import {
  wslLaunchIds,
  type WslRuleLaunch,
} from './wsl-session.js'
import {
  type WslHost,
  WslMeeting,
} from './wsl-meeting.js'
import { WslInvitation } from './wsl-meeting-invitation.js'
import { wslCliInvitationPrompt } from './wsl-protocol.js'
import { notesRequestChecks } from './session-task.js'
import {
  askLocalSharing,
  LinuxReview,
  selectionKey,
} from './wsl-local-review.js'
import {
  type LinuxMeeting,
  meetingHeadChange,
} from './wsl-local-review.js'
import type {
  CodePin,
  LinuxPull,
  PullCheck,
} from './wsl-protocol.js'
import {
  localReviewGuards,
  WslReviewIntent,
} from './wsl-review-intent.js'
import {
  watchQuestion,
  WSL_QUESTION_CLOSED,
} from './wsl-question.js'
import { fullCommit } from './wsl-review-repo.js'
import type {
  WslPrAction,
  WslSession,
} from './wsl-protocol.js'
import { validLinuxPull } from './wsl-verdict.js'
import {
  WslDelivery,
  WSL_REVIEWER_NOTICE,
  wslPrStatus,
  wslPull,
} from './wsl-pr-review.js'
import type { WslClient } from './wsl-client.js'
import {
  workspaceLabel,
  wslKey,
} from './wsl-location.js'
import { join } from 'node:path'
import {
  app,
  dialog,
  type IpcMainInvokeEvent,
} from 'electron'
import type { PtySession } from './pty-session.js'
import {
  emptyReviewerOverrideError,
  type ResolvedReviewer,
  resolveReviewerEntries,
  type ReviewerOverrides,
  reviewStartList,
} from './reviewer-settings.js'
import { sessionCliLabel } from './session-cli.js'
import type { TempReviewerGroup } from './pr-temp-reviewers.js'
import { MeetingReviewerError } from './meeting-reviewers.js'
import {
  type MeetingDelivery,
  type MeetingView,
} from './meeting.js'
import {
  DELIVERY_GRANT_MS,
  type DeliveryGrant,
  type DeliveryTarget,
  readDeliveryTarget,
} from './deliver-pr.js'
import { promptFirstLine } from './meeting-turns.js'
import { cleanRole } from './meeting-messages.js'
import type { GuestSeat } from './meeting-guests.js'
import type { DesktopSessionTab } from './types.js'
import { meetingPlaceError } from './reviewer-capacity.js'
import type { WorkspaceProfile } from './types.js'
import {
  canCopyWslSkills,
  wslBrowserAllowed,
  wslSessionToolsAllowed,
  wslSettingsAllowed,
} from './session-tools-policy.js'
import { bindSettingsGrantToSession } from './main-settings-tools.js'
import { DesktopControl } from './desktop-control.js'
import {
  broadcastState,
  deliveryTiming,
  getModelCatalog,
  guestDeps,
  guestMailbox,
  meetingHub,
  meetingTabTag,
  projectTools,
  tempReviewers,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  guestsReady,
  mainWindow,
  tabsState,
  workflowError,
  workflowStore,
} from './main-variables.js'
import { taskStoreUnavailable } from './main-automation-launch.js'
import { operationNotice } from './main-workflow-stores.js'
import { scheduleActivityBroadcast } from './main-session-events.js'
import { queueReviewerDecision } from './main-reviewer-seats.js'
import { desktopControl } from './main-desktop-control-start.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  pendingAutomaticLaunches,
  reviewRuns,
  workflowsPaused,
} from './main-automation.js'
import {
  linuxTabProfile,
  promptHash,
} from './main-followups.js'
import { linuxChatRequest } from './main-review-launch.js'
import {
  keepUnsentInput,
  ownsSessionTerminal,
} from './main-session-windows.js'
import { wslSessionClient } from './main-session-start.js'
import { canControlSessionChat } from './main-side-chats.js'
import {
  otherCliInput,
  wslLocalConversations,
  wslReviewIntents,
} from './main-session-names.js'
import {
  desktopRecipient,
  desktopSendBound,
  desktopSendQuiet,
  keepGoingLoops,
  pasteWslPrompt,
  promptRelay,
} from './main-desktop-sends.js'
import { scheduledTabs } from './main-schedules.js'
import { meetingTabTags } from './main-other-cli.js'
import {
  gitNotesReadiness,
  gitNotesRequests,
  hasActiveReservedTurn,
  promptRedrawn,
  submitGitNotesRequest,
} from './main-git-notes.js'
import { deliveryGrants } from './main-meeting-delivery.js'
import {
  localReviewMeeting,
  meetingViews,
  type NativeDelivery,
} from './main-meeting-commands.js'
import {
  advanceGroupTempReviewers,
  finishGroupTempReviewers,
  startTempReviewersFlow,
  teardownTempReviewerSeats,
  tempGroupStatusPayload,
  waitGroupTempReviewers,
} from './main-pr-reviewers.js'
import {
  meetingPlaceProblem,
  reviewerCapacityError,
  startMeetingReviewers,
} from './main-meeting-reviewers.js'

// Outside agents as reviewers (docs/meeting-guests-plan.md): seats, tokens and messages live in the mailbox; the hub sees
// each guest as a party with a `guest:` id. Their helper, the endpoint file and their reply folders are in `guestRoot()`.
export function guestRoot(): string { return join(app.getPath('userData'), 'meeting-guest') }

async function wslQuestion(profile: WorkspaceProfile, message: string, detail: string, current: () => boolean, buttons: string[], alive = current): Promise<number> {
  return queueReviewerDecision(() => showWslQuestion(profile, message, detail, current, buttons, alive))
}

/**
 * The button pressed, or `WSL_QUESTION_CLOSED` when the request ended first. `current` decides whether an answer counts, and
 * `alive` whether the question stays up: they differ where a caller that is between two retries may still collect the answer.
 */
async function showWslQuestion(profile: WorkspaceProfile, message: string, detail: string, current: () => boolean, buttons: string[], alive = current): Promise<number> {
  const owner = mainWindow
  if (!owner || owner.isDestroyed()) return 0
  if (!current()) return WSL_QUESTION_CLOSED
  if (!owner.isVisible()) owner.show()
  owner.focus()
  const watch = watchQuestion(alive)
  try {
    const { response } = await dialog.showMessageBox(owner, {
      type: 'question', title: 'WSL meeting', message, detail: workspaceLabel(profile) + '\n\n' + detail,
      buttons, defaultId: 0, cancelId: 0, noLink: true, signal: watch.signal,
    })
    return !watch.signal.aborted && current() ? response : WSL_QUESTION_CLOSED
  } finally { watch.stop() }
}

export async function confirmWslAction(profile: WorkspaceProfile, message: string, detail: string, current: () => boolean, alive = current): Promise<boolean> {
  return await wslQuestion(profile, message, detail, current, ['Don’t allow', 'Allow'], alive) === 1
}

export interface WslReviewPin {
  project: string
  commit: string | null
  meeting?: LinuxMeeting
  postsReason?: string
  local?: LinuxReview
  review?: { share: boolean; current(): boolean }
}

export interface MeetingRoster { reviewers: ResolvedReviewer[]; allowAll: boolean }

/** Reading the configured group does not need a CLI or its model catalog. */
export function meetingEntries(profile: WorkspaceProfile, overrides?: ReviewerOverrides) {
  const error = !overrides && emptyReviewerOverrideError(profile)
  if (error) return error
  const { entries } = reviewStartList(profile, desktopConfig.reviewerEntries, overrides)
  const blocked = reviewerBlock(entries)
  if (blocked) return blocked
  return entries.length ? entries : 'Choose at least one reviewer in Settings.'
}

export async function meetingRoster(profile: WorkspaceProfile, linux = false, overrides?: ReviewerOverrides): Promise<MeetingRoster> {
  const entries = meetingEntries(profile, overrides)
  if (typeof entries === 'string') throw new MeetingReviewerError(entries)
  const allowAll = desktopConfig.reviewerAllowAll
  const reviewers = await resolveReviewerEntries(entries, profile, linux ? async () => [] : getModelCatalog)
  return { reviewers, allowAll }
}

export function meetingCapacityError(count: number, used: number, hostTabId?: string): string | null {
  return reviewerCapacityError(count, count, () => deliveryTiming?.mark(hostTabId, 'plan-wait'))
    ?? meetingPlaceError(used, desktopConfig.meetingParticipantLimit, count)
}

export function reviewSettings(profile: WorkspaceProfile, overrides?: ReviewerOverrides): string {
  const input = [reviewStartList(profile, desktopConfig.reviewerEntries, overrides), profile.launch, profile.otherCli,
    profile.permissionPreset, desktopConfig.reviewerAllowAll, desktopConfig.provider]
  return createHash('sha256').update(JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex')
}

export interface WslReviewerApproval {
  request: string
  roster: MeetingRoster
  current: () => boolean
}

/** The session tools connection of one launch: this process, CLI, folder and conversation. `root`: as for `wslMeetingFor`. */
export function wslToolsFor(profile: WorkspaceProfile, cli: WslSession['cli'], root?: string, rule?: WslRuleLaunch) {
  const target = profile.wsl!
  return (session: PtySession, launch?: { probeFailed?: boolean }) => {
    const matches = (tab: DesktopSessionTab | undefined): tab is DesktopSessionTab => !!tab && tab.workspaceProfileId === profile.id
      && tab.wslDistro === target.name && (tab.cli ?? 'copilot') === cli && !tab.remote && tab.wslWorktree?.path === root
      && managedTabs.get(tab.id)?.session === session
    const tab = tabsState.tabs.find(matches)
    if (!tab || !wslBrowserAllowed(tab)) return
    let conversation = session.lastSessionId
    let changed = false
    // A new Codex or Antigravity conversation gets its ID only after the start. Take that first one. Any other ID
    // ends the access of this process, even if it later returns to the first conversation.
    if (cli !== 'copilot') session.on('session-id', (id: string) => {
      if (conversation === null) conversation = id
      else if (id !== conversation) changed = true
    })
    // This process and place, whatever conversation it is in after /new, /clear or /resume.
    const sameProcess = () => {
      const current = desktopConfig.profiles.find(p => p.id === profile.id)?.wsl
      const live = tabsState.tabs.find(t => t.id === tab.id)
      return !shuttingDown() && !!current && current.name === target.name && wslKey(current) === wslKey(target) && matches(live)
        && (session.status === 'running' || session.status === 'approval-needed')
    }
    // Every tool but git-notes depends on this. Notes use `sameProcess`, see `openWslBridge`.
    const currentLaunch = () => {
      const live = tabsState.tabs.find(t => t.id === tab.id)
      if (!live || !sameProcess()) return false
      const id = session.lastSessionId
      if (cli === 'copilot') return !!conversation && id === conversation && live.lastSessionId === conversation
      // The tab hears of the first ID just after the session, or not at all when it cannot take it.
      return !changed && (conversation === null || id === conversation) && (live.lastSessionId === null || live.lastSessionId === id)
    }
    // Automatic PR reviewers are ordinary background tabs without the temporary reviewer flag.
    const canRequest = !rule || rule.action === 'delivery' || rule.action === 'schedule'
    const desktop = canRequest && desktopControl instanceof DesktopControl && desktopConfig.desktopControl
      && conversation && wslSessionToolsAllowed(tab)
      ? desktopControl.openWsl(tab.id, () => currentLaunch() && wslSessionToolsAllowed(tabsState.tabs.find(t => t.id === tab.id)))
      : undefined
    // Automatic WSL PR reviewers, schedules, deliveries, and probeFailed Copilot launches never receive a settings grant (default-deny).
    const settingsEligible = !rule && !(cli === 'copilot' && launch?.probeFailed === true) && wslSettingsAllowed({ ...tab, launchMode: profile.launch.mode })
    let settingsLaunchInstance: string | undefined
    if (settingsEligible) {
      settingsLaunchInstance = randomUUID()
      bindSettingsGrantToSession(tab.id, settingsLaunchInstance, profile.id, cli, true, session.lastSessionId, session)
    }
    return projectTools().openWslBridge(tab.id, profile.id, target.name, currentLaunch, sameProcess, desktop, settingsLaunchInstance)
  }
}

/** Unlike the prompt monitor, the meeting connection is available for all four Linux CLIs. */
export const wslMeetings = new WeakMap<PtySession, WslMeeting>()

/** `root`: the worktree the session runs in, when it is not the workspace's folder. */
export function wslMeetingFor(profile: WorkspaceProfile, cli: WslSession['cli'], root?: string): (session: PtySession) => WslMeeting {
  const target = profile.wsl!
  return session => {
    const tabForLaunch = () => tabsState.tabs.find(t => t.workspaceProfileId === profile.id && managedTabs.get(t.id)?.session === session)
    const intent = cli === 'copilot' ? new WslReviewIntent() : undefined
    if (intent) wslReviewIntents.set(session, intent)
    const host = wslHostFor(profile, tabForLaunch, intent, root)
    const endpoint = new WslMeeting(guestMailbox, guestDeps, () => {
      const tab = tabForLaunch()
      const current = desktopConfig.profiles.find(p => p.id === profile.id)?.wsl
      if (shuttingDown() || !current || wslKey(current) !== wslKey(target) || current.name !== target.name
        || !tab || tab.wslDistro !== target.name || (tab.cli ?? 'copilot') !== cli || tab.remote || tab.sideChat || tab.wslWorktree?.path !== root
        || (intent && !session.lastSessionId) || tab.lastSessionId !== session.lastSessionId
        || (session.status !== 'running' && session.status !== 'approval-needed')) return null
      return { title: 'WSL · ' + tab.title, tag: meetingTabTag(tab.id) }
    }, { ...host, disconnect: () => {
      host.disconnect?.()
      wslMeetings.delete(session)
      const tab = tabForLaunch()
      if (tab) {
        meetingHub.closeChatsForOwner(tab.id)
        scheduleActivityBroadcast()
      }
    } })
    wslMeetings.set(session, endpoint)
    return endpoint
  }
}

export interface WslReviewGuard {
  origin: string
  pull: LinuxPull
  checked: PullCheck
  current(): boolean
  client(): Promise<WslClient>
}

export const linuxPulls = new WeakMap<TempReviewerGroup, WslReviewGuard>()

/** Only a group created through this particular PTY can be observed or controlled here. Never
 * fall back to a saved group for the same tab and never forward native helper responses verbatim. */
function wslPrFor(profile: WorkspaceProfile, tabForLaunch: () => DesktopSessionTab | undefined,
  delivery: WslDelivery, planned: () => CodePin | undefined, root?: string) {
  const project = root ?? profile.wsl!.root
  const client = async () => {
    const tab = tabForLaunch()
    if (!tab) throw new Error('The Linux session ended.')
    return wslSessionClient(profile, root, tab.id)
  }
  let group: TempReviewerGroup | null = null
  let approved: WslReviewGuard | undefined
  let pushed: { grant: DeliveryGrant; head: string } | undefined
  const grantFor = (request: Extract<WslPrAction, { action: 'start' | 'before-push' }>) =>
    delivery.authorized(request.prompt, tabForLaunch()?.lastSessionId, profile.id, request.action === 'start' ? request.retryOf : undefined)
  const failure = (message: string) => ({ ok: false, message })
  const status = (review: TempReviewerGroup) => ({ ok: true, message: wslPrStatus(tempGroupStatusPayload(review), !!review.reviewerOverrides) })
  // The check right before a merge comes after the reviewers exited. Only this launch's own approved run qualifies.
  const recheck = (request: WslPrAction, tabId: string) => request.action === 'finish' && group?.stage === 'ended'
    && group.outcome === 'approved' && tempReviewers.latestForHost(tabId) === group
  const closed = 'There is no active PR review for this WSL launch.'
  const invalid = 'Desktop could not verify this open, same-repository pull request and both exact commits. Check the forge, Git panels, account and reviewers in Desktop.'
  return {
    async approve(request: WslPrAction, current: () => boolean): Promise<boolean | string> {
      const tab = tabForLaunch()
      if (!tab || !current()) return false
      if (request.action === 'before-push') return !!grantFor(request) && !!planned()
      if (request.action === 'start') {
        if (tempReviewers.activeForHost(tab.id)) return 'Finish or stop the current review first.'
        if (request.prompt.intent === 'deliver-pr' && (!grantFor(request) || !planned())) {
          return 'The delivery review needs a positive vote on the matching proposal in the same /deliver-pr turn.'
        }
      } else if (!recheck(request, tab.id) && (!group || group.stage === 'ended' || tempReviewers.activeForHost(tab.id) !== group)) return closed
      // A question about a review that ends meanwhile goes away with it.
      const asking = request.action === 'start' ? null : group
      const open = () => current() && (asking === null || (group === asking
        && (recheck(request, tab.id) || (asking.stage !== 'ended' && tempReviewers.activeForHost(tab.id) === asking))))
      if (request.action === 'start' || request.action === 'round') {
        const url = request.action === 'start' ? request.pr : group!.prUrl
        const pull = url && wslPull(url)
        if (!pull) return invalid
        const retry = request.action === 'start' && request.retryOf !== undefined
        const previous = (request.action === 'round' || retry) && group ? linuxPulls.get(group) : undefined
        if (retry && (!previous || previous.pull.url !== pull.url)) return invalid
        const grant = request.action === 'start' ? grantFor(request) : null
        if (grant && (grant.checkout !== project || grant.origin !== pull.repository)) return invalid
        if (grant && !retry && (planned()?.head !== request.base || pushed?.grant !== grant || pushed.head !== request.head)) {
          return 'Check the approved Linux branch and run before-push in the delivery turn.'
        }
        const identity = previous?.checked.pin.identity ?? (grant ? planned()?.identity : undefined)
        const target = previous?.pull.target ?? grant?.target
        const spec = { url: pull.url, head: request.head, base: request.base, ...(identity ? { identity } : {}), ...(target ? { target } : {}) }
        try {
          const checked = await (await client()).call({ op: 'pull-check', pull: spec, inspect: true, metadata: true })
          if (!open() || !checked.inspection || !validLinuxPull(spec, checked, previous?.checked.snapshot)) return invalid
          const refs = checked.snapshot.pull
          if (!refs || (grant && checked.snapshot.actorId !== planned()?.actorId)) return invalid
          approved = { origin: pull.repository, pull: { ...spec, identity: checked.pin.identity,
            refs: { head: refs.headRef, base: refs.baseRef } }, checked, current: open, client }
          return true
        } catch (error) { return error instanceof Error ? error.message : invalid }
      }
      return open() || closed
    },
    async run(request: WslPrAction, current: () => boolean, signal: AbortSignal) {
      const tab = tabForLaunch()
      if (!tab || !current()) return failure(closed)
      if (request.action === 'before-push') {
        const grant = grantFor(request)
        const beforePush = planned()
        if (!grant || !beforePush || grant.checkout !== project) return failure('Delivery authorization expired.')
        pushed = undefined
        try {
          const live = await (await client()).call({ op: 'code-pin', target: grant.target, beforePush })
          if (!current() || grantFor(request) !== grant || live.identity !== beforePush.identity || live.repository !== grant.origin
            || !fullCommit(live.head)) return failure('Delivery checkout or authorization changed.')
          pushed = { grant, head: live.head }
          return { ok: true, message: 'Verified Linux delivery head ' + live.head + '. Push only this tip to the new agreed branch.' }
        } catch (error) { return failure(error instanceof Error ? error.message : invalid) }
      }
      if (request.action === 'start' || request.action === 'round') {
        const selected = approved
        approved = undefined
        if (!selected || selected.pull.head !== request.head || selected.pull.base !== request.base || !current()) return failure(invalid)
        const wsl = { ...selected, current }
        if (request.action === 'start') {
          const grant = grantFor(request)
          if (request.prompt.intent === 'deliver-pr' && (!grant || (!request.retryOf && pushed?.grant !== grant))) return failure('Delivery authorization expired.')
          const result = await startTempReviewersFlow({
            profile, hostTabId: tab.id, hostSessionId: tab.lastSessionId, checkoutFolder: project,
            nestedCheckout: true, prInput: request.pr, headInput: request.head, baseInput: request.base,
            includeHostKey: true, askedFromPrompt: request.prompt.asked ?? null,
            ...(grant ? { delivery: { grant, current: () => current() && grantFor(request) === grant } } : {}),
            retryOf: request.retryOf,
            reviewerOverrides: request.reviewerOverrides,
            wsl: { ...wsl, bind: created => {
              group = created
              linuxPulls.set(created, wsl)
              pushed = undefined
              if (!grant || created.retryOf) delivery.clear()
            } },
          }).catch(() => null)
          return result?.ok && group && current() ? status(group) : failure(result?.message ?? invalid)
        }
        if (!group || tempReviewers.activeForHost(tab.id) !== group || group.projectPath !== project || group.origin !== selected.origin) return failure(closed)
        const result = await advanceGroupTempReviewers(group, group.projectPath, request.head, request.base, request.text, { wsl }).catch(() => null)
        return result?.ok && current() ? status(group) : failure(result?.reason ?? 'Check reviewer status, the round limit and both PR revisions before trying again.')
      }
      if (!group) return failure(closed)
      if (request.action === 'wait') await waitGroupTempReviewers(group, request.seconds, signal)
      else if (request.action === 'status') group.lastObservedHostSettledKey = tempReviewers.waitStateKey(group)
      else {
        if (!recheck(request, tab.id) && tempReviewers.activeForHost(tab.id) !== group) return failure(closed)
        const result = await finishGroupTempReviewers(group, request.action === 'finish' ? 'approved' : request.action === 'stop' ? 'stopped' : 'round-limit',
          request.action === 'round-limit' ? { recordId: request.recordId,
            ...(request.blockingHead ? { blockingHead: request.blockingHead } : {}) } : {}, current)
        if (!result.ok) return failure(result.reason ?? 'Check the current reviewer verdicts, exact head and base, and required PR evidence in Desktop before finishing.')
      }
      return status(group)
    },
    disconnect() {
      if (group && group.stage !== 'ended') {
        const seats = tempReviewers.endGroup(group.id, 'stopped', 'The WSL session disconnected.')
        void teardownTempReviewerSeats(seats).catch(() => {})
        broadcastState()
      }
    },
  }
}

/**
 * What a question about a WSL session names: the folder the session runs in. A permission given for the workspace's
 * folder says nothing about a worktree beside it, so the person must see which of the two is asked about.
 */
function wslAsked(profile: WorkspaceProfile, root: string | undefined): WorkspaceProfile {
  return root === undefined || !profile.wsl ? profile : { ...profile, wsl: { ...profile.wsl, root } }
}

export async function readWslMeetingPin(profile: WorkspaceProfile, root: string | undefined, tabId?: string, target?: DeliveryTarget): Promise<CodePin> {
  const client = await wslSessionClient(profile, root, tabId)
  const value = await client.call({ op: 'code-pin', ...(target ? { target } : {}) })
  if (!fullCommit(value?.head) || !/^[a-f0-9]{64}$/.test(value.identity)
    || (target && (!value.repository || !value.actorId))) throw new Error('Invalid Linux repository or delivery identity.')
  return value
}

export function wslHostFor(profile: WorkspaceProfile, tabForLaunch: () => DesktopSessionTab | undefined, intent: WslReviewIntent | undefined, root?: string): WslHost {
  const asked = wslAsked(profile, root)
  const external = !intent
  let pin: WslReviewPin = { project: '', commit: null }
  let approved: WslReviewerApproval | undefined
  const delivery = new WslDelivery(deliveryGrants)
  let prepared: { grant: NativeDelivery; checkout: CodePin } | null = null
  const pr = wslPrFor(profile, tabForLaunch, delivery, () => prepared?.checkout, root)
  return {
    external,
    async prStart(request,current) {
      const tab=tabForLaunch(),session=tab?managedTabs.get(tab.id)?.session:null
      if (!tab || !session || external || !linuxTabProfile(tab,session)) return {ok:false,message:'Verify the Linux Copilot conversation first.'}
      const submission=intent?.capture('other')
      return linuxChatRequest(tab,profile,session,request,()=>current() && submission?.current()===true)
    },
    prReviewers: pr.run,
    disconnect: () => {
      intent?.invalidate()
      approved = undefined
      delivery.clear()
      pr.disconnect()
    },
    reviewConsent: request => approved?.request === JSON.stringify(request) && approved.current() ? pin.review : undefined,
    abandonReview: () => {
      approved = undefined
      pin = { project: '', commit: null }
    },
    approve: async (request, current, wanted = () => true) => {
      if (request.command === 'pr-reviewers') return pr.approve(request, current)
      if (request.command === 'share-changes') {
        // Configured reviews carry their own live seat binding. Only manual hosts ask here.
        if (pin.review) return false
        return confirmWslAction(asked, 'Share uncommitted Linux changes with this meeting?',
          'Allow the host to share the Git patch, including new files, with participants for this meeting only.', () => request.wanted() && current(), current)
      }
      if (request.command === 'join' && external) return confirmWslAction(asked, 'Join meeting ' + request.id + ' from WSL?',
        'This session will receive meeting posts and can reply to the participants.' + (request.role ? '\nRole: ' + request.role : ''), current)
      if (request.command !== 'start') {
        if (!external || !['round', 'propose-close', 'end', 'retry-reviewer'].includes(request.command)) return false
        if (request.command === 'round' && request.localReview) return false
        return confirmWslAction(asked, 'Allow this WSL session to update its meeting?',
          'Action: ' + request.command + ('text' in request ? '\n\n' + request.text.slice(0, 1200) : ''), current)
      }
      pin = { project: '', commit: null }
      prepared = null
      approved = undefined
      delivery.clear()
      let approval: WslReviewerApproval | undefined
      const meetingCurrent = () => !!tabForLaunch()
      const turn = request.reviewers ? intent?.capture(request.prompt.intent) : undefined
      const authorize = (decision: WslReviewerApproval) => {
        if (!current()) return false
        if (!decision.current()) return 'The request or reviewer settings changed. Start again.'
        approved = decision
        return true
      }
      if (request.reviewers) {
        const workspace = () => desktopConfig.profiles.find(p => p.id === profile.id && p.wsl)
        const live = workspace()
        if (!live) return false
        const settings = () => {
          const p = workspace()
          return p?.wsl && JSON.stringify([wslKey(p.wsl), reviewSettings(p, request.reviewerOverrides)])
        }
        const snapshot = settings()
        const unchanged = () => settings() === snapshot
        const valid = localReviewGuards(() => meetingCurrent(), unchanged, turn).opening
        if (request.localReview) {
          const local = request.localReview
          const tab = tabForLaunch()
          const session = tab && managedTabs.get(tab.id)?.session
          if (!session) return 'The WSL session ended.'
          const conversation = {}
          wslLocalConversations.set(session, conversation)
          const active = () => meetingCurrent() && unchanged() && wslLocalConversations.get(session) === conversation
          const read = async (descriptor: typeof local) => {
            const client = await wslSessionClient(profile, root, tabForLaunch()?.id)
            return client.call({ op: 'local-pin', local: descriptor })
          }
          const pending = () => current() && active() && valid()
          while (pending()) {
            try {
              const roster = await meetingRoster(live, true, request.reviewerOverrides)
              const limit = meetingCapacityError(roster.reviewers.length, 0)
              if (limit) throw new Error(limit + ' Wait for another review to finish.')
              const review = new LinuxReview(await read(local), local, active, read)
              if (!pending()) break
              pin = { project: asked.wsl!.root, commit: review.pin.head, local: review, review: { share: true, current: active } }
              return authorize({ roster: { ...roster, allowAll: false }, request: JSON.stringify(request), current: () => active() && valid() })
            } catch (error) {
              const problem = error instanceof Error ? error.message : 'Check the Linux repository and reviewer settings.'
              const retry = await queueReviewerDecision(() => askLocalSharing(wanted, pending, async () =>
                await showWslQuestion(asked, 'Private Linux review could not start', problem +
                  '\n\nRetry rechecks this request and snapshot. If the files or settings changed, cancel and start a fresh /review-and-fix-local.',
                  pending, ['Cancel', 'Retry']) === 1))
              if (retry === 'busy') return 'busy'
              if (!retry) return problem
            }
          }
          return 'The session or settings changed. Start /review-and-fix-local again.'
        }
        const roster = await meetingRoster(live, true, request.reviewerOverrides).catch(error => error instanceof Error ? error.message : 'Could not resolve the reviewers.')
        if (!current()) return false
        if (typeof roster === 'string') return roster
        const limit = meetingCapacityError(roster.reviewers.length, 0, tabForLaunch()?.id)
        if (limit) return limit
        approval = { roster: { ...roster, allowAll: false }, request: JSON.stringify(request), current: valid }
        if (!approval.current()) return 'The request or reviewer settings changed. Start again.'
      }
      if (approval) {
        const decision = approval
        const delivering = request.prompt.intent === 'deliver-pr'
        const target = delivering ? readDeliveryTarget(request.text) : null
        const sessionId = tabForLaunch()?.lastSessionId
        if (delivering && (!target || !sessionId)) return 'Start /deliver-pr in the original Linux Copilot session with the plan header.'
        const project = asked.wsl!.root
        const read = () => readWslMeetingPin(profile, root, tabForLaunch()?.id, target ?? undefined)
        let code: CodePin | null = null
        let postsReason = ''
        try { code = await read() } catch (error) {
          postsReason = error instanceof Error ? error.message : 'Check Linux Git and repository trust.'
          if (request.requireCode || delivering) return postsReason
        }
        const validate = async (attaching = false) => {
          if (!meetingCurrent()) throw new Error('The WSL session ended.')
          if (!code) return
          const live = await read()
          if (!meetingCurrent()) throw new Error('The WSL session ended.')
          return meetingHeadChange(code, live, delivering || attaching)
        }
        if (target && sessionId && code?.repository) {
          prepared = { checkout: code, grant: { target, origin: code.repository, profileId: profile.id, sessionId, checkout: project } }
        }
        pin = { project, commit: code?.head ?? null, meeting: { code, validate }, postsReason,
          review: { share: true, current: meetingCurrent } }
        return authorize(decision)
      }
      return confirmWslAction(asked, request.coWork ? 'Host a co-work meeting from WSL?' : 'Host a review meeting from WSL?',
        'Participants can read the posts and replies. Restarting this session ends the meeting.\n\nTopic: ' + request.topic, current)
    },
    reviewersCurrent: request => approved?.request === JSON.stringify(request) && approved.current(),
    reviewers: async (seat, request, current) => {
      const approval = approved
      approved = undefined
      const hostTab = tabForLaunch()
      if (!hostTab || !current()) return 'This WSL session ended.'
      if (!approval || approval.request !== JSON.stringify(request) || !approval.current()) {
        return 'The reviewer settings or meeting request changed. No reviewers started. End this meeting and ask again in a new message.'
      }
      if (prepared && request.prompt.intent === 'deliver-pr') {
        delivery.arm({ ...prepared.grant, meetingId: seat.meetingId, expiresAt: Date.now() + DELIVERY_GRANT_MS }, seat.id, request.prompt.offset)
      }
      if (pin.local) pin.local.host = seat
      const message = await startMeetingReviewers({ meetingId: seat.meetingId, desktopTag: null, folder: null,
        hostTabId: hostTab.id, wsl: { profile, hostTab, pin, approval } })
      const scope = pin.commit ? 'Reviewing Linux commit ' + pin.commit + '. '
        : 'Posts and patches only. Reviewers have no checkout. ' + (pin.postsReason ? pin.postsReason + ' ' : '')
      return scope + message + (request.reviewerOverrides ? ' ' + WSL_REVIEWER_NOTICE : '')
    },
    validateUnattended: async () => { await pin.meeting?.validate(true) },
    validateLocal: async (local, patch) => {
      if (!pin.local) throw new Error('Missing local review approval.')
      try { await pin.local.validate(local, patch) } catch (error) {
        operationNotice('Private Linux review could not verify the snapshot. Check the Git panel and start a fresh review.')
        throw error
      }
    },
    changes: async (signal, local) => {
      signal?.throwIfAborted()
      if (local && (!pin.local?.current() || pin.local.selection !== selectionKey(local))) {
        throw new Error('Local review authorization or selected files changed. Start a new review.')
      }
      // The worktree is confirmed again for every patch: a later round reads a new one, and the folder may have changed.
      const patch = await wslSessionClient(profile, root, tabForLaunch()?.id)
        .then(client => client.call({ op: 'meeting-changes', ...(local ? { localReview: local } : {}) }))
        .catch(error => {
          if (local && !signal?.aborted) operationNotice('Private Linux review could not attach changes. Check the Git panel and refresh the snapshot.')
          throw error
        })
      signal?.throwIfAborted()
      if (typeof patch !== 'string') throw new Error('Invalid Linux Git patch.')
      return patch
    },
  }
}

/** A meeting message for a guest: show commands in place of meeting files, and the file to write its reply to. */
export function deliverToGuest(seatId: string, delivery: MeetingDelivery): void {
  if (delivery.kind === 'add-dir') return
  const guest = guestMailbox.seat(seatId)
  if (guest?.managed && guest.wsl && !meetingHub.isChat(delivery.meetingId)) {
    guestMailbox.enqueue(seatId, { ...delivery, roundTimeoutMinutes: desktopConfig.meetingRoundTimeoutMinutes })
    return
  }
  // Kept as the hub wrote it; the mailbox words it for the guest's channel when `next` hands it out.
  guestMailbox.enqueue(seatId, delivery)
}

export const guestHostTitle = (seat: GuestSeat): string => `${seat.name} (guest)`

/** One reservation per meeting and tab. Terminal results stay on the strip until retry or meeting close. */
export const wslInvitations = new Map<string, Map<string, WslInvitation>>()
export const invitationReadiness = new WeakMap<WslPromptRelay, boolean>()

function invitationLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
}

export function automaticWslLaunch(tab: DesktopSessionTab, session: PtySession): boolean {
  return !!tab.issueDelivery || scheduledTabs.has(session) || reviewRuns.get(tab.id)?.session === session
    || [...pendingAutomaticLaunches].some(run => run.tabId === tab.id)
}

/** Identity and exclusivity remain required after Enter, when the prompt should no longer be idle. */
function wslInvitationContext(tab: DesktopSessionTab, own?: WslInvitation) {
  const session = managedTabs.get(tab.id)?.session
  const endpoint = session && wslMeetings.get(session)
  const profile = session && linuxTabProfile(tab, session)
  const relay = promptRelay(tab)
  const recipient = desktopRecipient(tab)
  const loop = keepGoingLoops.get(tab.id)
  if (!session || !profile?.wsl || profile.general || !canCopyWslSkills(tab)
    || !endpoint?.available || !relay?.connected || !recipient || !guestsReady || shuttingDown()
    || (own ? endpoint.invitation !== own : relay.meeting || endpoint.meetingActive)
    || meetingHub.meetingOf(tab.id) || meetingHub.meetingOf('chat:' + tab.id) || tempReviewers.activeForHost(tab.id)
    || guestMailbox.views().some(guest => guest.desktopTag && meetingTabTags.get(guest.desktopTag) === tab.id)
    || loop?.active || loop?.inFlight || hasActiveReservedTurn(tab.id) || automaticWslLaunch(tab, session)
    || workflowError || deliveryError || !deliveryJournal || workflowsPaused(tab.workspaceProfileId)) return
  try {
    if (workflowStore?.active(tab.lastSessionId!)?.origin === 'automation') return
  } catch { taskStoreUnavailable(); return }
  const target = promptHash(JSON.stringify([wslLaunchIds.get(session), recipient, tab.lastSessionId,
    wslKey(profile.wsl), tab.cliVersion, tab.sessionPermissionPreset]))
  const label = [sessionCliLabel('copilot'), profile.wsl.name, relay.target.root, tab.title, tab.lastSessionId!]
    .map(invitationLabel).join(' · ')
  return { session, endpoint, relay, profile, recipient, target, label }
}

/**
 * Claude Code, Codex and Antigravity. Desktop knows their launch, never the conversation on their screen: they report no
 * new ID after the first one. So the target names the launch, and a first ID that arrives later leaves it unchanged.
 */
function wslCliInvitationContext(tab: DesktopSessionTab, own?: WslInvitation) {
  const session = managedTabs.get(tab.id)?.session
  const endpoint = session && wslMeetings.get(session)
  const launch = session && wslLaunchIds.get(session)
  const profile = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)
  const loop = keepGoingLoops.get(tab.id)
  const config = tab.otherCliConfig
  if (!session || !tab.cli || !launch || !profile?.wsl || profile.general || profile.wsl.name !== tab.wslDistro
    || tab.invalidWslWorktree || !wslBrowserAllowed(tab) || (tab.status !== 'running' && tab.status !== 'approval-needed')
    // The helper needs the person's approval to leave Codex's sandbox, which this launch can never ask for.
    || (tab.cli === 'codex' && config?.approval === 'never' && config.sandbox !== 'danger-full-access')
    || !endpoint?.available || !guestsReady || shuttingDown()
    || (own ? endpoint.invitation !== own : endpoint.meetingActive)
    || meetingHub.meetingOf(tab.id) || meetingHub.meetingOf('chat:' + tab.id) || tempReviewers.activeForHost(tab.id)
    || guestMailbox.views().some(guest => guest.desktopTag && meetingTabTags.get(guest.desktopTag) === tab.id)
    || loop?.active || loop?.inFlight || hasActiveReservedTurn(tab.id) || automaticWslLaunch(tab, session)
    || workflowsPaused(tab.workspaceProfileId)) return
  const root = tab.wslWorktree?.path ?? profile.wsl.root
  const target = promptHash(JSON.stringify(['cli', launch, tab.cli, wslKey(profile.wsl), root]))
  const label = [sessionCliLabel(tab.cli), profile.wsl.name, root, tab.title,
    tab.lastSessionId ? 'started as ' + tab.lastSessionId : 'new conversation'].map(invitationLabel).join(' · ')
  return { session, endpoint, profile, target, label, cli: tab.cli }
}

export function wslInviteTarget(tab: DesktopSessionTab, own?: WslInvitation) {
  if (!tab.wslDistro || tab.status !== 'running' || !meetingHub.hasOpenMeeting()) return
  if (tab.cli) return wslCliInvitationContext(tab, own)
  const context = wslInvitationContext(tab, own)
  if (!context || context.relay.status?.userMessages === undefined
    || desktopSendVersionRefusal(tab.cliVersion, context.relay.status.version)
    || !desktopSendBound(tab.id, context.recipient) || !desktopSendQuiet(tab.id, context.recipient)) return
  return context
}

function invitationHost(event: IpcMainInvokeEvent, meeting: MeetingView, phase: 'confirm' | 'send' = 'confirm'): boolean {
  if (event.sender.isDestroyed()) return false
  const tag = guestMailbox.seat(meeting.hostTabId)?.desktopTag
  if ((tag ? meetingTabTags.get(tag) : undefined) !== meeting.hostDesktopTabId) return false
  if (meeting.hostGuest && !meeting.hostDesktopTabId) return event.sender === mainWindow?.webContents
  const host = meeting.hostDesktopTabId ?? meeting.hostTabId
  return phase === 'confirm' ? canControlSessionChat(event, host) : ownsSessionTerminal(event, host)
}

type CliInvitationContext = NonNullable<ReturnType<typeof wslCliInvitationContext>>

/** The prompt box of a Claude Code, Codex or Antigravity session, read as for a Git line question that is typed for the person. */
function cliInvitationReadiness(tab: DesktopSessionTab, session: PtySession, owner: () => boolean): ReturnType<typeof gitNotesReadiness> {
  const read = gitNotesReadiness(tab.id, session, owner, 'cli-only')
  return (pasted, proof) => {
    const state = read(pasted, proof)
    const input = otherCliInput.get(tab.id)
    // A command such as /model can leave a menu open that looks like a prompt box. A turn or Esc rules it out.
    return input?.session === session && input.draft.panelStillPossible ? { ...state, dialogOpen: true } : state
  }
}

/** Why nothing can be typed into this session now, in words for the host. */
function cliInvitationRefusal(tab: DesktopSessionTab, session: PtySession, read: ReturnType<typeof gitNotesReadiness>): string | null {
  const name = sessionCliLabel(tab.cli)
  if (gitNotesRequests.has(tab.id)) return `${name} is receiving another request from Desktop. Wait for it and try again.`
  const state = read()
  const checks = notesRequestChecks(state)
  if (!checks.reason) return null
  const input = otherCliInput.get(tab.id)
  if (checks.reason === 'busy') return `${name} is busy. Wait for it to finish and try again.`
  if (checks.reason === 'draft') return `The ${name} prompt already contains text. Send or clear it, then try again.`
  // These CLIs name no conversation after their first one, so Desktop cannot tell when a typed /resume has finished.
  if (input?.session === session && input.draft.explicitResumePending) return `This ${name} session changed its conversation with /resume. Restart the tab to invite it.`
  if (state.dialogOpen) return `A menu may be open in ${name}. Press Esc in that session, then try again.`
  return `Desktop could not verify an idle, empty ${name} prompt. Check the session and try again.`
}

/**
 * Claude Code, Codex and Antigravity. The host confirmed this launch, and only its own processes can hand in the one-time
 * ID that the prompt carries. Enter is pressed only once the prompt box is seen holding exactly that prompt.
 */
async function inviteWslCliSession(event: IpcMainInvokeEvent, meeting: MeetingView, tab: DesktopSessionTab,
  candidate: CliInvitationContext, role: string | null): Promise<void> {
  const meetingId = meeting.id
  const { session, endpoint, profile, label, target, cli } = candidate
  const liveTab = () => tabsState.tabs.find(t => t.id === tab.id)
  const available = () => {
    const current = liveTab()
    return !!current && managedTabs.get(tab.id)?.session === session && wslInviteTarget(current)?.target === target
      && invitationHost(event, meeting)
  }
  const room = () => {
    const view = meetingViews().find(m => m.id === meetingId)
    return view?.canInviteWsl ? meetingPlaceProblem(meetingId, view) : 'Only the host can invite a session to an open meeting with room.'
  }
  // Before the person is asked: an invitation that cannot be typed now is refused with its reason, and reserves nothing.
  const first = cliInvitationReadiness(tab, session, available)
  await promptRedrawn(session, first)
  // The wait for a redraw can outlast the meeting's last free place.
  const full = room()
  if (full) throw new Error(full)
  if (!available()) throw new Error('This Linux session changed or is busy. Check Add session again.')
  const refusal = cliInvitationRefusal(tab, session, first)
  if (refusal) throw new Error(refusal)
  const invitations = wslInvitations.get(meetingId) ?? new Map<string, WslInvitation>()
  const invitation: WslInvitation = new WslInvitation(meetingId, { tabId: tab.id, target, label, role, state: 'confirming' }, () => {
    const current = liveTab()
    return !!current && managedTabs.get(tab.id)?.session === session && wslCliInvitationContext(current, invitation)?.target === target
      && invitations.get(tab.id) === invitation && meetingHub.isOpen(meetingId) && !localReviewMeeting(meetingId)
  }, scheduleActivityBroadcast, id => wslCliInvitationPrompt(id, cli))
  // Reserve both the launch and a reviewer place before yielding for the person's decision.
  invitations.set(tab.id, invitation)
  wslInvitations.set(meetingId, invitations)
  endpoint.invitation = invitation
  scheduleActivityBroadcast()
  // A confirmed invitation can finish while the person switches tabs to approve the shell command.
  const sending = () => invitation.current() && invitationHost(event, meeting, 'send')
  try {
    const scope = meeting.coWork ? 'a co-work attendee who can work in that workspace' : 'a reviewer'
    const answer = await wslQuestion(wslAsked(profile, tab.wslWorktree?.path), 'Send a meeting invitation to this WSL session?',
      'Host: ' + invitationLabel(meeting.hostTitle) + ' · ' + meetingId + '\nTopic: ' + invitationLabel(meeting.topic)
      + '\nSession: ' + label + '\nRole: ' + (role ?? 'No specific role')
      + '\n\nDesktop will submit a prompt asking the conversation now on screen in this session to join as ' + scope
      + '. It will receive meeting messages. Sharing uncommitted changes still requires separate approval.',
      () => invitation.current() && invitationHost(event, meeting), ['Decline', 'Send invitation'])
    if (answer !== 1) return invitation.fail(answer === 0 ? 'declined' : 'cancelled')
    invitation.sending()
    if (!sending()) return invitation.fail('failed')
    // One request at a time is typed into a session. A Git question that began meanwhile keeps the prompt box.
    if (gitNotesRequests.has(tab.id)) return invitation.fail('refused')
    gitNotesRequests.add(tab.id)
    try {
      const outcome = await submitGitNotesRequest(tab.id, session, invitation.prompt, cliInvitationReadiness(tab, session, sending),
        () => sending() ? 'same' : 'different')
      // Nothing is awaited from here to `submittedExternal`: the screen's first report of the turn must not be missed.
      if (outcome.result !== 'paste' && outcome.typed) keepUnsentInput(tab.id, outcome.typed)
      if (outcome.result === 'sent' || outcome.result === 'pasted') invitation.submittedExternal(outcome.result === 'sent', session.screenActivity)
      // `paste`: nothing was typed. `changed`: the session changed after the paste, so the prompt can still be in its box.
      else invitation.fail(outcome.result === 'paste' ? 'refused' : 'failed')
    } finally { gitNotesRequests.delete(tab.id) }
  } catch (error) {
    invitation.fail('failed')
    throw error
  }
}

export async function inviteWslSession(event: IpcMainInvokeEvent, meetingId: string, tabId: unknown, role: unknown, target: unknown): Promise<void> {
  const meeting = meetingViews().find(m => m.id === meetingId)
  const capacity = meetingPlaceProblem(meetingId, meeting)
  if (capacity) throw new Error(capacity)
  if (!meeting?.canInviteWsl || !invitationHost(event, meeting)) throw new Error('Only the host can invite a session to an open meeting with room.')
  const tab = tabsState.tabs.find(t => t.id === tabId)
  const candidate = tab && wslInviteTarget(tab)
  if (!tab || !candidate || candidate.target !== target) throw new Error('This Linux conversation changed or is busy. Check Add session again.')
  if (role != null && (typeof role !== 'string' || role.length > 200)) throw new Error('Invalid role')
  const selected = role ? cleanRole(invitationLabel(role)) || null : null
  if (!('relay' in candidate)) return inviteWslCliSession(event, meeting, tab, candidate, selected)
  const { session, relay, recipient, endpoint, profile, label } = candidate
  const invitations = wslInvitations.get(meetingId) ?? new Map<string, WslInvitation>()
  const liveTab = () => tabsState.tabs.find(t => t.id === tab.id)
  const invitation: WslInvitation = new WslInvitation(meetingId, { tabId: tab.id, target, label, role: selected, state: 'confirming' }, () => {
    const current = liveTab()
    return !!current && wslInvitationContext(current, invitation)?.target === target
      && invitations.get(tab.id) === invitation && meetingHub.isOpen(meetingId) && !localReviewMeeting(meetingId)
  }, scheduleActivityBroadcast)
  // Reserve both the launch and a reviewer place before yielding for the person's decision.
  invitations.set(tab.id, invitation)
  wslInvitations.set(meetingId, invitations)
  endpoint.invitation = invitation
  scheduleActivityBroadcast()
  // A confirmed invitation can finish while the person switches tabs to approve the shell command.
  const sending = () => invitation.current() && invitationHost(event, meeting, 'send')
  const ready = () => sending() && wslInviteTarget(liveTab()!, invitation)?.target === target
  try {
    const scope = meeting.coWork ? 'a co-work attendee who can work in that workspace' : 'a reviewer'
    const answer = await wslQuestion(wslAsked(profile, tab.wslWorktree?.path), 'Send a meeting invitation to this WSL session?',
      'Host: ' + invitationLabel(meeting.hostTitle) + ' · ' + meetingId + '\nTopic: ' + invitationLabel(meeting.topic)
      + '\nSession: ' + label + '\nRole: ' + (selected ?? 'No specific role')
      + '\n\nDesktop will submit a prompt asking this conversation to join as ' + scope
      + '. It will receive meeting messages. Sharing uncommitted changes still requires separate approval.',
      () => invitation.current() && invitationHost(event, meeting), ['Decline', 'Send invitation'])
    if (answer !== 1) return invitation.fail(answer === 0 ? 'declined' : 'cancelled')
    invitation.sending()
    const deadline = Date.now() + 4000
    while (relay.busy && Date.now() < deadline && sending()) await new Promise(resolve => setTimeout(resolve, 50))
    if (!sending() || relay.busy) return invitation.fail('failed')
    const status = await relay.probe({ nonce: promptFirstLine(invitation.prompt), fresh: true })
    if (!status?.idle || status.recorded || status.takeover || !ready()) return invitation.fail('failed')
    const result = pasteWslPrompt(tab.id, session, relay, status.offset, invitation.prompt, {
      beforePaste: ready,
      // After Enter, both polling and accept verify the exact active user message in Linux.
      // A local history-recall guess can also be Up in the approval menu.
      beforeEnter: () => sending() && desktopSendBound(tab.id, recipient) && relay.status?.userMessages !== undefined
        && !desktopSendVersionRefusal(tab.cliVersion, relay.status.version),
      invitation: { recipient, submitted: () => invitation.submitted(status.offset) },
      aborted: () => invitation.fail('failed'),
    })
    if (result.result !== 'sent') invitation.fail('failed')
  } catch (error) {
    invitation.fail('failed')
    throw error
  }
}
