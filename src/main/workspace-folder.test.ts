import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listWorkspaceFolder, workspaceFolderEntry, WORKSPACE_FOLDER_SCAN_LIMIT } from './workspace-folder.js'

test('lists workspace directories before files and resolves a file in a subfolder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-folder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'z folder'))
  await mkdir(join(root, 'Empty'))
  await writeFile(join(root, 'a.txt'), 'root')
  await writeFile(join(root, 'z folder', 'notes here.txt'), 'nested')
  assert.deepEqual(await listWorkspaceFolder(root, ''), {
    entries: [{ name: 'Empty', kind: 'folder' }, { name: 'z folder', kind: 'folder' }, { name: 'a.txt', kind: 'file' }],
    truncated: false,
  })
  assert.deepEqual(await listWorkspaceFolder(root, 'Empty'), { entries: [], truncated: false })
  const file = await workspaceFolderEntry(root, 'z folder/notes here.txt', 'file')
  assert.ok(file.ok)
  assert.equal(file.canonical, 'z folder/notes here.txt')
  assert.deepEqual(await workspaceFolderEntry(root, 'z folder', 'file'), { ok: false, reason: 'missing' })
  assert.deepEqual(await workspaceFolderEntry(root, 'missing.txt', 'file'), { ok: false, reason: 'missing' })
  for (const path of ['../elsewhere', '/absolute', 'C:/absolute', './Empty', 'Empty//child', 'Empty\\child', 'Empty\0']) {
    assert.deepEqual(await workspaceFolderEntry(root, path, 'folder'), { ok: false, reason: 'outside-workspace' }, path)
  }
})

test('accepts a linked workspace root and refuses links below it even when they point inside', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'workspace-folder-links-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const root = join(fixture, 'workspace')
  const inner = join(root, 'inside')
  const outside = join(fixture, 'outside')
  const linkedRoot = join(fixture, 'linked root')
  await mkdir(join(inner, 'nested'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(inner, 'nested', 'file.txt'), 'inside')
  await writeFile(join(outside, 'file.txt'), 'outside')
  await symlink(root, linkedRoot, 'junction')
  await symlink(inner, join(root, 'internal link'), 'junction')
  await symlink(outside, join(root, 'external link'), 'junction')
  const listing = await listWorkspaceFolder(linkedRoot, '')
  assert.deepEqual(listing.entries, [{ name: 'inside', kind: 'folder' }])
  await assert.rejects(listWorkspaceFolder(linkedRoot, 'internal link/nested'), /outside the workspace or linked/)
  await assert.rejects(listWorkspaceFolder(linkedRoot, 'external link'), /outside the workspace or linked/)
  assert.deepEqual(await workspaceFolderEntry(linkedRoot, 'external link/file.txt', 'file'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await workspaceFolderEntry(linkedRoot, 'internal link/nested/file.txt', 'file'), { ok: false, reason: 'outside-workspace' })
  assert.equal((await workspaceFolderEntry(linkedRoot, 'inside/nested/file.txt', 'file')).ok, true)
})

test('bounds the number of entries scanned and reports truncation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-folder-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (let first = 0; first <= WORKSPACE_FOLDER_SCAN_LIMIT; first += 50) {
    const count = Math.min(50, WORKSPACE_FOLDER_SCAN_LIMIT + 1 - first)
    await Promise.all(Array.from({ length: count }, (_, offset) => writeFile(join(root, `file-${first + offset}.txt`), '')))
  }
  const listing = await listWorkspaceFolder(root, '')
  assert.equal(listing.entries.length, WORKSPACE_FOLDER_SCAN_LIMIT)
  assert.equal(listing.truncated, true)
})

test('refuses to enumerate a directory that replaced the checked folder before it was opened', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-folder-replaced-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'folder')
  await mkdir(folder)
  await mkdir(join(root, 'replacement'))
  await writeFile(join(root, 'replacement', 'replacement.txt'), '')
  await assert.rejects(listWorkspaceFolder(root, 'folder', async () => {
    await rename(folder, join(root, 'original'))
    await rename(join(root, 'replacement'), folder)
  }), /folder changed while being read/)
})
