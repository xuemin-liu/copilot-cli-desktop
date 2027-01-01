import assert from 'node:assert/strict'
import {
  readFile,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import {
  join,
  resolve,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import type { WorkspaceProfile } from './types.js'
import { workflowSessionAction } from './workflow-capabilities.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import {
  bundledGuideHash,
  readWslSkillBundle,
} from './wsl-skills.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  automaticReviews,
  configure,
  linuxLimits,
  linuxReviews,
  localReviewBranches,
  passTime,
  pause,
  randomSessionId,
  REVIEW_PROMPT,
  SOURCE,
  waitFor,
  worktreeRepository,
} from './main-lifecycle.helpers.suite.js'

for(const kind of ['scheduled','delivery'] as const) test('Linux chat asks for approval from a '+kind+' tab and rechecks project settings',async()=>fixture(async(h,directory)=>{
  const {project,answers}=await linuxReviews(h,directory,'full-access')
  answers['review-revision']=()=>({repository:'https://github.com/owner/repo.git'})
  h.createTestWindow()
  const id=await h.createWslCopilot(project.id)
  const asked=h.answerMessageBoxes(1)
  assert.equal((await h.linuxChatFixture(id,kind)).message,'Reached post-confirmation verification')
  assert.equal(asked.length,1)
  const changed=h.answerMessageBoxes(1,()=>h.changeLinuxPermissions(project.id))
  assert.equal((await h.linuxChatFixture(id,kind)).message,'Linux automation was not approved.')
  assert.equal(changed.length,1)
}))

for(const blocked of [true,false]) test('Linux chat starts a fix on an adopted conversation and respects a hold, blocked='+blocked,async()=>fixture(async(h,directory)=>{
  const {project,answers,tip,start}=await linuxReviews(h,directory)
  const repo={full_name:'owner/repo'}
  const viewer={id:8,login:'viewer'}
  const pr={number:1,state:'open',user:viewer,head:{repo,ref:'topic',sha:tip},base:{repo,ref:'main',sha:start}}
  answers['review-revision']=()=>({repository:'https://github.com/owner/repo.git'})
  answers['workflow-read']=({path})=>({owner:'f'.repeat(64),data:path==='user'||path==='users/viewer'?viewer:path==='repos/owner/repo/pulls/1'?pr:[[]]})
  h.createTestWindow()
  const id=await h.createWslCopilot(project.id)
  h.answerMessageBoxes(1)
  const result=await h.linuxTrackedFix(id,blocked)
  assert.match(result.message,blocked?/working or ready/:/fix loop is watching/)
  assert.equal(result.same,true)
  assert.equal(result.authorized,!blocked)
  assert.equal(result.waiting,blocked)
  assert.equal(result.outcome,blocked?'blocked':'working')
}))

test('Linux queue reports project sign-in problems in Tasks and clears them on recovery or disable',async()=>fixture(async(h,directory)=>{
  const {project,answers}=await linuxReviews(h,directory)
  answers['review-revision']=()=>({repository:'https://github.com/owner/repo.git'})
  let offline=false
  answers['workflow-read']=({path})=>offline?{problem:'auth'}:{owner:'f'.repeat(64),data:path==='user'?{id:8,login:'viewer'}:[[]]}
  h.createTestWindow()
  const queue=await h.linuxDiscovery()
  const notice=async()=>((await h.request('desktop:get-state')) as {workflowNotice:string|null}).workflowNotice??''
  await queue.enable(project.id)
  offline=true
  await queue.tick()
  assert.match(await notice(),/PR discovery in .*repo.*gh auth login/)
  offline=false
  await queue.tick()
  assert.doesNotMatch(await notice(),/gh auth login/)
  offline=true
  await queue.tick()
  await queue.disable(project.id)
  assert.doesNotMatch(await notice(),/gh auth login/)
}))

for(const kind of ['hidden','follow-up'] as const) test('Linux queue passes a PR reserved by '+kind+' work',async()=>fixture(async(h,directory)=>{
  const {project,answers}=await linuxReviews(h,directory)
  const repo={full_name:'owner/repo'}
  let listed=false
  answers['review-revision']=()=>({repository:'https://github.com/owner/repo.git'})
  answers['workflow-read']=({path})=>({owner:'f'.repeat(64),data:path==='user'?{id:8,login:'viewer'}:
    [listed?[1,2].map(number=>({number,user:{id:8},head:{repo},base:{repo},created_at:new Date().toISOString()})):[]]})
  const result=await h.linuxQueueFixture(project.id,kind,()=>{listed=true})
  assert.deepEqual(result.waiting,[1])
  assert.deepEqual(result.started,['https://github.com/owner/repo/pull/2'])
}))

test('Linux chat resolves an implicit fix on the current branch despite an active reviewer',async()=>fixture(async(h,directory)=>{
  const {project,answers,tip,start}=await linuxReviews(h,directory,'full-access')
  const repo={full_name:'owner/repo'}
  const pr={number:1,state:'open',user:{id:8},head:{repo,ref:'topic',sha:tip},base:{repo,ref:'main',sha:start}}
  answers['review-revision']=()=>({repository:'https://github.com/owner/repo.git'})
  answers['rule-worktree']=()=>({repository:'owner/repo',branch:'topic',head:tip})
  answers['workflow-read']=({path})=>({owner:'f'.repeat(64),data:path==='user'?{id:8,login:'viewer'}:path==='repos/owner/repo/pulls/1'?pr:[[pr]]})
  h.createTestWindow()
  const id=await h.createWslCopilot(project.id)
  const asked=h.answerMessageBoxes(1)
  assert.equal((await h.linuxChatFixture(id,'fix')).message,'Reached post-confirmation verification')
  assert.match(asked[0]!.message,/owner\/repo\/pull\/1/)
  pr.user.id=9
  assert.match((await h.linuxChatFixture(id,'fix')).message,/Name one open PR/)
  assert.equal(asked.length,1)
}))

for(const action of ['replace','delete'])test('Linux task history waits for handoff reconciliation before '+action,async()=>fixture(async(h,directory)=>{
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  assert.equal(await h.checkLinuxDelivery(id,action),'reconciled')
}))

for(const scenario of ['other','partial','changed','matching','handoff','receipts','buffered','immediate','alone','refreshed','quoted','approval'])test('Linux follow-up verifies its recipient and pasted draft, '+scenario,async()=>fixture(async(h,directory)=>{
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  const writes=h.spawns.at(-1)!.written
  const start=writes.length
  const manual=['buffered','immediate','refreshed'].includes(scenario)
  const expected=!['other','partial','changed','approval'].includes(scenario)
  assert.equal(await h.checkLinuxDelivery(id,scenario),expected?'sent':'uncertain')
  const sent=writes.slice(start)
  assert.equal(sent.filter(data=>data.includes('Continue the existing task')).length,1)
  assert.deepEqual(sent.filter(data=>data==='\r'||data==='\x03'),manual?['\r','\r']:expected?['\r']:[])
}))

