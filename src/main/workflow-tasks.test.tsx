import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkflowStore } from './workflow-store.js'
import { WorkflowTasks } from '../renderer/components/WorkflowTasks.js'
import { WorkflowAutomations } from '../renderer/components/WorkflowAutomations.js'
import { DeliveryQueue } from '../renderer/components/WorkflowDeliveries.js'
import {TaskFollowups} from '../renderer/components/WorkflowFollowups.js'
import type {FollowupDefault} from './workflow-followups.js'

test('Linux reviews expose the PR and tracking controls without a fictitious conversation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'review-tracking-'))
  const store=new WorkflowStore(join(dir,'tasks.sqlite'))
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true})})
  const task=store.submitted(randomUUID(),'project','Linux review',{origin:'automation',reviewOnly:true,pullUrl:'https://github.com/owner/repo/pull/1'})
  store.automationStatus(task.id,'ready','Watching new revisions')
  const markup=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
  assert.match(markup,/Open PR/)
  assert.match(markup,/Watching new revisions/)
  assert.match(markup,/End tracking/)
  assert.doesNotMatch(markup,/Allow ten more/)
  const capped=renderToStaticMarkup(<WorkflowTasks tasks={[{...task,reviewExtension:'linux-review:offer'}]} />)
  assert.match(capped,/Allow ten more/)
  assert.doesNotMatch(markup,/Open session|Open it from History|CLI session keeps running|Structured reports/)
})

test('a WSL task opens an existing tab and offers Linux recovery after close',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linux-task-'))
  const store=new WorkflowStore(join(dir,'tasks.sqlite'))
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true})})
  const task=store.submitted(randomUUID(),'project','Linux schedule',{origin:'automation',repositoryPath:'wsl:project'})
  const tab={id:'open-tab',lastSessionId:task.sessionId,workspaceProfileId:task.projectId,wslDistro:'Ubuntu',cliVersion:'1.0.129'} as import('./types.js').DesktopSessionTab
  const open=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} tabs={[tab]} />)
  assert.match(open,/Open session/)
  assert.match(open,/permission before pushing or posting replies/)
  assert.doesNotMatch(open,/only through Desktop/)
  assert.doesNotMatch(open,/original WSL project/)
  const closed=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
  assert.doesNotMatch(closed,/Open session|Open it from History/)
  assert.match(closed,/original WSL project/)
  assert.ok(closed.includes(task.sessionId))
  const handoffs=renderToStaticMarkup(<DeliveryQueue tasks={store.list()} error={null} deliveries={[{
    id:'handoff',sessionId:task.sessionId,source:'github/owner/repo/ci/head/check',revision:'one',scope:'rule',text:'',state:'uncertain',
  }]} />)
  assert.match(handoffs,/continue there manually/)
  assert.match(handoffs,/Discard handoff/)
  assert.doesNotMatch(handoffs,/Send again/)
  const expired=renderToStaticMarkup(<DeliveryQueue tasks={[task]} error={null} deliveries={[{
    id:'expired',sessionId:task.sessionId,source:'github/batch/old',revision:'one',scope:'previous',text:'',state:'uncertain',retryUnavailable:true,
  }]} />)
  assert.match(expired,/original follow-up enrollment is unavailable/)
  assert.match(expired,/Discard handoff/)
  assert.doesNotMatch(expired,/Send again/)
  const history=renderToStaticMarkup(<WorkflowAutomations tasks={store.list()} profiles={[]} rules={[]} paused={false} pausedProjects={[]} previews={[{
    id:'item',ruleId:'rule',sessionId:task.sessionId,key:'source',revision:'one',version:'v',title:'Investigation',summary:'',createdAt:1,state:'started',
  }]} />)
  for(const markup of [handoffs,history]){
    assert.match(markup,/original WSL project/)
    assert.doesNotMatch(markup,/Open (task )?session/)
  }
})

test('an older active task remains reachable after fifty newer tasks complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-history-'))
  const store = new WorkflowStore(join(dir, 'tasks.sqlite'))
  try {
    store.submitted(randomUUID(), 'project', 'Active task A')
    for (let n = 0; n < 50; n++) {
      const task = store.submitted(randomUUID(), 'project', `Finished task ${n}`)
      store.finish(task.id, 'completed')
    }
    const markup = renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
    assert.match(markup, /Active task A/)
    assert.equal((markup.match(/Mark complete/g) ?? []).length, 1)
    assert.equal((markup.match(/>End tracking</g) ?? []).length, 1)
  } finally { store.close(); await rm(dir, { recursive: true, force: true }) }
})

