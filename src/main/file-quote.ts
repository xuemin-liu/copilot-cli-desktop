import { lstat, realpath } from 'node:fs/promises'
import { hostPath } from './host-path.js'
import { FILE_TEXT_LIMIT, isSameFolder, readFileView } from './file-view.js'
import { resolveProjectWorktree } from './git-discovery.js'
import { fenceFor, looksSensitivePath, maskSecrets, privateKeyLineRanges, PROMPT_BUDGET } from './git-prompt.js'
import { selectedSource, sourceLines, type FileQuote } from './source-selection.js'
import { workspaceFolderEntry } from './workspace-folder.js'

const changed = 'The file changed. Select the text again.'
const wrongRoot = 'Select a file in the current session’s workspace or worktree. Links and nested repositories cannot be quoted.'
const sensitive = 'This selection or file may contain secrets. Choose different text or another file.'
const tooLong = 'This quote is too long. Select fewer characters.'
const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/

export function composeFileQuote(path: string, text: string, quote: FileQuote): string {
  const lines = sourceLines(text)
  const excerpt = selectedSource(lines, quote.selection)
  if (!excerpt || excerpt !== quote.excerpt) throw new Error(changed)
  if (excerpt.length > PROMPT_BUDGET) throw new Error(tooLong)
  const { start, end } = quote.selection
  const last = end.column === 0 ? end.line - 1 : end.line
  // Check the whole source lines too. Selecting just a token's value can leave its identifying prefix behind.
  const context = lines.slice(start.line - 1, last).join('\n')
  if (context.length > PROMPT_BUDGET) throw new Error(tooLong)
  if (looksSensitivePath(path) || maskSecrets(path).masked || maskSecrets(excerpt).masked
    || maskSecrets(context).masked
    || privateKeyLineRanges(lines.join('\n')).some(([a, b]) => a < last && b >= start.line - 1)) throw new Error(sensitive)
  if (/[\x00-\x1f\x7f-\x9f]/.test(path) || controls.test(excerpt)) throw new Error('The selection contains unsafe control characters.')
  const fence = fenceFor(excerpt)
  const reference = path + ':' + start.line + (last > start.line ? '–' + last : '')
  const result = 'From ' + reference + '\n' + fence + '\n' + excerpt + (excerpt.endsWith('\n') ? '' : '\n') + fence
  if (result.length + 2 > PROMPT_BUDGET) throw new Error(tooLong)
  return result
}

/** The File viewer can read outside the project by preference. Quotes never inherit that permission.
 * Worktrees inside the project may also have been opened through Workspace Folder under the outer root. */
export async function readFileQuote(project: string, cwd: string, quote: FileQuote): Promise<string> {
  if (typeof quote.excerpt !== 'string' || quote.excerpt.length > PROMPT_BUDGET) throw new Error(tooLong)
  const root = await isSameFolder(project, cwd) ? project : (await resolveProjectWorktree(project, cwd))?.root
  if (!root || !await isSameFolder(cwd, root)
    || (!await isSameFolder(quote.root, project) && !await isSameFolder(quote.root, root))) throw new Error(wrongRoot)
  const viewed = await workspaceFolderEntry(quote.root, quote.path, 'file')
  if (!viewed.ok) throw new Error(wrongRoot)
  const realRoot = await realpath(root)
  const relative = hostPath.relative(realRoot, viewed.absolute).split(hostPath.sep).join('/')
  if (looksSensitivePath(quote.path)) throw new Error(sensitive)
  const source = await readQuoteSource(realRoot, relative, quote.revision, viewed)
  return composeFileQuote(source.path, source.text, quote)
}

/** Re-read inside the confirmed checkout. The WSL worker never receives a prompt target or a draft. */
export async function readQuoteSource(realRoot: string, relative: string, revision: string, viewed?: { dev: bigint; ino: bigint }) {
  const entry = await workspaceFolderEntry(realRoot, relative, 'file')
  if (!entry.ok || entry.realRoot !== realRoot || (viewed && (entry.dev !== viewed.dev || entry.ino !== viewed.ino))) throw new Error(wrongRoot)
  const path = entry.canonical
  if (looksSensitivePath(path)) throw new Error(sensitive)
  let folder = realRoot
  for (const part of path.split('/').slice(0, -1)) {
    folder = hostPath.join(folder, part)
    const marker = await lstat(hostPath.join(folder, '.git')).catch(error => error.code === 'ENOENT' ? null : true)
    if (marker) throw new Error(wrongRoot)
  }
  // A changed file may now be a large document or an email. Never start an email parser for a quote.
  const file = await readFileView(realRoot, path, null, undefined, FILE_TEXT_LIMIT)
  if (file.status !== 'ok' || file.revision !== revision || (file.kind !== 'text' && file.kind !== 'markdown')) throw new Error(changed)
  const current = await workspaceFolderEntry(realRoot, path, 'file')
  if (!current.ok || current.ino !== entry.ino || current.dev !== entry.dev || current.canonical !== path) throw new Error(changed)
  return { path, text: file.text }
}