test('Linux follow-up retry preserves uncertain feedback when the launch changes',async()=>fixture(async(h,directory)=>{
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  const slot=await h.linuxFollowupFixture(id,project.id)
  slot.loseProof()
  await pause(25)
  slot.relaunch()
  const row=async()=> (await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.id===slot.id)
  assert.equal((await row())?.retryUnavailable,true)
  await assert.rejects(h.request('desktop:delivery-action',slot.id,'retry'),/original follow-up enrollment/)
  await slot.tick()
  assert.equal((await row())?.state,'uncertain')
  await assert.rejects(h.request('desktop:delivery-action',slot.id,'retry'),/original follow-up enrollment/)
  assert.equal(slot.sends(),1)
  await h.request('desktop:delivery-action',slot.id,'discard')
  assert.equal(h.reviewSlots(project.id),0)
}))

for(const decision of ['retry','hold','idle'])test('Linux follow-up retry respects the task outcome after lost evidence, '+decision,async()=>fixture(async(h,directory)=>{
  const hold=decision==='hold'
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  const slot=await h.linuxFollowupFixture(id,project.id)
  assert.equal(slot.sends(),1)
  slot.loseProof()
  await pause(25)
  if(hold)slot.block()
  if(decision==='idle'){
    slot.observe('idle')
    await pause(25)
    assert.equal(h.reviewSlots(project.id),0)
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.id===slot.id)?.state,'uncertain')
  }
  await h.request('desktop:delivery-action',slot.id,'retry')
  assert.equal(h.reviewSlots(project.id),0)
  assert.equal(slot.outcome(),hold?'blocked':'working')
  assert.equal(slot.authorized(),!hold)
  await slot.tick()
  assert.equal(slot.sends(),hold?1:2)
  const state=await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveries?.find(d=>d.id===slot.id)?.state,hold?'queued':'submitted')
}))

test('Linux follow-up retains authorization while proof is missing, and Pause still interrupts once',async()=>fixture(async(h,directory)=>{
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  const slot=await h.linuxFollowupFixture(id,project.id)
  assert.equal(slot.authorized(),true)
  slot.loseProof()
  await pause(25)
  assert.equal(slot.authorized(),true,'the authorization timer must not revoke a held turn')
  slot.observe()
  await pause(25)
  assert.equal(h.spawns.at(-1)!.written.includes('\x03'),false)
  assert.equal(h.reviewSlots(project.id),1)
  h.pauseAutomaticProject(project.id)
  await pause(25)
  slot.observe()
  await pause(25)
  assert.equal(h.spawns.at(-1)!.written.filter(text=>text==='\x03').length,1)
  await h.request('desktop:delivery-action',slot.id,'discard')
  assert.equal(h.reviewSlots(project.id),0)
}))

for(const heldFirst of [false,true])test('a WSL rule still interrupts once when proof returns, already held='+heldFirst,async()=>fixture(async(h,directory)=>{
  const {project}=await linuxReviews(h,directory)
  const id=await h.createWslCopilot(project.id)
  const slot=h.linuxStopFixture(id,project.id,false)
  if(heldFirst) {
    slot.loseProof()
    await pause(25)
    slot.observe()
    await pause(25)
    assert.equal(h.spawns.at(-1)!.written.includes('\x03'),false,'missing proof alone never requests an interrupt')
    h.interruptAutomaticTurn(id)
  } else {
    h.pauseAutomaticProject(project.id)
    await pause(25)
    slot.observe()
  }
  await pause(25)
  slot.observe()
  await pause(25)
  assert.equal(h.spawns.at(-1)!.written.filter(text=>text==='\x03').length,1)
  assert.equal(h.reviewSlots(project.id),1)
  await assert.rejects(h.request('desktop:delivery-action',slot.id,'retry'),/continue there manually/)
  await h.request('desktop:delivery-action',slot.id,'discard')
  assert.equal(h.reviewSlots(project.id),0)
}))

for(const working of [false,true])test('a WSL rule stop holds the slot until reconciliation, verified working='+working,async()=>fixture(async(h,directory)=>{
  const {project,rules}=await linuxReviews(h,directory)
  await rules.configure(project.id,'owner/repo','opened-pr',['author'],undefined,undefined,{cli:'copilot',model:'model',reasoningEffort:'high'})
  const rule=rules.rules()[0]!
  rules.setLimits(rule.id,rule.revision,'',3,1,true)
  const tabId=await h.createWslCopilot(project.id)
  const slot=h.linuxStopFixture(tabId,project.id,working)
  await rules.setMode(rule.id,'off',rule.revision)
  assert.equal(slot.manualInterrupts(),0,'a rule change leaves manual reviews alone')
  assert.equal(slot.canStart(),false)
  h.interruptAutomaticTurn(tabId)
  await pause(25)
  assert.equal(h.spawns.at(-1)!.written.includes('\x03'),working)
  h.sessionActivity(tabId,'idle')
  assert.equal(h.reviewSlots(project.id),1,'terminal activity cannot prove Linux completion')
  assert.equal(slot.canStart(),false)
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.id===slot.id)?.state,'uncertain')
  await h.request('desktop:delivery-action',slot.id,'discard')
  assert.equal(slot.canStart(),true)
  h.pauseAutomaticProject(project.id)
  assert.equal(slot.manualInterrupts(),1,'project pause includes the manual review')
}))

test('aborted Linux follow-ups offer recovery without replaying typing into a stale paste',async()=>fixture(async h=>{
  const clipboard=h.mockSwitchClis()
  const questions=h.answerMessageBoxes(1)
  await h.releaseLinuxTyping(['my ', '\x1b[200~draft\x1b[201~','\r'])
  assert.equal(questions.length,1)
  assert.deepEqual(clipboard.writes,['my draft'])
  h.answerMessageBoxes(0)
  await h.releaseLinuxTyping(['private'])
  assert.deepEqual(clipboard.writes,['my draft'])
  const delivered:string[]=[]
  await h.releaseLinuxTyping(['next'],text=>delivered.push(text))
  assert.deepEqual(delivered,['next'])
}))

