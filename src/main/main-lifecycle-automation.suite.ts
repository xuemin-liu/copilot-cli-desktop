import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  writeDesktopConfig,
} from './desktop-config.js'
import type { AutoCliAnswer } from './auto-cli.js'
import { realPathNative } from './real-path.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import {
  automaticReviews,
  configure,
  linuxReviews,
  passTime,
  pause,
  pullRequestGithub,
  REVIEW_PROMPT,
  SOURCE,
  waitFor,
  worktreeRepository,
} from './main-lifecycle.helpers.suite.js'

test('automation failure still publishes a stopped snapshot and prevents IPC resume',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory)
  const rules=await h.reviewRules()
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(directory,'workflow-automations.sqlite'))
  try{
    db.prepare('INSERT INTO switches VALUES(?,?)').run('project/'+profile.id,'private-value')
    const snapshot=await h.request('desktop:get-state')
    assert.equal(snapshot.workflowAutomation?.polling?.stopped,'Automation storage')
    assert.equal(snapshot.workflowAutomaticPaused,true)
    assert.deepEqual(snapshot.workflowPausedProjects,[])
    assert.doesNotMatch(JSON.stringify(snapshot.workflowAutomation),/private-value/)
    assert.equal(rules.failed,true)
    await assert.rejects(h.request('desktop:automation-pause',false),/Polling stopped/)
    db.exec('DROP TABLE switches')
    await assert.rejects(h.request('desktop:automation-pause',true),/Could not save the pause/)
    assert.equal((await h.request('desktop:get-state')).workflowAutomation?.polling?.pauseSaved,false)
  }finally{db.close()}
}))

test('automation open failure is latched even if storage becomes readable before an IPC request',async()=>fixture(async(h,directory)=>{
  configure(h,directory)
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(directory,'workflow-automations.sqlite'))
  try{
    db.exec('PRAGMA user_version=99')
    await assert.rejects(h.reviewRules(),/could not open or verify/)
    db.exec('PRAGMA user_version=0')
    await assert.rejects(h.request('desktop:automation-pause',false),/could not open or verify/)
    const snapshot=await h.request('desktop:get-state')
    assert.match(snapshot.workflowAutomationError!,/could not open or verify/)
    assert.equal(snapshot.workflowAutomaticPaused,true)
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,0)
  }finally{db.close()}
}))

test('automatic paste uses production draft gates and rechecks authorization before Enter without losing held person input',async()=>fixture(async(h,directory)=>{
  configure(h,directory)
  const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:write-tab',tab,'draft')
  assert.equal(h.automaticPaste(tab,()=>true).result,'busy')
  assert.deepEqual(spawn.written,['draft'])
  await h.request('desktop:write-tab',tab,'\x03')
  await passTime(2_100)
  let authorized=true
  assert.equal(h.automaticPaste(tab,()=>authorized).result,'sent')
  await h.request('desktop:write-tab',tab,'next person draft')
  authorized=false
  await pause(350)
  assert.deepEqual(spawn.written.slice(-3),['\x1b[200~bounded automatic continuation\x1b[201~','\x03','next person draft'])
  assert.ok(!spawn.written.includes('\r'),'revocation prevents submission')
}))

