/**
 * Starting reviews: tiered reviews, PR reviews from chat or a rule, and the review queue.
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
  requireEnabledReviewers,
} from './main-cli-policy.js'
import type { FollowupGrant } from './workflow-followups.js'
import { QUEUE_FILE } from './pr-review-queue.js'
import {
  cloneForReview,
  firstReviewPrompt,
  makeReviewerArea,
  planReviewerArea,
  projectCredentialSettings,
  projectOrigin,
  removeReviewerAreaDetailed,
  reviewCandidateReason,
  type ReviewerAreaRemovalResult,
  writeReviewerPolicy,
} from './pr-review-launch.js'
import { DEFAULT_PR_MARKER } from './pr-loop-rules.js'
import {
  githubCliApi,
  githubRemoteRepository,
  parseGithubPullUrl,
  readGithubPull,
  readGithubPullMetadata,
} from './workflow-github.js'
import { distributionRunning } from './wsl-process.js'
import { wslCheckerContext } from './wsl-workflow-source.js'
import {
  localFolder,
  workspaceLabel,
  wslKey,
} from './wsl-location.js'
import {
  openTieredReviewStorage,
  prepareTieredInput,
  readTieredRevision,
  reviewDiffLocations,
  sameTieredRevision,
} from './tiered-review-input.js'
import { tieredProvider } from './tiered-review-provider.js'
import {
  REVIEW_TIER_LABEL,
  tieredReviewPlan,
  type TieredReviewSettings,
} from './tiered-review-settings.js'
import { existsSync } from 'node:fs'
import {
  basename,
  join,
  resolve,
} from 'node:path'
import { app } from 'electron'
import type { PtySession } from './pty-session.js'
import type { MeetingResponse } from './meeting-session.js'
import type { DesktopSessionTab } from './types.js'
import type { WorkspaceProfile } from './types.js'
import { meetingPromptSettled } from './main-meeting-delivery.js'
import {
  confirmWslAction,
  reviewSettings,
} from './main-wsl-meetings.js'
import {
  broadcastState,
  getModelCatalog,
  githubPollBudget,
  linuxProof,
  meetingGitRunner,
  openReviewQueue,
  otherCliResolution,
  tempReviewers,
  tieredReviews,
  wsl,
} from './main.js'
import {
  automations,
  desktopConfig,
  followups,
  linuxReviews,
  prPosts,
  reviewQueue,
  tabsState,
  workflowNotice,
} from './main-variables.js'
import {
  openFollowups,
  openLinuxReviews,
  reviewReservations,
  sweepReviewerAreas,
  workflows,
} from './main-workflow-stores.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  projectSource,
  taskContext,
  workflowsPaused,
} from './main-automation.js'
import {
  followupPermission,
  linuxTabProfile,
} from './main-followups.js'
import {
  clearDetachedReviewHold,
  currentRunReviewLaunchIds,
  knownReviewerSessionIds,
  reviewEnrollments,
  reviewerAreaBase,
  reviewerTasks,
  reviewLaunches,
} from './main-reviewer-tasks.js'
import {
  createSessionTab,
  wslSessionClient,
} from './main-session-start.js'
import { sendSessionTask } from './main-desktop-sends.js'

let tieredStorage: Promise<string> | undefined

function tieredReviewStorage(): Promise<string> {
  return tieredStorage ??= openTieredReviewStorage(app.getPath('userData')).catch(error => {
    tieredStorage = undefined
    throw error
  })
}

// Admit the entire tier together. A later per-seat refusal could silently lower coverage
// while still satisfying quorum. Once admitted, let the run finish with its original seats.
function enabledTierPlan(settings: TieredReviewSettings) {
  const plan = tieredReviewPlan(settings)
  requireEnabledReviewers(plan.reviewers)
  if (plan.checker) requireEnabledCli(plan.checker.cli)
  return plan
}

async function startLinuxTieredReview(profile:WorkspaceProfile,url:string,settings:TieredReviewSettings,owner?:string) {
  if (!profile.wsl || workflowsPaused(profile.id)) throw new Error('Resume automatic work in this WSL project.')
  const {repository}=parseGithubPullUrl(url)
  const source=await projectSource(profile.id,repository,owner,true)
  const current=()=>{
    const project=desktopConfig.profiles.find(p=>p.id===profile.id)
    if (!project?.wsl || wslKey(project.wsl)!==wslKey(profile.wsl!) || workflowsPaused(profile.id) || shuttingDown()
      || JSON.stringify(project.tieredReview??desktopConfig.tieredReview)!==JSON.stringify(settings))
      throw new Error('Linux project or review settings changed.')
  }
  current()
  const client=wsl.reviewer(profile.wsl,()=>{})
  let revision:import('./tiered-review.js').ReviewRevision|null=null
  const verify=async(signal:AbortSignal)=>{
    signal.throwIfAborted()
    current()
    const api=(await projectSource(profile.id,repository,source.owner)).api
    const fresh=await readTieredRevision(api,url)
    current()
    if (!revision || !sameTieredRevision(revision,fresh)) throw new Error('The PR changed during the review.')
    signal.throwIfAborted()
  }
  try {
    tieredReviews.start(profile.id,url,enabledTierPlan(settings),{
      async prepare(signal) {
        signal.addEventListener('abort',()=>client.close(),{once:true})
        try {
          revision=await readTieredRevision(source.api,url)
          if (!revision) throw new Error('Choose your own open PR in this Linux repository.')
          signal.throwIfAborted()
          const diff=await client.call({op:'tier-prepare',revision},current)
          return {revision,diff,locate:reviewDiffLocations(diff),
            checkerContext:wslCheckerContext(client,current),
            async dispose(){try{await client.call({op:'reviewer-close'})}finally{client.close()}}}
        } catch(error){client.close();throw error}
      },
      async verify(_,signal) { await verify(signal);return true },
      async run(entry,instruction,packet,signal) {
        await verify(signal)
        const {diff:_, ...other}=packet as {diff?:string}
        return client.call({op:'tier-run',entry,instruction,packet:other},current)
      },
    })
  } catch(error) { client.close();throw error }
}

export async function startTieredPrReview(url: string, profile: WorkspaceProfile, settings: TieredReviewSettings): Promise<void> {
  enabledTierPlan(settings)
  if (profile.wsl) return startLinuxTieredReview(profile,url,settings)
  if (profile.general || !desktopConfig.profiles.includes(profile) || shuttingDown()) throw new Error('Choose an open repository workspace')
  const pull = parseGithubPullUrl(url)
  const canonicalUrl = `https://github.com/${pull.repository.toLowerCase()}/pull/${pull.number}`
  const userData = app.getPath('userData')
  const root = await tieredReviewStorage()
  if (!desktopConfig.profiles.includes(profile) || shuttingDown()) throw new Error('Choose an open repository workspace')
  const run = tieredProvider({
    root,
    resolve: cli => otherCliResolution(cli),
    catalog: getModelCatalog,
  })
  tieredReviews.start(profile.id, canonicalUrl, enabledTierPlan(settings), {
    async prepare(signal) {
      const runner = await meetingGitRunner()
      signal.throwIfAborted()
      if (!runner) throw new Error('Git is unavailable')
      const origin = await runner.run({ cwd: localFolder(profile), args: ['remote', 'get-url', 'origin'], signal })
      const originUrl = origin.stdout.toString('utf8').trim()
      if (origin.exitCode !== 0 || githubRemoteRepository(originUrl) !== pull.repository.toLowerCase()) {
        throw new Error('The selected workspace must have this GitHub repository as its origin')
      }
      const api = await githubCliApi(userData, signal)
      const revision = await readTieredRevision(api, canonicalUrl)
      if (!revision) throw new Error('Tiered reviews require an open pull request with its head and base in this repository')
      return prepareTieredInput({ runner, root, origin: originUrl, revision, signal })
    },
    async verify(revision, signal) {
      return sameTieredRevision(revision, await readTieredRevision(await githubCliApi(userData, signal), canonicalUrl, false))
    },
    run,
  })
}

async function linuxOrigin(profile:WorkspaceProfile) {
  if (!profile.wsl || !await distributionRunning(profile.wsl)) throw new Error('Start the Linux distribution to review pull requests.')
  const result=await wsl.forProfile(profile.id).call({op:'review-revision'})
  const repo='problem' in result?null:githubRemoteRepository(result.repository)
  if (!repo) throw new Error('Check Linux Git, repository trust and the GitHub origin.')
  return repo
}

export async function linuxChatRequest(tab:DesktopSessionTab,profile:WorkspaceProfile,session:PtySession,
  request:Extract<import('./wsl-protocol.js').WslMeetingRequest,{command:'pr-start'}>,alive:()=>boolean):Promise<MeetingResponse> {
  const loop=request.loop
  // Scheduled and delivery tabs launch with reduced permissions. Compare the
  // saved project with itself across consent, keeping the launch profile intact.
  const project=linuxTabProfile(tab,session)
  if (!project?.wsl || !profile.wsl || project.id!==profile.id || wslKey(project.wsl)!==wslKey(profile.wsl))
    return {ok:false,message:'Verify the Linux Copilot conversation first.'}
  const location=wslKey(project.wsl)
  const settings=reviewSettings(project)
  const tier=project.tieredReview??desktopConfig.tieredReview
  const tierSettings=JSON.stringify(tier)
  const sessionId=tab.lastSessionId!
  const current=()=>{
    const live=linuxTabProfile(tab,session)
    return alive() && !!live?.wsl && wslKey(live.wsl)===location && reviewSettings(live)===settings && !workflowsPaused(profile.id)
      && JSON.stringify(live.tieredReview??desktopConfig.tieredReview)===tierSettings
  }
  try {
    if (loop.kind==='queue-off') return setReviewQueueFromChat(tab,false)
    const repository=await linuxOrigin(profile)
    if ('repository' in loop && loop.repository && loop.repository.toLowerCase()!==repository.toLowerCase()) throw new Error('Ask from the Linux project that owns this PR.')
    const source=await projectSource(profile.id,repository)
    const me=await source.api('user') as {login:string}
    let number='number' in loop?loop.number:null
    if (number===null && loop.kind!=='queue-on') {
      // An author loop may run alongside a reviewer. Still require an owned, same-repository PR.
      const listing=await reviewCandidates(profile.id,loop.kind==='fix' || tier.tier!=='existing')
      let mine=listing.pulls.filter(p=>!p.reason)
      if (loop.kind==='fix') {
        const client=await wslSessionClient(profile,tab.wslWorktree?.path,tab.id)
        const local=await client.call({op:'rule-worktree',cli:'copilot'})
        const matches=[]
        for (const candidate of mine.slice(0,20)) {
          const pr=await readGithubPullMetadata(source.api,repository,candidate.number)
          if (pr.head===local.head && pr.branch===local.branch) matches.push(candidate)
        }
        mine=matches
      }
      if (mine.length!==1) throw new Error('Name one open PR in a fresh message. To watch for new PRs, ask to review new PRs.')
      number=mine[0]!.number
    }
    const url='https://github.com/'+repository+'/pull/'+number
    const original=loop.kind==='fix'?workflows()?.active(sessionId):null
    const action=loop.kind==='fix'?'Continue this session automatically with existing and new review feedback from '+me.login+' on '+url+'?'
      :loop.kind==='queue-on'?'Automatically review and post comments on your new PRs in '+repository+'?'
      :tier.tier==='existing'?'Run Linux reviewers and post comments on '+url+' and its updates?'
      :'Share the diff and code with the configured '+REVIEW_TIER_LABEL[tier.tier]+' providers for '+url+'?'
    if (!current() || !await confirmWslAction(profile,action,'Linux GitHub account: '+me.login+'. Manage automatic work in Tasks.',current))
      throw new Error('Linux automation was not approved.')
    const proof=await linuxProof(tab,session)
    if (proof.offset!==request.offset || !current()) throw new Error('The conversation changed. Ask again.')
    if (loop.kind==='queue-on') {
      await (await openReviewQueue()).enable(profile.id,repository,source.owner,current)
      broadcastState()
      return {ok:true,message:'Watching new pull requests in '+repository+'. Say stop reviewing new PRs to disable discovery.'}
    }
    if (loop.kind==='review') {
      if (tier.tier!=='existing') await startLinuxTieredReview(profile,url,tier,source.owner)
      else {
        await openFollowups()
        await openLinuxReviews().start(profile.id,url,source.owner,current)
      }
      return {ok:true,message:'Track the Linux review in Tasks.'}
    }
    const controller=await openFollowups(),store=workflows()
    const revision=await readTieredRevision(source.api,url)
    if (!revision || !store || !current()) throw new Error('Check the open PR and active task.')
    const existing=store.active(sessionId)
    if (existing?.id!==original?.id || existing?.scopeRevision!==original?.scopeRevision)
      throw new Error('The tracked task changed. Ask again.')
    if (existing && !followupPermission(existing)) throw new Error('Verify the original, writable Copilot conversation.')
    const waiting=existing?.awaitingSubmission && existing.outcome==='unknown'
    if (existing && !waiting && !['working','ready'].includes(existing.outcome))
      throw new Error('Check the task in Tasks. Set it to working or ready before starting a fix loop.')
    // WSL tabs do not submit through the structured reporting path. The confirmed,
    // verified chat request is the first submission for an adopted conversation.
    const task=existing && !existing.awaitingSubmission ? existing
      :store.submitted(sessionId,profile.id,'Fix feedback for '+url,{...taskContext(tab),pullUrl:url})
    if (task.projectId!==profile.id || !followupPermission(task)) throw new Error('Verify the original, writable Copilot conversation.')
    const canEnroll=()=>{
      const active=store.active(sessionId)
      return current() && active?.id===task.id && ['working','ready'].includes(active.outcome)
    }
    await controller.enroll(task.id,url,[me.login],false,false,{role:'author',includeExisting:true,owner:source.owner,current:canEnroll})
    store.link(sessionId,{pullUrl:url})
    broadcastState()
    return {ok:true,message:'The Linux fix loop is watching '+url+'. Check feedback in Tasks. Ask the person before replying externally.'}
  } catch(error) {return {ok:false,message:error instanceof Error?error.message:'Check Linux sign-in and repository access.'}}
}

export async function startPrReview(url:string,profileId?:string,owner?:string,current=()=>true):Promise<{profileId:string}>{
  const project=desktopConfig.profiles.find(candidate=>candidate.id===profileId)
  if (project?.wsl) {
    await openFollowups()
    const jobs=openLinuxReviews()
    if (owner) await jobs.startQueued(project.id,url,owner,wslKey(project.wsl),current)
    else await jobs.start(project.id,url)
    return {profileId:project.id}
  }
  requireEnabledCli()
  if (owner) throw new Error('Restore the original Linux workspace.')
  const controller=await openFollowups(),runner=await meetingGitRunner(),store=reviewReservations()
  if(!runner)throw new Error('Git is not available')
  if(!prPosts)throw new Error('PR loops are unavailable')
  if(!store)throw new Error('Review records are unavailable')
  const pull=parseGithubPullUrl(url),api=await githubCliApi(app.getPath('userData'))
  const snapshot=await readGithubPull(api,pull.repository,pull.number,{checks:false})
  if(!snapshot.open)throw new Error('The pull request is closed')
  if(!snapshot.baseRepository||snapshot.headRepository.toLowerCase()!==snapshot.baseRepository.toLowerCase())throw new Error('A pull request from a fork cannot be reviewed here')
  const me=await api('user') as {id?:unknown}
  if(!me||snapshot.author!==me.id)throw new Error('Only your own pull requests can be reviewed here for now')
  let profile:WorkspaceProfile|null=null,origin=''
  // The project the person asked from comes first; any other project whose origin is the PR's repository will do.
  const choices=desktopConfig.profiles.filter(p => !p.wsl).sort((a,b)=>Number(b.id===profileId)-Number(a.id===profileId))
  for(const candidate of choices){try{origin=await projectOrigin(runner,candidate.path,pull.repository);profile=candidate;break}catch{/* not this project */}}
  if(!profile||profile.wsl)throw new Error('Add a project whose origin is this repository first')
  // The sandbox reads the project's Git directory: a credential kept there would be the reviewer's to read.
  const credentials=await projectCredentialSettings(runner,profile.path)
  if(credentials.length)throw new Error(`${profile.name}'s own Git config holds ${credentials.join(' and ')}, which the sandboxed reviewer could read. Move it to your global Git config or a credential manager, then ask again.`)
  // Recorded before anything is made: a second start of this review is refused, and a crash leaves nothing unaccounted for.
  requireEnabledCli()
  const area=planReviewerArea(reviewerAreaBase()),launchId=basename(area.root)
  await clearDetachedReviewHold(store,pull.repository,pull.number,String(me.id))
  // Claimed before the record exists: `reserve` adds it, then waits for the save, and a sweep in that wait must find it ours.
  reviewLaunches.add(launchId)
  currentRunReviewLaunchIds.add(launchId)
  try{
    await store.reserve({launchId,repository:pull.repository,number:pull.number,reviewer:String(me.id),project:resolve(profile.path),root:area.root,checkout:area.checkout,ref:area.ref})
  }catch(error){
    reviewLaunches.delete(launchId)
    currentRunReviewLaunchIds.delete(launchId)
    throw error
  }
  let tabId:string|null=null
  try{
    await makeReviewerArea(area)
    await cloneForReview(runner,profile.path,origin,area,snapshot,pull.number)
    const userHome=app.getPath('home')
    const policy=await writeReviewerPolicy(area,{userHome,personCopilotHome:process.env.COPILOT_HOME||join(userHome,'.copilot'),desktopData:app.getPath('userData'),
      appData:process.env.APPDATA??null,localAppData:process.env.LOCALAPPDATA??null,environment:process.env})
    await createSessionTab({...profile,launch:{...profile.launch,worktree:false}},'new',null,[],null,`Review #${pull.number}`,{reviewer:{area,policy}},null,null,id=>{tabId=id})
    const createdTab=tabId as string|null
    if(!createdTab)throw new Error('No review session was created')
    const session=managedTabs.get(createdTab)?.session
    if(!session)throw new Error('The review session is unavailable')
    const prVerificationMode=profile.prVerificationMode??desktopConfig.prVerificationMode
    const text=firstReviewPrompt(pull.repository,pull.number,snapshot.head,DEFAULT_PR_MARKER,prVerificationMode)
    const deadline=Date.now()+90_000
    let taskId:string|null=null
    while(Date.now()<deadline&&!shuttingDown()&&!taskId){
      const tab=tabsState.tabs.find(t=>t.id===createdTab),sessionId=tab?.lastSessionId
      if(!tab||managedTabs.get(createdTab)?.session!==session||tab.status==='crashed'||tab.status==='completed')throw new Error('The review session stopped')
      if(sessionId&&meetingPromptSettled(createdTab)){
        const tasks=workflows()
        if(!tasks)throw new Error('Workflow storage is unavailable')
        const result=sendSessionTask(createdTab,text,false,{
          beforePaste:()=>{const task=tasks.submitted(sessionId,profile!.id,text,{...taskContext(tab),pullUrl:url});taskId=task.id;knownReviewerSessionIds.add(sessionId);reviewerTasks.set(task.id,{area,policy,origin,number:pull.number,tabId:createdTab,session});void store.bind(launchId,task.id).catch(()=>{});return true},
          beforeEnter:()=>managedTabs.get(createdTab)?.session===session,
          aborted:()=>{},
        })
        if(result.result!=='sent'){taskId=null}
      }
      if(!taskId)await new Promise(resolve=>setTimeout(resolve,250))
    }
    if(!taskId)throw new Error('The review session did not reach a prompt; inspect it')
    const sessionId=tabsState.tabs.find(t=>t.id===createdTab)?.lastSessionId
    const enrolling=controller.enroll(taskId,url,[],false,false,{role:'reviewer',prVerificationMode})
    if(sessionId)reviewEnrollments.set(sessionId,enrolling.catch(()=>{}))
    try{await enrolling}finally{if(sessionId)reviewEnrollments.delete(sessionId)}
    broadcastState()
    return {profileId:profile.id}
  }catch(error){
    // A session that started keeps its folder while its tab is open, so the person can look at it; the sweep takes it
    // out after. An unused folder goes now, and its record with it.
    if(!tabId){
      const removal=await removeReviewerAreaDetailed(area,runner).catch(():ReviewerAreaRemovalResult=>({outcome:'kept',reason:'git-failed'}))
      if(removal.outcome==='removed')await store.release(launchId).catch(()=>{})
      else await store.keep(launchId,removal.reason==='detached'?removal.detachedAt:undefined).catch(()=>{})
    }
    throw error
  }finally{
    reviewLaunches.delete(launchId)
    if(tabId&&!tabsState.tabs.some(t=>t.id===tabId))void sweepReviewerAreas().catch(()=>{})
  }
}