test('task details expose questions, validation revisions, host links and report history',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-details-ui-')),store=new WorkflowStore(join(dir,'tasks.sqlite'))
  try {
    const task=store.submitted(randomUUID(),'project','Original request',{repositoryPath:'/repository',worktreePath:'/worktree',branch:'feature',comparisonGroup:'comparison-a',meetingId:'review-a'})
    store.report(task.sessionId,{taskId:task.id,assignmentId:task.assignmentId,scopeRevision:1,outcome:'needs-input',summary:'Choose behavior',question:'Which rounding policy?',artifacts:[{kind:'url',label:'Review PR',value:'https://github.com/o/r/pull/1'}],validation:[{name:'Tests',status:'not-run',revision:'abc123'}]})
    const markup=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
    for(const label of ['Original request','Which rounding policy?','/worktree','feature','comparison-a','review-a','Review PR','abc123','Report history'])assert.ok(markup.includes(label),label)
  } finally {store.close();await rm(dir,{recursive:true,force:true})}
})

test('workflow notices remain separate from later errors', () => {
  const notice = 'Review loop started for PR #42.'
  const markup = renderToStaticMarkup(<WorkflowTasks tasks={[]} notice={notice} error="Follow-up failed." />)
  assert.match(markup, /role="status">Follow-up failed\.<\/p>/)
  assert.match(markup, /role="status">Last notice · Review loop started for PR #42\.<\/p>/)
  assert.match(renderToStaticMarkup(<WorkflowTasks tasks={[]} notice={notice} />), /Last notice/)
})

test('Tasks distinguish manual controls, excluded sessions and observed reporting failures across versions',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-manual-ui-')),store=new WorkflowStore(join(dir,'tasks.sqlite'))
  try {
    const tab={id:'open-tab',title:'Existing conversation',lastSessionId:'existing-session',cliVersion:'1.0.82',sessionPermissionPreset:'default',workspaceProfileId:'project'} as import('./types.js').DesktopSessionTab
    const empty=renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[tab]} />)
    assert.match(empty,/Track this conversation/)
    // A tab that runs another CLI has a session id too, but its conversation is not Copilot's: it is never offered.
    const claude={...tab,id:'claude-tab',title:'Claude conversation',lastSessionId:'923c0d6e-59f2-44aa-874e-1bc7aebaefd3',cli:'claude'} as import('./types.js').DesktopSessionTab
    assert.equal(renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[claude]} />),'')
    const mixed=renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[tab,claude]} />)
    assert.match(mixed,/Existing conversation/)
    assert.doesNotMatch(mixed,/Claude conversation/)
    const task=store.manual('existing-session','project','Existing work',false)
    const active = renderToStaticMarkup(<WorkflowTasks tasks={store.list()} tabs={[tab]} />)
    assert.match(active, /<summary>Tasks · 1<\/summary>/)
    for (const cliVersion of ['1.0.82', '1.0.128', '1.0.129', '2.0.1-beta']) {
      const markup = renderToStaticMarkup(<WorkflowTasks tasks={store.list()} tabs={[{...tab, cliVersion}]} />)
      assert.doesNotMatch(markup, /Resume with task support|reports off|Structured reports|Check tracking/)
    }
    const linux={...tab,wslDistro:'Ubuntu',cliVersion:'1.0.129'}
    assert.match(renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[linux]} />),/Track this conversation/)
    assert.match(renderToStaticMarkup(<WorkflowTasks tasks={store.list()} tabs={[linux]} />),/Structured reports are unavailable/)
    for (const excluded of [{tempReviewer:{} as never}, {wslDistro:'Ubuntu'}]) {
      assert.equal(renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[{...tab,...excluded}]} />), '')
    }
    for (const restricted of [{sideChat:true as const}, {remote:true}, {sessionPermissionPreset:'read-only' as const}, {cliVersion:null}]) {
      const markup = renderToStaticMarkup(<WorkflowTasks tasks={store.list()} tabs={[{...tab,...restricted}]} />)
      assert.match(markup, /Structured reports are unavailable. Set the outcome manually/)
    }
    const warning = renderToStaticMarkup(<WorkflowTasks tasks={[]} tabs={[tab]} warnings={[
      {tabId:tab.id, message:'Could not track the prompt.'}, {tabId:'closed', message:'Stale warning'},
    ]} />)
    assert.match(warning, /Tasks · 0 · Check tracking/)
    assert.match(warning, /Existing conversation<\/strong> · Could not track the prompt/)
    assert.doesNotMatch(warning, /Stale warning/)
    assert.match(active,/Recorded outcome/)
    assert.match(active,/End current task and track another/)
    assert.doesNotMatch(active,/Delete task history/)
    store.finish(task.id,'completed')
    const history=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
    assert.match(history,/Delete task history/)
    assert.match(history,/sessions, files, worktrees and handoff evidence are kept/)
  }finally{store.close();await rm(dir,{recursive:true,force:true})}
})

