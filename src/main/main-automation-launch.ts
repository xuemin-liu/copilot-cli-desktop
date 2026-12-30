/**
 * Automation launches: delivery notices, the automation store, restoring delivery markers, and starting an issue
 * delivery or a pull request review for a rule.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  checkoutFailure,
  CheckoutFailure,
} from './checkout-failure.js'
import {
  checkoutRunner,
  type CheckoutContext,
} from './checkout-git.js'
import { inspectIssueCheckout } from './issue-launch-checkout.js'
import {
  inspectSessions,
  type IssueEvidence,
  issueNameMatches,
  type IssueTarget,
} from './issue-launch-inspection.js'
import { coldCatalogTabs } from './main-session-catalog.js'
import { listStoredSessions } from './session-catalog.js'
import { copilotSessionRoot } from './session-fork.js'
import type { IssueCheckpoint } from './issue-launch-attempts.js'
import { randomUUID } from 'node:crypto'
import { QUEUE_FILE } from './pr-review-queue.js'
import {
  githubCliApi,
  githubRemoteRepository,
  hasRuleReview,
} from './workflow-github.js'
import { verifyWorkflowCheckout } from './workflow-checkout.js'
import {
  interactivePromptArgs,
  LaunchBlocked,
} from './project-schedules.js'
import {
  deliveryPrompt,
  type CliRun,
  pullRequestNumber,
  pullReviewPrompt,
} from './automation-delivery.js'
import {
  prepareRuleBase,
  RuleRefusal,
} from './rule-checkout.js'
import {
  AutomationLaunchRefused,
  type AutomationPolling,
  type AutomationRule,
  type DeliveryReviewers,
  ProjectCapacityRefused,
  ReviewerCapacityRefused,
  WorkflowAutomations,
} from './workflow-automations.js'
import {
  assignmentStillCurrent,
  type AutomationEvent,
} from './workflow-automation-source.js'
import { WorkflowDeliveryRejected } from './workflow-deliveries.js'
import { existsSync } from 'node:fs'
import {
  basename,
  join,
} from 'node:path'
import { app } from 'electron'
import { spawnNodePty } from './node-pty-backend.js'
import type { PtySession } from './pty-session.js'
import { configureAntigravityMeetingMcp } from './antigravity-mcp.js'
import { worktreeNameFor } from './session-store-discovery.js'
import { createOtherCliWorktree } from './session-worktree-launch.js'
import type { MeetingDelivery } from './meeting.js'
import { resolveLinkedWorktree } from './git-discovery.js'
import { automationSchedule } from './automation-schedule.js'
import { hiddenReviewerSlotsInUse } from './main-reviewer-capacity.js'
import {
  meetingCapacityError,
  meetingEntries,
  meetingRoster,
  reviewSettings,
} from './main-wsl-meetings.js'
import { newMeetingTabTag } from './main-other-cli.js'
import { COPILOT_MAINTENANCE_BLOCKS_SESSIONS } from './main-settings-windows.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { gitTrustStore } from './main-git-runtime.js'
import {
  automaticProjectBlock,
  automaticProjectReady,
  automaticSlots,
  automaticTabRefusal,
  automationScope,
  beginAutomaticLaunch,
  checkAutomationCapacity,
  checkIssueDelivery,
  checkRuleEnabled,
  checkLocalReview,
  checkWslReview,
  interruptAutomaticProject,
  launchAutomationTask,
  meetingDeliveryNotices,
  pendingAutomaticLaunches,
  projectSource,
  readyToCloseAutomation,
  type ReserveAutomationWorktree,
  reviewRuns,
  ruleRefused,
  startLocalReview,
  startWslReview,
} from './main-automation.js'
import { sameRealPath } from './main-reviewer-tasks.js'
import {
  createSessionTab,
} from './main-session-start.js'
import { closeSessionTab } from './main-session-close.js'
import {
  automationCloses,
  broadcastState,
  deliveryTiming,
  githubPollBudget,
  guestMcp,
  linuxWorktrees,
  meetingGitRunner,
  openReviewQueue,
  otherCliMeetingArgs,
  otherCliResolution,
  prepareIssueSkills,
  writeAppLog,
  wsl,
} from './main.js'
import {
  automationError,
  automations,
  deliveryError,
  deliveryJournal,
  desktopConfig,
  migrationService,
  reviewQueue,
  setAutomationError,
  setAutomations,
  setDeliveryError,
  setWorkflowError,
  startupConfigPending,
  tabsState,
  workflowError,
} from './main-variables.js'
import { workflows } from './main-workflow-stores.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
} from './main-session-spawn.js'
import { copilotBeingReplaced } from './main-copilot-cli.js'

export function meetingDeliveryNotice(delivery:MeetingDelivery,error:unknown):void {
  if(error instanceof WorkflowDeliveryRejected){
    const key=delivery.id??delivery.meetingId
    if(meetingDeliveryNotices.get(key)===error.message)return
    meetingDeliveryNotices.set(key,error.message)
  }else {
    if(deliveryError)return
    setDeliveryError('Meeting handoff history could not be saved; automatic delivery is disabled.')
  }
  broadcastState()
}

export function taskStoreUnavailable(): void {
  if (!workflowError) void writeAppLog('Task tracking: store unavailable')
  setWorkflowError('Task tracking is unavailable. Your terminal sessions remain usable.')
}

export function automationViews(profiles: readonly {id:string}[]) {
  const controller=automations
  if(controller&&!controller.failed)try{
    const {rules,previews}=controller.snapshot()
    const workflowPausedProjects=profiles.filter(p=>controller.projectPaused(p.id)).map(p=>p.id)
    return {workflowAutomation:{rules,previews,polling:controller.polling()},workflowPausedProjects}
  }catch(error){controller.storeUnavailable(error)}
  // A failed query must not prevent the state snapshot from reporting that polling stopped.
  const polling:AutomationPolling|undefined=controller?.polling()
  return {workflowAutomation:{rules:[],previews:[],...(polling&&{polling})},workflowPausedProjects:[]}
}

const deliveryReviewers: DeliveryReviewers = {
  usage: () => ({
    used: hiddenReviewerSlotsInUse(), limit: desktopConfig.hiddenReviewerSlots,
    listLimit: desktopConfig.reviewerListLimit, meetingLimit: desktopConfig.meetingParticipantLimit,
  }),
  available: () => desktopConfig.hiddenReviewerSlots - hiddenReviewerSlotsInUse(),
  groupLimit: () => Math.min(desktopConfig.reviewerListLimit, desktopConfig.meetingParticipantLimit),
  refusal: seats => meetingCapacityError(seats, 0),
  required(projectId) {
    const workspace = desktopConfig.profiles.find(p => p.id === projectId)
    if (!workspace) return 'Select an existing workspace'
    const entries = meetingEntries(workspace)
    return typeof entries === 'string' ? entries : entries.length
  },
}

/** Pin the workspace settings across asynchronous setup, including WSL's separate Git preflight. */
export function deliveryReviewerGuard(projectId: string, check?: () => void): () => void {
  const workspace = desktopConfig.profiles.find(p => p.id === projectId)
  if (!workspace) throw new AutomationLaunchRefused('Select an existing workspace')
  const settings = reviewSettings(workspace)
  const verify = () => {
    const latest = desktopConfig.profiles.find(p => p.id === projectId)
    if (!latest || reviewSettings(latest) !== settings) throw new AutomationLaunchRefused('Reviewer settings changed. Try again.')
    if (check) return check()
    const seats = deliveryReviewers.required(projectId)
    if (typeof seats === 'string') throw new AutomationLaunchRefused(seats)
    const problem = meetingCapacityError(seats, 0)
    if (problem) throw new ReviewerCapacityRefused(seats, problem)
  }
  // The scheduler checked its hold before reservation. Its callback hands off the worker
  // count to beginAutomaticLaunch, so run it only at that final boundary.
  if (!check) verify()
  return verify
}

