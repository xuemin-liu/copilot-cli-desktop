/**
 * Reviewer tasks and their reserved sessions, legacy reviewer tabs, and reviewer area bookkeeping.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { WorkflowFollowups } from './workflow-followups.js'
import {
  removeReviewerAreaDetailed,
  type ReviewerArea,
  type ReviewerPolicy,
} from './pr-review-launch.js'
import type { ReviewReservations } from './pr-review-reservations.js'
import { WorkflowStore } from './workflow-store.js'
import {
  existsSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import {
  basename,
  dirname,
  join,
  resolve,
} from 'node:path'
import { app } from 'electron'
import type { DesktopConfig } from './desktop-config.js'
import type { PtySession } from './pty-session.js'
import { copilotSessionRoot } from './session-fork.js'
import { isValidSessionId } from './session-id.js'
import type { DesktopSessionTab } from './types.js'
import { samePath } from './host-path.js'
import type { RestoredTab } from './types.js'
import {
  meetingGitRunner,
} from './main.js'
import {
  desktopConfig,
  followups,
  tabsState,
  workflowStore,
} from './main-variables.js'
import {
  reviewReservations,
  workflows,
} from './main-workflow-stores.js'
import {
  managedTabs,
  unrestoredProfileTabs,
} from './main-state.js'
import { closeSessionTab } from './main-session-close.js'

/** Review loops started in this run: their worktree, policy, and exact sandboxed tab/session. A restart leaves them for the person (needs-person). */
export const reviewerTasks=new Map<string,{area:ReviewerArea;policy:ReviewerPolicy;origin:string;number:number;tabId:string;session:PtySession}>()
export const knownReviewerSessionIds=new Set<string>()
export const knownUnboundReviewerReservations=new Map<string,{project:string;number:number}>()
export const unverifiedProvenanceLaunchIds=new Set<string>()

export function isReviewerTask(taskId:string):boolean {
  if(reviewerTasks.has(taskId))return true
  if(followups?.list().some(g=>g.taskId===taskId&&g.role==='reviewer'))return true
  if(reviewReservations()?.list().some(r=>r.taskId===taskId))return true
  return false
}
export function validReviewerTask(taskId:string,tab:DesktopSessionTab|null):boolean {
  const review=reviewerTasks.get(taskId)
  return Boolean(review&&tab&&tab.id===review.tabId&&tab.reviewer===true&&managedTabs.get(tab.id)?.session===review.session)
}
type ReservedTaskSessionLookup={status:'resolved';sessionId:string}|{status:'missing'}|{status:'failed'}
export function lookupReservedTaskSession(taskId:string):ReservedTaskSessionLookup {
  if(!isValidSessionId(taskId))return {status:'missing'}
  const store=workflowStore??workflows()
  if(store){
    try{
      const sessionId=store.sessionIdForTask(taskId)
      return sessionId?{status:'resolved',sessionId}:{status:'missing'}
    }catch{
      return {status:'failed'}
    }
  }
  const dbPath=join(app.getPath('userData'),'workflows.sqlite')
  if(!existsSync(dbPath))return {status:'missing'}
  try{
    const sessionId=WorkflowStore.sessionIdForTaskFromFile(dbPath,taskId)
    return sessionId?{status:'resolved',sessionId}:{status:'missing'}
  }catch{
    return {status:'failed'}
  }
}
export function collectKnownReviewerSessionIds():Set<string> {
  const reservationsList=reviewReservations()?.list()??[]
  if(reservationsList.length){
    for(const record of reservationsList){
      let sessionId:string|undefined
      if(record.taskId){
        const lookup=lookupReservedTaskSession(record.taskId)
        if(lookup.status==='resolved'){
          sessionId=lookup.sessionId
          knownReviewerSessionIds.add(sessionId)
          unverifiedProvenanceLaunchIds.delete(record.launchId)
        }else if(lookup.status==='failed'){
          unverifiedProvenanceLaunchIds.add(record.launchId)
        }
      }
      try{
        for(const entry of readdirSync(join(record.root,'home','session-state'),{withFileTypes:true})){
          if(entry.isDirectory()&&isValidSessionId(entry.name))knownReviewerSessionIds.add(entry.name)
        }
      }catch{/* Isolated Copilot home has not written session-state yet or was already removed. */}
      if(!sessionId&&!record.reviewer.startsWith('temp:')&&!record.reviewer.startsWith('meeting:')&&record.project&&Number.isSafeInteger(record.number)){
        knownUnboundReviewerReservations.set(`${resolve(record.project)}#${record.number}`,{project:record.project,number:record.number})
      }
    }
  }
  if(followups){
    try{
      for(const grant of followups.list())if(grant.role==='reviewer'&&grant.sessionId)knownReviewerSessionIds.add(grant.sessionId)
    }catch{/* Ignore unreadable follow-up rows during startup provenance scan. */}
  }else{
    const followupDbPath=join(app.getPath('userData'),'workflow-followups.sqlite')
    if(existsSync(followupDbPath)){
      for(const sessionId of WorkflowFollowups.reviewerSessionIds(followupDbPath))knownReviewerSessionIds.add(sessionId)
    }
  }
  return new Set(knownReviewerSessionIds)
}
export function isAmbiguousUnboundReviewerTabForProfile(profilePath:string,saved:RestoredTab,normalSessionRoot:string):boolean {
  return (
    !saved.cli
    &&!saved.sideChat
    &&!saved.launchWorktreePath
    &&saved.launchWorktree!==true
    &&saved.autoTitle!==true
    &&saved.renamePending!==true
    &&[...knownUnboundReviewerReservations.values()].some(r=>sameRealPath(r.project,profilePath)&&saved.title===`Review #${r.number}`)
    &&(!saved.lastSessionId||!existsSync(join(normalSessionRoot,saved.lastSessionId,'events.jsonl')))
  )
}
export function sanitizeLegacyReviewerTabsInConfig(config:DesktopConfig=desktopConfig):boolean {
  const reviewerSessionIds=collectKnownReviewerSessionIds()
  const normalSessionRoot=copilotSessionRoot(process.env)
  let changed=false
  for(const profile of config.profiles){
    if(profile.wsl)continue
    const nextTabs:RestoredTab[]=[]
    for(const saved of profile.tabs){
      if(saved.lastSessionId&&reviewerSessionIds.has(saved.lastSessionId)){
        changed=true
        continue
      }
      if(!saved.withholdAutoStart&&isAmbiguousUnboundReviewerTabForProfile(profile.path,saved,normalSessionRoot)){
        nextTabs.push({...saved,withholdAutoStart:true})
        changed=true
        continue
      }
      nextTabs.push(saved)
    }
    if(nextTabs.length!==profile.tabs.length||nextTabs.some((tab,index)=>tab!==profile.tabs[index])){
      profile.tabs=nextTabs
    }
  }
  return changed
}
export async function purgeResolvedLegacyReviewerSession(sessionId:string):Promise<boolean> {
  let changed=sanitizeLegacyReviewerTabsInConfig(desktopConfig)
  for(const [profileId,savedTabs] of unrestoredProfileTabs){
    const filtered=savedTabs.filter(saved=>saved.lastSessionId!==sessionId)
    if(filtered.length!==savedTabs.length){
      changed=true
      if(filtered.length>0)unrestoredProfileTabs.set(profileId,filtered)
      else unrestoredProfileTabs.delete(profileId)
    }
  }
  const liveMatches=tabsState.tabs.filter(tab=>!tab.reviewer&&!tab.tempReviewer&&tab.lastSessionId===sessionId)
  for(const liveTab of liveMatches){
    await closeSessionTab(liveTab.id)
    changed=true
  }
  return changed
}
/** Review loops seen running in this run: when one ends, the person is told how the PR left review. */
export const runningReviews=new Set<string>()
/** Ended reviews whose outcome is being read now: one read at a time each. */
export const reportingReviews=new Set<string>()

