import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createGitFixture, supportsNulWorktreeList } from './fixtures/git-fixture.js'
import { inspectIssueCheckout } from './issue-launch-checkout.js'
import { inspectGithub, inspectSessions, issueNameMatches, type IssueTarget, type IssueEvidence } from './issue-launch-inspection.js'
import { worktreeNamePrefix } from './session-name.js'
import type { DesktopSessionTab } from './types.js'
import type { GithubApi } from './workflow-github.js'

const target: IssueTarget = { projectId:'project',repository:'owner/repo',number:82,key:'github/owner/repo/issue/82',attempts:[] }
const empty = (): IssueEvidence => ({ notes:[], blockers:[], tabs:[], sessions:[], pulls:[] })
const api: GithubApi = async path => {
  if (path === 'user') return {id:42}
  if (path.endsWith('/issues/82')) return {number:82,repository_url:'https://api.github.com/repos/owner/repo',state:'open',labels:[]}
  if (path.includes('/branches?')) return [[{name:'fix/issue-829-abcdef'}]]
  if (path.includes('/pulls?')) return [[{number:2,state:'open',title:'Fix #829',body:null,head:{ref:'fix/issue-829'}}]]
  if (path.includes('/timeline?')) return [[{event:'cross-referenced',source:{type:'issue',issue:{number:2}}}]]
  throw new Error('unexpected path')
}

test('issue evidence uses exact issue numbers, including Desktop’s truncated investigation slugs', async () => {
  const report=empty()
  await inspectGithub(api,target,report)
  assert.deepEqual(report,empty())
  assert.ok(issueNameMatches(82,'refs/remotes/origin/fix/issue-82-abc'))
  assert.ok(!issueNameMatches(82,'desktop-fix-issue-829-123abc'))
  const number=123456789
  assert.ok(issueNameMatches(number,worktreeNamePrefix('Investigate issue #'+number)+'-123abc'))
})

test('issue history separates open PRs and active claims from historical references without exposing comment text', async () => {
  const found=empty()
  const reference = (number:number,state:string) => ({event:'cross-referenced',source:{type:'issue',issue:{
    number,state,pull_request:{},html_url:'https://github.com/owner/repo/pull/'+number,
  }}})
  await inspectGithub(async path=>{
    if(path.includes('/timeline?'))return [[reference(12,'closed'),{event:'labeled',label:{name:'in-progress'}}],
      [{event:'commented',body:'claimed secret'},reference(13,'open')]]
    if(path.includes('/branches?'))return [[],[{name:'issue-82'}]]
    if(path.includes('/pulls?'))return [[{number:14,state:'open',title:'Update',body:'Closes #82',head:{ref:'custom'}}]]
    if(path.endsWith('/issues/82'))return {...await api(path) as object,labels:[{name:'WIP'}]}
    return api(path)
  },target,found)
  assert.deepEqual(found.pulls,[12,13,14].map(n=>'https://github.com/owner/repo/pull/'+n))
  assert.equal(found.notes.length,3)
  assert.match(found.blockers.join(' '),/label.*open pull request.*branch/)
  assert.doesNotMatch(JSON.stringify(found),/secret/)
})

test('manual PR links use the timeline subject and missing subjects do not hide later links',async()=>{
  const connection=(state:string,number:number)=>({event:'connected',subject:{
    type:'pull_request',repository:{full_name:'owner/repo'},number,state,url:'https://api.github.com/repos/owner/repo/pulls/'+number,
  }})
  for(const incomplete of [true,false]){
    const found=empty()
    await inspectGithub(async path=>path.includes('/timeline?')?[[
      ...(incomplete?[{event:'connected'}]:[]),connection('merged',42),connection('closed',43),
      {event:'cross-referenced',source:{type:'issue',issue:{pull_request:{},state:'closed',html_url:'https://github.com/owner/repo/pull/44'}}},
    ]]:api(path),target,found)
    assert.deepEqual(found.pulls,[42,43,44].map(n=>'https://github.com/owner/repo/pull/'+n))
    assert.equal(found.blockers.length,incomplete?1:0)
  }
  const open=empty()
  await inspectGithub(async path=>path.includes('/timeline?')?[[connection('open',45)]]:api(path),target,open)
  assert.match(open.blockers.join(' '),/open pull request/)
})

