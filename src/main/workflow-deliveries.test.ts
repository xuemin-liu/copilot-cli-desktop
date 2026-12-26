import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowDeliveries,makeDeliveryBatch,deliveryBatchIdentity } from './workflow-deliveries.js'
import { githubBatchInput } from './workflow-feedback-batch.js'
import { KEEP_GOING_MARKER, KEEP_GOING_MESSAGE_CHARS, nudgeText } from './keep-going.js'
import { WorkflowStore } from './workflow-store.js'
import {DatabaseSync} from 'node:sqlite'
import { spawnSync } from 'node:child_process'

test('scoped handoffs stay linked to Linux task history after restart until reconciled',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'wsl-handoff-'))
  const file=join(dir,'journal.sqlite')
  let journal=new WorkflowDeliveries(file)
  try {
    const recipient='wsl:'+'b'.repeat(64)
    const delivery=journal.enqueue({sessionId:recipient,scope:'scope',source:'schedule',revision:'1',text:'check'})
    journal.bindWslTarget(recipient,'project','session')
    assert.equal(journal.hasWslHandoff('project','session'),false)
    assert.ok(journal.begin(delivery.id,()=>true))
    assert.equal(journal.hasWslHandoff('project','session'),true)
    journal.submitted(delivery.id)
    journal.close()
    journal=new WorkflowDeliveries(file)
    assert.equal(journal.hasWslHandoff('project','session'),true)
    assert.equal(journal.hasWslHandoff('other','session'),false)
    assert.equal(journal.hasWslHandoff('project','other'),false)
    journal.discard(delivery.id)
    assert.equal(journal.hasWslHandoff('project','session'),false)
    assert.ok(journal.retireScope('scope'))
  } finally {journal.close();await rm(dir,{recursive:true,force:true})}
})

test('quoted secrets round-trip and old masked deliveries retain their submission state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-masked-deliveries-'))
  const path = join(dir, 'deliveries.sqlite')
  let journal = new WorkflowDeliveries(path)
  const db = new DatabaseSync(path)
  try {
    const input = { sessionId: 'session', scope: 'scope', source: 'keep-going', revision: '1', text: 'Use password="example".' }
    const first = journal.enqueue(input)
    assert.equal(first.text, 'Use password=[REDACTED].')
    assert.deepEqual(journal.get(first.id), first)
    assert.ok(journal.begin(first.id, () => true))
    const second = journal.enqueue({ ...input, revision: '2', text: 'Other request' })
    const update = db.prepare('UPDATE deliveries SET body=? WHERE id=?')
    const legacy = 'Run with --api-key=[REDACTED]; and (token=[REDACTED]).'
    update.run(legacy, first.id)
    journal.close()
    journal = new WorkflowDeliveries(path)
    assert.deepEqual(journal.list(), [{ ...first, text: legacy, state: 'uncertain' }, second])
    assert.equal(journal.begin(second.id, () => true), null)
    for (const unsafe of ['token=[REDACTED]. token=raw', '--token [REDACTED],raw']) {
      update.run(unsafe, first.id)
      assert.throws(() => journal.get(first.id), /Invalid stored delivery/)
    }
    db.prepare('UPDATE deliveries SET body=?, state=? WHERE id=?').run(legacy, 'invalid', first.id)
    assert.throws(() => journal.list(), /Invalid stored delivery/)
  } finally { db.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})

test('a literal trailing backslash on a shell argument does not expose the next quoted secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-backslash-'))
  const path = join(dir, 'deliveries.sqlite')
  let journal = new WorkflowDeliveries(path)
  try {
    const delivery = journal.enqueue({ sessionId: 'session', scope: 'scope', source: 'follow-up', revision: '1',
      text: "tool --password 'test\\' --secret 'my example value'" })
    const expected = 'tool --password [REDACTED]'
    assert.equal(delivery.text, expected)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT body FROM deliveries WHERE id=?').get(delivery.id)?.body, expected)
    } finally { db.close() }
    journal.close()
    journal = new WorkflowDeliveries(path)
    assert.equal(journal.get(delivery.id)?.text, expected)
  } finally { journal.close(); await rm(dir, { recursive: true, force: true }) }
})

