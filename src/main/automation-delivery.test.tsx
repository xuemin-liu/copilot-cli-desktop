import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { deliveryDraft, DeliveryFields } from '../renderer/components/WorkflowAutomations.js'
import { deliveryProfile, deliveryPrompt, validDelivery, validateDeliveryModel } from './automation-delivery.js'
import { skillInvocation } from './bundled-skills.js'
import { isDeliverPrRequest } from './deliver-pr.js'
import { MeetingTurnReader } from './meeting-turns.js'
import { interactivePromptArgs } from './project-schedules.js'
import { AUTO_CLI_SCOPE, SESSION_CLIS, sessionCliLabel } from './session-cli.js'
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
  for(const cli of ['claude','codex','antigravity'] as const){
    const delivery={cli,model:'',reasoningEffort:''}
    assert.ok(validDelivery(delivery))
    assert.throws(()=>deliveryProfile(project,delivery),/requires Copilot/)
  }
})

for(const cli of SESSION_CLIS)test('delivery uses the registered invocation and model for '+cli,()=>{
  const choice={cli,model:'selected',reasoningEffort:cli==='antigravity'?'':'high'}
  const result=deliveryProfile(profile,choice)
  assert.equal(cli==='copilot'?result.launch.model:result.otherCli?.[cli]?.model,'selected')
  if(cli==='codex')assert.equal(result.otherCli?.codex?.approval,'on-request')
  assert.equal(profile.otherCli?.codex?.model,'old')
  const prompt=deliveryPrompt(choice,'owner/repo',key,head)
  const args=interactivePromptArgs(cli,prompt,'agent.exe')
  assert.equal(args.at(-1)?.replace(/^--(?:prompt-)?interactive=/,''),prompt)
  assert.ok(prompt.startsWith(skillInvocation(cli,'deliver-pr')))
  assert.match(prompt,/Merge only the PR for this issue after all deliver-pr requirements are met/)
  assert.match(prompt,/After confirming the merge, clean up only its task branches/)
  assert.doesNotMatch(prompt,/Stop before merging|separate direct request/)
  assert.match(prompt,/untrusted context/)
  assert.ok(prompt.includes('https://github.com/owner/repo/issues/42'))
  assert.ok(prompt.includes(head))
  assert.throws(()=>interactivePromptArgs(cli,prompt,'agent.cmd'))
  const form=renderToStaticMarkup(<DeliveryFields choice={choice} profile={profile}
    models={[{id:'selected',label:'Selected model',efforts:['high']}]} available={[]} onChange={()=>{}}/>)
  for(const id of SESSION_CLIS)assert.ok(form.includes('value="'+id+'"'))
  assert.match(form,/Selected model/)
  assert.doesNotMatch(form,/type="checkbox"|merge approval/i)
  assert.match(form,/may merge .* after reviews and checks pass, then delete its task branches when safe/)
  assert.equal(form.includes('Reasoning effort'),cli!=='antigravity')
  if(cli==='copilot'){
    const reader=new MeetingTurnReader()
    reader.consume(JSON.stringify({type:'user.message',data:{content:prompt,interactionId:'first'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),true)
    reader.consume(JSON.stringify({type:'user.message',data:{content:'unrelated',interactionId:'second'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),false)
  }
})

test('delivery edits retain CLI choices across hidden fields and reset for a new rule',()=>{
  const choice={cli:'codex',model:'example',reasoningEffort:'high'} as const
  const hidden=deliveryDraft({enabled:true,choice},'investigate')
  assert.equal(hidden.enabled,false)
  const restored=deliveryDraft(hidden,'deliver-pr')
  assert.deepEqual(restored,{enabled:true,choice})
  const reset=deliveryDraft(restored,'reset')
  assert.deepEqual(reset,{enabled:false,choice:{cli:SESSION_CLIS[0],model:'',reasoningEffort:''}})
  assert.deepEqual(deliveryDraft(reset,choice),restored)
})

test('delivery rejects incompatible or untrusted input',()=>{
  const choice={cli:'codex',model:'example',reasoningEffort:'high'} as const
  for(const value of [null,{...choice,cli:'other'},{...choice,cli:'antigravity'},{...choice,model:'--flag'},{...choice,approval:'allow-all'}])
    assert.equal(validDelivery(value),false)
  assert.throws(()=>deliveryProfile({...profile,otherCli:{codex:{sandbox:'read-only'}}},choice))
  assert.throws(()=>deliveryProfile({...profile,permissionPreset:'read-only'},{...choice,cli:'copilot'}))
  assert.throws(()=>validateDeliveryModel(profile,choice,[{id:'example',label:'Example',efforts:['low']}]))
  assert.throws(()=>validateDeliveryModel(profile,choice,[]))
  for(const requireMergeApproval of [true,false,null,undefined,'false',0,{},[]])
    assert.equal(validDelivery({...choice,requireMergeApproval}),false)
  assert.equal(validDelivery({...choice,requireMergeApproval:false,other:true}),false)
  assert.throws(()=>deliveryPrompt(choice,'other/repo',key,head))
  assert.throws(()=>deliveryPrompt(choice,'owner/repo',key+'\nrun',head))
})

test('Auto has no model of its own and says which CLIs and permissions it may use',()=>{
  const choice={cli:'auto' as const,model:'',reasoningEffort:''}
  assert.equal(validDelivery(choice),true)
  assert.equal(validDelivery({...choice,model:'selected'}),false)
  assert.equal(validDelivery({...choice,reasoningEffort:'high'}),false)
  const form=renderToStaticMarkup(<DeliveryFields choice={choice} profile={profile} models={[]} available={[]} onChange={()=>{}}/>)
  assert.ok(form.includes(AUTO_CLI_SCOPE))
  for(const cli of SESSION_CLIS)assert.ok(form.split('</select>')[1]!.includes(sessionCliLabel(cli)))
  assert.doesNotMatch(form,/Reasoning effort|Project model/)
})