/** Review loops whose last post was an approval held for missing checks, and the head it named. */
export const missingChecks=new Map<string,string>()
/** Reviews starting now, by launch id: the sweep leaves them alone. */
export const reviewLaunches=new Set<string>()
/** Sandboxed PR reviews reserved in this process run (whose tabs are never persisted to desktop.json). */
export const currentRunReviewLaunchIds=new Set<string>()

/** The same folder, by real path: a session may report its folder resolved where the desktop named it through a link. */
export function sameRealPath(a:string,b:string):boolean{
  const real=(path:string):string=>{try{return realpathSync.native(path)}catch{return resolve(path)}}
  return samePath(real(a),real(b))
}

/**
 * Before a review is reserved: clears an earlier, kept hold on the same review that a clean removal left without its
 * worktree (`detached`), so a retry is not refused for a folder that only could not be deleted. A hold that may be the
 * person's (kept for changes, or of unknown outcome), a running launch, or a Codex credential still to sync is left alone.
 */
export async function clearDetachedReviewHold(store:ReviewReservations,repository:string,number:number,reviewer:string):Promise<void>{
  const held=store.holder(repository,number,reviewer)
  if(!held||!held.kept||held.detachedAt===undefined||held.codexAuthSync||reviewLaunches.has(held.launchId))return
  // One short try: a folder still held open is reported at once rather than waited on.
  const removal=await removeReviewerAreaDetailed(held,await meetingGitRunner(),{detachedAt:held.detachedAt,folderRetries:1}).catch(()=>null)
  if(removal?.outcome==='removed')await store.release(held.launchId).catch(()=>{})
  // Something was saved in the leftover folder since: it is the person's again, and the reservation says so.
  else if(removal?.outcome==='kept'&&removal.reason==='dirty')await store.undetach(held.launchId).catch(()=>{})
}

/** Review loops being enrolled, by session: the session's first helper call waits for its loop. */
export const reviewEnrollments=new Map<string,Promise<unknown>>()
/** Where reviewer folders live: beside the desktop's data, never inside it, because the sandbox denies that folder. */
export function reviewerAreaBase():string{return join(dirname(app.getPath('userData')),`${basename(app.getPath('userData'))}-pr-reviewers`)}