test('adjacent headers and JSON are masked before a preceding value can hide their keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-adjacent-'))
  const deliveries = join(dir, 'deliveries.sqlite')
  const tasks = join(dir, 'tasks.sqlite')
  let journal = new WorkflowDeliveries(deliveries)
  let store = new WorkflowStore(tasks)
  const cases = [
    "TOKEN='test\\' curl -H 'Authorization: Bearer private-bearer'",
    "tool --password 'test\\' -H 'Authorization: Basic cHJpdmF0ZQ=='",
    "TOKEN='test\\' curl -H 'Cookie: session=private-cookie'",
    "tool --password 'test\\' curl --data '{\"password\":\"my private-json\"}'",
    'TOKEN="C:\\temp\\" curl -H "Authorization: Bearer private-bearer"',
    'TOKEN=\'a\'{"password": "private-json"}',
    '--token "a"{"password": "private-json"}',
    "TOKEN='a'|Authorization: Bearer private-bearer",
    "TOKEN='a'|Authorization: Basic cHJpdmF0ZQ==",
    "TOKEN='a'|Cookie: session=private-cookie",
    "TOKEN='a'|https://user:abc,private-password@host",
    "TOKEN='test\\' curl -H 'password: private-pass'",
    "TOKEN='test\\' 'password = private-pass'",
    "TOKEN='test\\' curl -H 'X-Auth-Token: private-token' https://example.org",
    "TOKEN='test\\' curl -H 'X-APIKey: private-key' https://example.org",
    'TOKEN="C:\\temp\\" curl -H "token: private-token"',
    "TOKEN='a'|password: private-pass",
    "TOKEN='a'|password = private-pass",
    "TOKEN='a'password: private-pass",
    '--token "a",--secret private-flag',
    'Use https://example.org/?token="a b".',
    'Use https://example.org/?access_token="a b").',
    'Cookie: redirect=/signin?token=',
    'Cookie: session=x&token=',
  ]
  const unsafe = /private-|cHJpdmF0ZQ==/
  try {
    for (const [i, text] of cases.entries()) {
      const sessionId = '11111111-1111-4111-8111-' + String(i).padStart(12, '0')
      const delivery = journal.enqueue({ sessionId, scope: 'scope', source: 'follow-up', revision: '1', text })
      const task = store.submitted(sessionId, 'project', text)
      assert.doesNotMatch(delivery.text, unsafe)
      assert.doesNotMatch(task.request, unsafe)
      assert.ok(delivery.text.includes('[REDACTED]'))
    }
    for (const [path, sql] of [[deliveries, 'SELECT body FROM deliveries'], [tasks, 'SELECT value FROM tasks']] as const) {
      const db = new DatabaseSync(path, { readOnly: true })
      try { assert.doesNotMatch(JSON.stringify(db.prepare(sql).all()), unsafe) } finally { db.close() }
    }
    journal.close()
    journal = new WorkflowDeliveries(deliveries)
    store.close()
    store = new WorkflowStore(tasks)
    for (const rows of [journal.list(), store.list()]) {
      assert.equal(rows.length, cases.length)
      assert.doesNotMatch(JSON.stringify(rows), unsafe)
    }
  } finally { store.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})

test('shell continuations and multiline values stay masked in tasks, follow-ups and Keep going', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-continuation-'))
  const tasks = join(dir, 'tasks.sqlite')
  const deliveries = join(dir, 'deliveries.sqlite')
  let store = new WorkflowStore(tasks)
  let journal = new WorkflowDeliveries(deliveries)
  const head = 'a'.repeat(40)
  const events = [{ source: 'github/comment/1', version: 'b'.repeat(64), actorId: 7, kind: 'review' as const, head, at: 1, body: 'Review' }]
  let n = 0
  try {
    for (const newline of ['\n', '\r\n']) {
      for (const continuation of ['\\', '^', '\x60']) for (const prefix of ['export TOKEN=', 'tool --password ']) {
        const sessionId = '11111111-1111-4111-8111-' + String(++n).padStart(12, '0')
        const task = store.submitted(sessionId, 'project', prefix + continuation + newline + 'private-part')
        assert.equal(task.title, prefix + '[REDACTED]')
        assert.equal(task.request, task.title)
        const batch = journal.enqueue(githubBatchInput(sessionId, 'scope', task.request, head, events))
        assert.ok(batch.text.includes(task.title))
        assert.doesNotMatch(batch.text, /private-part/)
      }
      for (const prefix of ['export PASSWORD=', 'tool --secret ']) {
        const extra = prefix + "'first" + newline + "private-part\\'"
        const text = nudgeText('abc', false, extra)
        const saved = journal.enqueue({ sessionId: 'session', scope: 'scope', source: 'keep-going', revision: String(++n), text })
        assert.ok(saved.text.includes(prefix + '[REDACTED]'))
        assert.ok(saved.text.includes(KEEP_GOING_MARKER))
        assert.doesNotMatch(saved.text, /first|private-part/)
      }
    }
    for (const [path, sql] of [[deliveries, 'SELECT body FROM deliveries'], [tasks, 'SELECT value FROM tasks']] as const) {
      const db = new DatabaseSync(path, { readOnly: true })
      try { assert.doesNotMatch(JSON.stringify(db.prepare(sql).all()), /private-part/) } finally { db.close() }
    }
    store.close()
    store = new WorkflowStore(tasks)
    journal.close()
    journal = new WorkflowDeliveries(deliveries)
    assert.equal(store.list().length, 12)
    assert.equal(journal.list().length, 16)
    assert.doesNotMatch(JSON.stringify([store.list(), journal.list()]), /private-part/)
  } finally { store.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})

