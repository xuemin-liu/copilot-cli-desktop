import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import { MIN_CHECKER_QUOTE, reviewPath, type ReviewInput, type ReviewRevision } from './tiered-review.js'
import { parseGithubPullUrl, type GithubApi } from './workflow-github.js'

const SHA = /^[\da-f]{40}$/
const DIFF_LIMIT = 110_000
const CONTEXT_LIMIT = 95_000
const EXCERPT_LIMIT = 14_000
const CONTEXT_FILE_LIMIT = 45
const SYMBOL_LIMIT = 12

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

/** Git's non-ASCII quoting is disabled. Keep source lines so large blobs have a bounded fallback. */
function patchSource(diff: string) {
  const paths = { base: new Map<string, Map<number, string>>(), head: new Map<string, Map<number, string>>() }
  let base = '', head = '', oldLine = 0, newLine = 0
  let inHunk = false
  const note = (side: 'base' | 'head', path: string, line: number, source: string): void => {
    if (!reviewPath(path)) return
    const lines = paths[side].get(path) ?? new Map<number, string>()
    paths[side].set(path, lines)
    lines.set(line, source)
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
      if (text.startsWith('-')) note('base', base, oldLine++, text.slice(1))
      else if (text.startsWith('+')) note('head', head, newLine++, text.slice(1))
      else if (text.startsWith(' ')) {
        note('base', base, oldLine++, text.slice(1))
        note('head', head, newLine++, text.slice(1))
      }
    } else if (text.startsWith('--- a/')) {
      base = text.slice(6).replace(/\t$/, '')
    } else if (text.startsWith('+++ b/')) {
      head = text.slice(6).replace(/\t$/, '')
    }
  }
  return paths
}

export function reviewDiffLocations(diff: string): ReviewInput['locate'] {
  const source = patchSource(diff)
  return (path, side, line) => source[side].get(path)?.has(line) ?? false
}

function patchAnchor(hunk: Map<number, string> | undefined, anchor: number) {
  const line = hunk?.get(anchor)
  if (!hunk || line === undefined) return null
  let start = anchor, end = anchor, excerpt = line.trim()
  // Short anchors such as `return` can only be cited with adjacent source text.
  while (excerpt.length < MIN_CHECKER_QUOTE && end - start < 6) {
    const above = hunk.has(start - 1), below = hunk.has(end + 1)
    if (above && (!below || anchor - start <= end - anchor)) start--
    else if (below) end++
    else break
    excerpt = Array.from({ length: end - start + 1 }, (_, index) => hunk.get(start + index)!).join('\n').trim()
  }
  return { start, end, excerpt }
}

function collectHints(groups: readonly (readonly string[])[], limit: number): Set<string> {
  const selected = new Set<string>()
  const rounds = Math.max(0, ...groups.map(hints => hints.length))
  // Give each finding a chance to contribute before taking additional hints from it.
  for (let index = 0; index < rounds; index++) {
    for (const hints of groups) {
      const hint = hints[index]
      if (hint) selected.add(hint)
      if (selected.size === limit) return selected
    }
  }
  return selected
}

