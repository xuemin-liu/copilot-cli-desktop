import { fileURLToPath, pathToFileURL } from 'node:url'
import { clipboard, ClipboardItem } from 'electron'
import { fileRevision, openInRoot } from './file-view.js'
import { workspaceFolderEntry } from './workspace-folder.js'
import { verifyWslShare, type WslFileProof } from './wsl-file-copy.js'
import type { WslLocation } from './wsl-location.js'
import { checkDistribution } from './wsl-process.js'

const format = 'text/uri-list'
const changed = 'The file changed or is unavailable. Reload it and try again.'

async function writeFileReference(path: string): Promise<void> {
  // Electron maps this type to native copied files. A busy clipboard can silently drop a write.
  try {
    await clipboard.write([new ClipboardItem({ [format]: pathToFileURL(path).href })])
    const items = await clipboard.read()
    const [item] = items
    if (items.length === 1 && item?.types.includes(format)) {
      const list = await (await item.getType(format)).text()
      const files = list.split(/\r?\n/).filter(Boolean)
      if (files.length === 1 && fileURLToPath(files[0]!) === path) return
    }
  } catch { /* Never include unrelated clipboard contents in an error. */ }
  throw new Error('Could not confirm the file on the clipboard. Try copying again.')
}

/** The guest validates the displayed revision on both sides of the independent Windows read. */
export async function copyWslFile(target: WslLocation, relative: string, prove: () => Promise<WslFileProof>,
  assertCurrent: () => void): Promise<void> {
  const before = await prove()
  // A warm worker only checked registration at startup. UNC names do not include the GUID.
  assertCurrent()
  await checkDistribution(target)
  assertCurrent()
  const path = await verifyWslShare(target, relative, before)
  assertCurrent()
  await checkDistribution(target)
  const after = await prove()
  if (!after || after.size !== before.size || after.sha256 !== before.sha256) throw new Error(changed)
  assertCurrent()
  await writeFileReference(path)
}

/** The OS consumes a path at paste time. Validate that name against the held file right up to publication. */
export async function copyWorkspaceFile(root: string, relative: string, revision: string,
  recheckTrust: () => Promise<void>, assertCurrent: () => void): Promise<void> {
  const opened = await openInRoot(root, relative)
  if (!opened.ok) throw new Error(changed)
  const { file } = opened
  try {
    if (file.revision !== revision) throw new Error(changed)
    await recheckTrust()
    const entry = await workspaceFolderEntry(root, relative, 'file')
    // The entry walk can take time. An in-place edit keeps the same inode throughout it.
    const info = await file.handle.stat({ bigint: true })
    if (!entry.ok || entry.dev !== info.dev || entry.ino !== info.ino || fileRevision(entry.absolute, info) !== revision) {
      throw new Error(changed)
    }
    assertCurrent()
    await writeFileReference(entry.absolute)
  } finally { await file.handle.close().catch(() => undefined) }
}