test('incomplete JSON in a nudge or original scope leaves the following instructions readable after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-json-'))
  const path = join(dir, 'journal.sqlite')
  let journal = new WorkflowDeliveries(path)
  const prefix = 'Find lines beginning with {"token":"'
  const legacy = nudgeText('abc', false, prefix)
  try {
    const db = new DatabaseSync(path)
    try {
      db.prepare('INSERT INTO deliveries(id,session,source,revision,scope,body,state) VALUES(?,?,?,?,?,?,?)')
        .run('legacy', 'session', 'keep-going', '1', 'scope', legacy, 'queued')
    } finally { db.close() }
    const clipped = prefix.padStart(KEEP_GOING_MESSAGE_CHARS - 4, 'x') + 'private-value"}'
    const stored = journal.enqueue({ sessionId: 'session', scope: 'scope', source: 'keep-going', revision: '2',
      text: nudgeText('abc', false, clipped) })
    assert.ok(stored.text.includes(KEEP_GOING_MARKER))
    assert.ok(stored.text.includes('{"token":"[REDACTED]'))
    assert.doesNotMatch(stored.text, /priv/)
    const head = 'a'.repeat(40)
    const events = [{ source: 'github/comment/7', version: 'b'.repeat(64), actorId: 7, kind: 'review' as const, head, at: 1, body: 'Investigate' }]
    const batch = journal.enqueue(githubBatchInput('session', 'scope', prefix, head, events))
    assert.ok(batch.text.includes('Check the current checkout'))
    assert.ok(batch.text.includes('github/comment/7'))
    journal.close()
    journal = new WorkflowDeliveries(path)
    assert.deepEqual(journal.list().map(item => item.text), [legacy, stored.text, batch.text])
  } finally { journal.close(); await rm(dir, { recursive: true, force: true }) }
})

test('legacy receipts for GitHub owner batch survive migration and remain ordinary sources',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-batch-owner-')),path=join(dir,'deliveries.sqlite')
  const source='github/batch/repo/pull/1/comment/7',legacy=new DatabaseSync(path)
  legacy.exec('CREATE TABLE deliveries(id TEXT PRIMARY KEY,session TEXT NOT NULL,source TEXT NOT NULL,revision TEXT NOT NULL,scope TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,UNIQUE(session,source,revision,scope));PRAGMA user_version=1')
  legacy.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?)').run('legacy','session',source,'r1','scope','Feedback','queued');legacy.close()
  let journal:WorkflowDeliveries|undefined
  try{
    journal=new WorkflowDeliveries(path)
    assert.equal(journal.list()[0]?.source,source)
    assert.equal(journal.list()[0]?.batch,undefined)
    assert.equal(journal.enqueue({sessionId:'session',scope:'scope',source,revision:'r1',text:'Feedback'}).id,'legacy')
    const batch=makeDeliveryBatch('a'.repeat(40),[{source,version:'b'.repeat(64)}])
    journal.enqueue({sessionId:'session',scope:'scope',text:'Batched feedback',batch,...deliveryBatchIdentity(batch)})
    assert.throws(()=>journal!.enqueue({sessionId:'session',scope:'scope',text:'Corrupt envelope',source:'github/batch/'+'c'.repeat(64),revision:'r2'}),/Invalid delivery batch/)
    journal.close();journal=new WorkflowDeliveries(path)
    assert.equal(journal.list().length,2)
    assert.equal(journal.list()[1]?.batch?.members[0]?.source,source)
    const backup=new DatabaseSync(path+'.pre-v2.sqlite',{readOnly:true})
    try{assert.equal((backup.prepare('SELECT source FROM deliveries').get() as {source:string}).source,source)}finally{backup.close()}
  }finally{journal?.close();await rm(dir,{recursive:true,force:true})}
})

