import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AutomationScheduleSettings } from '../renderer/components/SettingsApp.js'
import { matchesSearch, searchTerms } from '../renderer/settings-search.js'
import { DEFAULT_AUTOMATION_SCHEDULE } from './automation-schedule.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { WorkspaceProfile } from './types.js'
import { IssueLaunchReport, WorkflowAutomations, resolveAutomationProject } from '../renderer/components/WorkflowAutomations.js'

test('stopped polling distinguishes restart from Resume and a pending retry leaves the controls available',()=>{
  const props={profiles:[],rules:[],previews:[],pausedProjects:[]}
  const stopped=renderToStaticMarkup(<WorkflowAutomations {...props} paused polling={{stopped:'Launch ownership',lastPoll:null,retries:[]}}/>)
  assert.match(stopped,/Automation · Polling stopped/)
  assert.match(stopped,/Launch ownership failed/)
  assert.match(stopped,/None this session/)
  assert.match(stopped,/Keep paused after restart/)
  assert.match(stopped,/Quit Desktop and restart/)
  assert.doesNotMatch(stopped,/Resume all|Create Preview/)
  const unavailable=renderToStaticMarkup(<WorkflowAutomations {...props} paused error="Storage unavailable"/>)
  assert.match(unavailable,/Polling stopped/)
  assert.doesNotMatch(unavailable,/Keep paused|Resume all/)
  const retry=renderToStaticMarkup(<WorkflowAutomations {...props} paused={false} polling={{lastPoll:1,retries:[
    {scope:'Session cleanup',retryAt:100,lastPoll:1},
  ]}}/>)
  assert.match(retry,/Retry pending/)
  assert.match(retry,/Session cleanup failed/)
  assert.match(retry,/Last successful poll/)
  assert.match(retry,/Pause all automatic work/)
  assert.doesNotMatch(retry,/Polling stopped/)
})

test('schedule controls show units, validated ranges, estimated demand and independent reset',()=>{
  const html=renderToStaticMarkup(<AutomationScheduleSettings snapshot={DEFAULT_AUTOMATION_SCHEDULE} update={()=>{}} />)
  assert.match(html,/min="1" max="100".*value="20"/)
  assert.match(html,/min="60" max="3600".*value="120"/)
  assert.match(html,/min="30" max="3600".*value="120"/)
  assert.match(html,/Reset automation schedule/)
  assert.ok(html.includes((3000).toLocaleString()))
  assert.ok(html.includes((8400).toLocaleString()))
  assert.ok(matchesSearch(html.replace(/<[^>]*>/g,''),searchTerms('rule limit discovery seconds retry delay')))
})

test('saved limits show current UTC usage, shared capacity and unlimited daily starts without a lifetime cap',()=>{
  const rule={id:'id',revision:'rev',projectId:'proj-a',scopeKey:'a'.repeat(64),repository:'owner/repo',
    template:'assigned-issue' as const,actors:[],mode:'automatic' as const,seen:{},activatedAt:1,health:'automatic',
    nextCheckAt:123456789,launches:34,day:0,dayLaunches:18,dailyLimit:null,capacity:{active:2,limit:2,version:'version',tabLimit:1}}
  const preview={id:'queued',ruleId:'id',revision:'rev',key:'github/owner/repo/issue/1',version:'v',
    title:'Issue',summary:'Summary',createdAt:1,state:'preview' as const,nextRetryAt:123456700}
  const html=renderToStaticMarkup(<WorkflowAutomations profiles={[profile('proj-a','My Project')]} rules={[rule]} previews={[preview]} paused={false} pausedProjects={[]} />)
  assert.match(html,/Next discovery check no earlier than/)
  assert.match(html,/Next retry check no earlier than/)
  assert.match(html,/0 of unlimited starts today/)
  assert.match(html,/2 of 2 project slots in use/)
  assert.match(html,/Unlimited daily starts/)
  assert.match(html,/Concurrent workers in My Project/)
  assert.match(html,/All project slots are in use/)
  assert.match(html,/mark it complete in Tasks/)
  assert.match(html,/History and worktrees are kept/)
  assert.match(html,/A tab can stay open after its slot is free/)
  assert.doesNotMatch(html,/\/10 starts|ten per rule/)
})

test('an uncertain worktree shows the failed Git command and keeps the inspection warning', () => {
  const preview = { id:'attempt', ruleId:'rule', revision:'rev', key:'github/org/repo/issue/1', version:'v',
    title:'Issue', summary:'Summary', createdAt:1, state:'uncertain' as const,
    checkoutFailure: { operation:'list' as const, reason:'timeout' as const, timeoutMs:30_000, elapsedMs:30_045 } }
  const html=renderToStaticMarkup(<WorkflowAutomations profiles={[]} rules={[]} previews={[preview]} paused={false} pausedProjects={[]} />)
  assert.match(html,/Git worktree list timed out after 30045 ms .*30 s/)
  assert.match(html,/will not retry automatically/)
  assert.match(html,/Inspect issue launch/)
  assert.doesNotMatch(html,/Retry issue launch/)
})