for(const cli of ['copilot','codex','antigravity'] as const)test('issue delivery launches an isolated '+cli+' tab with a fixed skill prompt',async t=>fixture(async(h,directory)=>{
  const git=await findGitForTests();if(!git){t.skip('Git unavailable');return}
  const {repo,plain}=await worktreeRepository(directory,git.path)
  plain(repo,'remote','add','origin','https://github.com/owner/repo.git')
  const head=plain(repo,'rev-parse','HEAD').trim()
  const {capabilities}=configure(h,directory),profile=createWorkspaceProfile(repo,'default')
  h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
  h.mockSwitchClis();h.mockOtherCliSideChat();h.mockMeetingArgs(['--mcp-config','fixture'])
  let body='original',assigned=true,otherHidden=false
  h.setGithubApi(async path=>{
    if(path==='user')return {id:8,login:'viewer'}
    if(path==='users/assigner')return {id:7,login:'assigner'}
    if(path==='repos/owner/repo')return {default_branch:'main'}
    if(path.endsWith('/commits/main'))return {sha:head}
    const issue=()=>{
      const previous=body;body='edited-untrusted-text'
      return {number:1,repository_url:'https://api.github.com/repos/owner/repo',updated_at:new Date().toISOString(),state:'open',title:'untrusted-title',body:previous,assignees:[{id:8}]}
    }
    if(path.includes('issues?'))return assigned?[issue(),...(otherHidden?[{...issue(),number:2}]:[])]:[]
    if(path.includes('/issues/2/'))throw new Error('GitHub hides the other issue')
    if(path.endsWith('/issues/1'))return issue()
    if(path.includes('/events?'))return [[{id:1,event:'assigned',actor:{id:7},assignee:{id:8},created_at:new Date().toISOString()}]]
    throw new Error('Unexpected GitHub read')
  })
  if(cli==='codex'){
    h.mockMeetingArgs([])
    const reviewers=h.concurrentReviewerHelpersForTest()
    const held=reviewers.fillHiddenSlots(profile.id,repo,DEFAULT_DESKTOP_CONFIG.hiddenReviewerSlots-1)
    const override={...profile,reviewerOverride:true,reviewerEntries:[{id:'one',cli:'codex' as const},{id:'two',cli:'claude' as const}]}
    h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[override],activeProfileId:profile.id},capabilities)
    // A global group would fit. The workspace pair must wait before even checking the invalid CLI setup.
    await assert.rejects(h.launchIssue(profile.id,cli,head),/11\/12 hidden reviewer slots.*2 more requested/)
    reviewers.releaseHiddenSlots(held)
    h.configure({...DEFAULT_DESKTOP_CONFIG,meetingParticipantLimit:1,profiles:[override],activeProfileId:profile.id},capabilities)
    await assert.rejects(h.launchIssue(profile.id,cli,head),/0\/1 meeting places.*2 more requested/)
    h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/Codex MCP/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    h.mockMeetingArgs(['-c','fixture'])
  }
  if(cli==='antigravity'){
    const config=join(directory,'config','mcp_config.json')
    await mkdir(join(directory,'config'),{recursive:true})
    const serverUrl='http://127.0.0.1:10000/mcp'
    const disabled=JSON.stringify({mcpServers:{'copilot-meeting':{serverUrl, disabled:true}}})
    await writeFile(config,disabled)
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/Antigravity MCP/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    assert.equal(await readFile(config,'utf8'),disabled)
    await writeFile(config,JSON.stringify({mcpServers:{'copilot-meeting':{serverUrl}}}))
  }
  await h.serveRuleFetch(repo)
  await assert.rejects(h.launchIssue(profile.id,cli,'0'.repeat(40)),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/Could not fetch the default branch/.test(err.message))
  assert.equal(h.spawns.length,0)
  if(cli==='copilot'){
    plain(repo,'config','core.hooksPath','.husky/_')
    await h.trustIssueRepo(repo)
    await assert.rejects(h.launchIssue(profile.id,cli,head),err=>err instanceof Error&&err.constructor.name==='AutomationLaunchRefused'&&/separate approval/.test(err.message))
    assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
    assert.equal(h.spawns.length,0)
    plain(repo,'config','--unset','core.hooksPath')
  }
  body='original'
  let result:{deliveryBranch:string}
  if(cli==='copilot'){
    h.configureMaintenance()
    const controller=await h.issueController()
    try{
      assigned=false
      await controller.configure(profile.id,'owner/repo','assigned-issue',['assigner'],undefined,{cli,model:'model',reasoningEffort:'high'})
      const rule=controller.rules()[0]!
      await controller.setMode(rule.id,'automatic',rule.revision)
      assigned=true
      let finish!:()=>void
      h.holdMaintenance(new Promise<void>(resolve=>{finish=resolve}))
      const updating=h.maintain('update')
      try{
        await controller.tick()
        assert.equal(controller.previews()[0]?.state,'preview')
        assert.match(controller.previews()[0]?.refusal??'',/being installed or updated/)
        assert.equal(controller.rules()[0]?.launches,0)
        assert.equal(controller.rules()[0]?.dayLaunches,0)
        assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
        assert.equal(h.spawns.length,0)
      }finally{finish();await updating}
      const preview=controller.previews()[0]!.id
      const retryRefused=async(reason:RegExp)=>{
        await controller.startPreview(preview)
        assert.equal(controller.previews()[0]?.state,'preview')
        assert.match(controller.previews()[0]?.refusal??'',reason)
        assert.equal(controller.rules()[0]?.launches,0)
        assert.equal(controller.rules()[0]?.dayLaunches,0)
        assert.equal(plain(repo,'worktree','list','--porcelain').match(/^worktree /gm)?.length,1)
        assert.equal(h.spawns.length,0)
      }
      const config={...DEFAULT_DESKTOP_CONFIG,activeProfileId:profile.id}
      h.configure({...config,profiles:[{...profile,reviewerOverride:true,reviewerEntries:[]}]},capabilities)
      await retryRefused(/no reviewers/)
      h.configure({...config,profiles:[profile]},capabilities)
      plain(repo,'config','remote.origin.pushurl','https://github.com/owner/repo.git')
      plain(repo,'config','--add','remote.origin.url','https://github.com/owner/other.git')
      await retryRefused(/one fetch URL and one push URL/)
      plain(repo,'config','--unset','remote.origin.url','other')
      // From the reservation to the session, only the issue that starts may matter.
      otherHidden=true
      await controller.startPreview(preview)
      otherHidden=false
      assert.equal(controller.previews()[0]?.state,'started')
      assert.equal(controller.rules()[0]?.launches,1)
      result={deliveryBranch:controller.previews()[0]!.deliveryBranch!}
    }finally{controller.close()}
    // Simulate the v1 state after moving the rule, leaving the original delivery tab open.
    const {DatabaseSync}=await import('node:sqlite')
    const db=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
    try{
      const attempt=db.prepare('SELECT value FROM issue_attempts').get()
      const evidence=JSON.parse(String(attempt?.value))
      assert.equal(evidence.stage,'handoff')
      assert.equal(evidence.name,result.deliveryBranch)
      assert.ok(evidence.tabId)
      db.exec(`UPDATE rules SET value=json_remove(json_set(value,'$.projectId','moved','$.revision','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),'$.dailyLimit');
        PRAGMA user_version=1; DROP TABLE observations; DROP TABLE project_limits;`)
    }finally{db.close()}
    const lock=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
    try{
      lock.exec('BEGIN IMMEDIATE')
      await assert.rejects(h.issueController(),/locked/)
    }finally{lock.close()}
    const migrated=await h.issueController()
    try{
      assert.equal(migrated.rules()[0]?.projectId,'moved')
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated,true),{active:1,canStart:false,stopped:0,canRestart:true},'restart after a failed upgrade')
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true})
      const history=new DatabaseSync(join(directory,'fixture-issue.sqlite'))
      try{
        history.exec('CREATE TEMP TABLE old AS SELECT * FROM previews; DELETE FROM previews')
        assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true},'pruned receipt')
        history.exec('INSERT INTO previews SELECT * FROM old')
      }finally{history.close()}
      await migrated.remove(migrated.rules()[0]!.id)
      assert.deepEqual(h.checkDeliverySlots(profile.id,migrated),{active:1,canStart:false,stopped:0,canRestart:true},'deleted rule')
    }finally{migrated.close()}
  }else{
    result=await h.launchIssue(profile.id,cli,head)
    const empty=await h.issueController()
    try{
      assert.deepEqual(h.checkDeliverySlots(profile.id,empty,true),{active:1,canStart:false,stopped:0,canRestart:true},'legacy delivery without history')
    }finally{empty.close()}
  }
  assert.equal(h.spawns.length,1)
  const spawned=h.spawns[0]!
  assert.notEqual(spawned.cwd,repo)
  assert.deepEqual(h.checkDeliverySlots(profile.id),{active:1,canStart:false,sameTab:true,otherTab:false,stopped:0,restored:1})
  assert.equal(plain(spawned.cwd,'branch','--show-current').trim(),result.deliveryBranch)
  assert.equal(plain(spawned.cwd,'rev-parse','HEAD').trim(),head)
  assert.match(spawned.args.at(-1)!,/^(--(?:prompt-)?interactive=\/|\$)deliver-pr Fix https:\/\/github.com\/owner\/repo\/issues\/1 /)
  assert.match(spawned.args.at(-1)!,/Merge only the PR for this issue .*After confirming the merge, clean up only its task branches/)
  assert.doesNotMatch(spawned.args.join(' '),/untrusted-title|edited-untrusted-text|--dangerously|--allow-all/)
  if(cli!=='antigravity')assert.match(spawned.args.join(' '),/high/)
  if(cli==='codex'){
    h.mockMeetingArgs(['-c','fixture'],[])
    await assert.rejects(h.launchIssue(profile.id,cli,head),error=>error instanceof Error&&error.constructor.name!=='AutomationLaunchRefused'&&/meeting tools/.test(error.message))
    assert.equal(h.spawns.length,1)
  }
}))