test('restart preserves queued work, blocks uncertain resubmission, and retains source deduplication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-deliveries-'))
  const path = join(dir, 'deliveries.sqlite')
  let store = new WorkflowDeliveries(path)
  const input = { sessionId:'session', source:'github/issue/1', revision:'r1', scope:'grant-1', text:'Review to\u200bken=fixture-secret' }
  try {
    const first = store.enqueue(input)
    assert.equal(first.text, 'Review token=[REDACTED]')
    assert.equal(store.enqueue({...input,text:'different body under the same version'}).id, first.id)
    const second = store.enqueue({...input,revision:'r2'})
    assert.equal(store.begin(first.id, () => false), null)
    assert.equal(store.begin(first.id, () => true)?.state, 'submitting')
    assert.equal(store.begin(second.id, () => true), null)
    store.close()
    store = new WorkflowDeliveries(path)
    assert.equal(store.get(first.id)?.state, 'uncertain')
    assert.equal(store.get(second.id)?.state, 'queued')
    assert.equal(store.begin(first.id, () => true), null)
    assert.equal(store.begin(second.id, () => true), null)
    store.retry(first.id)
    store.begin(first.id, () => true)
    store.notSubmitted(first.id)
    assert.equal(store.get(first.id)?.state, 'queued')
    store.begin(first.id, () => true)
    store.submitted(first.id)
    store.close()
    store = new WorkflowDeliveries(path)
    assert.equal(store.get(first.id)?.state, 'uncertain')
    store.discard(first.id)
    store.begin(second.id, () => true)
    store.submitted(second.id)
    store.answered(second.id)
    assert.equal(store.get(second.id)?.state, 'answered')
    assert.throws(() => store.retry(second.id), /state changed/)
    store.close()
    store = new WorkflowDeliveries(path)
    assert.equal(store.enqueue(input).state, 'cancelled')
    assert.equal((await readFile(path)).includes(Buffer.from('fixture-secret')), false)
  } finally { store.close(); await rm(dir, {recursive:true,force:true}) }
})

test('abrupt exit after committing intent never permits an automatic second submission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-crash-'))
  const path = join(dir, 'deliveries.sqlite')
  const moduleUrl = new URL('./workflow-deliveries.js', import.meta.url).href
  try {
    const script = `import {WorkflowDeliveries} from ${JSON.stringify(moduleUrl)};
      const store=new WorkflowDeliveries(process.argv[1]);
      const item=store.enqueue({sessionId:'session',source:'github/1',revision:'r1',scope:'grant',text:'Fix the issue'});
      store.begin(item.id,()=>true); process.exit(17);`
    const result = spawnSync(process.execPath, ['--input-type=module','-e',script,path], { encoding:'utf8', windowsHide:true, timeout:10_000 })
    assert.equal(result.status, 17, result.stderr)
    const restored = new WorkflowDeliveries(path)
    try {
      const item = restored.list()[0]!
      assert.equal(item.state, 'uncertain')
      assert.equal(restored.begin(item.id, () => true), null)
    } finally { restored.close() }
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('redaction expansion is rejected without poisoning existing records or restart recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-expanded-'))
  const path = join(dir,'deliveries.sqlite')
  let store = new WorkflowDeliveries(path)
  try {
    const input = {sessionId:'session',source:'github/1',revision:'r1',scope:'grant',text:'Ordinary feedback'}
    const item = store.enqueue(input)
    assert.throws(() => store.enqueue({...input,revision:'expanded',text:'token=x '.repeat(1000)}))
    assert.equal(store.list().length,1)
    store.begin(item.id,() => true)
    store.close()
    store = new WorkflowDeliveries(path)
    assert.equal(store.list().length,1)
    assert.equal(store.get(item.id)?.state,'uncertain')
    store.discard(item.id)
    assert.equal(store.enqueue({...input,revision:'r2'}).state,'queued')
  } finally {store.close();await rm(dir,{recursive:true,force:true})}
})