test('a confirmed Linux delivery links the original session even without native Copilot history',()=>{
  const report=empty()
  inspectSessions({...target,owner:'a'.repeat(64)},report,{
    tabs:[],saved:[],tasks:[],history:[],
    journal:[{id:'d',source:target.key,state:'submitted',sessionId:'linux-session',scope:'rule',revision:'v',text:'private'}],
  })
  assert.deepEqual(report.sessions,['linux-session'])
})

test('incomplete pages, unverified URLs and failed GitHub reads block retry without losing other evidence',async()=>{
  const report=empty()
  await inspectGithub(async path=>{
    if(path.includes('/branches?'))return []
    if(path.includes('/timeline?'))return [[{event:'cross-referenced',source:{type:'issue',issue:{
      html_url:'https://example.org/owner/repo/pull/42',pull_request:{},
    }}}]]
    if(path.includes('/pulls?'))throw new Error('private token')
    return api(path)
  },target,report)
  assert.equal(report.blockers.length,3)
  assert.deepEqual(report.pulls,[])
  assert.doesNotMatch(JSON.stringify(report),/private|example\.org/)
})

test('worker path and journal identify existing sessions, while a title alone is only a possible match',()=>{
  const report=empty()
  const checkout='/tmp/repo.worktrees/desktop-fix-issue-82-123abc'
  const tab={id:'tab-1',workspaceProfileId:'project',launchWorktreePath:checkout} as DesktopSessionTab
  inspectSessions({...target,workerPaths:[checkout]},report,{
    tabs:[tab,{id:'tab-2',workspaceProfileId:'project',title:'Fix issue #82'} as DesktopSessionTab],
    saved:[{title:'Other',lastSessionId:null,launchWorktreePath:checkout}],tasks:[],
    journal:[{id:'d',source:target.key,state:'answered',sessionId:'verified',scope:'old',revision:'old',text:'private'}],
    history:[{sessionId:'verified',cwd:null},{sessionId:'unrelated',cwd:'/project'}],
  })
  assert.deepEqual(report.tabs,['tab-1'])
  assert.deepEqual(report.sessions,['verified'])
  assert.match(report.blockers.join(' '),/journal.*saved tab.*history/)
  assert.doesNotMatch(JSON.stringify(report),/private/)
})

test('real Git inspection finds orphan folders, registered worktrees and branches without modifying any work',async t=>{
  const git=await createGitFixture()
  if(!git)return t.skip('Git unavailable')
  try{
    const root=realpathSync.native(git.repo('project'))
    if(!supportsNulWorktreeList(git.plain,root))return t.skip('Git lacks nul listing')
    git.plain(root,'remote','add','origin','https://github.com/owner/repo.git')
    const inspect=()=>inspectIssueCheckout(root,git.runner,{isTrusted:async()=>false,areIncludesApproved:async()=>false},'owner/repo',82)
    assert.deepEqual(await inspect(),{worktree:false,folder:false,branch:false})
    for(const [number,prefix] of [[1234567,'refs/heads/'],[8765432,'refs/remotes/origin/']] as const){
      const ref=prefix+worktreeNamePrefix('Investigate issue #'+number)+'-123abc'
      git.plain(root,'update-ref',ref,'HEAD')
      const found=await inspectIssueCheckout(root,git.runner,{isTrusted:async()=>false,areIncludesApproved:async()=>false},'owner/repo',number)
      assert.deepEqual(found,{worktree:false,folder:false,branch:true})
    }
    const area=root+'.worktrees'
    const orphan=join(area,'desktop-fix-issue-82-abc123')
    mkdirSync(orphan,{recursive:true})
    assert.deepEqual(await inspect(),{worktree:false,folder:true,branch:false})
    git.plain(root,'branch','fix/issue-82-other')
    assert.deepEqual(await inspect(),{worktree:false,folder:true,branch:true})
    const linked=join(area,'desktop-fix-issue-82-456abc')
    git.plain(root,'worktree','add','-q','--detach',linked,'HEAD')
    assert.deepEqual(await inspect(),{worktree:true,folder:true,branch:true})
    assert.ok(existsSync(orphan)&&existsSync(join(linked,'a.txt')))
    git.plain(root,'remote','set-url','--push','origin','https://github.com/other/repo.git')
    await assert.rejects(inspect())
  }finally{git.cleanup()}
})