/** Every open PR of a project's repository (all pages), each with why it cannot be reviewed, if it cannot. */
export async function reviewCandidates(profileId:string,advisory=false):Promise<import('./pr-review-queue.js').QueueListing>{
  const profile=desktopConfig.profiles.find(candidate=>candidate.id===profileId)
  if(!profile||profile.general)throw new Error('Choose a project first')
  const origin=async()=>{
    if(profile.wsl)return linuxOrigin(profile)
    const runner=await meetingGitRunner()
    if(!runner)throw new Error('Git is not available')
    const result=await runner.run({cwd:profile.path,args:['remote','get-url','origin'],kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000})
    return result.exitCode===0?githubRemoteRepository(result.stdout.toString('utf8').trim()):null
  }
  const repository=await origin()
  if(!repository)throw new Error('Check the GitHub origin.')
  const {api,owner}=await projectSource(profileId,repository,undefined,false,githubPollBudget.record).catch(error=>{githubPollBudget.backoff(error);throw error})
  const [pages,me]=await Promise.all([api(`repos/${repository}/pulls?state=open&per_page=100`,true),api('user')]).catch(error=>{githubPollBudget.backoff(error);throw error}) as [unknown,{id?:unknown}]
  if(!Array.isArray(pages)||!pages.every(Array.isArray)||!me||!Number.isSafeInteger(me.id))throw new Error('GitHub did not list the pull requests')
  const grants=followups?.list().filter(g=>g.enabled)??[]
  // A reservation on one PR must leave other candidates eligible for the same pass.
  const reserved=(number:number)=>!!linuxReviews?.has(repository,number) || (profile.wsl
    ? linuxPullReserved(repository,number,grants)
    : grants.some(g=>g.role==='reviewer' && g.repository.toLowerCase()===repository && g.number===number))
  const pulls=(pages as unknown[][]).flat().filter((pull):pull is Record<string,any>=>!!pull&&typeof pull==='object'&&Number.isSafeInteger((pull as {number?:unknown}).number))
  return {repository,...(owner?{owner}:{}),pulls:pulls.map(pull=>({
    number:pull.number,title:typeof pull.title==='string'?pull.title.slice(0,200):'',author:typeof pull.user?.login==='string'?pull.user.login:'',
    url:`https://github.com/${repository}/pull/${pull.number}`,reason:reviewCandidateReason(pull,me.id as number,!advisory&&reserved(pull.number)),
    // An unreadable date counts as old: it never starts a review by itself.
    createdAt:Number.isFinite(Date.parse(pull.created_at))?Date.parse(pull.created_at):0}))}
}
export function linuxPullReserved(repository:string,number:number,enabled:readonly FollowupGrant[]):boolean {
  return !!tempReviewers.activeForPull(repository,number)
    || enabled.some(g=>g.role!=='author' && g.repository.toLowerCase()===repository.toLowerCase() && g.number===number)
}
/** New PRs reviewed by themselves (Stage C): opened on first use, polled every two minutes with gh, no model involved. */
/** Rules that cannot be read may include one for this repository: discover nothing rather than review twice. */
export function ruleReviewsNewPulls(repository:string|null):boolean {
  try{return repository!==null&&automations?.reviewsNewPulls(repository)===true}catch{return true}
}