test('project defaults are offered only to newer tasks and still require explicit enrollment',()=>{
  const defaults:FollowupDefault={revision:'default-revision',projectId:'project',repository:'owner/repo',reviewers:[{id:7,login:'reviewer'}],failedChecks:true,completeOnMerge:true,activatedAt:100}
  const old=renderToStaticMarkup(<TaskFollowups taskId="old" projectId="project" createdAt={99} projectDefault={defaults} />)
  const fresh=renderToStaticMarkup(<TaskFollowups taskId="new" projectId="project" createdAt={101} projectDefault={defaults} />)
  assert.doesNotMatch(old,/Use project defaults for this task/)
  assert.match(fresh,/Use project defaults for this task/)
  assert.match(fresh,/Enable follow-ups for this task/)
  assert.match(fresh,/verified merged/)
  assert.doesNotMatch(fresh,/<input type="checkbox"[^>]*checked=""/,'the template has not silently enabled any checkboxes')
})

test('untrusted artifact destinations and earlier report references remain visible before navigation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-artifacts-ui-')),store=new WorkflowStore(join(dir,'tasks.sqlite'))
  try{
    const task=store.submitted(randomUUID(),'project','Review evidence')
    const binding={taskId:task.id,assignmentId:task.assignmentId,scopeRevision:1}
    store.report(task.sessionId,{...binding,outcome:'needs-input',summary:'Baseline',artifacts:[{kind:'path',label:'Baseline evidence report',value:'/reports/baseline.txt'}]})
    store.report(task.sessionId,{...binding,outcome:'ready',summary:'Ready',artifacts:[{kind:'url',label:'Open the PR on GitHub',value:'https://github-login.example.net/session'}]})
    const markup=renderToStaticMarkup(<WorkflowTasks tasks={store.list()} />)
    assert.match(markup,/github-login\.example\.net/)
    assert.match(markup,/Baseline evidence report/)
    assert.match(markup,/\/reports\/baseline\.txt/)
    assert.match(markup,/>Open the PR on GitHub[^<]*github-login\.example\.net/,'the actual destination is visible in the action text')
  }finally{store.close();await rm(dir,{recursive:true,force:true})}
})

test('a fix loop shows its consent, a pending approval, a spent budget and an unsettled reply', () => {
  const form=renderToStaticMarkup(<TaskFollowups taskId="t" />)
  assert.match(form,/Fix review feedback \(fix loop\)/)
  assert.doesNotMatch(form,/permission before pushing or posting replies/)
  const grant={id:'11111111-1111-4111-8111-111111111111',taskId:'t',sessionId:'s',projectId:'p',scopeRevision:1,permissionKey:'a'.repeat(64),repository:'owner/repo',number:5,
    reviewers:[{id:7,login:'reviewer'}],failedChecks:false,enabled:true,activatedAt:0,seen:{},head:'a'.repeat(40),headCounts:{},total:4,health:'approval-pending' as const,checks:'absent' as const,
    role:'author' as const,marker:'🤖 ',accountId:42,limit:30,approval:{kind:'review' as const,head:'a'.repeat(40),base:'b'.repeat(40),ref:'9',at:1}}
  const pending=renderToStaticMarkup(<TaskFollowups taskId="t" grant={grant} />)
  assert.match(pending,/Confirm approval/)
  assert.match(pending,/4\/30 continuations/)
  assert.match(pending,/does not record which base/)
  const spent=renderToStaticMarkup(<TaskFollowups taskId="t" grant={{...grant,health:'limit',approval:null}} posts={[{id:'p1',grantId:grant.id,state:'uncertain',kind:'reply',target:100,createdAt:1}]} />)
  assert.match(spent,/Allow ten more/)
  assert.match(spent,/may not have reached GitHub/)
  assert.doesNotMatch(spent,/Confirm approval/)
  const ended=renderToStaticMarkup(<TaskFollowups taskId="t" grant={{...grant,enabled:false,health:'approved',approval:null}} />)
  assert.match(ended,/Approved at aaaaaaaaaaaa/)
})
