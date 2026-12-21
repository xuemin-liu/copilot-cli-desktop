import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { renameFileWithRetry } from './atomic-file.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { commitArgs, headRefArgs, verifyRefArgs } from './git-commands.js'
import type { GitStatusEntry } from './git-parse.js'
import { gitSucceeded } from './git-runner.js'
import type { GitRunOptions, GitRunResult, GitRunner } from './git-runner.js'
import type { GitCommitHead, GitOperationResult } from './git-types.js'

type Run = (args: string[], options?: Partial<GitRunOptions>) => Promise<GitRunResult>
type Stage = { mode: string; oid: string; flag: string }
type Index = Map<string, Stage>
type Commit = NonNullable<GitOperationResult['commit']>
const oidPattern = '[0-9a-f]{40}(?:[0-9a-f]{24})?'
const stageRecord = new RegExp('^([a-zA-Z?]) (\\d{6}) (' + oidPattern + ') 0\\t([\\s\\S]+)$')
const scratchConfig = ['-c', 'core.splitIndex=false', '-c', 'splitIndex.sharedIndexExpire=never']
const operationMarkers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']

function gitText(result: GitRunResult): string {
  if (!gitSucceeded(result)) throw new Error('Git could not read the index or repository.')
  const text = result.stdout.toString('utf8')
  if (!Buffer.from(text).equals(result.stdout)) throw new Error('The repository has file names this panel cannot decode.')
  return text
}

function stageMatches(one?: Stage, two?: Stage): boolean {
  return one?.mode === two?.mode && one?.oid === two?.oid
}

async function readIndex(run: Run): Promise<Index> {
  const result: Index = new Map()
  const records = gitText(await run(['ls-files', '-v', '--stage', '-z'])).split('\0')
  for (const record of records.slice(0, -1)) {
    const match = stageRecord.exec(record)
    if (!match) throw new Error('The index has unresolved or unreadable entries. Check its status before committing.')
    result.set(match[4]!, { flag: match[1]!, mode: match[2]!, oid: match[3]! })
  }
  return result
}

async function stagedPaths(run: Run, head?: string): Promise<string[]> {
  const args = ['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ita-visible-in-index']
  return gitText(await run(head ? [...args, head, '--'] : args)).split('\0').slice(0, -1)
}

async function updateIndex(run: Run, changes: ReadonlyMap<string, Stage | undefined>, oidLength: number): Promise<void> {
  const removals: string[] = [], additions: string[] = []
  for (const [path, entry] of changes) {
    if (entry) additions.push(entry.mode + ' ' + entry.oid + '\t' + path + '\0')
    else removals.push('0 ' + '0'.repeat(oidLength) + '\t' + path + '\0')
  }
  const result = await run(['update-index', '-z', '--index-info'], { kind: 'write', disableHooks: true, stdin: [...removals, ...additions].join('') })
  if (!gitSucceeded(result)) throw new Error('Git could not prepare the selected index entries.')
}

function withIndex(run: Run, path: string): Run {
  return (args, options) => run([...scratchConfig, ...args], {
    ...options, environment: { extra: { GIT_INDEX_FILE: path, ...options?.environment?.extra } },
  })
}

async function gitPath(run: Run, root: string, name: string): Promise<string> {
  const answer = gitText(await run(['rev-parse', '--git-path', name])).replace(/\r?\n$/, '')
  if (answer === '' || answer.includes('\0')) throw new Error('Git could not resolve the worktree index.')
  const path = resolve(root, answer)
  if (!isLocalFilesystemPath(path)) throw new Error('The worktree index is not on a local filesystem.')
  return path
}