async function inspectIssueWork(target:IssueTarget, report:IssueEvidence) {
  const {projectId,repository,number}=target
  const profile=desktopConfig.profiles.find(p=>p.id===projectId)
  if (!profile || !!profile.wsl!==!!target.owner) throw new Error('Original project unavailable')
  try {
    const found=profile.wsl
      ? await wsl.forProfile(projectId).call({op:'issue-checkout',repository,number})
      : await inspectIssueCheckout(profile.path,(await meetingGitRunner())!,gitTrustStore(),repository,number)
    if (![found.worktree,found.folder,found.branch].every(flag=>typeof flag==='boolean')) throw new Error('Invalid checkout evidence')
    if (found.worktree || found.folder) report.blockers.push('A matching worktree or folder exists. Check Git → Branches and the .worktrees folder.')
    if (found.branch) report.blockers.push('A matching local or remote-tracking branch exists. Check Git → Branches.')
    if (profile.wsl && await linuxWorktrees.inspectRecorded(projectId,profile.wsl,name=>issueNameMatches(number,name)))
      report.blockers.push('Check the recorded Linux worktree creation in Git → Branches.')
  } catch { report.blockers.push('Could not verify Git trust, origin, worktrees and branches.') }
  const history=profile.wsl?[]:await listStoredSessions(copilotSessionRoot(process.env))
  const store=workflows()
  if (!store || !deliveryJournal || workflowError || deliveryError) report.blockers.push('Task or delivery history is unavailable.')
  inspectSessions(target,report,{
    tabs:tabsState.tabs,saved:[...profile.tabs,...coldCatalogTabs(profile)],history,
    tasks:store?.list()??[],journal:deliveryJournal?.list()??[],
  })
  report.notes.push('Checks include Desktop tabs and tasks, issue-named branches and linked PRs. Other branch names and CLI histories may be missing.')
}

