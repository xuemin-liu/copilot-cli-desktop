import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chatImagePng, saveChatImage } from './session-chat-image.js'
import { MAX_CHAT_IMAGE_BYTES } from './session-chat-types.js'
import { reviewerHelperDirAccess } from './pr-temp-reviewers.js'

test('chat bounds raw bytes and PNG dimensions before decoding', () => {
  const codec = { createFromBuffer: () => assert.fail('must not decode'), createFromBitmap: () => assert.fail() }
  const header = Buffer.alloc(33)
  header.write('89504e470d0a1a0a0000000d49484452', 'hex')
  for (const invalid of ['file.png', {}, new Uint8Array(MAX_CHAT_IMAGE_BYTES + 1), new Uint8Array(80), header]) {
    assert.throws(() => chatImagePng(invalid, codec), /Paste one PNG/)
  }
  header.writeUInt32BE(4001, 16)
  header.writeUInt32BE(4000, 20)
  assert.throws(() => chatImagePng(header, codec), /Paste one PNG/)
  header.writeUInt32BE(8193, 16)
  header.writeUInt32BE(1, 20)
  assert.throws(() => chatImagePng(header, codec), /Paste one PNG/)
})

test('chat images have distinct private paths and refuse redirected directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chat-images-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'K7QF')
  const data = Buffer.from('fixture')
  const first = saveChatImage(folder, data)
  assert.notEqual(saveChatImage(folder, data), first)
  assert.deepEqual(await readFile(first), data)
  const other = join(root, 'M2NB')
  const outside = join(root, 'outside')
  await mkdir(other)
  await mkdir(outside)
  await symlink(outside, join(other, 'images'), 'junction')
  assert.throws(() => saveChatImage(other, data))
  assert.deepEqual(await readdir(outside), [])
})

test('chat guests get the image directory alongside their helper without granting the entire meeting folder', () => {
  const images = '/meetings/K7QF/images'
  const claude = reviewerHelperDirAccess('claude', '  --settings <file>', '/helper', '/settings', false, images)
  assert.deepEqual(JSON.parse(claude.settings!).permissions.additionalDirectories, ['/helper', images])
  for (const cli of ['codex', 'antigravity'] as const) {
    assert.deepEqual(reviewerHelperDirAccess(cli, '  --add-dir <dir>', '/helper', '/settings', false, images).args,
      ['--add-dir', '/helper', '--add-dir', images])
  }
})