/** A removed project has no chat left to turn its queue off in. */
export async function retireReviewQueue(profileId:string):Promise<void> {
  if(reviewQueue||existsSync(join(app.getPath('userData'),QUEUE_FILE)))await (await openReviewQueue()).disable(profileId)
}

export function workflowNoticeWithDiscovery():string|null {
  if (!reviewQueue) return workflowNotice
  const problems=desktopConfig.profiles.flatMap(profile=>{
    const error=profile.wsl && reviewQueue?.discoveryError(profile.id)
    return error ? ['PR discovery in '+workspaceLabel(profile)+' — '+error] : []
  })
  return [workflowNotice,...problems].filter(Boolean).join(' · ') || null
}

export async function setReviewQueueFromChat(tab:DesktopSessionTab,on:boolean):Promise<MeetingResponse>{
  const profile=desktopConfig.profiles.find(candidate=>candidate.id===tab.workspaceProfileId)
  if(!profile||profile.general)return {ok:false,message:'Ask from a Copilot tab in the project whose new pull requests should be reviewed.'}
  try{
    const queue=await openReviewQueue()
    if(on){
      await queue.enable(profile.id);broadcastState()
      return {ok:true,message:`New pull requests in ${profile.name} are now reviewed as they open: each of yours from this repository gets a sandboxed review loop in its own tab, one at a time. PRs open now are not reviewed (ask "review PR <n>" for one). Watching uses no model; say "stop reviewing new PRs" to turn it off.`}
    }
    await queue.disable(profile.id);broadcastState()
    return {ok:true,message:`New pull requests in ${profile.name} are no longer reviewed by themselves. Review loops already running keep going.`}
  }catch(error){return {ok:false,message:`That did not work: ${error instanceof Error?error.message:'unknown error'}`}}
}