test('a WSL schedule session action activates the matching tab and never uses host History',async()=>fixture(async(h,directory)=>{
  const {project,answers,start}=await linuxReviews(h,directory,'read-only')
  answers['code-pin']=()=>({identity:'a'.repeat(64),head:start})
  const other=await h.createWslCopilot(project.id)
  answers.launch=()=>({program:'/usr/bin/copilot',args:['--linux'],version:'1.0.129',warning:null,sessionId:SOURCE})
  await h.scheduleBeforeRestore(project.id,'copilot')
  const state=await h.request('desktop:activate-tab',other)
  const tab=state.tabs.find(t=>t.workspaceProfileId===project.id && t.id!==other)!
  const task=state.workflowTasks?.find(t=>t.sessionId===tab.lastSessionId)
  assert.ok(task && task.repositoryPath?.startsWith('wsl:'))
  assert.equal(state.activeTabId,other)
  const action=workflowSessionAction(task.sessionId,state.tabs,task)
  assert.ok(action.open)
  await action.open({
    activateTab:id=>h.request('desktop:activate-tab',id),
    openSessionHistory:id=>h.request('desktop:open-session-history',id),
  })
  assert.equal((await h.request('desktop:get-state')).activeTabId,tab.id)
  await h.request('desktop:close-tab',tab.id)
  const closed=workflowSessionAction(task.sessionId,(await h.request('desktop:get-state')).tabs,task)
  assert.equal(closed.open,undefined)
  assert.match(closed.recovery!,/original WSL project/)
}))

test('a WSL schedule keeps its launch receipt when saving the task fails',async()=>fixture(async(h,directory)=>{
  const {project,answers,start}=await linuxReviews(h,directory)
  answers['code-pin']=()=>({identity:'a'.repeat(64),head:start})
  answers.launch=()=>({program:'/usr/bin/copilot',args:['--linux'],version:'1.0.129',warning:null,sessionId:SOURCE})
  h.failNextTaskSave()
  const result=await h.runOnceSchedule(project.id)
  assert.equal(h.spawns.length,1)
  assert.match(h.spawns[0]!.args.at(-1)!,/inspect CI$/)
  assert.equal(result.status,'finished')
  assert.equal(result.history[0]?.result,'Session opened')
  assert.equal(result.history[0]?.sessionId,SOURCE)
  const state=await h.request('desktop:get-state')
  const warning=state.taskWarnings?.find(w=>w.tabId===state.tabs.find(t=>t.lastSessionId===SOURCE)?.id)
  assert.match(warning?.message??'',/save/)
  assert.doesNotMatch(warning!.message,/private-write-error/)
}))

test('an Auto schedule in WSL takes the Linux CLI with the most left, and one slow CLI costs only its own reading', async () => fixture(async (h, directory) => {
  const { project, asked, answers, start } = await linuxReviews(h, directory)
  answers['code-pin'] = () => ({ identity: 'a'.repeat(64), head: start })
  linuxLimits(answers, { copilot: 20, codex: 70, claude: 90 }, { claude: 'Review project trust in Claude Code first' })
  const limits = answers.limits!
  answers.limits = request => { if (request.cli === 'antigravity') throw new Error('Too slow'); return limits(request) }
  assert.equal(await h.scheduleBeforeRestore(project.id, 'auto'), 'Auto chose Codex CLI (70% left)')
  const requests = (op: string) => asked.filter(item => item.op === op).map(item => item.request)
  assert.deepEqual(requests('limits').map(item => item.cli).sort(), ['antigravity', 'codex', 'copilot'])
  // Linux judges the settings the run would have, not the project's own.
  assert.deepEqual((requests('clis')[0]!.unattended as { codex: object }).codex, { approval: 'on-request' })
  const { session } = requests('launch')[0]! as { session: { cli: string; automatic: string } }
  assert.deepEqual([session.cli, session.automatic], ['codex', 'schedule'])
}))

test('an Auto review rule in WSL tries the next CLI only when the first one is the problem', async () => fixture(async (h, directory) => {
  const { project, asked, answers, github, rules, start } = await linuxReviews(h, directory)
  linuxLimits(answers, { copilot: 20, codex: 70, claude: 90 })
  await automaticReviews(rules, project.id, 'auto')
  github.open(1)
  const tried = () => asked.filter(item => item.op === 'rule-preflight').map(item => (item.request.session as { cli: string }).cli)
  answers['rule-preflight'] = () => ({ problem: 'gh-auth' })
  await rules.tick()
  assert.deepEqual(tried(), ['claude'])
  assert.match(rules.previews()[0]!.refusal!, /gh auth login/)
  asked.length = 0
  answers['rule-preflight'] = ({ session }) => (session as { cli: string }).cli === 'claude' ? { problem: 'claude-trust' } : { repository: 'owner/repo', start }
  await rules.startPreview(rules.previews()[0]!.id)
  assert.deepEqual(tried(), ['claude', 'codex'])
  const [preview] = rules.previews()
  assert.deepEqual([preview!.state, preview!.autoChoice], ['started', 'Auto chose Codex CLI (70% left)'])
  assert.equal(asked.filter(item => item.op === 'worktree').length, 1)
  assert.equal(rules.rules()[0]!.launches, 1)
}))

test('a WSL schedule checks the Linux folder twice and launches without a GitHub read',async()=>fixture(async(h,directory)=>{
  const {project,asked,answers,start}=await linuxReviews(h,directory)
  answers['workflow-read']=()=>{throw new Error('GitHub unavailable')}
  answers['code-pin']=()=>({identity:'a'.repeat(64),head:start})
  await h.scheduleBeforeRestore(project.id,'copilot')
  assert.equal(h.spawns.length,1)
  assert.equal(asked.filter(item=>item.op==='code-pin').length,2)
  assert.match(h.spawns[0]!.args.at(-1)!,/^--interactive=.*scheduled.*run.*\ninspect CI$/)
  assert.equal((asked.find(item=>item.op==='launch')!.request.session as {automatic:string}).automatic,'schedule')
}))

test('a WSL schedule holds the active tool paths while preparing its session', async () => fixture(async (h, directory) => {
  const { project, answers, start } = await linuxReviews(h, directory)
  h.createTestWindow()
  h.answerMessageBoxes(1)
  const paths = ['/opt/node/bin']
  answers['code-pin'] = () => ({ identity: 'a'.repeat(64), head: start })
  answers.launch = async () => {
    const saved = await h.request('desktop:wsl-save-tool-paths', project.wsl!, paths)
    assert.deepEqual(saved, { active: [], saved: paths })
    return { program: '/usr/bin/copilot', args: ['--linux'], version: '1.0.129', warning: null, sessionId: SOURCE }
  }
  await h.scheduleBeforeRestore(project.id, 'copilot')
  assert.equal(h.spawns.length, 1)
  assert.ok(!h.spawns[0]!.args.includes('tool-dir'))
}))

test('a WSL schedule refuses a changed Linux identity before spawn',async()=>fixture(async(h,directory)=>{
  const {project,answers,start}=await linuxReviews(h,directory)
  let checks=0
  answers['code-pin']=()=>({identity:(++checks===1?'a':'b').repeat(64),head:start})
  await assert.rejects(h.scheduleBeforeRestore(project.id,'copilot'),/changed/)
  assert.equal(h.spawns.length,0)
  h.createTestWindow()
  h.answerMessageBoxes(1)
  const paths = ['/opt/node/bin']
  assert.deepEqual(await h.request('desktop:wsl-save-tool-paths', project.wsl!, paths), { active: paths, saved: paths })
}))