async function findRelatedSource(options: {
  runner: GitRunner; cwd: string; head: string; symbols: readonly string[]; preferred: ReadonlySet<string>
  signal: AbortSignal; budget: number
}) {
  const { runner, cwd, head, symbols, preferred, signal } = options
  const citations = new Map<string, string>()
  const preferredPaths = new Map<string, number[]>()
  const quotablePaths = new Map<string, number[]>()
  const shortPaths = new Map<string, number[]>()
  if (!symbols.length) return { paths: preferredPaths, citations, incomplete: false }
  let pending = '', longLine = false
  let remainingBudget = options.budget
  let currentPath = ''
  let quotable: number[] = [], short: number[] = []
  const keepAnchors = (): void => {
    if (!quotable.length && !short.length) return
    const candidates = preferred.has(currentPath) ? preferredPaths : quotable.length ? quotablePaths : shortPaths
    if (candidates.size < CONTEXT_FILE_LIMIT) candidates.set(currentPath, [...quotable, ...short])
  }
  const readMatch = (): void => {
    const [ref, number, source] = pending.split('\0', 3)
    pending = ''
    const complete = !longLine
    longLine = false
    const path = ref?.slice(head.length + 1) ?? ''
    const line = Number(number)
    if (!ref?.startsWith(head + ':') || !reviewPath(path) || !Number.isSafeInteger(line) || line < 1) return
    if (currentPath !== path) {
      keepAnchors()
      currentPath = path
      quotable = []
      short = []
    }
    if (!complete || !source) return
    const snippet = source.trim()
    const canQuote = snippet.length >= MIN_CHECKER_QUOTE
    const anchors = canQuote ? quotable : short
    if (anchors.length >= 4) return
    anchors.push(line)
    const citation = `head:${path} (match line ${line})`
    if (canQuote && snippet.length <= remainingBudget && citations.size < 320 && !citations.has(citation)) {
      citations.set(citation, snippet)
      remainingBudget -= snippet.length
    }
  }
  const result = await runner.run({
    cwd, signal, kind: 'read', captureStdout: false,
    args: ['grep', '-I', '-n', '-z', '-F', ...symbols.flatMap(symbol => ['-e', symbol]), head, '--'],
    // Minified or generated source can emit a very long line. Ignore that row
    // and continue streaming, keeping short citations and file excerpts bounded separately.
    onOutput(stream, chunk) {
      if (stream !== 'stdout') return
      const pieces = chunk.split('\n')
      for (const [index, piece] of pieces.entries()) {
        const remaining = 4096 - pending.length
        pending += piece.slice(0, remaining)
        if (piece.length > remaining) longLine = true
        if (index < pieces.length - 1) readMatch()
      }
    },
  })
  signal.throwIfAborted()
  keepAnchors()
  const paths = new Map([...preferredPaths, ...quotablePaths, ...shortPaths].slice(0, CONTEXT_FILE_LIMIT))
  return { paths, citations, incomplete: result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1) }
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
    const patch = patchSource(diff)
    return {
      revision, diff, locate: (path, side, line) => patch[side].get(path)?.has(line) ?? false, dispose,
      async checkerContext(groups, signal, warn) {
        const context: Record<string, string> = Object.create(null) as Record<string, string>
        const pathHints: string[][] = []
        const symbolHints: string[][] = []
        const anchored = new Map<string, number[]>()
        let size = 0
        // Reserve citable patch lines in finding priority order across files before spending on surrounding code.
        for (const { finding, sources } of groups) {
          const key = `${finding.side}:${finding.path}`
          const lines = anchored.get(key) ?? []
          lines.push(finding.line)
          anchored.set(key, lines)
          const anchor = patchAnchor(patch[finding.side].get(finding.path), finding.line)
          if (anchor && anchor.excerpt && size + anchor.excerpt.length <= CONTEXT_LIMIT) {
            const suffix = anchor.start === anchor.end ? `line ${anchor.start}` : `patch lines ${anchor.start}–${anchor.end}`
            const citation = `${key} (${suffix})`
            if (!Object.hasOwn(context, citation)) {
              context[citation] = anchor.excerpt
              size += anchor.excerpt.length
            }
          }
          const reports = [finding, ...sources.map(source => source.finding)]
          pathHints.push([...new Set(reports.flatMap(report => report.relatedPaths))])
          symbolHints.push([...new Set(reports.map(report => report.symbol).filter(Boolean))])
        }
        const candidates = collectHints(pathHints, CONTEXT_FILE_LIMIT)
        const symbols = collectHints(symbolHints, SYMBOL_LIMIT)
        const related = await findRelatedSource({ runner, cwd, head, symbols: [...symbols], preferred: candidates,
          signal, budget: Math.min(12_000, CONTEXT_LIMIT - size) })
        if (related.incomplete) warn?.('Related symbol lookup did not complete')
        for (const [key, source] of related.citations) {
          context[key] = source
          size += source.length
        }
        for (const path of related.paths.keys()) candidates.add(path)
        const tree = await git(['ls-tree', '-r', '-z', '--name-only', head], signal, 180_000)
        if (gitSucceeded(tree)) for (const path of tree.stdout.toString('utf8').split('\0')) {
          if (reviewPath(path) && /(?:^|\/)(?:tsconfig[^/]*\.json|package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(path)) candidates.add(path)
        }
        const sources = new Map(anchored)
        for (const path of candidates) {
          const key = `head:${path}`
          sources.set(key, [...new Set([...(sources.get(key) ?? []), ...(related.paths.get(path) ?? [])])])
        }
        for (const [key, anchors] of [...sources].slice(0, CONTEXT_FILE_LIMIT)) {
          if (size >= CONTEXT_LIMIT) break
          const side = key.slice(0, 4), path = key.slice(5)
          const result = await git(['cat-file', 'blob', `${side === 'base' ? mergeBase : head}:${path}`], signal, 220_000)
          signal.throwIfAborted()
          if (result.stdoutTruncated) {
            const hunk = patch[side === 'base' ? 'base' : 'head'].get(path)
            if (!hunk) continue
            for (const anchor of [...new Set(anchors)]) {
              if (!hunk.has(anchor) || size >= CONTEXT_LIMIT) continue
              let start = anchor, end = anchor
              while (anchor - start < 12 && hunk.has(start - 1)) start--
              while (end - anchor < 12 && hunk.has(end + 1)) end++
              const lines = Array.from({ length: end - start + 1 }, (_, index) => hunk.get(index + start)!)
              const excerpt = anchoredExcerpt(lines, { start: 0, end: lines.length, anchors: [anchor - start], priority: 0 }, CONTEXT_LIMIT - size)
              if (!excerpt) continue
              const citation = `${key} (diff lines ${start + excerpt.start}–${start + excerpt.end - 1})`
              if (Object.hasOwn(context, citation)) continue
              context[citation] = excerpt.text
              size += excerpt.text.length
            }
            continue
          }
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