/** A project behind its GitHub repository, on the person's own branch with unsaved work. */
async function behindRepository(directory: string, git: string) {
  await mkdir(join(directory, 'github'), { recursive: true })
  const { repo: origin, plain } = await worktreeRepository(join(directory, 'github'), git)
  const repo = join(directory, 'project')
  plain(directory, 'clone', '-q', origin, repo)
  plain(repo, 'remote', 'set-url', 'origin', 'https://github.com/owner/repo.git')
  plain(repo, 'switch', '-q', '-c', 'my-work')
  await writeFile(join(repo, 'a.txt'), 'unsaved work\n')
  const merge = () => { plain(origin, 'commit', '-q', '--allow-empty', '-m', 'merged'); return plain(origin, 'rev-parse', 'HEAD').trim() }
  const checkout = () => [plain(repo, 'status', '--porcelain=v1', '--branch'), plain(repo, 'for-each-ref', 'refs/heads/main', 'refs/heads/my-work'), plain(repo, 'diff')]
  const worktrees = () => plain(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length
  return { origin, repo, plain, head: merge(), merge, checkout, worktrees }
}

test('issue delivery starts from GitHub\'s commit while the project is behind, dirty and on another branch, and main moves on', async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { origin, repo, plain, head, merge, checkout, worktrees } = await behindRepository(directory, git.path)
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs(['--mcp-config', 'fixture'])
  let assigned = false, assignment = 1, tip = head, tipReads = 0
  h.setGithubApi(async path => {
    if (path === 'user') return { id: 8, login: 'viewer' }
    if (path === 'users/assigner') return { id: 7, login: 'assigner' }
    if (path === 'repos/owner/repo') return { default_branch: 'main' }
    if (path === 'repos/owner/repo/commits/main') { tipReads++; return { sha: tip } }
    const issue = { number: 1, repository_url: 'https://api.github.com/repos/owner/repo', updated_at: new Date().toISOString(), state: 'open', title: 'Title', body: 'Body', assignees: [{ id: 8 }] }
    if (path.includes('issues?')) return assigned ? [issue] : []
    if (path.includes('/events?')) return [[{ id: assignment, event: 'assigned', actor: { id: 7 }, assignee: { id: 8 }, created_at: new Date().toISOString() }]]
    if (path.endsWith('/issues/1')) return issue
    throw new Error('Unexpected GitHub read ' + path)
  })
  const before = checkout()
  assigned = true
  // GitHub cannot be reached: nothing is made, and an older commit is not used instead.
  await h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false, gitFetchTimeoutSeconds: 316 })
  let fetchLimit = 0
  await h.serveRuleFetch(join(directory, 'unreachable'), limit => { fetchLimit = limit })
  await assert.rejects(h.launchIssue(profile.id, 'copilot', head), error => error instanceof Error && error.constructor.name === 'AutomationLaunchRefused' && /Could not fetch/.test(error.message))
  assert.equal(fetchLimit, 316_000)
  assert.equal(worktrees(), 1)
  assigned = false
  const rules = await h.issueController()
  try {
    await rules.configure(profile.id, 'owner/repo', 'assigned-issue', ['assigner'], undefined, { cli: 'copilot', model: 'model', reasoningEffort: 'high' })
    await rules.setMode(rules.rules()[0]!.id, 'automatic', rules.rules()[0]!.revision)
    assigned = true
    await rules.tick()
    assert.equal(rules.previews()[0]?.state, 'preview')
    assert.match(rules.previews()[0]?.refusal ?? '', /Could not fetch the default branch/)
    assert.equal(rules.rules()[0]?.dayLaunches, 0, 'refunded')
    assert.equal(worktrees(), 1)
    assert.equal(h.spawns.length, 0)

    // Someone merges while this launch is under way. It goes on from the commit it chose.
    await h.serveRuleFetch(origin, () => { tip = merge(); tipReads = 0 })
    await rules.startPreview(rules.previews()[0]!.id)
    assert.equal(rules.previews()[0]?.state, 'started')
    assert.notEqual(tip, head)
    assert.equal(tipReads, 0, 'the moved default branch is not read again')
    assert.equal(h.spawns.length, 1)
    assert.equal(plain(h.spawns[0]!.cwd, 'rev-parse', 'HEAD').trim(), head)
    assert.match(h.spawns[0]!.args.at(-1)!, new RegExp('from the default branch at ' + head))
    assert.deepEqual(checkout(), before, 'the project itself is untouched')

    // A new assignment during the launch is a different event, so this one does not start a session.
    await h.serveRuleFetch(origin, () => { assignment++ })
    const next = merge()
    tip = next
    await assert.rejects(h.launchIssue(profile.id, 'copilot', next), /Issue assignment changed/)
    assert.equal(h.spawns.length, 1)
  } finally { rules.close() }
}))