test('a WSL rule refuses an account change between preflight and checkout',async()=>fixture(async(h,directory)=>{
  const {project,rules,answers,github,start}=await linuxReviews(h,directory)
  await automaticReviews(rules,project.id,'copilot')
  github.open(1)
  answers['rule-preflight']=()=>{
    answers['workflow-read']=()=>({problem:'account'})
    return {repository:'owner/repo',start}
  }
  await rules.tick()
  assert.equal(h.spawns.length,0)
  assert.equal(rules.previews()[0]?.state,'preview')
}))

for (const cli of ['copilot', 'codex'] as const) test(`a new pull request starts one ${cli} review in a WSL project, in the background`, async () => fixture(async (h, directory) => {
  const { active, project, asked, github, rules, start, tip } = await linuxReviews(h, directory, 'full-access')
  await automaticReviews(rules, project.id, cli)
  assert.equal(asked.length, 0, 'saving and enabling only read Linux GitHub sources')
  github.open(1)
  await rules.tick()
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'started', preview!.refusal ?? '')
  const folder = '/home/u/repo.worktrees/' + preview!.worktreeName
  const steps = asked.map(item => item.op)
  assert.equal(steps[0], 'rule-preflight', 'everything is checked before a worktree exists')
  assert.deepEqual(asked.filter(item => item.op === 'worktree').map(item => [item.request.name, item.request.start]), [[preview!.worktreeName, start]])
  assert.deepEqual([asked[0]!.request.head, asked[0]!.request.branch], [tip, 'main'])
  for (const item of asked.filter(item => ['rule-preflight', 'worktree-prepare', 'worktree', 'rule-worktree'].includes(item.op))) {
    assert.equal(item.request.gitReadTimeoutSeconds, 30)
    assert.equal('gitFetchTimeoutSeconds' in item.request, false)
  }
  assert.equal(steps.at(-1), 'rule-worktree', 'the folder is looked at last')
  assert.equal(asked.at(-1)!.root, folder)
  assert.equal(asked.at(-1)!.request.cli, cli)
  for (const item of asked.filter(item => ['rule-preflight', 'launch'].includes(item.op))) {
    const session = item.request.session as import('./wsl-protocol.js').WslSession
    if (cli === 'codex') assert.deepEqual([session.config?.approval, session.config?.model], ['on-request', 'model'])
    else assert.deepEqual([session.preset, session.launch.model, session.launch.reasoningEffort], ['default', 'model', 'high'])
    assert.equal(session.launch.worktree, false)
  }
  assert.equal(h.spawns.length, 1)
  assert.equal(h.spawns[0]!.args.at(-1)!.match(REVIEW_PROMPT)?.[2], '1')
  assert.ok(h.spawns[0]!.args.includes('--linux'))

  const state = await h.request('desktop:get-state'), tab = state.tabs.find(item => item.title === 'Review PR #1')!
  assert.equal(state.activeProfileId, active.id, 'the person stays where they are')
  assert.notEqual(state.activeTabId, tab.id)
  assert.equal(tab.wslWorktree?.path, folder)
  assert.equal(tab.wslWorktreeOwner, undefined, 'a review keeps its checkout when its tab closes')
  assert.equal(h.reviewSlots(project.id), 1)
  await h.request('desktop:restart-tab', tab.id)
  assert.equal(h.spawns.length, 2)
  assert.doesNotMatch(h.spawns[1]!.args.join(' '), /review-pr/)
  assert.equal(h.reviewSlots(project.id), 0)
}))

test('WSL issue delivery refuses other CLIs and Auto before contacting Linux', async () => fixture(async (h, directory) => {
  const { project, rules, asked } = await linuxReviews(h, directory)
  for (const cli of ['claude', 'codex', 'antigravity', 'auto'] as const) {
    await assert.rejects(rules.configure(project.id, 'owner/repo', 'assigned-issue', ['assigner'], undefined,
      { cli, model: '', reasoningEffort: '' }), /Select a supported local project/)
  }
  assert.deepEqual(asked, [])
  assert.deepEqual(rules.rules(), [])
}))

async function automaticWslIssue({ project, rules, answers, github }: Awaited<ReturnType<typeof linuxReviews>>, action: 'delivery' | 'investigation') {
  let assigned=false
  const issue={number:1,repository_url:'https://api.github.com/repos/owner/repo',title:'Bug',assignees:[{id:8}],state:'open',updated_at:new Date().toISOString()}
  const api=async(path:string)=>{
    if(path==='users/assigner')return {id:7,login:'assigner'}
    if(path.includes('issues?'))return assigned?[issue]:[]
    if(path.includes('/events?'))return [[{id:1,event:'assigned',actor:{id:7},assignee:{id:8},created_at:new Date(Date.now()+5000).toISOString()}]]
    if(path.endsWith('/issues/1'))return issue
    return github.api(path)
  }
  answers['workflow-read']=async({path})=>({owner:'f'.repeat(64),data:await api(String(path))})
  await rules.configure(project.id, 'owner/repo', 'assigned-issue', ['assigner'], undefined,
    action === 'delivery' ? { cli: 'copilot', model: 'model', reasoningEffort: 'high' } : undefined)
  const rule = rules.rules()[0]!
  await rules.setMode(rule.id, 'automatic', rule.revision)
  assigned = true
}

for (const [action, operation, git] of [
  ['delivery', 'revision', 'rev-parse'], ['delivery', 'status', 'status'], ['investigation', 'branch', 'symbolic-ref'],
] as const) test(`WSL issue ${action} explains the required checkout when Git ${git} detects a mismatch`, async () => fixture(async (h, directory) => {
  const linux = await linuxReviews(h, directory)
  const { rules, answers, asked, tip } = linux
  await automaticWslIssue(linux, action)
  answers['rule-preflight'] = () => ({ repository: 'owner/repo', start: tip })
  answers['workflow-checkout'] = () => { throw h.checkoutFailure(operation, 'invalid', 30_000, 47) }
  await rules.tick()
  const [preview] = rules.previews()
  assert.equal(preview?.state, 'preview')
  assert.equal(preview.refusal, `Git ${git} found an invalid checkout after 47 ms (limit 30 s). `
    + 'In WSL, use a clean checkout of the default branch at the current GitHub revision.')
  assert.deepEqual(asked.map(call => call.op), ['rule-preflight', 'workflow-checkout'])
  assert.equal(rules.rules()[0]!.dayLaunches, 0)
  assert.equal(rules.rules()[0]!.launches, 0)
  assert.equal(h.spawns.length, 0)
}))

