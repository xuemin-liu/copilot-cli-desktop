import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import { reviewPath, type ReviewInput, type ReviewRevision } from './tiered-review.js'
import { parseGithubPullUrl, type GithubApi } from './workflow-github.js'

const SHA = /^[\da-f]{40}$/
const DIFF_LIMIT = 110_000
const CONTEXT_LIMIT = 95_000
const EXCERPT_LIMIT = 14_000

interface SourceWindow { start: number; end: number; anchors: number[]; priority: number }

/** Add context around the lines every decision for this window needs to be able to quote. */
function anchoredExcerpt(lines: readonly string[], window: SourceWindow, room: number) {
  if (!window.anchors.length) {
    return { start: window.start, end: window.end, text: lines.slice(window.start, window.end).join('\n').slice(0, Math.min(room, EXCERPT_LIMIT)) }
  }
  let start = Math.min(...window.anchors), end = Math.max(...window.anchors) + 1
  let size = lines.slice(start, end).join('\n').length
  if (size > room) return null
  const budget = Math.min(room, Math.max(size, EXCERPT_LIMIT))
  while (start > window.start || end < window.end) {
    const above = start > window.start ? lines[start - 1]!.length + 1 : Infinity
    const below = end < window.end ? lines[end]!.length + 1 : Infinity
    if (size + Math.min(above, below) > budget) break
    if (above <= below) { size += above; start-- }
    else { size += below; end++ }
  }
  return { start, end, text: lines.slice(start, end).join('\n') }
}

/** A prior app crash can leave behind a bare clone or an unfinished provider session. */
export async function openTieredReviewStorage(userData: string): Promise<string> {
  const root = join(userData, 'tiered-reviews')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The review storage folder must be a local directory')
  const entries = await readdir(root, { withFileTypes: true })
  await Promise.all(entries.filter(entry => entry.isDirectory() && /^tiered-review-(?:input|seat)-[A-Za-z0-9]{6}$/.test(entry.name))
    .map(entry => rm(join(root, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })))
  return root
}

export async function readTieredRevision(api: GithubApi, url: string, requireOwn = true): Promise<ReviewRevision | null> {
  const { repository, number } = parseGithubPullUrl(url)
  const pull = await api(`repos/${repository}/pulls/${number}`) as {
    number?: number; state?: string; user?: { id?: number }
    head?: { sha?: string; ref?: string; repo?: { full_name?: string } }
    base?: { sha?: string; ref?: string; repo?: { full_name?: string } }
  }
  if (!pull || pull.number !== number || !pull.state) throw new Error('GitHub did not return the requested pull request')
  if (pull.state !== 'open') return null
  const { head, base } = pull
  const names = [base?.repo?.full_name, head?.repo?.full_name]
  if (names.some(name => name?.toLowerCase() !== repository.toLowerCase())) return null
  if (!head?.sha || !base?.sha || !SHA.test(head.sha) || !SHA.test(base.sha) || !head.ref || !base.ref) {
    throw new Error('GitHub did not return the exact pull request revision')
  }
  if (requireOwn) {
    const me = await api('user') as { id?: number }
    if (!Number.isSafeInteger(me?.id) || pull.user?.id !== me.id) throw new Error('Tiered review is available for your own pull requests')
  }
  return { repository: repository.toLowerCase(), number, head: head.sha, headRef: head.ref, base: base.sha, baseRef: base.ref }
}

export function sameTieredRevision(a: ReviewRevision, b: ReviewRevision | null): boolean {
  return b !== null && a.repository === b.repository && a.number === b.number && a.head === b.head && a.base === b.base &&
    a.headRef === b.headRef && a.baseRef === b.baseRef
}

/** Accept lines in the patch, including hunk context. Git's non-ASCII quoting is disabled. */
export function reviewDiffLocations(diff: string): ReviewInput['locate'] {
  const paths = { base: new Map<string, Set<number>>(), head: new Map<string, Set<number>>() }
  let base = '', head = '', oldLine = 0, newLine = 0
  let inHunk = false
  const note = (side: 'base' | 'head', path: string, line: number): void => {
    if (!reviewPath(path)) return
    const lines = paths[side].get(path) ?? new Set<number>()
    paths[side].set(path, lines)
    lines.add(line)
  }
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      base = ''
      head = ''
      inHunk = false
    } else if (text.startsWith('@@ ')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
      inHunk = hunk !== null
      oldLine = Number(hunk?.[1])
      newLine = Number(hunk?.[2])
    } else if (inHunk) {
      if (text.startsWith('-')) note('base', base, oldLine++)
      else if (text.startsWith('+')) note('head', head, newLine++)
      else if (text.startsWith(' ')) {
        note('base', base, oldLine++)
        note('head', head, newLine++)
      }
    } else if (text.startsWith('--- a/')) {
      base = text.slice(6).replace(/\t$/, '')
    } else if (text.startsWith('+++ b/')) {
      head = text.slice(6).replace(/\t$/, '')
    }
  }
  return (path, side, line) => paths[side].get(path)?.has(line) ?? false
}

