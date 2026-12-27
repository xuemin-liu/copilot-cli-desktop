import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, symlink, link, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { attachmentDirectory, attachmentName, attachmentType, fileIdentity, readAttachment, windowsAttachmentPath } from './wsl-attachment-file.js'
import { LinuxAttachments } from './wsl-linux-attachments.js'
import { attachmentDraft, AttachmentBatch, SessionAttachments, WindowsChoices, wslPromptActivity } from './wsl-attachments.js'
import { SESSION_CLIS } from './session-cli.js'
import type { WslClient } from './wsl-client.js'
import { WslToolSelection } from './wsl-tool-settings.js'
import type { WslRequest } from './wsl-protocol.js'
import { PromptDraft } from './session-name-sync.js'

const id = () => randomBytes(16).toString('hex')
const fixture = async () => realpath(await mkdtemp(join(tmpdir(), 'wsl-files-test-')))
const target = { root: '/home/project', name: 'Ubuntu', guid: '12345678-1234-1234-1234-123456789abc' }
const input = { sources: [{ linux: 'new file.md' }], labels: ['new file.md'] }

test('picker rejects ungranted Windows paths, traversal, network shares, devices and streams', async () => {
  for (const path of ['../file', 'folder/../outside', '/tmp/a', 'C:\\foo', 'a\nb']) {
    await assert.rejects(new WindowsChoices().resolve([{ linux: path }]))
  }
  for (const path of ['\\\\wsl$\\Ubuntu\\tmp\\a', '\\\\server\\path', '\\\\.\\pipe\\app', 'C:\\x:stream', 'C:\\CON.txt']) {
    assert.equal(windowsAttachmentPath(path), false)
  }
  assert.ok(windowsAttachmentPath('C:\\Docs\\计划 2.md'))
  await assert.rejects(new WindowsChoices().resolve([{ grant: 'fake', label: 'C:\\secrets' }]), /again/)
  await assert.rejects(new WindowsChoices().resolve(Array(11).fill({ linux: 'a' })), /10 files/)
  assert.throws(() => attachmentType('renamed.png', Buffer.from('not an image')))
  assert.throws(() => attachmentType('binary', Buffer.from([0xff])))
  assert.throws(() => attachmentType('nul', Buffer.from([0])))
})

test('snapshot refuses changed, oversized, linked and missing sources, including after selection', async t => {
  const root = await fixture()
  t.after(() => rm(root, { force: true, recursive: true }))
  const path = join(root, '计划 1.txt')
  await writeFile(path, '123')
  const before = await fileIdentity(path)
  assert.equal((await readAttachment(path, 3)).toString(), '123')
  await assert.rejects(readAttachment(path, 2), /8 MiB/)
  await writeFile(path, '4567')
  await assert.rejects(readAttachment(path, 8, before), /changed/)
  await link(path, join(root, 'alias'))
  await assert.rejects(readAttachment(path, 8), /links/)
  await assert.rejects(readAttachment(join(root, 'missing'), 8))
})

test('Linux snapshots preserve untracked source bytes and image duplicates and remove only owned copies', { skip: process.platform !== 'linux' }, async t => {
  const root = await fixture()
  t.after(() => rm(root, { force: true, recursive: true }))
  const name = '计划 1.png'
  const bytes = Buffer.from('89504e470d0a1a0a00ff', 'hex')
  await writeFile(join(root, name), bytes)
  const batch = new LinuxAttachments()
  const key = id()
  const directory = attachmentDirectory(key)
  const paths = await batch.stage(root, key, [{ linux: name }, { name, base64: bytes.toString('base64') }])
  assert.equal((await stat(directory)).mode & 0o777, 0o700)
  assert.equal(new Set(paths).size, 2)
  for (const path of paths) {
    assert.match(path, /^\/tmp\/copilot-files-[a-f0-9]{32}\/[12]-[a-zA-Z0-9_.-]+\.png$/)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(await readFile(path), bytes)
  }
  await rm(paths[0]!)
  await assert.rejects(batch.verify())
  await batch.remove(attachmentName(0, name))
  assert.deepEqual(await batch.verify(), paths.slice(1))
  await writeFile(paths[1]!, 'tampered')
  await assert.rejects(batch.verify(), /changed/)
  await batch.close()
  await assert.rejects(stat(directory))
  assert.deepEqual(await readFile(join(root, name)), bytes)
})