export function openAutomations(pauseOnly=false):WorkflowAutomations {
  if(automationError)throw new Error(automationError)
  if(automations){
    if(automations.failed&&!pauseOnly)throw new Error('Polling stopped. Quit and restart Desktop to recheck automation storage.')
    return automations
  }
  if(!deliveryJournal||deliveryError||!workflows())throw new Error('Workflow storage is unavailable')
  try{return createAutomations()}catch{
    // Never reopen under restored tabs. Their delivery markers must be reconciled at startup.
    const message='Desktop could not open or verify automation storage. Automatic work is disabled.'
    setAutomationError(message)
    if(!startupConfigPending)broadcastState()
    throw new Error(message)
  }
}

function createAutomations():WorkflowAutomations {
  let apiPromise:ReturnType<typeof githubCliApi>|null=null
  const controller=new WorkflowAutomations(join(app.getPath('userData'),'workflow-automations.sqlite'),{
    schedule:automationSchedule(desktopConfig),budget:githubPollBudget,tabRefusal:automaticTabRefusal,
    source:projectSource,inspectIssue:inspectIssueWork,
    reviewers:deliveryReviewers,
    api:async(path,paged)=>{apiPromise??=githubCliApi(app.getPath('userData'));try{return await (await apiPromise)(path,paged)}catch(error){apiPromise=null;throw error}},
    changed:()=>broadcastState(),interrupt:interruptAutomaticProject,scopeKey:automationScope,ready:automaticProjectReady,
    capacity:projectId=>({active:automaticSlots(projectId).size,tabLimit:desktopConfig.maxSessionTabs}),
    projectBlock:automaticProjectBlock,
    deliveries:()=>shuttingDown()?[]:tabsState.tabs.flatMap(tab=>{
      if(!tab.issueDelivery || tab.sideChat || !['running','approval-needed'].includes(tab.status))return []
      const profile=desktopConfig.profiles.find(p=>p.id===tab.workspaceProfileId)
      if(!profile || profile.wsl?.name!==tab.wslDistro)return []
      const session=managedTabs.get(tab.id)?.session
      return session?[{tab,session}]:[]
    }),
    launch:launchAutomationTask,
    ...(deliveryTiming && { deliveryStarted: deliveryTiming.start.bind(deliveryTiming) }),
    deliveryCompleted:(live, evidence)=>automationCloses.delivered(live, evidence),
    closeCompleted:allowed=>automationCloses.poll(allowed, readyToCloseAutomation, (id, valid) =>
      closeSessionTab(id, { automation: valid })),
    loadReviewQueue:async()=>{if(reviewQueue||existsSync(join(app.getPath('userData'),QUEUE_FILE)))await openReviewQueue()},
    reviewQueueOn:repository=>reviewQueue?.reviews(repository)===true,
  })
  setAutomations(controller)
  setAutomationError(null)
  if (!startupConfigPending) controller.start()
  return controller
}