test('WSL issue checkout timeout keeps the advice about Git timeouts', async () => fixture(async (h, directory) => {
  const linux = await linuxReviews(h, directory)
  const { rules, answers, tip } = linux
  await automaticWslIssue(linux, 'delivery')
  answers['rule-preflight'] = () => ({ repository: 'owner/repo', start: tip })
  answers['workflow-checkout'] = () => { throw h.checkoutFailure('status', 'timeout', 30_000, 30_013) }
  await rules.tick()
  assert.equal(rules.previews()[0]?.refusal, 'Git status timed out after 30013 ms (limit 30 s). Check the Git timeouts in Automation & Review')
  assert.equal(rules.rules()[0]!.dayLaunches, 0)
  assert.equal(h.spawns.length, 0)
}))

test('WSL issue delivery wakes on a saved limit increase and refunds a decrease during setup before creating a worktree',async()=>fixture(async(h,directory)=>{
  const linux=await linuxReviews(h,directory)
  const {active,rules,answers,asked,tip}=linux
  const reviewers=h.concurrentReviewerHelpersForTest()
  h.createTestWindow()
  const limit=(hiddenReviewerSlots:number)=>h.requestSettings('desktop-settings:update-preferences',{hiddenReviewerSlots,trayEnabled:false})
  await limit(2)
  reviewers.fillHiddenSlots(active.id,directory,2)
  await automaticWslIssue(linux,'delivery')
  answers['workflow-checkout']=()=>true
  answers['rule-preflight']=async()=>{
    await limit(1)
    return {repository:'owner/repo',start:tip}
  }
  rules.start()
  const refusal=()=>rules.previews()[0]?.refusal??''
  await waitFor(refusal,value=>/2\/2 hidden reviewer slots/.test(value),'waiting before Linux setup')
  const waiting=rules.views()[0]!
  assert.equal(waiting.capacity?.active,0)
  assert.equal(waiting.status?.reviewers?.used,2)
  assert.equal(waiting.status?.reviewers?.limit,2)
  assert.equal(waiting.status?.reviewers?.needed,1)
  assert.deepEqual(waiting.status?.queue[0]?.reasons,['reviewers'])
  assert.equal(asked.length,0)
  assert.equal(rules.rules()[0]!.launches,0)
  await limit(3)
  await waitFor(refusal,value=>/2\/1 hidden reviewer slots.*1 more requested/.test(value),'capacity loss during setup')
  assert.equal(rules.views()[0]?.status?.reviewers?.used,2)
  assert.equal(rules.views()[0]?.status?.reviewers?.limit,1)
  rules.stop()
  assert.ok(rules.views()[0]?.status?.conditions.includes('stopped'))
  assert.deepEqual(asked.map(call=>call.op),['rule-preflight','workflow-checkout'])
  assert.equal(rules.previews()[0]!.state,'preview')
  assert.equal(reviewers.slotsInUse(),2)
  assert.equal(rules.rules()[0]!.dayLaunches,0)
  assert.equal(rules.rules()[0]!.launches,0)
  assert.equal(h.spawns.length,0)
}))