test('an investigation of a project that is behind starts from GitHub\'s commit, and a pause during its fetch makes nothing', async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { origin, repo, head, checkout, worktrees } = await behindRepository(directory, git.path)
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  const before = checkout()
  let authorized = true
  await h.serveRuleFetch(origin, () => { authorized = false })
  await assert.rejects(h.launchInvestigation(profile.id, head, () => authorized), error => error instanceof Error && error.constructor.name === 'AutomationLaunchRefused' && /paused/.test(error.message))
  assert.equal(h.spawns.length, 0)
  assert.equal(worktrees(), 1)
  authorized = true
  const launch = h.launchInvestigation(profile.id, head, () => authorized)
  void launch.catch(() => {})
  try {
    await waitFor(async () => h.spawns.length, count => count === 1, 'the investigation starts one CLI')
    assert.equal(h.spawns[0]!.worktreeStart, head)
    assert.deepEqual(checkout(), before)
  } finally { authorized = false; await launch.catch(() => {}) }
}))

for (const cli of ['copilot', 'codex'] as const) test(`a new pull request starts one ${cli} review in its own worktree of the default branch`, async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  // The project is on a contributor's branch, with uncommitted work.
  plain(repo, 'switch', '-q', '-c', 'fork-code')
  await writeFile(join(repo, 'a.txt'), 'fork\n')
  plain(repo, 'commit', '-qam', 'fork')
  await writeFile(join(repo, 'a.txt'), 'uncommitted\n')
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'full-access')
  profile.otherCli = { codex: { approval: 'allow-all' } }
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, cli, 2)
  const worktrees = () => plain(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length

  // Refused before anything exists: refunded, and it waits for the person.
  plain(repo, 'config', 'remote.origin.pushurl', 'https://github.com/other/repo.git')
  github.open(1)
  await rules.tick(); await rules.tick()
  assert.deepEqual([rules.previews()[0]!.state, rules.previews()[0]!.needsPerson, rules.rules()[0]!.launches], ['preview', 'start', 0])
  assert.match(rules.previews()[0]!.refusal!, /one fetch URL and one push URL/)
  assert.equal(worktrees(), 1)
  assert.equal(h.spawns.length, 0)
  plain(repo, 'config', '--unset', 'remote.origin.pushurl')
  h.beforeNextReviewGitLookup(async () => {
    await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [cli] })
  })
  await rules.startPreview(rules.previews()[0]!.id)
  assert.match(rules.previews()[0]!.refusal!, /is disabled/)
  assert.deepEqual([rules.previews()[0]!.needsPerson, rules.rules()[0]!.launches, worktrees(), h.spawns.length], ['start', 0, 1, 0])
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
  h.setReviewSkillBundled(false)
  await rules.startPreview(rules.previews()[0]!.id)
  assert.match(rules.previews()[0]!.refusal!, /needs its own review-pr skill/)
  assert.deepEqual([rules.previews()[0]!.state, rules.rules()[0]!.launches, worktrees(), h.spawns.length], ['preview', 0, 1, 0])
  h.setReviewSkillBundled(true)
  await rules.startPreview(rules.previews()[0]!.id)

  const [preview] = rules.previews()
  assert.equal(preview!.state, 'started', preview!.refusal ?? '')
  assert.equal(h.spawns.length, 1)
  const spawn = h.spawns[0]!
  assert.equal(spawn.args.at(-1)!.match(REVIEW_PROMPT)?.[2], '1')
  assert.doesNotMatch(spawn.args.join(' '), /untrusted-title|--allow-all|--dangerously|--yolo/)
  assert.match(spawn.args.join(' '), /model/)
  assert.equal(plain(spawn.cwd, 'branch', '--show-current').trim(), preview!.worktreeName)
  assert.equal(plain(spawn.cwd, 'rev-parse', 'HEAD').trim(), main, 'never the code the project is on')
  const state = await h.request('desktop:get-state'), tab = state.tabs.find(item => item.title === 'Review PR #1')!
  assert.ok(!tab.issueDelivery)

  // The slot is held until the review was seen working and then idle.
  assert.equal(h.reviewSlots(profile.id), 1)
  h.sessionActivity(tab.id, 'idle')
  assert.equal(h.reviewSlots(profile.id), 1, 'idle before it worked is not a finished review')
  h.sessionActivity(tab.id, 'working'); h.sessionActivity(tab.id, null)
  assert.equal(h.reviewSlots(profile.id), 1, 'waiting for an approval still holds it')
  h.sessionActivity(tab.id, 'idle')
  assert.equal(h.reviewSlots(profile.id), 0)
  h.sessionActivity(tab.id, 'working')
  assert.equal(h.reviewSlots(profile.id), 0, 'what the person asks in that tab later is their own')
  // A restart is an ordinary session: no prompt, no slot.
  await h.request('desktop:restart-tab', tab.id)
  assert.equal(h.spawns.length, 2)
  assert.doesNotMatch(h.spawns[1]!.args.join(' '), /review-pr/)
  assert.equal(h.reviewSlots(profile.id), 0)
}))

test('a pause while the review worktree is being checked starts nothing, keeps its name and is not tried again', async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, 'copilot')
  github.open(1)
  let paused = false
  h.blockWorktreeLookups(Promise.resolve(), () => { if (!paused) { paused = true; void rules.setPaused(true, profile.id) } })
  await rules.tick()
  assert.equal(paused, true)
  assert.equal(h.spawns.length, 0)
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.ok(plain(repo, 'branch', '--list', preview!.worktreeName!).includes(preview!.worktreeName!), 'the panel names what was left behind')
  assert.equal(h.reviewSlots(profile.id), 0)
}))