test('failed Linux transfer cleans partial copies and cannot traverse a link', { skip: process.platform !== 'linux' }, async t => {
  const root = await fixture()
  t.after(() => rm(root, { force: true, recursive: true }))
  await mkdir(join(root, 'folder'))
  await writeFile(join(root, 'folder', 'file'), 'text')
  await symlink(join(root, 'folder'), join(root, 'alias'))
  for (const linux of ['alias/file', 'folder', '../file', 'missing']) {
    const batch = new LinuxAttachments()
    const key = id()
    await assert.rejects(batch.stage(root, key, [{ linux: 'folder/file' }, { linux }]), /File 2/)
    await batch.close()
    await assert.rejects(stat(attachmentDirectory(key)))
  }
})

test('an attachment channel uses and retains its owning session’s tool selection', () => {
  const selection = new WslToolSelection(['/home/sam/nvm/bin'])
  const batch = new AttachmentBatch(target, () => {}, selection)
  assert.equal(selection.retireIfIdle(), false)
  batch.close()
  assert.equal(selection.retireIfIdle(), true)
})

function connection(owner: SessionAttachments, failure = '') {
  let paths: string[] = []
  const client = {
    closed: false,
    close() { this.closed = true; owner.disconnected(batch) },
    async call(request: WslRequest, beforeSend?: () => void) {
      beforeSend?.()
      if (failure === 'lost') throw new Error('lost reply')
      if (request.op === 'attachment-stage') paths = [attachmentDirectory(request.id) + '/1-new_file.md']
      return failure === 'injected' ? ['/tmp/file\nexit'] : paths
    },
  }
  const batch: AttachmentBatch = new AttachmentBatch(target, () => {}, () => client as unknown as WslClient)
  return batch
}

test('fresh pending files fail closed on disconnect, cancelled launch and stale recipient', async () => {
  const owner = new SessionAttachments()
  const fresh = connection(owner)
  await fresh.stage(input, () => {})
  owner.begin(fresh)
  fresh.close()
  assert.throws(() => owner.insert(fresh))
  assert.match(owner.error, /disconnected/)
  const failed = connection(owner)
  await failed.stage(input, () => {})
  owner.begin(failed)
  owner.discard()
  assert.ok(failed.closed)
  const stale = connection(owner)
  await assert.rejects(stale.stage(input, () => { throw new Error('recipient changed') }))
  assert.ok(stale.closed)
})

test('only a confirmed unchanged prompt receives a single bracketed paste without Enter', async () => {
  const owner = new SessionAttachments()
  const batch = connection(owner)
  await batch.stage(input, () => {})
  owner.begin(batch)
  const writes: string[] = []
  let revision = 1, output = 5
  const insert = (confirm: () => Promise<boolean>, verify = async () => {}) => owner.confirmInsert(
    batch, () => ({ revision, output, empty: false, confirmRecipient: false }), confirm, verify, text => writes.push(text))
  assert.equal(await insert(async () => false), false)
  await assert.rejects(insert(async () => { revision++; return true }), /changed/)
  await assert.rejects(insert(async () => true, async () => { output++ }), /changed/)
  await assert.rejects(insert(async () => true, async () => { throw new Error('session moved') }), /moved/)
  assert.deepEqual(writes, [])
  assert.equal(await insert(async () => true), true)
  assert.deepEqual(writes, ['\x1b[200~' + await batch.verify() + '\x1b[201~'])
  assert.equal(owner.pending, undefined)
  owner.close()
})

test('an empty prompt can accept two batches without weakening slash command guards', async () => {
  const draft = new PromptDraft()
  const owner = new SessionAttachments()
  for (let i = 0; i < 2; i++) {
    const batch = connection(owner)
    await batch.stage(input, () => {})
    owner.begin(batch)
    await owner.confirmInsert(batch, () => {
      assert.ok(draft.canQuote)
      return attachmentDraft(draft, 1)
    }, async () => true, async () => {}, text => draft.note(text))
    assert.ok(!draft.empty && draft.canQuote)
  }
  owner.close()
  const command = new PromptDraft()
  command.note('/help')
  assert.equal(command.canQuote, false)
})