for (const kind of ['local','codex','antigravity','antigravity fork','WSL','WSL with four workers','WSL with limits']) test(
  kind === 'antigravity fork' ? 'forking a completed Antigravity delivery keeps both tabs open'
    : `issue delivery releases one worker before safely closing the tab (${kind})`, async t => fixture(async (h, directory) => {
  const linux = kind.startsWith('WSL'), slots = kind === 'WSL with four workers' ? 4 : 1
  const limited = kind === 'WSL with limits'
  const cli = kind.startsWith('antigravity') ? 'antigravity' : kind === 'codex' ? 'codex' : 'copilot'
  let agy: ReturnType<Harness['mockOtherCliSideChat']>['agy'] | undefined
  h.stubDeliveryHelpers()
  let assigned = false, closed = false, head: string
  let pullClosed = false, pullReads = 0
  const closedAt = new Date().toISOString()
  const api = async (path: string) => {
    if (path === 'user') return { id: 8, login: 'viewer' }
    if (path === 'users/assigner') return { id: 7, login: 'assigner' }
    if (path === 'repos/owner/repo') return { default_branch: 'main' }
    if (path.endsWith('/commits/main')) return { sha: head }
    if (path === 'repos/owner/repo/branches/task') return { name: 'task', commit: { sha: head } }
    if (path === 'repos/owner/repo/branches/main') return { name: 'main', commit: { sha: head } }
    if (path === 'repos/owner/repo/pulls/42') {
      pullReads++
      const repo = { id: 9, full_name: 'owner/repo' }
      return { number:42, url:'https://api.github.com/repos/owner/repo/pulls/42', user:{id:8},
        head:{sha:head,ref:'task',repo}, base:{sha:head,ref:'main',repo},
        state:pullClosed ? 'closed' : 'open', closed_at:pullClosed ? closedAt : null,
        merged:pullClosed && linux, merged_at:pullClosed && linux ? closedAt : null }
    }
    const issue = (number: number) => ({
      number, repository_url: 'https://api.github.com/repos/owner/repo', title: 'Bug', assignees: [{id:8}],
      updated_at: new Date().toISOString(), state: 'open',
      ...(closed && number === 1 ? { state:'closed', state_reason:'completed', closed_at:closedAt } : {}),
    })
    if (path.includes('issues?')) return assigned ? Array.from({length:slots+1},(_,i)=>issue(i+1)).filter(i=>i.state==='open') : []
    const number = Number(path.match(/\/issues\/(\d+)/)?.[1])
    if (path.includes('/events?')) return [[{ id:number, event:'assigned', actor:{id:7}, assignee:{id:8}, created_at:new Date(Date.now()+5000).toISOString() }]]
    if (path === 'repos/owner/repo/issues/' + number) return issue(number)
    throw new Error('Unexpected delivery read: ' + path)
  }
  let project: WorkspaceProfile, rules: import('./workflow-automations.js').WorkflowAutomations
  if (linux) {
    const fixture = await linuxReviews(h, directory)
    project = fixture.project
    rules = fixture.rules
    head = fixture.tip
    const { answers } = fixture
    const guide = bundledGuideHash(await readWslSkillBundle(resolve('resources', 'pr-workflows'), false), 'deliver-pr')
    answers['workflow-read'] = async ({path}) => ({owner:'f'.repeat(64),data:await api(String(path))})
    answers['workflow-checkout'] = () => true
    answers['rule-preflight'] = () => ({repository:'owner/repo',start:head})
    answers['rule-worktree'] = ({root}) => ({repository:'owner/repo',head,branch:String(root).split('/').at(-1),guide})
    answers.launch = () => ({program:'/usr/bin/copilot',args:['--linux'],version:'1.0.129',warning:null,sessionId:randomSessionId(),
      workflows:{tools:'/home/u/.copilot-desktop-workflows/'+'d'.repeat(64),installed:['deliver-pr']}})
  } else {
    const git = await findGitForTests()
    if (!git) return t.skip('Git unavailable')
    const {repo,plain} = await worktreeRepository(directory,git.path)
    plain(repo,'remote','add','origin','https://github.com/owner/repo.git')
    head = plain(repo,'rev-parse','HEAD').trim()
    plain(repo,'update-ref','refs/remotes/origin/main',head)
    const {capabilities} = configure(h,directory)
    project = createWorkspaceProfile(repo,'default')
    h.configure({...DEFAULT_DESKTOP_CONFIG,worktreeCleanup:cli === 'codex' ? 'ask' : 'safe',profiles:[project],activeProfileId:project.id},capabilities)
    h.mockSwitchClis()
    agy = h.mockOtherCliSideChat().agy
    if (cli === 'antigravity') h.mockOtherCliHelp('Options: --model --prompt-interactive --no-server --conversation')
    h.mockMeetingArgs(['--mcp-config','fixture'])
    h.setGithubApi(api)
    plain(repo, 'update-ref', 'refs/heads/task', head)
    plain(repo, 'update-ref', 'refs/heads/main', head)
    await localReviewBranches(h, repo)
    rules = await h.reviewRules()
  }
  await rules.configure(project.id,'owner/repo','assigned-issue',['assigner'],undefined,{cli,model:'model',reasoningEffort:cli === 'antigravity' ? '' : 'high'})
  const rule = rules.rules()[0]!
  rules.setLimits(rule.id,rule.revision,'',limited ? 1 : slots+1,slots,true)
  await rules.setMode(rule.id,'automatic',rule.revision,rules.projectLimits(project.id).version,true)
  assigned = true
  await rules.tick()
  const history = () => rules.previews().reverse().map(p => p.refusal ?? p.state)
  assert.deepEqual(history(), [...Array(slots).fill('started'),'preview'])
  assert.equal(h.reviewSlots(project.id),slots)
  const tabs = (await h.request('desktop:get-state')).tabs.filter(t => t.issueDelivery)
  const tab = tabs.find(t => t.title === 'Fix issue #1')!
  assert.equal(tab.issueDelivery,true)
  assert.match(h.spawns[0]!.args.at(-1)!, /Merge only the PR for this issue .*After confirming the merge, clean up only its task branches/)
  if (linux) {
    assert.ok(tab.wslWorktreeOwner)
    const cleanups = h.observeWslCleanups()
    t.after(() => assert.deepEqual(cleanups, [], 'an automatic close keeps the WSL checkout'))
  }
  if (!tab.lastSessionId) h.updateSessionId(tab.id, SOURCE)
  const activity = linux || cli !== 'copilot' ? h.sessionScreen : h.sessionActivity
  for (const worker of tabs) activity(worker.id,'working')
  const lateReview = kind === 'codex' || limited
  if (!lateReview) await h.reviewDelivery(tab.id, head)
  const checkOpenPull = async () => {
    if (lateReview) {
      await rules.tick()
      assert.equal(h.spawns[0]!.stopped,false,'no review yet')
      assert.equal(pullReads,0)
      await h.reviewDelivery(tab.id,head)
    }
    const before = pullReads
    await rules.tick()
    assert.equal(pullReads,before+1,'checked the delivery PR after issue completion')
    assert.equal(h.spawns[0]!.stopped,false,'the delivery PR is still open')
    pullClosed = true
    h.advanceRuleClock(121000)
  }
  if (linux) {
    closed = true
    await rules.tick()
    assert.equal(h.spawns.length,slots)
  }
  h.advanceRuleClock(5000)
  activity(tab.id,'idle')
  closed = true
  await rules.tick()
  if (limited) {
    assert.equal(h.reviewSlots(project.id),0)
    assert.equal(rules.previews().at(-1)?.deliveryOutcome,'completed')
    assert.ok(rules.previews()[0]?.waitUntil, 'the finished delivery still used a daily start')
    await h.requestSettings('desktop-settings:update-preferences', {maxSessionTabs:1,trayEnabled:false})
    rules.setLimits(rule.id,rules.rules()[0]!.revision,rules.projectLimits(project.id).version,2,slots,true)
    await rules.tick()
    assert.match(rules.previews()[0]?.refusal ?? '',/Close a session tab/)
    assert.equal(rules.rules()[0]?.dayLaunches,1)
    assert.equal(h.spawns.length,1)
    h.advanceRuleClock(11000)
    await checkOpenPull()
    await rules.tick()
    assert.equal(h.spawns[0]?.stopped, true)
    assert.ok(!(await h.request('desktop:get-state')).tabs.some(t => t.id === tab.id))
    return
  }
  assert.deepEqual(history(),Array(slots+1).fill('started'))
  assert.equal(rules.previews().at(-1)?.deliveryOutcome,'completed')
  await rules.tick()
  assert.equal(h.spawns.length,slots+1)
  assert.ok(h.spawns.every(spawn=>!spawn.stopped))
  assert.equal(h.reviewSlots(project.id),slots)
  const live = (await h.request('desktop:get-state')).tabs.find(t => t.id === tab.id)!
  assert.equal(live.status,'running')
  assert.deepEqual(live.wslWorktree ?? live.launchWorktreePath,tab.wslWorktree ?? tab.launchWorktreePath)
  h.advanceRuleClock(11000)
  if (kind === 'antigravity fork') {
    pullClosed = true
    assert.ok(agy)
    h.setCloseSummaryOwnershipHook(id => id === live.lastSessionId)
    agy.stored.add(FORK)
    agy.copy = async () => {
      // The rule is ready to close its completed tab while ACP is copying the conversation.
      await rules.tick()
      assert.equal(h.spawns[0]!.stopped, false)
      return FORK
    }
    const result = await h.request('desktop:fork-antigravity-tab', tab.id, live.lastSessionId, 'Copy')
    assert.equal(result.tabs.find(t => t.id === result.activeTabId)?.lastSessionId, FORK)
    h.advanceRuleClock(121000)
    await rules.tick()
    assert.ok((await h.request('desktop:get-state')).tabs.some(t => t.id === tab.id && t.status === 'running'))
    assert.ok(h.spawns.every(spawn => !spawn.stopped))
    return
  }
  await checkOpenPull()
  await rules.tick()
  assert.equal(h.spawns[0]!.stopped, true)
  assert.ok(h.spawns.slice(1).every(spawn => !spawn.stopped))
  assert.ok(!(await h.request('desktop:get-state')).tabs.some(t => t.id === tab.id))
  await h.worktreeCleanups()
  if (!linux) assert.ok(existsSync(tab.launchWorktreePath!))
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(saved.sessionArchive.closed[0].tab.lastSessionId, live.lastSessionId)
  assert.deepEqual(saved.sessionArchive.recentCloses ?? [], [])
}))