for (const cli of ['copilot', 'codex'] as const) test(`a review guide edited after its first check stops the ${cli} review before the CLI starts`, async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) { t.skip('Git unavailable'); return }
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const main = plain(repo, 'rev-parse', 'HEAD').trim()
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis(); h.mockOtherCliSideChat(); h.mockMeetingArgs([])
  const github = pullRequestGithub(h, () => main), rules = await h.reviewRules()
  await automaticReviews(rules, profile.id, cli)
  github.open(1)
  let edited = false
  h.blockWorktreeLookups(Promise.resolve(), () => { edited = true; h.setReviewSkillBundled(false) })
  await rules.tick()
  assert.equal(edited, true)
  assert.equal(h.spawns.length, 0)
  const [preview] = rules.previews()
  assert.equal(preview!.state, 'uncertain')
  assert.ok(plain(repo, 'branch', '--list', preview!.worktreeName!).includes(preview!.worktreeName!), 'the panel names what was left behind')
  assert.equal(h.reviewSlots(profile.id), 0)
  h.setReviewSkillBundled(true)
  await rules.tick()
  assert.equal(h.spawns.length, 0, 'it is not tried again by itself')
}))

test('schedule snapshots reach the controller opened before startup and again after an import', async () => fixture(async (h, directory) => {
  // Existing automation databases open before Desktop reads desktop.json. Migration uses the same loader.
  const { project, active, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot')
  await rules.tick()
  const original = rules.views()[0]!.nextCheckAt!
  assert.ok(original)
  const reload = async (limit: number, discovery: number) => {
    await writeDesktopConfig(join(directory, 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [active, project], activeProfileId: active.id,
      automationRuleLimit: limit, automationDiscoverySeconds: discovery, automationRetrySeconds: 45,
    })
    await h.runStartupConfigAndSweepForTest()
  }
  await reload(1, 300)
  assert.equal(rules.views()[0]!.nextCheckAt, original + 180_000)
  const add = () => rules.configure(project.id, 'owner/repo', 'opened-pr', ['author'], undefined, undefined,
    { cli: 'copilot', model: 'model', reasoningEffort: 'high' })
  await assert.rejects(add(), /limit reached \(1\)/)
  await reload(2, 90)
  assert.equal(rules.views()[0]!.nextCheckAt, original - 30_000)
  await add()
  assert.equal(rules.rules().length, 2)
}))

test('automation schedule preferences update a live controller without resetting the poll', async () => fixture(async (h, directory) => {
  const { project, rules } = await linuxReviews(h, directory)
  await automaticReviews(rules, project.id, 'copilot')
  await rules.tick()
  const original = rules.views()[0]!.nextCheckAt!
  assert.ok(original)
  const save = (seconds: number) => h.requestSettings('desktop-settings:update-preferences',
    { trayEnabled: false, automationDiscoverySeconds: seconds })
  await save(60)
  assert.equal(rules.views()[0]!.nextCheckAt, original - 60_000)
  await assert.rejects(save(0), /Invalid desktop preferences/)
  assert.equal(rules.views()[0]!.nextCheckAt, original - 60_000)
  await save(120)
  assert.equal(rules.views()[0]!.nextCheckAt, original)
}))

test('an Auto schedule starts the CLI with the most limit left that can start by itself', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  capabilities.supportedOptions.push('--interactive')
  h.mockSwitchClis()
  h.mockOtherCliSideChat()
  // Claude Code has the most left, but its trust question for this folder would wait for a person.
  const asked = h.mockLimits({ copilot: 20, claude: 90, codex: 70 })
  assert.equal(await h.scheduleBeforeRestore(profile.id, 'auto'), 'Auto chose Codex CLI (70% left)')
  assert.deepEqual([...asked].sort(), ['antigravity', 'claude', 'codex', 'copilot'])
  assert.equal(h.spawns.length, 1)
  const [tab] = (await h.request('desktop:get-state')).tabs
  assert.deepEqual([tab!.cli, tab!.title], ['codex', 'Scheduled · Auto · timer'])
  await assert.rejects(h.scheduleBeforeRestore(profile.id, 'auto', true), /Automatic work stopped/)
  assert.equal(h.spawns.length, 1)
}))

test('Auto ignores disabled CLIs and reports when none are enabled', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.mockSwitchClis()
  h.mockOtherCliSideChat()
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, disabledClis: ['copilot', 'claude', 'antigravity'],
    showCliUsage: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const auto = () => h.request('desktop:auto-cli', profile.id, true) as unknown as Promise<AutoCliAnswer>
  assert.equal((await auto()).cli, 'codex')
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['copilot', 'claude', 'codex', 'antigravity'] })
  assert.equal((await auto()).cli, null)
  await assert.rejects(h.scheduleBeforeRestore(profile.id, 'copilot'), /Copilot CLI is disabled/)
}))

test('Auto asks no CLI for its limits while CLI usage is off', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.mockSwitchClis()
  h.mockOtherCliSideChat()
  const asked = h.mockLimits({ codex: 70 })
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), showCliUsage: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  const answer = await h.request('desktop:auto-cli', profile.id, true) as unknown as AutoCliAnswer
  assert.deepEqual([answer.cli, answer.settled, asked], ['copilot', true, []])
  assert.match(answer.reason, /turn on CLI usage/)
}))

test('the new session dialog first gets what is known, then the CLI with the most left', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockSwitchClis()
  h.mockOtherCliSideChat()
  h.mockLimits({ copilot: 20, claude: 90, codex: 70 })
  const known = await h.request('desktop:auto-cli', profile.id, false) as unknown as AutoCliAnswer
  assert.deepEqual([known.cli, known.settled], ['copilot', false])
  assert.deepEqual(await h.request('desktop:auto-cli', profile.id, true), { cli: 'claude', reason: '90% left', settled: true })
  assert.equal((await h.request('desktop:auto-cli', profile.id, false) as unknown as AutoCliAnswer).settled, true)
}))