test('replacement previews explain why manual review is required even with identical summaries',()=>{
  const previews=(['changed','legacy'] as const).map(reviewRequired=>({
    id:reviewRequired,reviewRequired,ruleId:'rule',revision:'rev',key:'github/org/issue/issue/7',version:'version',
    title:'Investigate issue #7',summary:'Same text',createdAt:1,state:'preview' as const,
  }))
  const html=renderToStaticMarkup(<WorkflowAutomations profiles={[]} rules={[]} previews={previews} paused={false} pausedProjects={[]} />)
  assert.match(html,/The issue text changed/)
  assert.match(html,/earlier preview could not verify/)
  assert.match(html,/may omit or redact changes. Review org\/issue#7 on GitHub before starting manually/)
})

test('delivery rules and startable previews disclose merge and branch cleanup',()=>{
  const delivery={cli:'codex' as const,model:'model',reasoningEffort:'high'}
  const rule={id:'rule',revision:'rev',projectId:'project',scopeKey:'a'.repeat(64),repository:'org/repo',
    template:'assigned-issue' as const,actors:[],mode:'preview' as const,seen:{},activatedAt:1,health:'preview',
    launches:0,day:0,dayLaunches:0,dailyLimit:3,delivery}
  const previews=['old','rev'].map(revision=>({id:revision,ruleId:'rule',revision,key:'github/org/repo/issue/1',
    version:'version',title:'Bug',summary:'Summary',createdAt:1,state:'preview' as const,delivery}))
  const html=renderToStaticMarkup(<WorkflowAutomations profiles={[]} rules={[rule]} previews={previews} paused={false} pausedProjects={[]} />)
  assert.equal(html.match(/may merge the issue’s PR after reviews and checks pass, then delete its task branches when safe/g)?.length,2)
  assert.equal(html.match(/Start issue fix/g)?.length,1)
  assert.doesNotMatch(html,/merge approval/i)
})

test('delivery history identifies each original repository and action after a rule edit', () => {
  const previews = ['alpha','beta'].map(name=>({
    id:name, ruleId:'rule', revision:'old', key:'github/org/'+name+'/issue/1', version:'version',
    title:'Investigate issue #1', summary:'Same text', createdAt:1, state:'started' as const,
    deliveryBranch:'desktop-'+name,
    deliveryOutcome:name==='alpha'?'completed' as const:'not_planned' as const,
    delivery:{cli:'codex' as const,model:'model',reasoningEffort:'high'},
  }))
  const html=renderToStaticMarkup(<WorkflowAutomations profiles={[]} rules={[]} previews={previews} paused={false} pausedProjects={[]} />)
  assert.match(html,/Fix org\/alpha#1 with deliver-pr/)
  assert.match(html,/Fix org\/beta#1 with deliver-pr/)
  assert.match(html,/model · high · desktop-alpha/)
  assert.match(html,/model · high · desktop-beta/)
  assert.doesNotMatch(html,/merge approval|may merge/i)
  assert.match(html,/Issue closed as completed · Worker slot released/)
  assert.match(html,/Issue closed as not planned · Worker slot released/)
  assert.doesNotMatch(html,/Investigate issue #1/)
})

test('Resume explains assignment catch-up and Start follows the preview’s own project pause',()=>{
  const rule={id:'rule',revision:'rev',projectId:'proj-b',scopeKey:'a'.repeat(64),repository:'org/repo',
    template:'assigned-issue' as const,actors:[],mode:'preview' as const,seen:{},activatedAt:1,health:'preview',
    launches:0,day:0,dayLaunches:0,dailyLimit:3}
  const preview={id:'preview',ruleId:'rule',revision:'rev',key:'github/org/repo/issue/1',
    version:'version',title:'Bug',summary:'Summary',createdAt:1,state:'preview' as const}
  const render=(paused:boolean,pausedProjects:string[])=>renderToStaticMarkup(
    <WorkflowAutomations profiles={[profile('proj-a'),profile('proj-b')]} rules={[rule]} previews={[preview]} paused={paused} pausedProjects={pausedProjects}/>)
  const active=render(false,['proj-a'])
  assert.match(active,/Resume.*pending.*assignments/i)
  assert.match(active,/Off.*skips.*assignments/i)
  assert.match(active,/<button type="button">Start selected preview<\/button>/)
  for(const html of [render(true,[]),render(false,['proj-b'])])
    assert.match(html,/<button disabled="" type="button">Start selected preview<\/button>/)
})

const profile = (id: string, name = id): WorkspaceProfile => ({
  id,
  name,
  path: `D:\\projects\\${id}`,
  permissionPreset: 'default',
  defaultResumeMode: 'new',
  launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG },
  tabs: [],
})

test('resolveAutomationProject keeps valid selections and falls back when creating or pausing', () => {
  const a = profile('proj-a', 'Project A')
  const b = profile('proj-b', 'Project B')
  const c = profile('proj-c', 'Project C')

  assert.equal(resolveAutomationProject([], ''), '')
  assert.equal(resolveAutomationProject([], 'proj-a'), '')
  assert.equal(resolveAutomationProject([a, b], ''), 'proj-a', 'adding the first projects selects the first project')
  assert.equal(resolveAutomationProject([a, b], 'proj-b'), 'proj-b', 'valid selection is retained')
  assert.equal(resolveAutomationProject([a, b, c], 'proj-b'), 'proj-b', 'growing the list keeps the selected project')
  assert.equal(resolveAutomationProject([b, c], 'proj-b'), 'proj-b', 'removing an unselected project keeps the selected project')
  assert.equal(resolveAutomationProject([a], 'proj-b'), 'proj-a', 'removing the selected project falls back to the first remaining project')
  assert.equal(resolveAutomationProject([], 'proj-a'), '', 'removing the last project clears the selection')
})

test('resolveAutomationProject requires explicit replacement when editing a rule whose project is unavailable', () => {
  const a = profile('proj-a', 'Project A')
  const b = profile('proj-b', 'Project B')

  assert.equal(resolveAutomationProject([a, b], 'proj-b', true), 'proj-b', 'keeps the rule project when still present')
  assert.equal(resolveAutomationProject([a], 'proj-b', true), '', 'does not silently retarget when only one project remains')
  assert.equal(resolveAutomationProject([a, b], 'proj-gone', true), '', 'does not silently retarget when multiple projects remain')
  assert.equal(resolveAutomationProject([], 'proj-b', true), '', 'stays empty when no projects remain')
})

test('WorkflowAutomations disables project actions with no profiles and binds Pause/Resume to the selected profile', () => {
  const emptyHtml = renderToStaticMarkup(
    <WorkflowAutomations profiles={[]} rules={[]} previews={[]} paused={false} pausedProjects={[]} />,
  )
  assert.match(emptyHtml, /<button type="button" disabled="">Pause project<\/button>/)
  assert.match(emptyHtml, /<button disabled="" type="submit">Create Preview rule<\/button>/)

  const a = profile('proj-a', 'Project A')
  const b = profile('proj-b', 'Project B')
  const pausedHtml = renderToStaticMarkup(
    <WorkflowAutomations profiles={[a, b]} rules={[]} previews={[]} paused={false} pausedProjects={['proj-a']} />,
  )
  assert.match(pausedHtml, /<option value="proj-a" selected="">Project A<\/option>/)
  assert.match(pausedHtml, /<button type="button">Resume project<\/button>/)
  assert.match(pausedHtml, /<button type="submit">Create Preview rule<\/button>/)

  const activeHtml = renderToStaticMarkup(
    <WorkflowAutomations profiles={[a, b]} rules={[]} previews={[]} paused={false} pausedProjects={['proj-b']} />,
  )
  assert.match(activeHtml, /<button type="button">Pause project<\/button>/)
})

test('uncertain issue history offers inspection for either action but only a verified report offers a retry',()=>{
  const preview={id:'id',ruleId:'rule',revision:'rev',key:'github/owner/repo/issue/82',version:'old',title:'Investigate issue #82',
    summary:'Summary',createdAt:1,state:'uncertain' as const}
  const delivery={...preview,id:'fix',delivery:{cli:'codex' as const,model:'',reasoningEffort:''}}
  const history=renderToStaticMarkup(<WorkflowAutomations profiles={[]} rules={[]} paused pausedProjects={[]} previews={[preview,delivery]}/>)
  assert.equal(history.match(/Inspect issue launch/g)?.length,2)
  assert.doesNotMatch(history,/Retry issue launch/)
  const report={legacy:true,history:[],tabs:['tab-1'],sessions:[],notes:[],pulls:['https://github.com/owner/repo/pull/123'],
    issueUrl:'https://github.com/owner/repo/issues/82',blockers:['Earlier prompt possible']}
  const blocked=renderToStaticMarkup(<IssueLaunchReport preview={delivery} report={report} disabled={false} retry={()=>{}} onError={()=>{}}/>)
  assert.match(blocked,/Open matching tab/)
  assert.match(blocked,/Related PR/)
  assert.match(blocked,/Earlier prompt possible/)
  assert.match(blocked,/cannot retry older launches/)
  assert.doesNotMatch(blocked,/Retry issue launch/)
  const eligible=renderToStaticMarkup(<IssueLaunchReport preview={delivery} report={{...report,legacy:false,tabs:[],pulls:[],blockers:[],confirmation:'verified'}}
    disabled={false} retry={()=>{}} onError={()=>{}}/>)
  assert.match(eligible,/Retry issue launch/)
  const linux=renderToStaticMarkup(<IssueLaunchReport preview={preview} report={{...report,linuxProject:'project',sessions:['linux-session']}}
    disabled retry={()=>{}} onError={()=>{}}/>)
  assert.match(linux,/The WSL tab is closed.*linux-session/)
  assert.match(eligible,/may merge/)
})