for (const cli of SESSION_CLIS) test(cli + ' allows insertion after an ordinary turn following a slash command', async () => {
  const copilot = new PromptDraft()
  const other = new PromptDraft()
  const draft = cli === 'copilot' ? copilot : other
  const then = Date.now() - 5000
  draft.note('/compact', then)
  draft.note('\r', then)
  wslPromptActivity(cli, 'idle', copilot, other)
  assert.throws(() => attachmentDraft(draft, 1))
  draft.note('explain the code', then)
  draft.note('\r', then)
  assert.throws(() => attachmentDraft(draft, 2))
  wslPromptActivity(cli, 'working', copilot, other)
  wslPromptActivity(cli, 'idle', copilot, other)
  const owner = new SessionAttachments()
  const batch = connection(owner)
  await batch.stage(input, () => {})
  owner.begin(batch)
  const writes: string[] = []
  assert.ok(await owner.confirmInsert(batch, () => attachmentDraft(draft, 3), async () => true,
    async () => {}, text => writes.push(text)))
  assert.equal(writes.length, 1)
  owner.close()
})

for (const cli of SESSION_CLIS) test(cli + ' settles a completed recall but keeps menus and explicit switches blocked', async () => {
  const copilot = new PromptDraft()
  const other = new PromptDraft()
  const draft = cli === 'copilot' ? copilot : other
  const turn = () => {
    wslPromptActivity(cli, 'working', copilot, other)
    wslPromptActivity(cli, 'idle', copilot, other)
  }
  const then = Date.now() - 5000
  draft.note('explain code', then)
  draft.note('\r', then)
  turn()
  draft.note('\x1b[A', then)
  draft.note('\r', then)
  wslPromptActivity(cli, 'idle', copilot, other)
  assert.throws(() => attachmentDraft(draft, 1))
  turn()
  const owner = new SessionAttachments()
  const batch = connection(owner)
  await batch.stage(input, () => {})
  owner.begin(batch)
  const writes: string[] = []
  const insert = (yes: boolean) => owner.confirmInsert(batch, () => attachmentDraft(draft, 2),
    async (_, confirmRecipient) => { assert.ok(confirmRecipient); return yes }, async () => {}, text => writes.push(text))
  assert.equal(await insert(false), false)
  assert.equal(writes.length, 0)
  draft.note('another question', then)
  draft.note('\r', then)
  turn()
  assert.ok(await insert(true))
  assert.equal(writes.length, 1)
  assert.ok(draft.awaitingConversation)
  owner.close()
  draft.note('/settings', then)
  draft.note('\r', then)
  wslPromptActivity(cli, 'idle', copilot, other)
  assert.throws(() => attachmentDraft(draft, 3))
  draft.note('\x03', then)
  draft.note('/resume', then)
  draft.note('\r', then)
  turn()
  assert.ok(draft.explicitResumePending)
  assert.throws(() => attachmentDraft(draft, 3))
  draft.note('\x03', then)
  draft.conversationIdentified()
  assert.equal(attachmentDraft(draft, 4).confirmRecipient, false)
})

test('running batches isolate lost replies, bad paths, cancellation and exit', async () => {
  const owner = new SessionAttachments()
  const first = connection(owner)
  await first.stage(input, () => {})
  owner.begin(first)
  const text = await first.verify()
  assert.match(text, /^ \/tmp\/copilot-files-[a-f0-9]{32}\/1-new_file.md $/)
  owner.insert(first)
  for (const failure of ['lost', 'injected']) {
    const next = connection(owner, failure)
    await assert.rejects(next.stage(input, () => {}))
    assert.ok(next.closed)
  }
  const cancelled = connection(owner)
  await cancelled.stage(input, () => {})
  owner.begin(cancelled)
  owner.discard()
  assert.ok(cancelled.closed)
  assert.equal(await first.verify(), text)
  owner.close()
  assert.ok(first.closed)
})