// On upgrade, recover identity from the original worktree folder even if Git has switched branches.
export function restoreDeliveryMarkers(controller:WorkflowAutomations|null):void {
  // A rule can move projects after launch. The saved worktree belongs to the original profile.
  let receipts:Set<string>|undefined
  if (controller) {
    try { receipts=new Set(controller.previews().flatMap(p=>p.deliveryBranch?[p.deliveryBranch]:[])) }
    catch(error){controller.storeUnavailable(error)}
  }
  for (const profile of desktopConfig.profiles) for (const tab of profile.tabs) {
    if (!tab.ownsLaunchWorktree || !tab.launchWorktreePath || tab.sideChat || tab.issueDelivery!==undefined) continue
    const folder=basename(tab.launchWorktreePath)
    // V1 retained owned checkouts after rule deletion and history pruning. Only deliveries
    // pre-created owned Copilot tabs. For other CLIs conservatively count matching delivery
    // names (worktreeNameFor truncates the slug to 24 characters before adding six hex digits).
    if (!tab.cli || receipts?.has(folder) || /^desktop-fix-issue-[1-9][0-9]{0,13}-[a-f0-9]{6}$/.test(folder))
      tab.issueDelivery=true
    else if (receipts) tab.issueDelivery=false
  }
}

export async function launchIssueDelivery(rule:AutomationRule, delivery:CliRun, event:AutomationEvent, authorized:()=>boolean,
  context:CheckoutContext, reserve?:ReserveAutomationWorktree, checkpoint?:IssueCheckpoint, checkReviewers?:()=>void) {
  const {projectId, repository} = rule
  const {cli} = delivery
  checkRuleEnabled(cli)
  const verifyReviewers = deliveryReviewerGuard(projectId, checkReviewers)
  const runner = await meetingGitRunner(context).catch(error => { throw ruleRefused(error) })
  const current = () => authorized() && !shuttingDown() && !migrationService?.exclusive
  if (!runner || rule.template !== 'assigned-issue' || !current()) throw new AutomationLaunchRefused('Issue delivery is unavailable')
  const prompt = deliveryPrompt(delivery, repository, event.key, event.head)
  const snapshot = {repository, headRepository:repository, branch:event.branch, head:event.head, base:event.head,
    open:true, checks:'absent' as const, feedback:[]}
  let profile: Awaited<ReturnType<typeof checkIssueDelivery>>
  try {
    profile = await checkIssueDelivery(projectId, delivery)
    if (profile.wsl) throw new Error('Use Linux delivery.')
    checkAutomationCapacity(projectId)
    await prepareIssueSkills(cli)
  } catch (error) {
    if (error instanceof ProjectCapacityRefused || error instanceof AutomationLaunchRefused) throw error
    throw new AutomationLaunchRefused('Check CLI, model, skill and meeting availability, and workspace permissions', undefined, undefined, true)
  }
  const git = checkoutRunner(runner, context)
  const verify = async (cwd:string, branch:string) => {
    await verifyWorkflowCheckout(cwd, {...snapshot, branch}, runner, gitTrustStore(), context)
    // Match native delivery's single fetch and push requirement, even with an explicit pushurl.
    for (const flags of [[], ['--push']]) {
      const result = await git.run({cwd, kind:'read', args:['remote','get-url',...flags,'--all','origin'], maxStdoutBytes:4096})
      const urls = result.stdout.toString('utf8').trim().split(/\r?\n/)
      if (result.exitCode !== 0 || result.stdoutTruncated || result.cancelled || result.timedOut ||
          urls.length !== 1 || githubRemoteRepository(urls[0]!) !== repository) throw checkoutFailure('origin', 'invalid', context.gitReadTimeoutSeconds * 1000, result.durationMs)
    }
  }
  if (cli === 'codex') {
    const args = await otherCliResolution(cli, true)
      .then(resolution => otherCliMeetingArgs(cli, newMeetingTabTag(), resolution, profile.path, true))
      .catch(() => [])
    if (!args.length) throw new AutomationLaunchRefused('Check Codex MCP settings. Enable copilot-meeting and allow Desktop’s HTTP address and review tools.', undefined, undefined, true)
  }
  if (cli === 'antigravity') {
    const url = guestMcp.url()
    if (!url || !await configureAntigravityMeetingMcp(url).catch(() => false)) {
      throw new AutomationLaunchRefused('Check Antigravity MCP settings. Enable copilot-meeting at the running Desktop address or let Desktop manage the entry.', undefined, undefined, true)
    }
  }
  // After everything that depends on the CLI: Auto can still move on to another one there, and this fetches.
  const { start } = await prepareRuleBase(profile.path, runner, gitTrustStore(), { repository, head:event.head, branch:event.branch }, { context }).catch(error => { throw ruleRefused(error) })
  // Resolve the same group as meetingPreflight. Keep model errors separate from a seat shortage.
  const workspace = desktopConfig.profiles.find(p => p.id === projectId)
  if (!workspace) throw new AutomationLaunchRefused('Select an existing local workspace')
  try { await meetingRoster(workspace) }
  catch (error) { throw new AutomationLaunchRefused(error instanceof Error ? error.message : 'Could not resolve reviewers.') }
  if (!current()) throw new AutomationLaunchRefused('Automatic work is paused or busy')
  checkAutomationCapacity(projectId)
  // Keep maintenance out between this check and the session's own launch guard, including worktree creation.
  if (cli === 'copilot' && copilotBeingReplaced) throw new AutomationLaunchRefused(COPILOT_MAINTENANCE_BLOCKS_SESSIONS, undefined, undefined, true)
  checkRuleEnabled(cli)
  verifyReviewers()
  const pending=beginAutomaticLaunch(projectId)
  if (cli === 'copilot') setPendingSessionCreations(pendingSessionCreations + 1)
  // From here onward even a failure might have created a checkout. Never refund or retry it automatically.
  try {
    const title = 'Fix issue #' + event.key.split('/').at(-1)
    const branch = worktreeNameFor(title)
    checkpoint?.('creating',{name:branch})
    const path = await createOtherCliWorktree(branch, {
      cwd:profile.path, env:process.env, ruleCheckout:context, worktreeTimeoutMinutes:desktopConfig.worktreeTimeoutMinutes,
    }, gitTrustStore(), start)
    pending.path=path
    checkpoint?.('checkout')
    let consumed = false
    const scheduledSpawn: typeof spawnNodePty = (file, args, options) => spawnNodePty(file, args, options, () => {
      const tab = tabsState.tabs.find(t => t.id === pending.tabId)
      if (consumed || !current() || !tab?.launchWorktreePath || !sameRealPath(path, options.cwd)) throw new LaunchBlocked('Issue delivery cancelled')
      // Use the resolved path that the tab saves, even when the original project path was a link.
      checkpoint?.('handoff',tab.lastSessionId?{sessionId:tab.lastSessionId}:{})
      reserve?.(branch, tab.launchWorktreePath)
      consumed = true
      return interactivePromptArgs(cli, prompt, file)
    })
    const checkSwitch = async (cwd:string) => {
      if (!current() || !sameRealPath(path, cwd) || sameRealPath(profile.path,cwd)) throw new Error('Issue checkout changed')
      const linked = await resolveLinkedWorktree(profile.path, cwd)
      if (linked?.branch !== branch) throw new Error('Issue branch changed')
      await verify(cwd, branch)
    }
    // The default branch may have moved on by now. The deliver-pr skill brings in what it needs before merging.
    if (!await assignmentStillCurrent(await githubCliApi(app.getPath('userData')), repository, event)) throw new Error('Issue assignment changed')
    await createSessionTab(profile, 'new', null, [], null, title, {
      ...(cli==='copilot'?{}:{cli}), scheduledSpawn, issueDelivery:true, worktreePath:path, authorizeAutomatic:current, checkSwitch,
    },null,null,(id,session)=>{
      pending.tabId=id
      pending.session=session
      checkpoint?.('session',{tabId:id,...(session.lastSessionId?{sessionId:session.lastSessionId}:{})})
    })
    if (!consumed) throw new Error('Issue session did not start')
    if (pending.tabId && pending.session && managedTabs.get(pending.tabId)?.session === pending.session && current())
      automationCloses.started(pending.tabId, pending.session, rule, { kind:'delivery' }, prompt)
    return {deliveryBranch:branch}
  } catch (error) {
    if (error instanceof AutomationLaunchRefused) throw new Error('Check issue worktree and session')
    throw error
  } finally {
    if (cli === 'copilot') setPendingSessionCreations(pendingSessionCreations - 1)
    pendingAutomaticLaunches.delete(pending)
    broadcastState()
  }
}