test('an Auto issue delivery passes over a CLI that cannot start by itself and says which one it took', async t => fixture(async (h, directory) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  const { repo, plain } = await worktreeRepository(directory, git.path)
  plain(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const head = plain(repo, 'rev-parse', 'HEAD').trim()
  const { capabilities } = configure(h, directory), profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.mockSwitchClis()
  h.mockOtherCliSideChat()
  h.mockMeetingArgs(['-c', 'fixture'])
  h.setGithubApi(async path => {
    if (path === 'user') return { id: 8, login: 'viewer' }
    if (path === 'repos/owner/repo') return { default_branch: 'main' }
    if (path.endsWith('/commits/main')) return { sha: head }
    const issue = { number: 1, repository_url: 'https://api.github.com/repos/owner/repo', updated_at: new Date().toISOString(), state: 'open', title: 'Bug', body: '', assignees: [{ id: 8 }] }
    if (path.includes('issues?')) return [issue]
    if (path.endsWith('/issues/1')) return issue
    if (path.includes('/events?')) return [[{ id: 1, event: 'assigned', actor: { id: 7 }, assignee: { id: 8 }, created_at: new Date().toISOString() }]]
    throw new Error('Unexpected GitHub read')
  })
  await h.serveRuleFetch(repo)
  h.mockLimits({ copilot: 20, claude: 90, codex: 70 })
  // A problem of the project stops at the first CLI that could start.
  await assert.rejects(h.launchIssue(profile.id, 'auto', '0'.repeat(40)), /^\S*: Could not fetch the default branch/)
  const result = await h.launchIssue(profile.id, 'auto', head)
  assert.equal(result.autoChoice, 'Auto chose Codex CLI (70% left)')
  assert.equal(h.spawns.length, 1)
  assert.match(h.spawns[0]!.args.at(-1)!, /^\$deliver-pr Fix /)
  assert.equal(plain(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 2)
}))

for(const change of ['new default tip','failed read','edited text'] as const)
test('a native issue investigation rechecks assignment before handoff with '+change,async t=>fixture(async(h,directory)=>{
  const git=await findGitForTests()
  if(!git)return t.skip('Git unavailable')
  const {repo,plain}=await worktreeRepository(directory,git.path)
  plain(repo,'remote','add','origin','https://github.com/owner/repo.git')
  const head=plain(repo,'rev-parse','HEAD').trim()
  const {capabilities}=configure(h,directory),profile=createWorkspaceProfile(repo,'default')
  h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
  let assigned=false,reads=0
  h.setGithubApi(async path=>{
    const spawned=h.spawns.length>0
    if(path==='user'){
      if(spawned&&++reads===1&&change==='failed read')throw new Error('temporary read failure')
      return {id:8,login:'viewer'}
    }
    if(path==='users/assigner')return {id:7,login:'assigner'}
    if(path==='repos/owner/repo')return {default_branch:'main'}
    if(path.endsWith('/commits/main'))return {sha:spawned&&change==='new default tip'?'e'.repeat(40):head}
    const issue={number:1,repository_url:'https://api.github.com/repos/owner/repo',state:'open',title:'Bug',
      updated_at:new Date().toISOString(),body:spawned&&change==='edited text'?'changed':'initial',assignees:[{id:8}]}
    if(path.includes('/issues?'))return assigned?[issue]:[]
    if(path.endsWith('/issues/1'))return issue
    if(path.includes('/events?'))return [[{id:1,event:'assigned',actor:{id:7},assignee:{id:8},created_at:new Date(Date.now()+1000).toISOString()}]]
    throw new Error('Unexpected source read')
  })
  const rules=await h.reviewRules(true)
  await rules.configure(profile.id,'owner/repo','assigned-issue',['assigner'])
  assigned=true
  await rules.tick()
  const id=rules.previews()[0]!.id
  const launch=rules.startPreview(id)
  void launch.catch(()=>{})
  try {
    await waitFor(async()=>h.spawns.length,n=>n===1,'the investigation starts one CLI',20000)
    const spawn=h.spawns[0]!,tabId=(await h.request('desktop:get-state')).activeTabId!
    const name=spawn.args.find(a=>a.startsWith('--worktree='))!.slice('--worktree='.length)
    const cwd=join(repo+'.worktrees',name)
    plain(repo,'worktree','add','-q','-b',name,cwd,'HEAD')
    const log=join(directory,'session-state',SOURCE,'events.jsonl')
    await mkdir(dirname(log),{recursive:true})
    await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd}}})+'\n')
    await writeFile(join(dirname(log),'inuse.7700.lock'),'')
    h.configureBinding(tabId,7700,[7700])
    spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await waitFor(async()=>rules.previews()[0]!.state,state=>state!=='launching','the investigation settles',20000)
    await launch
    assert.equal(rules.previews()[0]!.state,change==='edited text'?'uncertain':'started')
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,change==='edited text'?undefined:'submitted')
    assert.ok(reads>=(change==='failed read'?2:1))
    assert.equal(h.spawns.length,1)
  } finally { await rules.setPaused(true);await launch.catch(()=>{}) }
}))