async function existing(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

async function ensureOrdinaryCommit(markerPaths: readonly string[], indexPath: string): Promise<void> {
  const markers = await Promise.all(markerPaths.map(existing))
  if (markers.some(Boolean)) throw new Error('Finish the Git operation in progress before committing selected files.')
  if (await existing(indexPath + '.lock')) throw new Error('Another Git process has locked the index. Wait for it to finish and try again.')
}

async function headMatches(run: Run, expected: GitCommitHead): Promise<boolean> {
  const [ref, head] = await Promise.all([run(headRefArgs()), run(verifyRefArgs('HEAD'))])
  const missing = (result: GitRunResult): boolean => result.exitCode === 1 && !result.cancelled && !result.timedOut && !result.stdoutTruncated
  return (expected.branch === null ? missing(ref) : gitSucceeded(ref) && ref.stdout.toString().trim() === 'refs/heads/' + expected.branch)
    && (expected.headOid === null ? missing(head) : gitSucceeded(head) && head.stdout.toString().trim() === expected.headOid)
}

function selectedPaths(entries: readonly GitStatusEntry[], original: Index): Set<string> {
  const selected = new Set<string>()
  for (const entry of entries) {
    const staged = original.get(entry.path)
    if (entry.submodule || entry.indexMode === '160000') throw new Error('Commit staged submodule changes from a terminal.')
    const matches = entry.index === 'D' ? staged === undefined : staged?.oid === entry.indexOid && staged.mode === entry.indexMode
    if (!matches) throw new Error('The selected staged versions changed. Review the files and try again.')
    selected.add(entry.path)
    if (entry.index === 'R' && entry.originalPath) {
      if (original.has(entry.originalPath)) throw new Error('The staged rename changed. Review the files and try again.')
      selected.add(entry.originalPath)
    }
  }
  return selected
}

async function identifyCommit(run: Run, result: GitRunResult, action: string, expected: GitCommitHead): Promise<Commit | null> {
  const branch = expected.branch ?? 'detached HEAD'
  const prefix = '[' + branch + (expected.headOid === null ? ' (root-commit) ' : ' ')
  const summary = result.stdout.toString('utf8').split(/\r?\n/).findLast(line => line.startsWith(prefix))
  const printed = summary?.slice(prefix.length).split(']', 1)[0]
  const fullOid = new RegExp('^' + oidPattern + '$')
  const refs = expected.branch === null ? ['HEAD'] : ['refs/heads/' + expected.branch, 'HEAD']
  const matches: string[] = []
  for (const ref of refs) {
    const reflog = await run(['reflog', 'show', '-n', '100', '--format=%H%x09%gs', ref])
    if (!gitSucceeded(reflog)) continue
    for (const line of reflog.stdout.toString('utf8').split(/\r?\n/).reverse()) {
      const [oid, subject] = line.split('\t')
      if (oid && subject?.startsWith(action + ':')) matches.push(oid)
    }
  }
  const possible = new Set([...(result.exitCode === 0 && printed ? [printed] : []), ...matches])
  for (const oid of possible) {
    if (!fullOid.test(oid)) continue
    const details = await run(['show', '-s', '--format=%H%x00%P%x00%s', oid, '--'])
    if (!gitSucceeded(details)) continue
    const [hash, parents, subject] = details.stdout.toString('utf8').trimEnd().split('\0')
    if (hash === oid && parents === (expected.headOid ?? '')) return { hash, subject: subject ?? '' }
  }
  return null
}

/** Git's private index records hook edits, including when a hook unstages a selected path. */
async function reconcileIndex(run: Run, alternate: Run, indexPath: string, expected: GitCommitHead, original: Index,
  selected: ReadonlySet<string>, excluded: ReadonlySet<string>, commit: Commit): Promise<string | undefined> {
  const head = { ...expected, headOid: commit.hash }
  if (!await headMatches(run, head)) return 'HEAD moved after the commit. Check the current branch and staged files.'
  const committed = gitText(await run(['diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '-z', '--no-renames', commit.hash]))
  const afterHook = await readIndex(alternate)
  const candidates = new Set([...selected, ...committed.split('\0').slice(0, -1), ...await stagedPaths(alternate, commit.hash)])
  const changes = new Map([...candidates].filter(path => !stageMatches(original.get(path), afterHook.get(path))).map(path => [path, afterHook.get(path)]))
  if (changes.size === 0) return

  const lockPath = indexPath + '.lock'
  const lock = await open(lockPath, 'wx')
  const ownership = await lock.stat()
  const ownLock = async (): Promise<boolean> => {
    const stat = await existing(lockPath)
    return stat !== null && stat.dev === ownership.dev && stat.ino === ownership.ino
  }
  let scratch: string | undefined, installed = false
  try {
    const indexInfo = await existing(indexPath)
    if (!indexInfo?.isFile()) throw new Error('The Git index is no longer a regular file.')
    const currentBytes = await readFile(indexPath)
    scratch = await mkdtemp(join(dirname(indexPath), 'desktop-selected-'))
    const scratchPath = join(scratch, 'staged')
    await writeFile(scratchPath, currentBytes)
    const scratchRun = withIndex(run, scratchPath)
    const current = await readIndex(scratchRun)
    let kept = 0
    for (const [path, next] of changes) {
      const now = current.get(path), old = original.get(path)
      if (stageMatches(now, next)) changes.delete(path)
      else if ((!selected.has(path) && excluded.has(path)) || !stageMatches(now, old) || now?.flag !== old?.flag || (now && now.flag !== 'H')) {
        changes.delete(path); kept++
      }
    }
    // A hook can introduce a file/directory collision with an excluded or newly staged path.
    const retained = [...current.keys()].filter(path => changes.get(path) !== undefined || !changes.has(path))
    const retainedPaths = new Set(retained)
    const directories = new Set(retained.flatMap(parentsOf))
    for (const [path, entry] of changes) {
      if (entry && (directories.has(path) || parentsOf(path).some(parent => retainedPaths.has(parent)))) {
        changes.delete(path); kept++
      }
    }
    if (changes.size > 0) {
      await updateIndex(scratchRun, changes, commit.hash.length)
      const updated = await readIndex(scratchRun)
      const allPaths = new Set([...current.keys(), ...changes.keys(), ...updated.keys()])
      for (const path of allPaths) {
        const before = current.get(path), after = updated.get(path)
        if (!stageMatches(after, changes.has(path) ? changes.get(path) : before) || (!changes.has(path) && before?.flag !== after?.flag)) {
          throw new Error('Git could not preserve the other index entries.')
        }
      }
      await lock.writeFile(await readFile(scratchPath))
      await lock.sync()
      await lock.close()
      if (!await headMatches(run, head) || !(await readFile(indexPath)).equals(currentBytes) || !await ownLock()) {
        throw new Error('The branch or index changed during synchronization.')
      }
      await renameFileWithRetry(lockPath, indexPath)
      installed = true
    }
    if (kept > 0) return 'Existing staged changes overlap edits made by a hook. Those staged versions were kept. Review the staged files before your next commit.'
  } finally {
    await lock.close().catch(() => undefined)
    if (!installed && await ownLock().catch(() => false)) await rm(lockPath, { force: true }).catch(() => undefined)
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

function parentsOf(path: string): string[] {
  const segments = path.split('/')
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join('/'))
}

export async function commitSelectedIndex(options: {
  runner: GitRunner; root: string; expected: GitCommitHead; entries: readonly GitStatusEntry[]; message: string
  signal: AbortSignal; onOutput: GitRunOptions['onOutput']
  validate(): Promise<void>; validateRepository(signal: AbortSignal): Promise<void>
  /** Runs after every other check, immediately before Git is started to make the commit. Throws to stop it. */
  beforeCommit?(): Promise<void>
}): Promise<{ result: GitRunResult; commit: Commit | null; warning: string | undefined }> {
  const { runner, root, expected, entries, message, signal, onOutput } = options
  const run: Run = (args, extra) => runner.run({ cwd: root, args, signal, ...extra })
  const [indexPath, ...markerPaths] = await Promise.all(['index', ...operationMarkers].map(name => gitPath(run, root, name)))
  if (!indexPath) throw new Error('Git could not locate the staged index.')
  await ensureOrdinaryCommit(markerPaths, indexPath)
  if (!(await existing(indexPath))?.isFile()) throw new Error('Git could not open the staged index.')
  const folder = await mkdtemp(join(tmpdir(), 'desktop-selected-'))
  try {
    const path = join(folder, 'staged')
    const alternate = withIndex(run, path)
    await copyFile(indexPath, path)
    const original = await readIndex(alternate)
    const selected = selectedPaths(entries, original)
    const oidLength = expected.headOid?.length ?? original.values().next().value?.oid.length
    if (!oidLength) throw new Error('Git could not read the object format of the selected index.')
    const excluded = new Set((await stagedPaths(alternate, expected.headOid ?? undefined)).filter(path => !selected.has(path)))
    if (excluded.size > 0) {
      if (expected.headOid !== null) {
        const reset = await alternate(['reset', '-q', expected.headOid, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          kind: 'write', disableHooks: true, stdin: [...excluded].join('\0') + '\0',
        })
        if (!gitSucceeded(reset)) throw new Error('Git could not isolate the selected paths in the index.')
      } else {
        await updateIndex(alternate, new Map([...excluded].map(path => [path, undefined])), oidLength)
      }
    }
    const staged = await stagedPaths(alternate, expected.headOid ?? undefined)
    const prepared = await readIndex(alternate)
    if (staged.length !== selected.size || staged.some(path => !selected.has(path) || !stageMatches(original.get(path), prepared.get(path)))) {
      throw new Error('Git could not isolate the selected staged versions. Review the selected paths and try again.')
    }
    await options.validate()
    if (indexPath !== await gitPath(run, root, 'index')) throw new Error('The Git index location changed. Review the staged files and try again.')
    await ensureOrdinaryCommit(markerPaths, indexPath)
    const action = 'desktop-selected-' + randomUUID()
    await options.beforeCommit?.()
    const result = await alternate(['-c', 'core.abbrev=' + oidLength, ...commitArgs()], {
      kind: 'write', stdin: message, timeoutMs: 600_000, onOutput, environment: { extra: { GIT_REFLOG_ACTION: action } },
    })
    // Cancellation can stop a post-commit hook after Git has updated the ref. Use a new signal to inspect the receipt.
    const recoverySignal = new AbortController().signal
    const recover: Run = (args, extra) => run(args, { ...extra, signal: recoverySignal })
    let commit: Commit | null = null
    try {
      await options.validateRepository(recoverySignal)
      commit = await identifyCommit(recover, result, action, expected)
      if (commit && indexPath === await gitPath(recover, root, 'index')) {
        const warning = await reconcileIndex(recover, withIndex(recover, path), indexPath, expected, original, selected, excluded, commit)
        return { result, commit, warning }
      }
    } catch (error) {
      if (commit && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { result, commit, warning: 'Another Git process locked the index after the commit. Review the staged files before your next commit.' }
      }
    }
    return {
      result, commit,
      warning: commit || result.exitCode === 0
        ? 'Git could not verify or synchronize the index after the commit. Review the staged files before your next commit.'
        : undefined,
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }
}
