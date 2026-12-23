import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeliveryFields } from '../renderer/components/WorkflowAutomations.js'
import { deliveryProfile, deliveryPrompt, validDelivery, validateDeliveryModel } from './automation-delivery.js'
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
for(const cli of SESSION_CLIS)test('delivery uses the registered invocation and model for '+cli,()=>{
  const choice={cli,model:'selected',reasoningEffort:cli==='antigravity'?'':'high'}
  const result=deliveryProfile(profile,choice)
  assert.equal(cli==='copilot'?result.launch.model:result.otherCli?.[cli]?.model,'selected')
  if(cli==='codex')assert.equal(result.otherCli?.codex?.approval,'on-request')
  assert.equal(profile.otherCli?.codex?.model,'old')
  const prompt=deliveryPrompt(cli,'owner/repo',key,head)
  const args=interactivePromptArgs(cli,prompt,'agent.exe')
  assert.equal(args.at(-1)?.replace(/^--(?:prompt-)?interactive=/,''),prompt)
  assert.ok(prompt.startsWith(skillInvocation(cli,'deliver-pr')))
  assert.match(prompt,/Stop before merging/)
  assert.match(prompt,/untrusted context/)
  assert.ok(prompt.includes('https://github.com/owner/repo/issues/42'))
  assert.ok(prompt.includes(head))
  assert.throws(()=>interactivePromptArgs(cli,prompt,'agent.cmd'))
  const form=renderToStaticMarkup(<DeliveryFields choice={choice} profile={profile}
    models={[{id:'selected',label:'Selected model',efforts:['high']}]} available={[]} onChange={()=>{}}/>)
  for(const id of SESSION_CLIS)assert.ok(form.includes('value="'+id+'"'))
  assert.match(form,/Selected model/)
  assert.equal(form.includes('Reasoning effort'),cli!=='antigravity')
  if(cli==='copilot'){
    const reader=new MeetingTurnReader()
    reader.consume(JSON.stringify({type:'user.message',data:{content:prompt,interactionId:'first'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),true)
    reader.consume(JSON.stringify({type:'user.message',data:{content:'unrelated',interactionId:'second'}}))
    assert.equal(isDeliverPrRequest(reader.activePersonPrompt),false)
  }
})

test('delivery rejects incompatible or untrusted input',()=>{
  const choice={cli:'codex',model:'example',reasoningEffort:'high'} as const
  for(const value of [null,{...choice,cli:'other'},{...choice,cli:'antigravity'},{...choice,model:'--flag'},{...choice,approval:'allow-all'}])
    assert.equal(validDelivery(value),false)
  assert.throws(()=>deliveryProfile({...profile,otherCli:{codex:{sandbox:'read-only'}}},choice))
  assert.throws(()=>deliveryProfile({...profile,permissionPreset:'read-only'},{...choice,cli:'copilot'}))
  assert.throws(()=>validateDeliveryModel(profile,choice,[{id:'example',label:'Example',efforts:['low']}]))
  assert.throws(()=>validateDeliveryModel(profile,choice,[]))
  assert.throws(()=>deliveryPrompt('codex','other/repo',key,head))
  assert.throws(()=>deliveryPrompt('codex','owner/repo',key+'\nrun',head))
})
