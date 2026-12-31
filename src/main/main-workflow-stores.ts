/**
 * Workflow stores and what they report: follow-ups, Linux reviews, review reservations, reviewer area sweeps,
 * starting a PR loop from chat, and the views of deliveries and follow-ups.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { workspaceReviewerList } from './reviewer-settings.js'
import { requireEnabledReviewers } from './main-cli-policy.js'
import {
  type FollowupGrant,
  WorkflowFollowups,
} from './workflow-followups.js'
import { QueueBlocked } from './pr-review-queue.js'
import {
  endedReviewNote,
  refreshReviewCheckout,
  removeReviewerAreaDetailed,
  type ReviewerAreaRemovalResult,
  verifyReviewerPolicy,
} from './pr-review-launch.js'
import {
  githubCliApi,
  GithubReadFailed,
  githubRemoteRepository,
} from './workflow-github.js'
import { distributionRunning } from './wsl-process.js'
import { LinuxReviewJobs } from './wsl-workflow-reviews.js'
import { wslKey } from './wsl-location.js'
import { REVIEW_TIER_LABEL } from './tiered-review-settings.js'
import { ReviewReservations } from './pr-review-reservations.js'
import { verifyWorkflowCheckout } from './workflow-checkout.js'
import { WorkflowStore } from './workflow-store.js'
import { existsSync } from 'node:fs'
import {
  join,
  resolve,
} from 'node:path'
import {
  app,
  clipboard,
  dialog,
} from 'electron'
import type { PtySession } from './pty-session.js'
import { recoverSweptReviewerCredentials } from './pr-temp-reviewers.js'
import { taskPasteSequence } from './session-task.js'
import { clearVerificationCopies } from './pr-verification-session.js'
import type { MeetingResponse } from './meeting-session.js'
import type { DesktopSessionTab } from './types.js'
import {
  meetingPromptSettled,
  meetingReader,
} from './main-meeting-delivery.js'
import {
  confirmWslAction,
  meetingRoster,
  reviewSettings,
} from './main-wsl-meetings.js'
import { reviewerCapacityError } from './main-meeting-reviewers.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  managedTabs,
  sessionOutputSequences,
  shuttingDown,
} from './main-state.js'
import { gitTrustStore } from './main-git-runtime.js'
import {
  automaticProjectReady,
  automaticTurnLimit,
  automaticTurns,
  projectSource,
  taskContext,
  workflowsPaused,
  workflowViews,
} from './main-automation.js'
import {
  endAutomatic,
  followupPermission,
  followupReady,
  followupTab,
  interruptAutomatic,
  linuxTabProfile,
  promptHash,
  watchLinuxPrompt,
  workflowDestinationBlocked,
} from './main-followups.js'
import {
  currentRunReviewLaunchIds,
  isReviewerTask,
  knownReviewerSessionIds,
  lookupReservedTaskSession,
  purgeResolvedLegacyReviewerSession,
  reportingReviews,
  reviewerAreaBase,
  reviewerTasks,
  reviewLaunches,
  runningReviews,
  sameRealPath,
  unverifiedProvenanceLaunchIds,
  validReviewerTask,
} from './main-reviewer-tasks.js'
import {
  linuxPullReserved,
  reviewCandidates,
  ruleReviewsNewPulls,
  startPrReview,
  startTieredPrReview,
} from './main-review-launch.js'
import {
  heldInput,
  inputTransitionPending,
  promptDrafts,
} from './main-session-names.js'
import {
  desktopRecipient,
  promptRelay,
  reserveWslReceipt,
  sendSessionTask,
  wslPasteLanded,
  wslPasteReadyToEnter,
} from './main-desktop-sends.js'
import { notePromptInput } from './main-prompt-input.js'
import {
  broadcastState,
  ensurePrLoopPosts,
  githubPollBudget,
  linuxProof,
  meetingGitRunner,
  meetingHub,
  meetingOutbox,
  meetingReviewers,
  openReviewQueue,
  persistConfig,
  tempReviewers,
  writeAppLog,
  wsl,
} from './main.js'
import {
  configRecoveryHold,
  configWritesBlocked,
  deliveryError,
  deliveryJournal,
  desktopConfig,
  followups,
  legacyTabSanitizationUnflushed,
  linuxReviews,
  mainWindow,
  migrationService,
  prPosts,
  reservations,
  setDeliveryError,
  setFollowupError,
  setFollowups,
  setLegacyTabSanitizationUnflushed,
  setLinuxReviews,
  setReservations,
  setWorkflowNotice,
  setWorkflowStore,
  startupConfigPending,
  workflowError,
  workflowNotice,
  workflowStore,
} from './main-variables.js'
import { taskStoreUnavailable } from './main-automation-launch.js'
import { preparingUpdate } from './main-ipc-settings.js'

export function operationNotice(message: string): void {
  setWorkflowNotice(message)
  broadcastState()
}

let followupOpening: Promise<WorkflowFollowups> | null = null

/** Held keystrokes belong to the person. Never append them to an unsubmitted paste or a new session. */
export async function releaseLinuxTyping(held:string[], replay?: (input:string)=>void) {
  if (replay) {
    for (const input of held) replay(input)
    return
  }
  setWorkflowNotice('The Linux follow-up stopped. Inspect and clear any unsent automatic prompt before continuing.')
  broadcastState()
  // Offer plain text only, without terminal commands, navigation sequences or a trailing submission.
  const text=held.join('').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\r\n?/g,'\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'').replace(/\n+$/,'')
  if (!text) return
  const options:Electron.MessageBoxOptions={
    type:'question',title:'Recover unsent typing',message:'Copy your unsent typing to the clipboard?',
    detail:'The Linux follow-up stopped before your typing could be delivered. Clear any automatic prompt and check the copied text before submitting it. Editing keys are omitted.',
    buttons:['Discard typing','Copy text'],defaultId:1,cancelId:0,noLink:true,
  }
  const result=mainWindow && !mainWindow.isDestroyed() ? await dialog.showMessageBox(mainWindow,options) : await dialog.showMessageBox(options)
  if (result.response===1) clipboard.writeText(text)
}

