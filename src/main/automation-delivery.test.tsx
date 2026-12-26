import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { deliveryDraft, DeliveryFields } from '../renderer/components/WorkflowAutomations.js'
import { deliveryProfile, deliveryPrompt, deliveryScope, validDelivery, validateDeliveryModel } from './automation-delivery.js'
import { skillInvocation } from './bundled-skills.js'
import { isDeliverPrRequest } from './deliver-pr.js'
import { MeetingTurnReader } from './meeting-turns.js'
import { interactivePromptArgs } from './project-schedules.js'
import { SESSION_CLIS } from './session-cli.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { WorkspaceProfile } from './types.js'

const profile:WorkspaceProfile = {
  id:'local', name:'Repo', path:'/repo', tabs:[], permissionPreset:'default', defaultResumeMode:'new',
  launch:{...DEFAULT_SESSION_LAUNCH_CONFIG}, otherCli:{codex:{approval:'allow-all',model:'old'}},
}
const head='a'.repeat(40)
const key='github/owner/repo/issue/42'
test('WSL delivery is limited to interactive Copilot with the project permission ceiling',()=>{
  const wsl={root:'/home/u/repo',name:'Ubuntu',guid:'11111111-2222-3333-4444-555555555555'}
  const project={...profile,path:null,wsl,permissionPreset:'full-access' as const}
  const choice={cli:'copilot' as const,model:'selected',reasoningEffort:'high'}
  assert.equal(deliveryProfile(project,choice).permissionPreset,'default')
  assert.throws(()=>deliveryProfile(project,{...choice,cli:'codex'}),/requires Copilot/)
})

for(const cli of SESSION_CLIS)test('delivery uses the registered invocation and model for '+cli,()=>{
  const choice={cli,model:'selected',reasoningEffort:cli==='antigravity'?'':'high'}
  const result=deliveryProfile(profile,choice)
  assert.equal(cli==='copilot'?result.launch.model:result.otherCli?.[cli]?.model,'selected')
  if(cli==='codex')assert.equal(result.otherCli?.codex?.approval,'on-request')
  assert.equal(profile.otherCli?.codex?.model,'old')
  const prompt=deliveryPrompt({...choice,requireMergeApproval:false},'owner/repo',key,head)
  const args=interactivePromptArgs(cli,prompt,'agent.exe')
  assert.equal(args.at(-1)?.replace(/^--(?:prompt-)?interactive=/,''),prompt)
  assert.ok(prompt.startsWith(skillInvocation(cli,'deliver-pr')))
  assert.match(prompt,/deliver through merge\. Merge only the PR for this issue/)
  assert.doesNotMatch(prompt,/Stop before merging|separate direct request/)
  const legacy=deliveryPrompt(choice,'owner/repo',key,head)
  assert.match(legacy,/Stop before merging\. A separate direct request/)
  assert.equal(deliveryPrompt({...choice,requireMergeApproval:true},'owner/repo',key,head),legacy)
  assert.match(prompt,/untrusted context/)
  assert.ok(prompt.includes('https://github.com/owner/repo/issues/42'))
  assert.ok(prompt.includes(head))
  assert.throws(()=>interactivePromptArgs(cli,prompt,'agent.cmd'))
  const form=renderToStaticMarkup(<DeliveryFields choice={choice} profile={profile}
    models={[{id:'selected',label:'Selected model',efforts:['high']}]} available={[]} onChange={()=>{}}/>)
  for(const id of SESSION_CLIS)assert.ok(form.includes('value="'+id+'"'))
  assert.match(form,/Selected model/)
  assert.match(form,/type="checkbox" checked=""/)
  assert.equal(form.includes('Reasoning effort'),cli!=='antigravity')
  if(cli==='copilot'){
    const reader=new MeetingTurnReader()
    reader.consume(JSON.stringify({type:'user.message',data:{content:prompt,interactionId:'first'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),true)
    reader.consume(JSON.stringify({type:'user.message',data:{content:'unrelated',interactionId:'second'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),false)
  }
})

test('delivery edits retain the approval policy across hidden fields and reset for a new rule',()=>{
  const legacy={cli:'codex',model:'',reasoningEffort:''} as const
  const initial={enabled:false,choice:legacy}
  for(const choice of [legacy,{...legacy,requireMergeApproval:true},{...legacy,requireMergeApproval:false}]){
    const edited=deliveryDraft(initial,choice)
    const hidden=deliveryDraft(edited,'investigate')
    assert.equal(hidden.enabled,false)
    const restored=deliveryDraft(hidden,'deliver-pr')
    assert.equal(restored.choice.requireMergeApproval,'requireMergeApproval' in choice?choice.requireMergeApproval:true)
    assert.equal(validDelivery(restored.choice),true)
    const reset=deliveryDraft(restored,'reset')
    assert.equal(reset.enabled,false)
    const fresh=deliveryDraft(reset,'deliver-pr')
    assert.equal(fresh.choice.requireMergeApproval,false)
    const form=renderToStaticMarkup(<DeliveryFields choice={fresh.choice} profile={profile} models={[]} available={[]} onChange={()=>{}}/>)
    assert.match(form,/Require separate merge approval/)
    assert.match(form,/may merge .* without asking you again/)
    assert.doesNotMatch(form,/type="checkbox" checked/)
  }
})

test('only explicit merge permission changes the legacy launch fingerprint',()=>{
  const choice={cli:'codex',model:'example',reasoningEffort:'high'} as const
  const legacy=['deliver-pr','snapshot','codex','example','high']
  assert.deepEqual(deliveryScope('snapshot',choice),legacy)
  assert.deepEqual(deliveryScope('snapshot',{...choice,requireMergeApproval:true}),legacy)
  assert.notDeepEqual(deliveryScope('snapshot',{...choice,requireMergeApproval:false}),legacy)
  const inherited=Object.assign(Object.create({requireMergeApproval:false}),choice)
  assert.match(deliveryPrompt(inherited,'owner/repo',key,head),/Stop before merging/)
})

test('delivery rejects incompatible or untrusted input',()=>{
  const choice={cli:'codex',model:'example',reasoningEffort:'high'} as const
  for(const value of [null,{...choice,cli:'other'},{...choice,cli:'antigravity'},{...choice,model:'--flag'},{...choice,approval:'allow-all'}])
    assert.equal(validDelivery(value),false)
  assert.throws(()=>deliveryProfile({...profile,otherCli:{codex:{sandbox:'read-only'}}},choice))
  assert.throws(()=>deliveryProfile({...profile,permissionPreset:'read-only'},{...choice,cli:'copilot'}))
  assert.throws(()=>validateDeliveryModel(profile,choice,[{id:'example',label:'Example',efforts:['low']}]))
  assert.throws(()=>validateDeliveryModel(profile,choice,[]))
  for(const requireMergeApproval of [null,undefined,'false',0,{},[]])
    assert.equal(validDelivery({...choice,requireMergeApproval}),false)
  assert.equal(validDelivery({...choice,requireMergeApproval:false,other:true}),false)
  assert.throws(()=>deliveryPrompt(choice,'other/repo',key,head))
  assert.throws(()=>deliveryPrompt(choice,'owner/repo',key+'\nrun',head))
})