for (const scenario of ['idle', 'permission', 'boxed permission', 'quoted permission', 'queued', 'new turn', 'veto', 'typing', 'browser']) test(`a WSL rule verifies the submitted review before closing (${scenario})`, async () => fixture(async (h, directory) => {
  const { project, github, rules, answers } = await linuxReviews(h, directory)
  const boxed = scenario === 'boxed permission' || scenario === 'quoted permission'
  const takeover = scenario === 'queued' || scenario === 'quoted permission'
  await automaticReviews(rules, project.id, boxed ? 'copilot' : 'codex')
  github.open(1)
  await rules.tick()
  const spawn = h.spawns[0]!
  const marker = spawn.args.at(-1)?.match(/desktop-review:[0-9a-f]{32}/)?.[0]
  assert.ok(marker)
  const tab = (await h.request('desktop:get-state')).tabs.find(t => t.title === 'Review PR #1')!
  h.updateSessionId(tab.id, SOURCE)
  h.sessionScreen(tab.id, 'working')
  if (boxed || scenario === 'queued' || scenario === 'permission') {
    h.createTestWindow()
    h.focusMainWindow(false)
    if (boxed) {
      const frame = ['╭────────╮', '│ Do you want to run this command? │', '│ ❯ 1. Yes │', '│ 2. No │',
        '│ ↑/↓ to navigate · enter to select · esc to cancel │', '╰────────╯']
      if (takeover) frame.push('The earlier prompt is shown above.')
      spawn.emitData('\x1b[2J\x1b[H' + frame.join('\r\n'))
      await pause(200)
    } else if (scenario === 'permission') h.sessionScreen(tab.id, 'approval-needed')
    else await h.request('desktop:write-tab', tab.id, 'Explain the second finding to me')
    await h.request('desktop:write-tab', tab.id, '\r')
    assert.ok(spawn.written.includes('\r'))
    if (boxed) spawn.emitData('\x1b[2J\x1b[HWorking')
    h.sessionScreen(tab.id, 'working')
    await passTime(2100) // An emptied draft alone cannot tell whether the person took over.
  }
  h.sessionScreen(tab.id, 'idle')
  h.advanceRuleClock(11000)
  let submitted = false, reads = 0
  answers['workflow-read'] = async ({ path }) => {
    const respond = (data:unknown) => ({owner:'f'.repeat(64),data})
    if (path === 'repos/owner/repo/issues/1/comments?per_page=100') return respond([[]])
    if (path !== 'repos/owner/repo/pulls/1/reviews?per_page=100') return respond(await github.api(String(path)))
    reads++
    if (!submitted) return respond([[]])
    if (scenario === 'new turn') {
      h.sessionScreen(tab.id, 'working')
      h.sessionScreen(tab.id, 'idle')
    }
    return respond([[{ state:'COMMENTED', user:{id:8}, commit_id:'a'.repeat(40), submitted_at:new Date().toISOString(),
      pull_request_url:'https://api.github.com/repos/owner/repo/pulls/1',
      body:'Review complete with findings\nFound a problem.\n<!-- ' + marker + ' -->' }]])
  }
  await rules.tick()
  assert.equal(reads, takeover ? 0 : 1)
  assert.equal(spawn.stopped, false)
  submitted = true
  let requests = 0
  if (scenario === 'veto' || scenario === 'typing') {
    h.createTestWindow()
    h.focusMainWindow(false)
    h.onToolRelease(async () => {
      requests++
      if (scenario === 'veto') return null
      await h.request('desktop:write-tab', tab.id, 'draft')
      return () => {}
    })
  }
  if (scenario === 'browser') {
    h.createTestWindow()
    await h.request('desktop:activate-tab', tab.id)
    await h.request('desktop:tools-action', project.id, {type:'add',kind:'browser'})
    h.focusMainWindow(false)
    h.onToolRelease(async () => { requests++; return null })
  }
  h.advanceRuleClock(120000)
  await rules.tick()
  h.advanceRuleClock(120000)
  await rules.tick()
  assert.equal(reads, takeover ? 0 : scenario === 'browser' ? 1 : 2)
  assert.equal(requests, scenario === 'veto' || scenario === 'typing' ? 1 : 0)
  if (scenario === 'typing') assert.ok(spawn.written.includes('draft'))
  const shouldClose = scenario === 'idle' || scenario === 'permission' || scenario === 'boxed permission'
  assert.equal(spawn.stopped, shouldClose)
  assert.equal((await h.request('desktop:get-state')).tabs.some(t => t.id === tab.id), !shouldClose)
}))

test('a WSL review waits for a free slot without asking Linux, and the next one starts when a review is done', async () => fixture(async (h, directory) => {
  const { project, asked, github, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot', 2)
  github.open(1, 2, 3)
  await rules.tick()
  assert.equal(h.spawns.length, 2)
  asked.length = 0
  await rules.tick()
  assert.deepEqual(asked, [])
  assert.deepEqual(rules.previews().map(item => item.state).sort(), ['preview', 'started', 'started'])
  const tab = (await h.request('desktop:get-state')).tabs.find(item => item.title === 'Review PR #1')!
  h.sessionActivity(tab.id, 'working'); h.sessionActivity(tab.id, 'idle')
  await rules.tick()
  assert.equal(h.spawns.length, 3)
}))

test('a WSL review keeps its read limit through verification and refunds only a preflight timeout', async () => fixture(async (h, directory) => {
  const { project, asked, answers, github, rules, start } = await linuxReviews(h, directory)
  const save = (gitReadTimeoutSeconds: number) => h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false, gitReadTimeoutSeconds })
  await automaticReviews(rules, project.id, 'copilot')
  await save(47)
  github.open(1)
  answers['rule-preflight'] = () => { throw h.checkoutFailure('config', 'timeout', 47_000, 47_012) }
  await rules.tick()
  const [waiting] = rules.previews()
  assert.equal(asked[0]!.request.gitReadTimeoutSeconds, 47)
  assert.equal(waiting!.state, 'preview')
  assert.equal(waiting!.needsPerson, 'start')
  assert.match(waiting!.refusal!, /Git config timed out after 47012 ms \(limit 47 s\)/)
  assert.equal(rules.rules()[0]!.dayLaunches, 0)
  asked.length = 0
  await save(56)
  answers['rule-preflight'] = async () => {
    await save(61)
    return { repository: 'owner/repo', start }
  }
  const failure = h.checkoutFailure('revision', 'timeout', 56_000, 56_008)
  answers['rule-worktree'] = () => { throw failure }
  await rules.startPreview(waiting!.id)
  const [uncertain] = rules.previews()
  assert.deepEqual(asked.filter(item => 'gitReadTimeoutSeconds' in item.request)
    .map(item => [item.op, item.request.gitReadTimeoutSeconds]),
    [['rule-preflight', 56], ['worktree-prepare', 56], ['worktree', 56], ['rule-worktree', 56]])
  assert.equal(uncertain!.state, 'uncertain')
  assert.ok(uncertain!.worktreeName)
  assert.deepEqual(uncertain!.checkoutFailure, failure.diagnostic)
  assert.equal(rules.rules()[0]!.dayLaunches, 1)
  await rules.tick()
  assert.equal(asked.filter(item => item.op === 'worktree').length, 1)
  assert.equal(h.spawns.length, 0)
}))