for(const unverifiedBeforeEnter of [false,true])test(`a rule investigation through a filesystem alias ${unverifiedBeforeEnter?'refuses Enter for an unverifiable recipient':'submits its verified recipient'}`,async t=>fixture(async(h,directory)=>{
  const git=await findGitForTests();if(!git){t.skip('Git unavailable');return}
  const {execFileSync}=await import('node:child_process')
  const repo=join(directory,'project');await mkdir(repo)
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(directory,'gitconfig'),GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com'}
  await writeFile(join(directory,'gitconfig'),'[init]\n defaultBranch = main\n')
  const plain=(...args:string[]):string=>execFileSync(git.path,args,{cwd:repo,env,encoding:'utf8',stdio:['ignore','pipe','ignore']})
  plain('init','-q');await writeFile(join(repo,'a.txt'),'one');plain('add','.');plain('commit','-qm','init');plain('remote','add','origin','https://github.com/owner/repo.git')
  const {capabilities}=configure(h,directory),profile=createWorkspaceProfile(repo,'default')
  h.configure({...DEFAULT_DESKTOP_CONFIG,profiles:[profile],activeProfileId:profile.id},capabilities)
  plain('remote','set-url','origin','https://github.com/owner/other.git')
  await assert.rejects(h.launchInvestigation(profile.id,plain('rev-parse','HEAD').trim(),()=>true),error=>error instanceof Error&&error.constructor.name==='AutomationLaunchRefused')
  assert.equal(h.spawns.length,0,'a checkout refusal is proven before session/worktree creation')
  plain('remote','set-url','origin','https://github.com/owner/repo.git')
  let authorized=true
  if(unverifiedBeforeEnter)h.deferTaskEnter()
  const launch=h.launchInvestigation(profile.id,plain('rev-parse','HEAD').trim(),()=>authorized)
  void launch.catch(()=>{})
  // Ensure a failed fixture cannot leave its production wait loop running for 90 seconds.
  try {
    await waitFor(async()=>h.spawns.length,n=>n===1,'the investigation starts one CLI')
    const spawn=h.spawns[0]!,tabId=(await h.request('desktop:get-state')).activeTabId!
    assert.ok(spawn.args.includes('--available-tools=view,glob,grep,ask_user'))
    const name=spawn.args.find(a=>a.startsWith('--worktree='))!.slice('--worktree='.length),worktree=join(`${repo}.worktrees`,name)
    plain('worktree','add','-q','-b',name,worktree,'HEAD')
    const alias=join(directory,'worktrees-alias')
    await symlink(dirname(worktree),alias,process.platform==='win32'?'junction':'dir')
    const reportedCwd=join(alias,name)
    assert.equal(await realPathNative(reportedCwd),await realPathNative(worktree))
    const sessionId=SOURCE,log=join(directory,'session-state',sessionId,'events.jsonl')
    await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId,startTime:new Date().toISOString(),context:{cwd:reportedCwd}}})+'\n')
    await writeFile(join(dirname(log),'inuse.7700.lock'),'')
    h.configureBinding(tabId,7700,[7700]);spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    let launchTimeout:NodeJS.Timeout|undefined
    const receipt=await Promise.race([launch,new Promise<never>((_resolve,reject)=>{launchTimeout=setTimeout(()=>reject(new Error('The verified alias did not receive the investigation')),15000);launchTimeout.unref()})]).finally(()=>clearTimeout(launchTimeout))
    assert.equal(receipt.sessionId,sessionId)
    const snapshot=await h.request('desktop:get-state')
    assert.notEqual(snapshot.tabs[0]?.sessionCwd,snapshot.tabs[0]?.worktree?.path,'fixture exercises distinct raw and canonical spellings')
    assert.equal(snapshot.tabs[0]?.sessionPermissionPreset,'read-only')
    assert.equal(snapshot.workflowTasks?.[0]?.id,receipt.taskId)
    assert.equal(snapshot.workflowDeliveries?.[0]?.state,'submitted')
    assert.ok(!JSON.stringify(snapshot.workflowTasks).includes('fixture-secret'))
    assert.ok(!JSON.stringify(snapshot.workflowDeliveries).includes('fixture-secret'))
    if(unverifiedBeforeEnter){
      h.makeBindingUnreadable(tabId);await h.refreshRecords(tabId);h.flushTaskEnter()
      assert.ok(!spawn.written.includes('\r'),'automatic Enter still requires a verified recipient')
      assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
    }else{await pause(350);assert.equal(spawn.written.at(-1),'\r')}
    assert.equal((await h.meetingCommand(tabId,'start',sessionId)).ok,false,'a rule turn is not person authorization')
    const rules = await h.reviewRules()
    if (!unverifiedBeforeEnter) {
      h.endInvestigation(tabId)
      await passTime(2100) // Allow the last guarded Enter to settle.
    }
    h.sessionActivity(tabId,'idle')
    h.advanceRuleClock(11000)
    await rules.tick()
    assert.equal(spawn.stopped, false, 'an idle investigation is not proof of completion')
    await h.request('desktop:task-action', receipt.taskId, 'completed')
    await rules.tick()
    assert.equal(spawn.stopped, !unverifiedBeforeEnter, 'only the clean answered turn can close')
    await h.worktreeCleanups()
    assert.ok(existsSync(worktree))
  }finally{authorized=false;await launch.catch(()=>{})}
}))

