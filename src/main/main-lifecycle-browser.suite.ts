import assert from 'node:assert/strict'
import {
  access,
  readFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import type { DesktopConfig } from './desktop-config.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  pause,
  SOURCE,
} from './main-lifecycle.helpers.suite.js'

test('project browser IPC validates ownership, frames, bounds and closed resources', async () => fixture(async (harness, directory) => {
  const {profile}=configure(harness,directory); harness.createTestWindow();
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const tab=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:tools-state');
  for (const channel of ['open','state','navigate','action','bounds','export']) {
    await assert.rejects(async () => harness.requestWithFrame(`desktop:browser-${channel}`,'https://untrusted.test'), /untrusted renderer/);
    await assert.rejects(async () => harness.requestSettings(`desktop:browser-${channel}`), /untrusted renderer/);
  }
  await assert.rejects(async () => harness.request('desktop:browser-open','tab-999'), /closed/);
  await harness.request('desktop:browser-bounds',tab,{x:5,y:10,width:500,height:600});
  assert.deepEqual(harness.browserBounds(),{x:5,y:10,width:500,height:600});
  for(const bounds of [{x:-1,y:0,width:1,height:1},{x:0,y:0,width:Infinity,height:1},{x:0,y:0,width:20001,height:1},{},'bad'])
    await assert.rejects(async () => harness.request('desktop:browser-bounds',tab,bounds),/Invalid browser bounds/);
  await assert.rejects(async () => harness.request('desktop:browser-navigate',tab,123),/Invalid browser URL/);
  await assert.rejects(async () => harness.request('desktop:browser-action',tab,{}),/Invalid browser action/);
  const session=(await harness.createMain()).activeTabId!; await harness.request('desktop:pop-out-tab',session);
  await assert.rejects(async () => harness.requestIn(session,'desktop:browser-state',tab),/main window/);
  await harness.request('desktop:tools-action',profile.id,{type:'close',id:tools.projects[0].tabs[0].id});
  await assert.rejects(async () => harness.request('desktop:browser-state',tab),/closed/);
}))

test('captured browser export contains only the selected page and respects cancellation', async () => fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const tab=tools.projects[0].tabs[0].resource;
  const browser=await harness.request<any>('desktop:browser-open',tab);
  browser.console.push({pageId:12,message:'selected'},{pageId:99,message:'other'});
  const path=join(directory,'browser-log.json');harness.configureBrowserExportDialog({canceled:false,filePath:path});
  await harness.request('desktop:browser-export',tab,'console');
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),[browser.console[0]]);
  await assert.rejects(async () => harness.request('desktop:browser-export',tab,'../secret'),/Invalid browser export/);
  harness.configureBrowserExportDialog({canceled:true,filePath:path});await harness.request('desktop:browser-export',tab,'network');
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),[browser.console[0]]);
}))

test('promoted workspace browser survives session switches, restart and session closure', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const resource=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:browser-navigate',resource,'https://first.example/');
  await harness.request('desktop:tools-action',profile.id,{type:'promote',id:tools.projects[0].tabs[0].id});
  const second=(await harness.createMain()).activeTabId!;
  assert.notEqual(harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE,harness.spawns[1]!.env.COPILOT_DESKTOP_BROWSER_STATE);
  await harness.request('desktop:activate-tab',first);await harness.request('desktop:restart-tab',first);
  assert.notEqual(harness.spawns[2]!.env.COPILOT_DESKTOP_BROWSER_STATE,harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE);
  await assert.rejects(access(harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE!))
  assert.deepEqual((await harness.request<any>('desktop:tools-state')).connections.map((connection:any)=>connection.sessionId).sort(),[first,second].sort(),'both live sessions retain their bridges');
  await harness.request('desktop:close-tab',first);await harness.request('desktop:close-tab',second);
  assert.equal((await harness.request<any>('desktop:browser-state',resource)).url,'https://first.example/');
  assert.equal(harness.browserConfigs.length,1);
}))

test('saving a captured browser log copies the browser state once, however long the log is', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory); harness.createTestWindow()
  const tools = await harness.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  const tab = tools.projects[0].tabs[0].resource
  const browser = await harness.request<any>('desktop:browser-open', tab)
  for (let index = 0; index < 300; index++) browser.console.push({ pageId: 12, message: `line ${index}` })
  harness.configureBrowserExportDialog({ canceled: false, filePath: join(directory, 'log.json') })
  const copies = harness.countBrowserSnapshots(tab)
  await harness.request('desktop:browser-export', tab, 'console')
  // One to check that this tab is the one shown, one for the log. It was one more for every entry in the log.
  assert.equal(copies.count, 2)
  assert.equal(JSON.parse(await readFile(join(directory, 'log.json'), 'utf8')).length, 300)
}))

