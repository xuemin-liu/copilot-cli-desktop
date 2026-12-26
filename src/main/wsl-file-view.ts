import { fileAssetPath, readAssetImage } from './file-view.js'
import { workspaceFolderEntry } from './workspace-folder.js'

/** Markdown assets follow the same no-links policy as the WSL File tab itself. */
export async function readWslAsset(root: string, relative: string, href: string): Promise<string | null> {
  const target = fileAssetPath(relative, href, true)
  if (!target) return null
  const source = await workspaceFolderEntry(root, relative, 'file')
  if (!source.ok || source.realRoot !== root || source.canonical !== relative) return null
  const entry = await workspaceFolderEntry(root, target, 'file')
  if (!entry.ok || entry.realRoot !== root || entry.canonical !== target) return null
  return readAssetImage(root, target, entry)
}