export async function prepareTieredInput(options: {
  runner: GitRunner; root: string; origin: string; revision: ReviewRevision; signal: AbortSignal
}): Promise<ReviewInput> {
  const { runner, root, origin, revision, signal } = options
  const cwd = await mkdtemp(join(root, 'tiered-review-input-'))
  const dispose = () => rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  const git = (args: string[], signal: AbortSignal, maxStdoutBytes = 16_000, kind: 'read' | 'network' | 'write' = 'read') =>
    runner.run({ cwd, args, kind, disableHooks: true, maxStdoutBytes, signal })
  const required = async (args: string[], message: string, max?: number, kind?: 'read' | 'network' | 'write') => {
    const result = await git(args, signal, max, kind)
    signal.throwIfAborted()
    if (!gitSucceeded(result)) throw new Error(result.stdoutTruncated ? 'The pull request diff exceeds the review size limit' : message)
    return result.stdout.toString('utf8')
  }
  try {
    await required(['init', '--bare', '--quiet', '--template='], 'Could not create isolated review storage', undefined, 'write')
    const { baseRef, head, base, number } = revision
    await required(['check-ref-format', `refs/heads/${baseRef}`], 'GitHub returned an invalid base branch')
    await required(['fetch', '--no-tags', '--no-write-fetch-head', '--', origin,
      `refs/pull/${number}/head:refs/tiered-review/head`, `refs/heads/${baseRef}:refs/tiered-review/base`],
    'Could not fetch the pull request revision', undefined, 'network')
    const fetched = await required(['rev-parse', 'refs/tiered-review/head', 'refs/tiered-review/base'], 'Could not pin the fetched revision')
    if (fetched.trim().split(/\s+/).join(' ') !== `${head} ${base}`) throw new Error('The pull request moved during preparation. Start a fresh review.')
    const mergeBase = (await required(['merge-base', base, head], 'Could not find the PR merge base')).trim()
    if (!SHA.test(mergeBase)) throw new Error('Could not pin the PR merge base')
    const diff = await required(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', mergeBase, head, '--'], 'Could not read the pinned diff', DIFF_LIMIT)
    return {
      revision, diff, locate: reviewDiffLocations(diff), dispose,
      async checkerContext(groups, signal) {
        const context: Record<string, string> = Object.create(null) as Record<string, string>
        const candidates = new Set<string>()
        const anchored = new Map<string, number[]>()
        for (const { finding } of groups) {
          const key = `${finding.side}:${finding.path}`
          const lines = anchored.get(key) ?? []
          lines.push(finding.line)
          anchored.set(key, lines)
          for (const path of finding.relatedPaths) candidates.add(path)
        }
        const symbols = [...new Set(groups.map(group => group.finding.symbol).filter(Boolean))].slice(0, 12)
        if (symbols.length) {
          const hits = await git(['grep', '-l', '-z', '-F', ...symbols.flatMap(symbol => ['-e', symbol]), head, '--'], signal, 24_000)
          if (gitSucceeded(hits)) for (const hit of hits.stdout.toString('utf8').split('\0')) {
            const path = hit.slice(head.length + 1)
            if (hit.startsWith(head + ':') && reviewPath(path)) candidates.add(path)
          }
        }
        const tree = await git(['ls-tree', '-r', '-z', '--name-only', head], signal, 180_000)
        if (gitSucceeded(tree)) for (const path of tree.stdout.toString('utf8').split('\0')) {
          if (reviewPath(path) && /(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(path)) candidates.add(path)
        }
        let size = 0
        const sources = new Map(anchored)
        for (const path of candidates) if (!sources.has(`head:${path}`)) sources.set(`head:${path}`, [])
        for (const [key, anchors] of [...sources].slice(0, 45)) {
          if (size >= CONTEXT_LIMIT) break
          const side = key.slice(0, 4), path = key.slice(5)
          const result = await git(['cat-file', 'blob', `${side === 'base' ? mergeBase : head}:${path}`], signal, 220_000)
          signal.throwIfAborted()
          if (!gitSucceeded(result) || result.stdout.includes(0)) continue
          const text = result.stdout.toString('utf8')
          const lines = text.split('\n')
          const windows: SourceWindow[] = []
          for (const { line, priority } of anchors.map((line, priority) => ({ line, priority })).sort((a, b) => a.line - b.line)) {
            const anchor = line - 1
            if (anchor >= lines.length) continue
            const start = Math.max(0, line - 90), end = Math.min(lines.length, line + 100)
            const previous = windows.at(-1)
            if (previous && start <= previous.end && end - previous.start <= 220 &&
              lines.slice(previous.anchors[0], anchor + 1).join('\n').length <= EXCERPT_LIMIT) {
              previous.end = Math.max(previous.end, end)
              previous.priority = Math.min(previous.priority, priority)
              previous.anchors.push(anchor)
            } else {
              windows.push({ start, end, anchors: [anchor], priority })
            }
          }
          if (!windows.length) windows.push({ start: 0, end: Math.min(220, lines.length), anchors: [], priority: 0 })
          const pending = windows.sort((a, b) => a.priority - b.priority)
          for (let index = 0; index < pending.length; index++) {
            if (size >= CONTEXT_LIMIT) break
            const window = pending[index]!
            const excerpt = anchoredExcerpt(lines, window, CONTEXT_LIMIT - size)
            if (!excerpt) {
              if (window.anchors.length > 1) pending.splice(index + 1, 0, ...window.anchors.map(anchor => ({ ...window, anchors: [anchor] })))
              continue
            }
            const citation = pending.length === 1 ? key : `${key} (lines ${excerpt.start + 1}–${excerpt.end})`
            context[citation] = excerpt.text
            size += excerpt.text.length
          }
        }
        return context
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