export async function sendLinuxFollowup(controller:WorkflowFollowups,delivery:{id:string;text:string},grant:FollowupGrant,
  pr:import('./workflow-github.js').GithubSnapshot,tab:DesktopSessionTab,session:PtySession):Promise<'sent'|'busy'> {
  const id=tab.id, draft=promptDrafts.get(id), journal=deliveryJournal, store=workflows()
  if (!grant.owner || !draft || !store || !journal || !followupReady(grant)) return 'busy'
  const recipient=desktopRecipient(tab)
  const relay=promptRelay(tab)
  if (!relay || !recipient) return 'busy'
  const current=()=>controller.authorized(grant) && !!linuxTabProfile(tab,session) && !meetingHub.meetingOf(id)
    && promptRelay(tab)===relay && desktopRecipient(tab)===recipient && !workflowDestinationBlocked(recipient)
    && store.active(grant.sessionId)?.id===grant.taskId && !inputTransitionPending(id)
  const verify=async()=>{
    const fresh=await controller.linuxPullMetadata(grant)
    if (!fresh.open || fresh.head!==pr.head || fresh.base!==pr.base || fresh.author!==pr.author
      || fresh.baseBranch!==pr.baseBranch || fresh.branch!==pr.branch || fresh.headRepository!==pr.headRepository) throw new Error('PR changed.')
    return linuxProof(tab,session,pr)
  }
  const proof=await verify()
  if (proof.activity!=='idle' || !current() || !followupReady(grant)) return 'busy'
  const initial=await relay.probe({fresh:true})
  if (!initial?.idle || initial.userMessages===undefined || !current() || !followupReady(grant)) return 'busy'
  const paste=taskPasteSequence(delivery.text)
  if (!journal.begin(delivery.id,current)) return 'busy'
  const held:string[]=[]
  let submitted=false
  heldInput.set(id,held)
  const timer=setTimeout(()=>interruptAutomatic(grant),automaticTurnLimit(grant))
  timer.unref()
  automaticTurns.set(id,{deliveryId:delivery.id,proofOwner:proof.owner,afterOffset:proof.offset,grant,session,timer,stopping:false,authorized:current,digest:promptHash(paste.slice(6,-6))})
  try {
    store.submitted(grant.sessionId,grant.projectId,delivery.text,taskContext(tab))
    draft.note(paste)
    session.write(paste)
    const deadline=Date.now()+1500
    while (!wslPasteLanded(session,delivery.text)) {
      if (Date.now()>=deadline || heldInput.get(id)!==held || automaticTurns.get(id)?.deliveryId!==delivery.id)
        throw new Error('Could not confirm the Linux follow-up text.')
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    const beforeEnter=await verify()
    const status=await relay.probe({fresh:true})
    const run=automaticTurns.get(id)
    if (run?.deliveryId!==delivery.id || run.stopping || !current() || heldInput.get(id)!==held
      || beforeEnter.owner!==proof.owner || beforeEnter.offset!==proof.offset || beforeEnter.activity!=='idle'
      || !status?.idle || status.offset!==initial.offset || status.userMessages!==initial.userMessages
      || !wslPasteReadyToEnter(id,session,delivery.text,draft))
      throw new Error('Linux prompt changed before submission.')
    const output=sessionOutputSequences.get(id)??0
    session.write('\r')
    submitted=true
    draft.note('\r')
    draft.commandOpensNoDialog()
    // Reserve this Enter before replaying keys. The next question may arrive
    // before the Linux history shows the follow-up, so it needs a separate receipt.
    reserveWslReceipt(draft,relay,recipient,output,status.userMessages)
    void watchLinuxPrompt(id,session,delivery.id,proof.offset,proof.owner)
    return 'sent'
  } catch(error) {
    if (automaticTurns.get(id)?.deliveryId===delivery.id) endAutomatic(id,false)
    throw error
  } finally {
    const owned=heldInput.get(id)===held
    if (owned) heldInput.delete(id)
    const replay=owned && submitted && linuxTabProfile(tab,session) && automaticTurns.get(id)?.deliveryId===delivery.id
    if (held.length || !submitted) void releaseLinuxTyping(held,replay ? input=>{notePromptInput(id,input);quoteTrust.get(session)?.noteInput(input);session.write(input)} : undefined)
      .catch(()=>{ setWorkflowNotice('Could not copy the unsent typing. Check the Linux prompt.');broadcastState() })
  }
}

export function followupViews(): FollowupGrant[] {
  try { if(followups?.failed)setFollowupError('Automatic follow-ups stopped after a storage failure. Restart Desktop to recover.'); return followups?.list()??[] }
  catch { setFollowupError('Follow-up history is unavailable; automatic work is disabled.');followups?.stop();return [] }
}

/**
 * A review loop ends when its PR is merged or closed; nothing is posted after that (the post path checks the PR is
 * open). The person is told if it merged at a head the loop had not approved, or with the last review's findings open.
 */
export async function reportEndedReviews():Promise<void>{
  for(const grant of followups?.list()??[]){
    if(grant.role!=='reviewer')continue
    if(grant.enabled){runningReviews.add(grant.id);continue}
    if(!runningReviews.has(grant.id))continue
    if(grant.health!=='closed'){runningReviews.delete(grant.id);continue}
    if(reportingReviews.has(grant.id))continue
    reportingReviews.add(grant.id)
    try{
      const pull=await (await githubCliApi(app.getPath('userData')))(`repos/${grant.repository}/pulls/${grant.number}`).catch(()=>null)
      const note=endedReviewNote(grant.number,pull,(prPosts?.list()??[]).filter(r=>r.grantId===grant.id&&r.state==='posted'))
      // A failed or unclear read is no answer: the next pass (within a minute) asks GitHub again.
      if(!note)continue
      runningReviews.delete(grant.id)
      setWorkflowNotice(note);broadcastState()
    }finally{reportingReviews.delete(grant.id)}
  }
}

/** Which review owns which reviewer folder and worktree (pr-review-reservations.ts). */
export function reviewReservations():ReviewReservations|null{
  if(typeof app.isReady==='function'&&!app.isReady())return null
  try{return (reservations ?? setReservations(new ReviewReservations(join(app.getPath('userData'),'pr-review-reservations.json'))))}catch{return null}
}
export let sweeping=false
/**
 * A review that ended (merged, closed, stopped, or a start that failed) and whose tab is gone leaves its worktree in
 * the person's project, its ref, its Copilot home and a dead session's token: remove them, by the record that says
 * they are this desktop's. A worktree with changes is kept for the person, and said so once.
 */
export async function sweepReviewerAreas():Promise<void>{
  const store=reviewReservations()
  if(!store||sweeping)return
  sweeping=true
  try{
    for(const record of store.list()){
      // A kept worktree is the person's until they remove it; then its ref and folder go, and the PR can be reviewed again.
      // A kept folder a clean removal left behind (`detachedAt`: only deleting it failed) is not the person's: it is tried again here.
      // However, if a kept record still has a pending rotated Codex credential (`codexAuthSync`), retry syncing it first.
      if(reviewLaunches.has(record.launchId))continue
      const temporary=record.reviewer.startsWith('temp:')
      if(!temporary&&record.kept&&!record.codexAuthSync&&record.detachedAt===undefined&&existsSync(record.checkout))continue
      if(unverifiedProvenanceLaunchIds.has(record.launchId)){
        if(!record.taskId){
          unverifiedProvenanceLaunchIds.delete(record.launchId)
        }else{
          const retryLookup=lookupReservedTaskSession(record.taskId)
          if(retryLookup.status==='failed')continue
          if(retryLookup.status==='resolved'){
            knownReviewerSessionIds.add(retryLookup.sessionId)
            if(await purgeResolvedLegacyReviewerSession(retryLookup.sessionId)){
              setLegacyTabSanitizationUnflushed(true)
              await persistConfig().catch(()=>{})
            }
            if(legacyTabSanitizationUnflushed||configWritesBlocked||configRecoveryHold)continue
          }
          unverifiedProvenanceLaunchIds.delete(record.launchId)
        }
      }
      if(!currentRunReviewLaunchIds.has(record.launchId)&&!record.reviewer.startsWith('temp:')&&!record.reviewer.startsWith('meeting:')){
        if(startupConfigPending||legacyTabSanitizationUnflushed||configWritesBlocked||configRecoveryHold)continue
      }
      if(tempReviewers.list().some(g=>g.stage!=='ended'&&[...g.requiredSeats.values()].some(s=>s.launchId===record.launchId)))continue
      if(meetingReviewers.holdsLaunch(record.launchId))continue
      const grant=record.taskId?followups?.list().find(g=>g.taskId===record.taskId&&g.role==='reviewer'):undefined
      if(grant?.enabled)continue
      const open=[...managedTabs.values()].some(({session})=>session.sessionCwd&&sameRealPath(session.sessionCwd,record.checkout))
      if(open)continue
      // A locked verification copy may have outlived the reviewer. The dirty checkout stays untouched.
      if(temporary&&resolve(record.root)===resolve(reviewerAreaBase(),record.launchId)){
        if(!await clearVerificationCopies(record.root))await writeAppLog('Could not remove temporary PR verification copies. Will retry.').catch(()=>{})
      }
      if(temporary&&record.kept&&!record.codexAuthSync&&record.detachedAt===undefined&&existsSync(record.checkout))continue
      const credOutcome = await recoverSweptReviewerCredentials(record, store)
      if (credOutcome === 'retry-sync') continue
      if (record.kept && record.detachedAt === undefined && existsSync(record.checkout)) continue
      const removal=await removeReviewerAreaDetailed(record,await meetingGitRunner(),record.detachedAt!==undefined?{detachedAt:record.detachedAt,folderRetries:1}:undefined).catch(():ReviewerAreaRemovalResult=>({outcome:'kept',reason:'git-failed'}))
      if(record.taskId)reviewerTasks.delete(record.taskId)
      if(removal.outcome==='removed')await store.release(record.launchId)
      else if(removal.reason==='detached')await store.keep(record.launchId,removal.detachedAt)
      else if(record.detachedAt!==undefined&&removal.reason==='dirty'){await store.undetach(record.launchId);setWorkflowNotice(`Files were saved in the leftover review folder of PR #${record.number}, so it was kept: ${record.checkout}. Look at it, then delete the folder.`);broadcastState()}
      else if(!record.kept){await store.keep(record.launchId);setWorkflowNotice(`The review worktree of ${record.repository.startsWith('meeting/')?`meeting ${record.repository.slice(8)}`:`PR #${record.number}`} has changes, so it was kept: ${record.checkout}. Look at it, then remove it with git worktree remove.`);broadcastState()}
    }
  }finally{sweeping=false}
}

export function openLinuxReviews() {
  if (linuxReviews) return linuxReviews
  const tasks=workflows()
  if (!tasks) throw new Error('Task storage is unavailable.')
  const profile=(id:string)=>desktopConfig.profiles.find(p=>p.id===id)
  const jobs=new LinuxReviewJobs(join(app.getPath('userData'),'linux-reviews.sqlite'),{
    tasks,budget:githubPollBudget,source:projectSource,paused:workflowsPaused,changed:()=>broadcastState(),
    async project(id) {
      const p=profile(id)
      if (p?.wsl) requireEnabledReviewers(workspaceReviewerList(p, desktopConfig.reviewerEntries).entries)
      if (!p?.wsl || !await distributionRunning(p.wsl)) throw new Error('Start the original WSL distribution before reviewing.')
      const target=p.wsl
      const settings=reviewSettings(p)
      const {reviewers}=await meetingRoster(p,true)
      return {workspace:wslKey(target),settings,client:()=>wsl.forProfile(id),reviewer:()=>wsl.reviewer(target,()=>{}),
        checkReviewers: () => requireEnabledReviewers(reviewers),
        reviewers:reviewers.map(seat=>{
          const {model,reasoningEffort}=seat.cli==='copilot'?seat.launch:seat.config
          return {id:seat.id,cli:seat.cli,...(model?{model}:{}),...(reasoningEffort?{reasoningEffort}:{})}
        })}
    },
    allowed(id,workspace,settings) {
      const p=profile(id)
      return !!p?.wsl && wslKey(p.wsl)===workspace && (settings===undefined || reviewSettings(p)===settings)
        && !workflowsPaused(id) && !preparingUpdate && !shuttingDown() && !migrationService?.exclusive
    },
    // Linux standalone jobs run their configured reviewers in sequence, holding one slot.
    reviewerCapacityError: count => reviewerCapacityError(1, count),
    capacity(id,repo,number) {
      const grants=followups?.list().filter(g=>g.enabled)??[]
      return automaticProjectReady(id)
        && grants.length+tempReviewers.activeCount()*2+jobs.count() <= (jobs.has(repo,number)?5:4)
        && !linuxPullReserved(repo,number,grants)
    },
    async confirm(id,url,body,current) {
      const p=profile(id)
      return !!p?.wsl && await confirmWslAction(p,'Post this Linux review comment?',url+'\n'+body,current)
    },
  })
  setLinuxReviews(jobs)
  const tick=()=>{if (!shuttingDown())void jobs.tick().catch(()=>{setWorkflowNotice('Check Linux review storage in Tasks.');broadcastState()})}
  setInterval(tick,60_000).unref()
  tick()
  return jobs
}

/**
 * "review PR 287" / "watch PR 286 and fix the review feedback", typed by the person in a Copilot tab. A review starts in
 * the background (cloning and launching outlast the helper's request) and reports back in that tab's task notice; a fix
 * loop starts here, for this conversation's task, with the person's own account as the reviewer whose feedback counts.
 */
export async function startPrLoopFromChat(tab:DesktopSessionTab,sessionId:string,asked:import('./pr-loop-request.js').PrLoopRequest):Promise<MeetingResponse>{
  const profile=desktopConfig.profiles.find(candidate=>candidate.id===tab.workspaceProfileId)
  if (profile?.wsl) return {ok:false,message:'Use pr-start from the original WSL conversation.'}
  const runner=await meetingGitRunner()
  const tierSettings = profile?.tieredReview ?? desktopConfig.tieredReview
  const tiered = asked.kind === 'review' && tierSettings.tier !== 'existing'
  let repository=asked.repository
  if(!repository){
    if(!profile||profile.general||!runner)return {ok:false,message:'Name the PR by its URL: this conversation is not in a project with a GitHub origin.'}
    const origin=await runner.run({cwd:profile.path,args:['remote','get-url','origin'],kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null)
    repository=origin&&origin.exitCode===0?githubRemoteRepository(origin.stdout.toString('utf8').trim()):null
    if(!repository)return {ok:false,message:'Name the PR by its URL: this project\'s origin is not a github.com repository.'}
  }
  const api=await githubCliApi(app.getPath('userData')).catch(()=>null)
  if(!api)return {ok:false,message:'GitHub CLI is not available; install it and sign in.'}
  if(asked.kind==='review'&&asked.number===null){
    // "review my PR": the person's own open PR here. Several: they choose. None: like /review-pr, wait for the next one.
    if(!profile||profile.general)return {ok:false,message:'Ask from a Copilot tab in the project whose pull request should be reviewed.'}
    let listing:import('./pr-review-queue.js').QueueListing
    try{listing=await reviewCandidates(profile.id,tiered)}catch(error){return {ok:false,message:`GitHub did not list the pull requests: ${error instanceof Error?error.message:'unknown error'}`}}
    const mine=listing.pulls.filter(pull=>pull.reason===null)
    if(mine.length>1)return {ok:true,message:`You have ${mine.length} open pull requests here that can be reviewed: ${mine.slice(0,20).map(pull=>`#${pull.number} ${pull.title}`).join('; ')}. Tell the person to say which one, for example "review PR ${mine[0]!.number}".`}
    if(mine.length===1){asked={...asked,number:mine[0]!.number}}
    else{
      if (tiered) return { ok: false, message: 'No open pull request of yours is available for a tiered review in this workspace.' }
      try{await (await openReviewQueue()).enable(profile.id,repository);broadcastState()}
      catch(error){return {ok:false,message:`No open pull request of yours here can be reviewed now, and new ones could not be watched: ${error instanceof Error?error.message:'unknown error'}`}}
      return {ok:true,message:`No open pull request of yours in ${repository} can be reviewed now, so the desktop waits for the next one: each new PR of yours here gets a sandboxed review loop in its own tab as it opens. Say "stop reviewing new PRs" to turn that off.`}
    }
  }
  if(asked.kind==='fix'&&asked.number===null){
    // "fix my PR": the PR of the branch this conversation is on, read from its own folder.
    const folder=managedTabs.get(tab.id)?.session.sessionCwd
    if(!folder||!runner)return {ok:false,message:'This conversation has no project folder; name the PR by its number.'}
    const read=async(args:string[]):Promise<string|null>=>{const result=await runner.run({cwd:folder,args,kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null);return result&&result.exitCode===0?result.stdout.toString('utf8').trim():null}
    const branch=await read(['symbolic-ref','--quiet','--short','HEAD']),own=githubRemoteRepository(await read(['remote','get-url','origin'])??'')
    if(!branch||!own)return {ok:false,message:'This conversation\'s folder is not on a branch of a github.com repository; name the PR by its number.'}
    const pulls=await api(`repos/${own}/pulls?state=open&head=${encodeURIComponent(`${own.split('/')[0]}:${branch}`)}&per_page=10`).catch(()=>null)
    const found=Array.isArray(pulls)?pulls.filter((pull):pull is {number:number}=>Number.isSafeInteger((pull as {number?:unknown})?.number)):[]
    if(found.length!==1)return {ok:false,message:found.length?`Branch ${branch} has ${found.length} open pull requests; name one by its number.`:`Branch ${branch} has no open pull request in ${own} yet. Create it first, or name the PR by its number.`}
    repository=own;asked={...asked,number:found[0]!.number}
  }
  const number=asked.number as number,url=`https://github.com/${repository}/pull/${number}`
  if (tiered) {
    if (!profile || profile.general) return { ok: false, message: 'Start a tiered review from the workspace that owns the PR.' }
    try {
      await startTieredPrReview(url, profile, tierSettings)
      return { ok: true, message: `Started a ${REVIEW_TIER_LABEL[tierSettings.tier]} review of PR #${number}. The assigned providers receive the PR diff and relevant code for analysis. Track the run and results in Tasks.` }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The tiered review could not start.' }
    }
  }
  if(asked.kind==='review'){
    // A PR asked for by number that GitHub does not know yet (it is being created in another tab) is waited for.
    const exists=await api(`repos/${repository}/pulls/${number}`).then(()=>true,(error:unknown)=>error instanceof GithubReadFailed&&error.status===404?false:true)
    if(!exists){
      if(!profile||profile.general||!runner)return {ok:false,message:`PR #${number} does not exist in ${repository} yet.`}
      // Waited for only in a project of that repository: the queue starts it from this project's own listing.
      const origin=await runner.run({cwd:profile.path,args:['remote','get-url','origin'],kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null)
      if(!origin||origin.exitCode!==0||githubRemoteRepository(origin.stdout.toString('utf8').trim())!==repository.toLowerCase())
        return {ok:false,message:`PR #${number} does not exist in ${repository} yet, and this project is not that repository; ask again from its project once the PR is open.`}
      try{await (await openReviewQueue()).expect(profile.id,repository,number);broadcastState()}
      catch(error){return {ok:false,message:`PR #${number} does not exist yet, and could not be waited for: ${error instanceof Error?error.message:'unknown error'}`}}
      return {ok:true,message:`PR #${number} does not exist in ${repository} yet. The desktop checks every thirty seconds for the next hour and starts its review as soon as it opens. ${ruleReviewsNewPulls(repository)?'An Automation rule reviews other new pull requests there.':'After the review starts, Desktop also reviews new pull requests of yours in this project. Say "stop reviewing new PRs" to turn off discovery.'}`}
    }
    void startPrReview(url,profile?.id).then(async({profileId})=>{
      setWorkflowNotice(`Review loop started for PR #${number}.`)
      // Like /review-pr's Stage C: once a review started, the next new PRs of the project it used are reviewed too.
      try{await (await openReviewQueue()).enable(profileId,repository!)}catch(error){setWorkflowNotice(workflowNotice + (error instanceof QueueBlocked?` ${error.message}`:' New pull requests could not be watched: GitHub did not list them.'))}
      broadcastState()
    },(error:unknown)=>{setWorkflowNotice(`The review of PR #${number} did not start: ${error instanceof Error?error.message:'unknown error'}`);broadcastState()})
    return {ok:true,message:`Starting a sandboxed review of ${url} in a new tab. It posts its review on the PR and reviews again when the author pushes or replies; you confirm any approval. ${ruleReviewsNewPulls(repository)?'An Automation rule reviews other new pull requests there.':'Once it starts, new pull requests in that project are reviewed the same way as they open (say "stop reviewing new PRs" to turn that off).'} If it cannot start, the Tasks section says why.`}
  }
  try{
    const controller=await openFollowups(),store=workflows()
    const task=store?.active(sessionId)
    if(!task)return {ok:false,message:'This conversation has no tracked task, so there is nothing for a fix loop to continue. Ask again in a new message.'}
    const me=await (await githubCliApi(app.getPath('userData')))('user') as {login?:unknown}
    if(!me||typeof me.login!=='string')return {ok:false,message:'GitHub CLI is not signed in.'}
    const existing=controller.list().find(g=>g.enabled&&g.taskId===task.id)
    if(existing)return {ok:false,message:`This conversation already has a ${existing.role==='author'?'fix loop':'follow-up'} for ${existing.repository} #${existing.number}. Stop it in Tasks first.`}
    const grant=await controller.enroll(task.id,url,[me.login],false,false,{role:'author',includeExisting:true})
    workflows()?.link(grant.sessionId,{pullUrl:url});broadcastState()
    return {ok:true,message:`The fix loop is on for ${url}. Desktop continues this conversation whenever new review feedback from ${me.login} arrives (feedback already on the PR comes first); reply on threads with pr-reply, starting each reply with the marker. It ends when you confirm an approval of the PR's current head, or when the PR is merged or closed.`}
  }catch(error){return {ok:false,message:`The fix loop did not start: ${error instanceof Error?error.message:'unknown error'}`}}
}

export function followupDefaultViews():import('./workflow-followups.js').FollowupDefault[]{
  try{return followups?.defaults()??[]}catch{setFollowupError('Project follow-up defaults are unavailable; automatic work is disabled.');followups?.stop();return []}
}

export async function openFollowups():Promise<WorkflowFollowups> {
  if(followups)return followups
  if(followupOpening)return followupOpening
  followupOpening=(async()=>{
    if(!deliveryJournal||deliveryError||!workflows())throw new Error('Workflow storage is unavailable')
    const api: import('./workflow-github.js').GithubApi = async (path,paged) => (await githubCliApi(app.getPath('userData')))(path,paged)
    if(shuttingDown())throw new Error('Desktop is closing')
    await ensurePrLoopPosts().catch(()=>{})
    const controller=new WorkflowFollowups(join(app.getPath('userData'),'workflow-followups.sqlite'),{
      api,budget:githubPollBudget,source:projectSource,journal:deliveryJournal,projectAvailable:id=>desktopConfig.profiles.some(profile=>profile.id===id),
      postsSettled:id=>prPosts?.settled(id)??false,
      externalReviewerActive:(repo,num)=>tempReviewers.activeForPull(repo,num)!==null || !!linuxReviews?.has(repo,num),
      externalActiveSources:()=>tempReviewers.activeCount()*2+(linuxReviews?.count()??0),
      complete:(task,snapshot,grant)=>{
        const store=workflows(),current=store?.active(task.sessionId)
        if(!store||snapshot.open||snapshot.merged!==true||current?.id!==task.id||current.assignmentId!==task.assignmentId||current.scopeRevision!==task.scopeRevision)throw new Error('Task changed before verified merge completion')
        store.mergeCompleted(task.id,grant.repository,grant.number,snapshot.head,snapshot.base)
      },task:id=>workflowViews().find(task=>task.id===id)??null,permissionKey:followupPermission,
      verifyRepository:async(task,pr,role)=>{
        const tab=followupTab(task)
        if (tab?.wslDistro) {
          const session=managedTabs.get(tab.id)?.session
          if (!session || role==='reviewer' || !followupPermission(task)) throw new Error('Verify the WSL task and session first.')
          await linuxProof(tab,session,pr)
          return
        }
        const folder=tab?managedTabs.get(tab.id)?.session.sessionCwd:null,runner=await meetingGitRunner()
        if(!folder||!runner)throw new Error('Open the local task checkout first')
        if(role==='reviewer'||isReviewerTask(task.id)){
          // The reviewer's clone has no branch: the desktop moves it to the PR's head while it is clean.
          const review=reviewerTasks.get(task.id)
          if(!review||!validReviewerTask(task.id,tab)||!sameRealPath(folder,review.area.checkout))throw new Error('The review session is not in its own checkout')
          await verifyReviewerPolicy(review.area,review.policy)
          const head=await refreshReviewCheckout(runner,review.area,review.origin,pr.head,review.number,pr.base)
          const grant=followups?.list().find(g=>g.enabled&&g.taskId===task.id&&g.role==='reviewer')
          if(grant)followups?.markCheckedOut(grant.id,head,pr.base)
          return
        }
        await verifyWorkflowCheckout(folder,pr,runner,gitTrustStore())
      },
      ready:followupReady,
      send:async(delivery,grant,snapshot)=>{
        const task=workflowViews().find(task=>task.id===grant.taskId),tab=task?followupTab(task):null,session=tab?managedTabs.get(tab.id)?.session:null
        if(tab?.wslDistro && session)return sendLinuxFollowup(controller,delivery,grant,snapshot,tab,session)
        if(!tab||!session||!meetingPromptSettled(tab.id))return 'busy'
        if((grant.role==='reviewer'||isReviewerTask(grant.taskId))&&!validReviewerTask(grant.taskId,tab))return 'busy'
        const ready=await session.prepareMeetingDelivery(grant.sessionId)
        if(!ready()||!controller.authorized(grant)||automaticTurns.has(tab.id)||meetingOutbox.inTurn(tab.id)||meetingOutbox.readyTabs().includes(tab.id)
          ||!automaticProjectReady(grant.projectId,tab.id))return 'busy'
        const result=sendSessionTask(tab.id,delivery.text,true,{
          beforePaste:()=>{
            const store=workflows()
            if(!store||store.active(grant.sessionId)?.id!==grant.taskId)return false
            if(!ready()||!controller.authorized(grant)||!deliveryJournal?.begin(delivery.id,()=>controller.authorized(grant)))return false
            store.submitted(grant.sessionId,grant.projectId,delivery.text)
            const timer=setTimeout(()=>{interruptAutomatic(grant);broadcastState()},automaticTurnLimit(grant));timer.unref()
            automaticTurns.set(tab.id,{deliveryId:delivery.id,grant,session,timer,stopping:false,authorized:()=>controller.authorized(grant)})
            meetingReader(tab.id).expectDesktopPrompt(delivery.text)
            return true
          },
          beforeEnter:()=>automaticTurns.get(tab.id)?.deliveryId===delivery.id&&controller.authorized(grant)&&managedTabs.get(tab.id)?.session===session&&!automaticTurns.get(tab.id)?.stopping,
          aborted:()=>{if(automaticTurns.get(tab.id)?.deliveryId===delivery.id)endAutomatic(tab.id,false)},
        })
        return result.result==='sent'?'sent':'busy'
      },interrupt:interruptAutomatic,changed:()=>{broadcastState();void reportEndedReviews().catch(()=>{})},
    })
    setFollowups(controller);setFollowupError(null);controller.start()
    // A project that had new-PR reviews on keeps them after a restart.
    void openReviewQueue().catch(()=>{})
    return controller
  })()
  try{return await followupOpening}finally{followupOpening=null}
}
export function workflows(): WorkflowStore | null {
  if (typeof app.isReady !== 'function' || !app.isReady() || workflowError) return null
  try { return (workflowStore ?? setWorkflowStore(new WorkflowStore(join(app.getPath('userData'), 'workflows.sqlite')))) }
  catch { taskStoreUnavailable(); return null }
}

export function deliveryViews(): import('./workflow-deliveries.js').WorkflowDelivery[] {
  try {
    return deliveryJournal?.list().map(row=>row.batch && row.state==='uncertain' && !followups?.canRetryBatch(row.scope,row.sessionId)
      ? {...row,retryUnavailable:true as const} : row) ?? []
  }
  catch { setDeliveryError('Handoff history is unavailable; automatic delivery is disabled.'); return [] }
}
