// Shared by the Desktop attachment reader (injected GitRunner) and the host's read-only CLI.
// The CLI prints the inventory, never the patch. Only Desktop may share it, after trust and consent.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

const hash = data => createHash('sha256').update(data).digest('hex')
const paths = output => output.split('\0').filter(Boolean)
const digest = /^[a-f0-9]{64}$/
const limit = 5_000_000
const layers = ['staged', 'unstaged', 'combined']
const prefix = '# Desktop local review v1 '

export function localSnapshotId(text) {
  if (!text.startsWith(prefix)) return null
  const end = text.indexOf('\n')
  const id = text.slice(prefix.length, end)
  return digest.test(id) && hash(text.slice(end + 1)) === id ? id : null
}

function relativeEntry(path) {
  return !path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
}

function safePath(path) {
  if (typeof path !== 'string' || /[\x00-\x1f\x7f\\:\uFFFD]/.test(path)
    || !relativeEntry(path)) {
    throw new Error('Expected a literal repository-relative file path without links or traversal.')
  }
}

// A missing tracked path is a deletion. Never follow a link into a different tree to fingerprint its target.
export async function workingFile(root, path, selected) {
  safePath(path)
  let file = root
  let info
  for (const part of path.split('/')) {
    file = join(file, part)
    try { info = await lstat(file) } catch (err) {
      if (err.code === 'ENOENT' && !selected) return { path, deleted: true }
      throw err
    }
    if (info.isSymbolicLink()) throw new Error('Cannot review links: ' + path)
  }
  if (!info.isFile() || await realpath(file) !== file) throw new Error('Expected a regular local file: ' + path)
  if (info.size > (selected ? 512 * 1024 : 16 * 1024 * 1024)) throw new Error('File too large for local review: ' + path)
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) throw new Error('File changed: ' + path)
    const bytes = await handle.readFile()
    if (bytes.includes(0)) throw new Error('Cannot review binary content: ' + path)
    return { path, mode: stat.mode & 0o777, sha256: hash(bytes) }
  } finally { await handle.close() }
}

function parseLayer(raw, name) {
  if (!raw) return { name, paths: [], patch: '' }
  // --raw -z --patch with renames disabled: one status and one literal path per file, then the patch.
  const split = raw.indexOf('\0\0')
  const records = raw.slice(0, split).split('\0')
  const patch = raw.slice(split + 2).replace(/\r\n/g, '\n')
  const files = []
  for (let i = 0; i < records.length; i += 2) {
    const path = records[i + 1]
    safePath(path)
    if (!/^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(records[i])
      || (name === 'unstaged' && records[i].endsWith(' A'))) throw new Error('Unsupported mode or intent-to-add: ' + path)
    files.push(path)
  }
  if (split < 0 || patch.includes('\0') || /^Binary files /m.test(patch) || patch.match(/^diff --git /gm)?.length !== files.length) {
    throw new Error('Incomplete or binary ' + name + ' patch: ' + files.join(', '))
  }
  return { name, paths: files, patch }
}