test('what Linux refuses or cannot answer is refunded and waits for Start', async () => fixture(async (h, directory) => {
  const { project, asked, answers, github, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot')
  github.open(1)
  const refusals: [() => unknown, RegExp, 'start' | 'rule'][] = [
    [() => ({ problem: 'gh-auth' }), /gh auth login/, 'start'],
    [() => ({ problem: 'settings' }), /does not accept the model/, 'rule'],
    [() => ({ problem: '/home/u/secret' }), /verify the Git checkout/, 'start'],
    [() => null, /verify the Git checkout/, 'start'],
    [() => { throw new Error('WSL disconnected') }, /did not answer/, 'start'],
    [() => ({ repository: 'other/repo', start: 'b'.repeat(40) }), /one fetch URL and one push URL/, 'start'],
  ]
  for (const [answer, message, needsPerson] of refusals) {
    answers['rule-preflight'] = answer
    asked.length = 0
    if (rules.previews().length) await rules.startPreview(rules.previews()[0]!.id)
    else await rules.tick()
    const [preview] = rules.previews()
    assert.equal(preview!.state, 'preview')
    assert.match(preview!.refusal!, message)
    assert.equal(preview!.needsPerson, needsPerson)
    assert.deepEqual(asked.map(item => item.op), ['rule-preflight'])
    await rules.tick()
    assert.equal(asked.length, 1, 'it is not retried by itself')
  }
  assert.equal(rules.rules()[0]!.launches, 0)
  assert.equal(h.spawns.length, 0)
  // A draft again while Linux was checking: it can still start later.
  answers['rule-preflight'] = () => { github.pulls[0]!.draft = true; return { repository: 'owner/repo', start: 'b'.repeat(40) } }
  await rules.startPreview(rules.previews()[0]!.id)
  assert.match(rules.previews()[0]!.refusal!, /became a draft/)
  assert.deepEqual([rules.previews()[0]!.state, rules.previews()[0]!.needsPerson], ['preview', undefined])
  // Closed while Linux was checking: it does not come back when it reopens.
  const [pull] = github.pulls
  pull!.draft = false
  answers['rule-preflight'] = () => { github.pulls.length = 0; return { repository: 'owner/repo', start: 'b'.repeat(40) } }
  await rules.startPreview(rules.previews()[0]!.id)
  assert.equal(asked.some(item => item.op === 'worktree'), false)
  assert.match(rules.previews()[0]!.refusal!, /closed while Desktop checked/)
  assert.deepEqual([rules.previews()[0]!.state, rules.rules()[0]!.launches], ['stale', 0])
  github.pulls.push(pull!)
  await assert.rejects(rules.startPreview(rules.previews()[0]!.id))
  assert.equal(h.spawns.length, 0)
}))

test('removing a project turns off its “review new PRs”, so a rule elsewhere can be Automatic', async () => fixture(async (h, directory) => {
  const queue = (id: string) => ({ [id]: { enabled: true, repository: 'owner/repo', activatedAt: 1, seen: [], waiting: [], expected: [], lastError: null } })
  const file = join(directory, 'pr-review-queue.json')
  const { active, project, rules } = await linuxReviews(h, directory)
  await writeFile(file, JSON.stringify({ ...queue(active.id), ...queue('removed-by-an-older-version') }))
  await assert.rejects(automaticReviews(rules, project.id, 'copilot'), /already on for this repository/)
  await h.request('desktop:remove-profile', active.id)
  const rule = rules.rules()[0]!
  await rules.setMode(rule.id, 'automatic', rule.revision, rules.projectLimits(project.id).version, true)
  assert.equal(rules.rules()[0]!.mode, 'automatic')
  await waitFor(async () => JSON.parse(await readFile(file, 'utf8'))[active.id].enabled as boolean, enabled => !enabled, 'the removed project’s queue was not saved as off')
}))

for (const [what, change] of Object.entries({
  'a pause after the worktree is made': { op: 'worktrees', pause: true },
  'a pause during the last look': { op: 'rule-worktree', pause: true },
  'a closure that saving another rule saw while the worktree is made': { op: 'worktrees', now: 'closed' },
  'a closure that saving another rule saw during the last look': { op: 'rule-worktree', now: 'closed' },
  'a draft that saving another rule saw while the worktree is made': { op: 'worktrees', now: 'draft' },
  'a draft that saving another rule saw during the last look': { op: 'rule-worktree', now: 'draft' },
  'a worktree on another commit': { op: 'rule-worktree', answer: { repository: 'owner/repo', head: 'e'.repeat(40), branch: '' } },
  'a skill that could not be installed for the session': { op: 'launch', answer: { program: '/usr/bin/copilot', args: [], version: '1', warning: null, sessionId: null } },
  'a Copilot review guide edited during the start': { op: 'rule-worktree', guide: 'f'.repeat(64) },
  'a Codex review guide edited during the start': { op: 'rule-worktree', guide: 'f'.repeat(64), cli: 'codex' },
  'a review guide removed during the start': { op: 'rule-worktree', guide: null },
} as Record<string, { op: string; pause?: boolean; now?: 'closed' | 'draft'; answer?: unknown; guide?: string | null; cli?: 'codex' }>)) test(`${what} starts no WSL review`, async () => fixture(async (h, directory) => {
  const { active, project, answers, github, rules, start, guide } = await linuxReviews(h, directory)
  const cli = change.cli ?? 'copilot'
  await automaticReviews(rules, project.id, cli)
  github.open(1)
  answers[change.op] = request => {
    if (change.pause) void rules.setPaused(true, project.id)
    if (change.answer) return change.answer
    const path = String(request.path ?? request.root), name = path.split('/').at(-1)!
    const usual = change.op === 'worktrees' ? [{ path, name, branch: name }] : { repository: 'owner/repo', head: start, branch: name, guide: change.guide === undefined ? guide : change.guide }
    if (!change.now) return usual
    if (change.now === 'closed') github.pulls.length = 0
    else github.pulls[0]!.draft = true
    return rules.configure(project.id, 'owner/repo', 'opened-pr', ['author'], undefined, undefined, { cli: 'copilot', model: '', reasoningEffort: '' }).then(() => usual)
  }
  await rules.tick()
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.match(preview!.worktreeName!, /^desktop-review-pr-1-/)
  assert.equal(h.spawns.length, 0)
  assert.equal(h.reviewSlots(project.id), 0)
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeProfileId, active.id)
  await rules.tick()
  assert.equal(rules.previews().length, 1)
}))