/** Starts one review of a new pull request, in its own worktree of the default branch. It never contains the pull request's code. */
export async function launchPullReview(rule:AutomationRule, choice:CliRun, event:AutomationEvent, authorized:()=>boolean, reserve:(worktreeName:string)=>void, recheck:()=>Promise<void>, context:CheckoutContext) {
  const { projectId, repository } = rule
  const { cli } = choice
  const number = pullRequestNumber(repository, event.key)
  const title = 'Review PR #' + number
  const current = () => authorized() && !shuttingDown() && !migrationService?.exclusive
  const project = desktopConfig.profiles.find(p => p.id === projectId)
  if (!project) throw new AutomationLaunchRefused('Select an existing project for this rule', 'rule')
  /** What passes by itself. It is checked first, so waiting for a slot never starts a WSL distribution. */
  const free = () => {
    checkRuleEnabled(cli)
    if (!current()) throw new AutomationLaunchRefused('Automatic work is paused or busy')
    checkAutomationCapacity(projectId)
    if (!project.wsl && cli === 'copilot' && copilotBeingReplaced) throw new AutomationLaunchRefused(COPILOT_MAINTENANCE_BLOCKS_SESSIONS, undefined, undefined, true)
  }
  free()
  const runner = project.wsl ? null : await meetingGitRunner(context).catch(error => { throw ruleRefused(error) })
  if (!project.wsl && !runner) throw ruleRefused(new RuleRefusal('git'))
  let start: string
  try {
    const found = runner ? await checkLocalReview(projectId, choice, event, runner, context) : await checkWslReview(projectId, choice, event, title, context)
    if (found.repository !== repository) throw new RuleRefusal('origin')
    start = found.start
  } catch (error) {
    if (error instanceof AutomationLaunchRefused) throw error
    throw ruleRefused(error)
  }
  // Missing identity prevents automatic closing, not the already authorized review.
  const source = async () => {
    const result = await projectSource(projectId, repository, rule.owner)
    if (result.owner !== rule.owner) throw new Error('Review source changed')
    return result.api
  }
  const account = await source().then(api => api('user')).catch(() => null) as { id?: number } | null
  const viewer = account?.id
  const marker = viewer && Number.isSafeInteger(viewer) && viewer > 0 ? 'desktop-review:' + randomUUID().replaceAll('-', '') : undefined
  const prompt = pullReviewPrompt(choice, repository, event.key, marker)
  // The checks can take a while. The pull request must still be the one that was chosen, open and ready.
  await recheck()
  free()
  const pending = beginAutomaticLaunch(projectId)
  setPendingSessionCreations(pendingSessionCreations + 1)
  // From here on a worktree may exist, so nothing is refunded or tried again by itself.
  try {
    const name = worktreeNameFor(title)
    reserve(name)
    let consumed = false
    const initialArgs = (file:string) => {
      if (consumed || !current()) throw new LaunchBlocked('Pull request review cancelled')
      consumed = true
      return interactivePromptArgs(cli, prompt, file)
    }
    const onCreated = (id:string, session:PtySession) => {
      pending.tabId = id
      pending.session = session
      reviewRuns.set(id, { session, projectId, worked:false, finished:false })
    }
    const verify = (at:{ repository:string; head:string; branch:string }) => {
      if (!current() || at.repository !== repository || at.head !== start || at.branch !== name) throw new Error('The review worktree changed')
    }
    const started = Date.now()
    if (runner) await startLocalReview(projectId, choice, title, name, start, runner, { current, initialArgs, onCreated, verify, context })
    else await startWslReview(project, choice, title, name, start, { current, initialArgs, onCreated, verify, context }, recheck)
    if (!consumed) throw new Error('The review session did not start')
    if (marker && viewer && pending.tabId && pending.session && managedTabs.get(pending.tabId)?.session === pending.session && current())
      automationCloses.started(pending.tabId, pending.session, rule, { kind:'review',
        verify: async valid => hasRuleReview(await source(), { repository, number, viewer, marker, started }, valid) }, prompt)
    return { worktreeName:name }
  } catch (error) {
    void writeAppLog('A pull request review did not start: ' + (error instanceof CheckoutFailure ? error.message : 'Check the review worktree and session.')).catch(() => {})
    if (error instanceof AutomationLaunchRefused) throw new Error('Check the review worktree and session')
    throw error
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
    pendingAutomaticLaunches.delete(pending)
    broadcastState()
  }
}
