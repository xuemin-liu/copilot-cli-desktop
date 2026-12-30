import { execFileSync } from 'node:child_process'
import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs'

const lineLimit = 1500
const byteLimit = 1024 * 1024
const batchLimit = 16 * byteLimit

function git(args, input) {
  return execFileSync('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false',
    '-c', 'diff.autoRefreshIndex=false', '-c', `core.bigFileThreshold=${byteLimit}`, ...args,
  ], {
    // Deny transports even on Git versions that ignore GIT_NO_LAZY_FETCH.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    stdio: 'pipe', input, maxBuffer: batchLimit, timeout: 15_000,
  })
}

// Check ancestors too. A directory in the old tree might now be a symlink.
export function regularFile(path) {
  let current = ''
  for (const part of path.split('/')) {
    current = current ? current + '/' + part : part
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (current === path) return stat?.isFile() ? stat : undefined
    if (!stat?.isDirectory()) return
  }
}

function lines(data) {
  if (data.includes(0)) return
  let count = data.length > 0 && data.at(-1) !== 10 ? 1 : 0
  for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, i + 1)) count++
  return count
}

function currentLines(path, size) {
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const data = Buffer.alloc(size + 1)
    const read = readSync(file, data)
    if (read !== size) throw new Error(`File changed while reading ${JSON.stringify(path)}`)
    return lines(data.subarray(0, read))
  } finally {
    closeSync(file)
  }
}

function category(path) {
  if (!/^(?:src|scripts|resources\/pr-workflows)\//.test(path)
      || !/\.(?:[cm]?[jt]sx?|css|py|html)$/.test(path)
      || /\/(?:dist|vendor|generated|release|coverage|node_modules|cli-icons)\/|\.d\.[cm]?ts$|\.(?:generated|min)\./.test(path)) return
  return /\.(?:test|suite|spec)\.|\/(?:tests?|fixtures?|__tests__)\//.test(path)
    || /^scripts\/(?:.*[-/])?(?:smoke|check|fixture)(?:[.-])/.test(path) ? 'Tests' : 'Production'
}

function changes(base) {
  // --raw alone also includes files whose timestamp changed but bytes did not.
  const records = git(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
    '-M', '--numstat', '-z', base, '--']).toString().split('\0')
  const paths = new Map()
  let binary = 0
  for (let i = 0; i < records.length - 1; i++) {
    const row = records[i]
    const path = row.slice(row.indexOf('\t', row.indexOf('\t') + 1) + 1)
    // With -z a rename has an empty path followed by two NUL-separated paths.
    const before = path || records[++i]
    const after = path || records[++i]
    // With index refresh disabled Git reports even a touched, unchanged PNG as -/-.
    if (row.startsWith('-\t-\t')) binary++
    else paths.set(after, before)
  }
  const others = git(['ls-files', '--others', '--exclude-standard', '-z']).toString().split('\0')
  // An untracked file can reuse a path that was removed or renamed away.
  for (const path of others) if (path) paths.set(path, null)
  return { paths, binary }
}

// Read the old versions of only the oversized candidates, without a process per file.
function previousLines(base, candidates) {
  const result = new Map()
  if (!candidates.some(file => file.before !== null)) return result
  const tree = new Map()
  for (const row of git(['ls-tree', '-rlz', base]).toString().split('\0')) {
    const match = /^100\d+ blob ([\da-f]+) +(\d+)\t/.exec(row)
    if (match) tree.set(row.slice(match[0].length), { id: match[1], size: Number(match[2]) })
  }
  const selected = []
  let total = 0
  for (const { before } of candidates) {
    if (before === null) continue
    const blob = tree.get(before)
    if (!blob) result.set(before, null)
    else if (blob.size <= byteLimit) {
      total += blob.size + 96
      if (total > batchLimit) throw new Error('Too many large base files to compare in one report')
      selected.push({ ...blob, before })
    }
  }
  if (selected.length) {
    const data = git(['cat-file', '--batch'], selected.map(file => file.id + '\n').join(''))
    let offset = 0
    for (const { id, before, size } of selected) {
      const end = data.indexOf(10, offset)
      if (end < 0 || data.toString('ascii', offset, end) !== `${id} blob ${size}` || data[end + size + 1] !== 10) {
        throw new Error('Incomplete Git blob comparison')
      }
      result.set(before, lines(data.subarray(end + 1, end + size + 1)))
      offset = end + size + 2
    }
  }
  return result
}

export function reportGrowth(explicit) {
  let base
  try {
    if (git(['rev-parse', '--show-prefix']).toString().trim()) throw new Error('Expected the repository root')
    base = git(explicit ? ['rev-parse', '--verify', '--end-of-options', explicit + '^{commit}']
      : ['merge-base', 'HEAD', 'refs/remotes/origin/main']).toString().trim()
    if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(base)) throw new Error('Invalid Git revision')
  } catch (error) {
    if (explicit) throw new Error(`Cannot compare explicit base ${JSON.stringify(explicit)} — ${error.message}`)
    console.log('Comparison unavailable — check Git and local origin/main. Use --base HEAD for working changes.')
    return
  }
  const { paths, binary } = changes(base)
  const candidates = []
  let skipped = 0
  for (const [path, before] of paths) {
    if (path.endsWith('/')) { skipped++; continue }
    const kind = category(path)
    if (!kind) continue
    const stat = regularFile(path)
    if (!stat || stat.size > byteLimit) { skipped++; continue }
    const current = currentLines(path, stat.size)
    if (current === undefined) skipped++
    else if (current > lineLimit) candidates.push({ kind, path, before, current })
  }
  const prior = previousLines(base, candidates)
  const notes = { Production: [], Tests: [] }
  for (const { kind, path, before, current } of candidates) {
    const old = before === null ? null : prior.get(before)
    if (old === undefined) { skipped++; continue }
    if (old > lineLimit && current - old <= 50) continue
    const label = old === null ? `${current} lines, new path or unstaged move` : `${old} → ${current} (+${current - old})`
    notes[kind].push(`${JSON.stringify(path)}  ${label}`)
  }
  console.log(`Compared with ${base.slice(0, 12)} — ${paths.size} changed paths (tracked text and untracked files)`)
  if (binary) console.log(`Unverified — ${binary} tracked binary or large entries excluded from the count`)
  for (const [kind, list] of Object.entries(notes)) {
    console.log(`${kind} — ${list.length} size notices`)
    for (const line of list.slice(0, 10)) console.log('  ' + line)
    if (list.length > 10) console.log(`  … and ${list.length - 10} more`)
  }
  if (skipped) console.log(`Not measured — ${skipped} removed, nested, non-regular, binary or oversized entries`)
}