async function capture(root, git, selected) {
  const head = (await git(['rev-parse', '--verify', 'HEAD'], 'HEAD (a commit is required)')).trim()
  if ((await git(['config', '--bool', '--get', 'core.sparseCheckout'], 'sparse checkout', [0, 1])).trim() === 'true') {
    throw new Error('Sparse checkout does not provide full working-tree coverage.')
  }
  const index = await git(['ls-files', '--stage', '-v', '-z'], 'index entries')
  for (const entry of paths(index)) {
    if (!/^H (?:100644|100755) [a-f0-9]+ 0\t/.test(entry)) {
      throw new Error('Unsupported index entry (conflict, flags, link or submodule): ' + entry.split('\t').at(-1))
    }
  }
  const others = paths(await git(['ls-files', '--others', '--exclude-standard', '-z'], 'untracked inventory'))
  for (const path of selected) {
    if (!others.includes(path)) throw new Error('Missing, ignored or already tracked selection: ' + path)
  }
  // Do not attach the names or contents of unrelated new files. Detect additions, removals and stat changes.
  if (others.length > 10000) throw new Error('Too many untracked files to guard this review.')
  const inventory = createHash('sha256')
  for (const path of others) {
    if (selected.includes(path)) continue
    // Git lists nested repositories as "vendor/lib/". Strip only the directory suffix for lstat.
    // Inventory names never enter a patch and may contain POSIX characters unsafe in a shared header.
    const entry = path.endsWith('/') ? path.slice(0, -1) : path
    if (!relativeEntry(entry) || (process.platform === 'win32' && /[\\:]/.test(entry))) {
      throw new Error('Invalid untracked inventory entry: ' + JSON.stringify(path))
    }
    const stat = await lstat(join(root, entry), { bigint: true })
    inventory.update(JSON.stringify([path, String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]))
  }
  // Disable configured clean/process commands before diff ever examines the working tree.
  const clean = await git(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$'], 'Git filters', [0, 1])
  const overrides = paths(clean).flatMap(key => ['-c', key + '='])
  const diff = [...overrides, '-c', 'diff.external=', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none', '--full-index']
  const views = []
  for (const name of layers) {
    const revisions = name === 'staged' ? ['--cached', head] : name === 'combined' ? [head] : []
    const raw = await git([...diff, '--ita-invisible-in-index', '--raw', '-z', '--patch', ...revisions, '--'], name)
    views.push(parseLayer(raw, name))
  }
  // A removed intent-to-add file is absent even from the unstaged diff.
  const visible = await git([...diff, '--cached', '--ita-visible-in-index', '--name-only', '-z', head, '--'], 'staged paths')
  if (JSON.stringify(paths(visible)) !== JSON.stringify(views[0].paths)) throw new Error('Incomplete staged layer or intent-to-add entry.')
  const changed = [...new Set([...views.flatMap(view => view.paths), ...selected])].sort()
  if (changed.length > 500) throw new Error('Too many files for a verified local review.')
  const files = []
  for (const path of changed) {
    if (others.includes(path) && !selected.includes(path)) throw new Error('Select the untracked replacement of staged deletion: ' + path)
    files.push(await workingFile(root, path, selected.includes(path)))
  }
  let added = ''
  for (const path of selected) {
    const patch = await git([...diff, '--no-index', '--', '/dev/null', path], 'selected file ' + path, [1])
    if (!patch.startsWith('diff --git ') || /^Binary files /m.test(patch)) throw new Error('Missing or binary selected file: ' + path)
    added += patch.replace(/\r\n/g, '\n')
    if (added.length > limit) throw new Error('Selected files exceed the local review limit.')
  }
  views.push({ name: 'selected', paths: selected, patch: added })
  const manifest = { head, index: hash(index), inventory: inventory.digest('hex'), files,
    layers: views.map(({ name, paths, patch }) => ({ name, paths, chars: patch.length, sha256: hash(patch) })) }
  const body = JSON.stringify(manifest) + '\n' + views.map(({ name, patch }) => '# Layer: ' + name + '\n' + patch).join('')
  const snapshot = hash(body)
  const patch = prefix + snapshot + '\n' + body
  if (patch.length > limit) throw new Error('Snapshot exceeds the local review limit. No partial patch was shared.')
  return { snapshot, manifest, patch }
}

export async function captureLocalReview(folder, output, selection) {
  if (!Array.isArray(selection) || selection.length > 100 || new Set(selection).size !== selection.length) {
    throw new Error('Select at most 100 distinct untracked files.')
  }
  selection.forEach(safePath)
  const selected = [...selection].sort()
  const git = async (...args) => {
    const result = await output(...args)
    if (result.includes('\uFFFD')) throw new Error('Cannot verify non-UTF-8 ' + args[1])
    return result
  }
  const root = await realpath(folder)
  if ((await git(['rev-parse', '--show-prefix'], 'repository root')).trim()) throw new Error('Run from the repository root.')
  const first = await capture(root, git, selected)
  const second = await capture(root, git, selected)
  if (first.snapshot !== second.snapshot) throw new Error('Repository changed during capture. Discard stale findings and refresh.')
  return second
}