test('legacy delivery migration preserves a readable backup and uncertain recovery',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-delivery-migration-')),path=join(dir,'deliveries.sqlite')
  const legacy=new DatabaseSync(path)
  legacy.exec('CREATE TABLE deliveries(id TEXT PRIMARY KEY,session TEXT NOT NULL,source TEXT NOT NULL,revision TEXT NOT NULL,scope TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,UNIQUE(session,source,revision,scope));PRAGMA user_version=1')
  legacy.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?)').run('legacy','session','meeting/m1/message','v1','meeting/m1','Legacy material','submitted');legacy.close()
  const store=new WorkflowDeliveries(path)
  try{
    assert.equal(store.get('legacy')?.state,'uncertain');assert.equal(store.get('legacy')?.batch,undefined)
    const backup=new DatabaseSync(path+'.pre-v2.sqlite')
    try{assert.equal((backup.prepare('PRAGMA user_version').get() as {user_version:number}).user_version,1);assert.equal((backup.prepare('SELECT state FROM deliveries WHERE id=?').get('legacy') as {state:string}).state,'submitted')}finally{backup.close()}
  }finally{store.close();await rm(dir,{recursive:true,force:true})}
})

test('batch replacement is atomic, preserves its reservation, and cannot replay submitted work',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workflow-batch-journal-')),path=join(dir,'deliveries.sqlite'),store=new WorkflowDeliveries(path)
  const head='a'.repeat(40),batch=makeDeliveryBatch(head,[{source:'github/review/1',version:'b'.repeat(64)},{source:'github/review/2',version:'c'.repeat(64)}])
  const input={sessionId:'session',scope:'grant',text:'Original',batch,...deliveryBatchIdentity(batch)}
  try{
    const old=store.enqueue(input),smaller=makeDeliveryBatch(head,[batch.members[1]!],batch.reservation)
    const replacement={...input,batch:smaller,...deliveryBatchIdentity(smaller),text:'Still current feedback'}
    assert.throws(()=>store.reconcileBatch(old.id,{...replacement,text:'x'.repeat(12001)},()=>true))
    assert.equal(store.get(old.id)?.state,'queued');assert.equal(store.list().length,1)
    assert.equal(store.reconcileBatch(old.id,replacement,()=>false),null)
    const next=store.reconcileBatch(old.id,replacement,()=>true)!
    assert.equal(store.get(old.id)?.state,'cancelled');assert.equal(next.batch?.reservation,batch.reservation)
    const copy=store.list();copy[1]!.batch!.members[0]!.version='d'.repeat(64)
    assert.equal(store.list()[1]!.batch?.members[0]?.version,'c'.repeat(64),'cached views are isolated')
    store.begin(next.id,()=>true);store.submitted(next.id)
    assert.equal(store.reconcileBatch(next.id,input,()=>true),null)
    const writer=new DatabaseSync(path)
    try{writer.prepare('UPDATE deliveries SET batch=? WHERE id=?').run('{}',next.id);assert.throws(()=>store.list(),/batch/)}finally{writer.close()}
  }finally{store.close();await rm(dir,{recursive:true,force:true})}
})

test('a batch committed before abrupt exit restores its membership and uncertain intent',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'workflow-batch-crash-')),path=join(directory,'journal.sqlite')
  try{
    const moduleUrl=new URL('./workflow-deliveries.js',import.meta.url).href
    const script=`import {WorkflowDeliveries,makeDeliveryBatch,deliveryBatchIdentity} from ${JSON.stringify(moduleUrl)};const journal=new WorkflowDeliveries(process.argv[1]);const batch=makeDeliveryBatch('${'a'.repeat(40)}',[{source:'github/review/1',version:'${'b'.repeat(64)}'}]);const item=journal.enqueue({sessionId:'session',scope:'scope',text:'Batch material',batch,...deliveryBatchIdentity(batch)});journal.begin(item.id,()=>true);process.exit(17);`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script,path],{encoding:'utf8',windowsHide:true,timeout:10000})
    assert.equal(result.status,17,result.stderr)
    const restored=new WorkflowDeliveries(path)
    try{const item=restored.list()[0]!;assert.equal(item.state,'uncertain');assert.equal(item.batch?.members[0]?.source,'github/review/1');assert.equal(restored.begin(item.id,()=>true),null)}finally{restored.close()}
  }finally{await rm(directory,{recursive:true,force:true})}
})