test('browser profile identity persists with restored tabs, CLI restarts, and legacy tabs', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [
    { title: 'Remembered', lastSessionId: SOURCE, browserProfileId: SOURCE },
    { title: 'Duplicate', lastSessionId: FORK, browserProfileId: SOURCE },
    { title: 'Legacy', lastSessionId: null },
  ]
  await harness.restore()
  const opened = await harness.request('desktop:get-state')
  assert.equal(opened.tabs[0]!.browserProfileId, SOURCE)
  assert.equal(new Set(opened.tabs.map(tab => tab.browserProfileId)).size, 3)
  assert.ok(opened.tabs.every(tab => typeof tab.browserProfileId === 'string'))
  harness.createTestWindow()
  await harness.request('desktop:restart-tab', opened.tabs[0]!.id)
  assert.equal(harness.browserConfigs.length, 0, 'restoring or restarting CLI tabs does not open browsers')
  const restarted = await harness.request('desktop:restart-tab', opened.tabs[0]!.id)
  assert.deepEqual(restarted.tabs.map(tab => tab.browserProfileId), opened.tabs.map(tab => tab.browserProfileId))
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.browserProfileId), opened.tabs.map(tab => tab.browserProfileId))
}))

test('unloading a CLI releases its browser and restores its tab on resume', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);profile.defaultResumeMode='new';harness.createTestWindow();
  const id=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const resource=tools.projects[0].tabs[0].resource;
  await harness.request('desktop:unload-tab',id);
  assert.equal((await harness.request<any>('desktop:tools-state')).connections.length,0);
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].tabs[0].pageId,undefined);
  await harness.request('desktop:restart-tab',id);
  await harness.request('desktop:browser-state',resource);
  assert.equal(harness.browserConfigs.length,2);
}))

test('browser control follows its owner and reconnects after Resume', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  const opened=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  const page=opened.projects[0].tabs[0];
  assert.deepEqual(opened.connections.map((entry:any)=>entry.sessionId),[first]);
  const second=(await harness.createMain()).activeTabId!;
  let tools=await harness.request<any>('desktop:tools-state');
  assert.equal(tools.connections.find((entry:any)=>entry.sessionId===first).pageId,page.pageId);
  assert.equal(tools.connections.find((entry:any)=>entry.sessionId===second).pageId,null);
  assert.equal(tools.projects[0].visible,false);
  await harness.request('desktop:activate-tab',first);
  tools=await harness.request<any>('desktop:tools-state');
  assert.deepEqual(tools.connections.map((entry:any)=>entry.sessionId).sort(),[first,second].sort());
  await harness.request('desktop:unload-tab',first);
  assert.deepEqual((await harness.request<any>('desktop:tools-state')).connections.map((entry:any)=>entry.sessionId),[second]);
  await harness.request('desktop:restart-tab',first);
  tools=await harness.request<any>('desktop:tools-state');
  assert.deepEqual(tools.connections.map((entry:any)=>entry.sessionId).sort(),[first,second].sort());
  assert.equal(tools.projects[0].tabs[0].resource,page.resource);
  assert.equal(harness.browserConfigs.length,2,'resume restores the released group');
}))

test('natural CLI exit revokes its browser bridge while keeping project pages', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const id=(await harness.createMain()).activeTabId!;
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser',sessionId:id});
  const resource=tools.projects[0].tabs[0].resource;
  const endpoint=harness.spawns[0]!.env.COPILOT_DESKTOP_BROWSER_STATE!;
  await access(endpoint);harness.spawns[0]!.emitExit();
  for(let attempt=0;attempt<100 && (await harness.request<any>('desktop:get-state')).tabs.find((tab:any)=>tab.id===id).status==='running';attempt++) await pause(10);
  assert.equal((await harness.request<any>('desktop:get-state')).tabs.find((tab:any)=>tab.id===id).status,'completed');
  assert.equal((await harness.request<any>('desktop:tools-state')).connections.length,0);
  for(let attempt=0;attempt<100 && await access(endpoint).then(()=>true,()=>false);attempt++) await pause(10);
  await assert.rejects(access(endpoint));
  await harness.request('desktop:browser-state',resource);
  assert.equal(harness.browserConfigs.length,1);
  await harness.request('desktop:pop-out-tab',id);
  await harness.requestIn(id,'desktop:browser-show-main',id);
  const after=await harness.request<any>('desktop:tools-state');
  assert.equal(after.connections.length,0);
  assert.equal(after.projects[0].tabs.length,2,'completed CLI can open an unbound browser');
}))