test('concurrent automation runs under one rule isolate single-run cancellation and send Ctrl+C to both on project pause', async t => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return t.skip('Git unavailable')
  const repo = join(directory, 'auto-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'a.txt'), 'one')
  plain('add', '.')
  plain('commit', '-qm', 'init')
  plain('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const head = plain('rev-parse', 'HEAD').trim()

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)

  const sharedRule = { id: randomUUID(), revision: randomUUID(), projectId: profile.id, repository: 'owner/repo' }
  const sessionIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']

  const waitForSpawnOrLaunchError = async (expectedCount: number, launchPromise: Promise<unknown>, label: string): Promise<void> => {
    let launchError: unknown = null
    let failed = false
    void launchPromise.catch((error) => {
      failed = true
      launchError = error
    })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (failed) throw launchError
      if (h.spawns.length === expectedCount) return
      await pause(20)
    }
    if (failed) throw launchError
    assert.fail(`Timed out waiting for ${label}`)
  }

  const startOneRun = async (idx: number, pid: number) => {
    let authorized = true
    const launch = h.launchRuleEvent(
      sharedRule,
      `github/owner/repo/issue/${idx + 1}`,
      String(idx + 1).repeat(64),
      `Investigate #${idx + 1}`,
      head,
      () => authorized,
    )
    void launch.catch(() => {})
    try {
      await waitForSpawnOrLaunchError(idx + 1, launch, `spawn ${idx + 1}`)
      const spawn = h.spawns[idx]!
      const stateNow = await h.request('desktop:get-state')
      const tabId = stateNow.tabs[idx]!.id
      const wtName = spawn.args.find((a) => a.startsWith('--worktree='))!.slice('--worktree='.length)
      const worktree = join(`${repo}.worktrees`, wtName)
      plain('worktree', 'add', '-q', '-b', wtName, worktree, 'HEAD')
      const sessionId = sessionIds[idx]!
      const log = join(directory, 'session-state', sessionId, 'events.jsonl')
      await mkdir(dirname(log), { recursive: true })
      await writeFile(log, JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } }) + '\n')
      await writeFile(join(dirname(log), `inuse.${pid}.lock`), '')
      h.configureBinding(tabId, pid, [pid])
      spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
      const receipt = await launch
      await pause(350)
      return { tabId, spawn, receipt, stopAuth: () => { authorized = false } }
    } catch (error) {
      authorized = false
      await launch.catch(() => {})
      throw error
    }
  }

  // (a) Two concurrent runs under the same rule.revision: interrupting run 1 leaves run 2 untouched.
  const run1 = await startOneRun(0, 7801)
  const run2 = await startOneRun(1, 7802)
  const beforeCancel1 = run1.spawn.written.length
  const beforeCancel2 = run2.spawn.written.length

  h.interruptAutomaticTurn(run1.tabId)
  assert.deepEqual(run1.spawn.written.slice(beforeCancel1), ['\x03'], 'timed-out/cancelled run 1 receives Ctrl+C')
  assert.deepEqual(run2.spawn.written.slice(beforeCancel2), [], 'sibling run 2 under the same rule is not cancelled')
  const afterSingleCancel = await h.request('desktop:get-state')
  assert.equal(afterSingleCancel.workflowDeliveries?.find((d) => d.sessionId === sessionIds[0])?.state, 'uncertain')
  assert.equal(afterSingleCancel.workflowDeliveries?.find((d) => d.sessionId === sessionIds[1])?.state, 'submitted')

  // (b) Project pause sends Ctrl+C to BOTH concurrent runs using each run's own sessionId.
  const sessionIdsB = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
  sessionIds[0] = sessionIdsB[0]!
  sessionIds[1] = sessionIdsB[1]!
  // End run2's previous turn first so project has 2 free automatic slots again:
  h.pauseAutomaticProject(profile.id)
  assert.deepEqual(run2.spawn.written.slice(beforeCancel2), ['\x03'], 'project pause sends Ctrl+C to active run 2')

  // Launch two fresh concurrent runs under one rule and pause the project while both are active:
  await h.request('desktop:close-tab', run1.tabId)
  await h.request('desktop:close-tab', run2.tabId)
  h.spawns.length = 0
  const runA = await startOneRun(0, 7803)
  const runB = await startOneRun(1, 7804)
  const beforePauseA = runA.spawn.written.length
  const beforePauseB = runB.spawn.written.length
  h.pauseAutomaticProject(profile.id)
  assert.deepEqual(runA.spawn.written.slice(beforePauseA), ['\x03'], 'project pause interrupts concurrent run A')
  assert.deepEqual(runB.spawn.written.slice(beforePauseB), ['\x03'], 'project pause interrupts concurrent run B')
  runA.stopAuth()
  runB.stopAuth()
}))

test('a sweep while a PR review is saving its reservation leaves that review alone, and a failed save forgets it', async t => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return t.skip('Git unavailable')
  const bare = join(directory, 'origin.git')
  const repo = join(directory, 'review-project')
  await mkdir(bare, { recursive: true })
  await mkdir(repo, { recursive: true })
  execFileSync(gitExe.path, ['init', '--bare', '-q', bare])
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'file.txt'), 'base\n')
  plain('add', '.')
  plain('commit', '-qm', 'base')
  const baseSha = plain('rev-parse', 'HEAD').trim()
  plain('checkout', '-qb', 'pr-42')
  await writeFile(join(repo, 'file.txt'), 'pr change\n')
  plain('add', '.')
  plain('commit', '-qm', 'pr head')
  const headSha = plain('rev-parse', 'HEAD').trim()
  plain('push', '-q', bare, 'main:refs/heads/main', 'pr-42:refs/pull/42/head')
  execFileSync(gitExe.path, ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: bare })
  plain('checkout', '-q', 'main')
  plain('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  h.setProjectOriginOverride(bare)
  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await h.createMain()
  h.setGithubApi(async (path) => {
    if (path === 'user') return { id: 77, login: 'me' }
    if (path === 'repos/owner/repo/pulls/42') {
      return { state: 'open', merged: false, user: { id: 77, login: 'me' },
        head: { sha: headSha, ref: 'pr-42', repo: { full_name: 'owner/repo' } }, base: { sha: baseSha, ref: 'main', repo: { full_name: 'owner/repo' } } }
    }
    return [[]]
  })
  const waitFor = async (probe: () => boolean | Promise<boolean>, label: string): Promise<void> => {
    const deadline = Date.now() + 30_000
    while (!(await probe())) { if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`); await pause(20) }
  }

  // The reservation is recorded in memory, then saved: the sweep runs while that save is held.
  const release = h.holdReservationSaveForTest()
  const review = h.startPrReviewForTest('https://github.com/owner/repo/pull/42', profile.id)
  void review.catch(() => {})
  await waitFor(() => h.reviewReservationIdsForTest().length === 1, 'the reservation is recorded')
  const [launchId] = h.reviewReservationIdsForTest()
  await h.sweepReviewerAreasForTest()
  assert.deepEqual(h.reviewReservationIdsForTest(), [launchId], 'the sweep left the starting review its reservation')
  assert.ok(h.reviewLaunchIdsForTest().live.includes(launchId!))
  release()
  await waitFor(() => h.spawns.length === 2, 'the review session starts')
  const reviewTab = (await h.request('desktop:get-state')).tabs.find((tab) => tab.reviewer)!
  await h.request('desktop:close-tab', reviewTab.id)
  await assert.rejects(review)
  await waitFor(() => h.reviewReservationIdsForTest().length === 0, 'the closed review is swept')

  // A save that fails leaves the launch in neither set, so nothing is held for a review that never started.
  const before = h.reviewLaunchIdsForTest()
  const fail = h.holdReservationSaveForTest(true)
  const failing = h.startPrReviewForTest('https://github.com/owner/repo/pull/42', profile.id)
  void failing.catch(() => {})
  await waitFor(() => h.reviewReservationIdsForTest().length === 1, 'the second reservation is recorded')
  fail()
  await assert.rejects(failing, /The disk is full/)
  assert.deepEqual(h.reviewReservationIdsForTest(), [])
  assert.deepEqual(h.reviewLaunchIdsForTest(), before)
}))
