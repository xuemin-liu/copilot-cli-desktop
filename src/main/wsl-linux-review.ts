import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { reviewTip } from './review-tip.js'
import { fullCommit, readReviewRepo } from './wsl-review-repo.js'
import type { CodePin } from './wsl-protocol.js'
import { repoConfigFiles } from './git-discovery.js'
import { folderChanges, type FolderChangesDeps } from './meeting-folder-changes.js'
import { localSnapshotId, type LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { MAX_LINUX_REVIEW_STEPS, linuxMeetingBudget, type LinuxReviewPin, type LinuxReviewTurn, type WslRequest } from './wsl-protocol.js'
import { linuxReviewCommand, runLinuxReview, type ReviewCommand } from './wsl-review-command.js'

async function directoryId(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('The Linux folder changed.')
  return [path, info.dev, info.ino].join(':')
}

export async function repositoryIdentity(root: string): Promise<string> {
  const paths = await repoConfigFiles(root)
  if (!paths) throw new Error('Open the Linux Git repository root or a linked worktree.')
  const ids = await Promise.all([root, dirname(paths.worktree), dirname(paths.local)].map(directoryId))
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex')
}

/** The same trusted capture as attachment, deliberately outside the meeting read cache. */
export async function linuxReviewPin(root: string, deps: FolderChangesDeps, local: LocalReview): Promise<LinuxReviewPin> {
  const identity = await repositoryIdentity(root)
  const patch = await folderChanges(root, { ...deps, exactRoot: true }, local)
  if (identity !== await repositoryIdentity(root)) throw new Error('The Linux repository changed. Start a new review.')
  const { head, index } = JSON.parse(patch.split('\n', 2)[1]!)
  return { identity, head, index }
}

export async function codePin(root: string, deps: FolderChangesDeps): Promise<CodePin> {
  const identity = await repositoryIdentity(root)
  const { revision } = await readReviewRepo(root, deps.runner, deps.trust, { code: true })
  if (identity !== await repositoryIdentity(root)) throw new Error('The Linux repository changed.')
  return { identity, head: revision.head }
}

type Open = Extract<WslRequest, { op: 'reviewer-open' }>
type Turn = Extract<WslRequest, { op: 'reviewer-turn' }>

/** A private repository with no remotes or alternates. Local snapshots only
 * expose one commit. Ordinary meetings and PRs also need its ancestry. */
export class LinuxReviewSeat {
  private readonly abort = new AbortController()
  private activeSignal = this.abort.signal
  private directory?: { path: string; id: string; git?: string; head?: string; baseline?: string }
  private code: CodePin | null | undefined
  /** The agent instruction files this folder has as in the PR's base. */
  private baseFiles: string[] = []
  private command?: ReviewCommand
  private pending: Promise<unknown> | undefined
  private closing?: Promise<void>

  constructor(private readonly root: string, private readonly deps: FolderChangesDeps,
    private readonly resolve = linuxReviewCommand) {}

  async request(request: Open | Turn, progress?: (step: number) => void) {
    if (this.closing || this.pending) throw new Error('This reviewer is busy or stopped.')
    this.pending = request.op === 'reviewer-open' ? this.open(request) : this.review(request, progress)
    try { return await this.pending } finally { this.pending = undefined }
  }

  private async review(request: Turn, progress?: (step: number) => void) {
    const budget = linuxMeetingBudget(request)
    if (!budget) return this.turn(request.turn, progress)
    // The seat runs one request at a time. Bound Git checks and every CLI
    // invocation together, without cancelling the seat's subsequent cleanup.
    const timeout = new AbortController()
    const deadline = performance.now() + budget.workerMs
    const timer = setTimeout(() => timeout.abort(), budget.workerMs)
    this.activeSignal = AbortSignal.any([this.abort.signal, timeout.signal])
    try {
      const result = await this.turn(request.turn, progress, deadline)
      this.activeSignal.throwIfAborted()
      return result
    } catch (error) {
      if (this.abort.signal.aborted) throw new Error('Linux reviewer stopped.')
      if (timeout.signal.aborted) throw new Error(`Linux reviewer timed out after ${budget.workerMs / 60_000} minutes. Retry the seat.`)
      throw error
    } finally {
      clearTimeout(timer)
      this.activeSignal = this.abort.signal
    }
  }

  private async git(cwd: string, args: readonly string[], stdin?: string, cleanup = false) {
    return (await this.gitBytes(cwd, args, stdin, cleanup)).toString('utf8')
  }

  private async gitBytes(cwd: string, args: readonly string[], stdin?: string | Buffer, cleanup = false, env: Record<string, string> = {}) {
    const result = await this.deps.runner.run({
      cwd, args, stdin, kind: 'read', disableHooks: true, timeoutMs: 120_000,
      maxStdoutBytes: 32 * 1024 * 1024, signal: cleanup ? undefined : this.activeSignal,
      environment: { extra: { GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
        ...(cwd === this.root ? {} : { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }), ...env } },
    })
    if (result.exitCode !== 0 || result.stdoutTruncated || result.cancelled || result.timedOut) {
      throw new Error('Linux Git could not complete ' + args[0] + '. Check local objects and free space in /tmp.')
    }
    return result.stdout
  }

  private async open(request: Open) {
    if (this.directory) throw new Error('Already started.')
    const signal = this.abort.signal
    const pin = 'code' in request ? request.code : request.pin
    const command = await this.resolve(request.reviewer, signal, pin === null)
    if ('local' in request) {
      const live = await linuxReviewPin(this.root, { ...this.deps, signal }, request.local)
      if (live.identity !== request.pin.identity || live.head !== request.pin.head || live.index !== request.pin.index) {
        throw new Error('The Linux checkout changed. Start again.')
      }
    } else {
      this.code = request.code
      if (request.code) {
        const { identity, head, base } = request.code
        const live = await codePin(this.root, this.deps)
        // Retry can reopen the original detached meeting commit after a host
        // commit. Check the observed live tip, but pack only the approved pin.
        if (live.identity !== identity || !fullCommit(head) || (base === undefined ? (request.hostHead ?? head) !== live.head : !fullCommit(base))) {
          throw new Error('The Linux checkout changed. Start again.')
        }
      }
    }
    signal.throwIfAborted()
    const path = await mkdtemp('/tmp/copilot-local-review-')
    this.directory = { path, id: await directoryId(path) }
    if (!pin) { this.command = command; return path }
    const git = join(path, '.git')
    await this.git(path, ['init', '--quiet', '--template=', '--object-format=' + (pin.head.length === 64 ? 'sha256' : 'sha1')])
    this.directory.git = await directoryId(git)
    const pack = join(git, 'objects/pack/pack')
    if ('local' in request) {
      const objects = await this.git(this.root, ['rev-list', '--objects', '--no-object-names', '--no-walk', pin.head, '--'])
      await this.git(this.root, ['pack-objects', '--quiet', pack], objects)
      await writeFile(join(git, 'shallow'), pin.head + '\n', { flag: 'wx' })
    } else {
      const tips = this.code?.base ? [pin.head, this.code.base] : [pin.head]
      // Pack files omit shallow boundaries. Preserve the available history without
      // following missing parents or reading a source-controlled path in .git.
      if ((await this.git(this.root, ['rev-parse', '--is-shallow-repository'])).trim() === 'true') {
        const roots = await this.git(this.root, ['rev-list', '--max-parents=0', ...tips, '--'])
        if (!roots.trim() || !roots.trim().split('\n').every(fullCommit)) throw new Error('Could not verify shallow Linux history.')
        await writeFile(join(git, 'shallow'), roots, { flag: 'wx' })
      }
      await this.git(this.root, ['pack-objects', '--quiet', '--revs', pack], tips.join('\n') + '\n')
      await this.git(path, ['rev-list', '--count', ...tips, '--'])
    }
    // Every CLI but Copilot reads the instruction files of this folder, and Copilot can open them.
    const tip = this.code?.base
      ? await reviewTip((args, options) => this.gitBytes(path, args, options?.stdin, false, options?.env), pin.head, this.code.base)
      : { commit: pin.head, files: [] }
    this.baseFiles = tip.files
    await this.git(path, ['-c', 'submodule.recurse=false', 'checkout', '--quiet', '--detach', tip.commit])
    this.directory.baseline = await this.checkoutState(path, false)
    this.directory.head = tip.commit
    await this.check()
    this.command = command
    return path
  }

  private async checkoutState(path: string, cleanup: boolean) {
    const read = (...args: string[]) => this.git(path, args, undefined, cleanup)
    const status = await read('status', '--porcelain', '--ignored', '--untracked-files=all', '-z')
    if (!status) return ''
    // A historical CRLF blob can appear modified immediately after checkout.
    // Only tolerate tracked unstaged differences and detect edits to those same files.
    if (status.split('\0').some(row => row && !row.startsWith(' M '))) throw new Error('The private Linux checkout was modified.')
    const diff = await read('diff', '--binary', '--no-ext-diff', '--no-textconv', '--')
    return createHash('sha256').update(status).update(diff).digest('hex')
  }

  private async check(cleanup = false) {
    const dir = this.directory!
    if (await directoryId(dir.path) !== dir.id || (dir.git && await directoryId(join(dir.path, '.git')) !== dir.git)) {
      throw new Error('The private Linux checkout was replaced.')
    }
    if (!dir.head) return // Interrupted setup, before this directory was given to a CLI.
    const read = (...args: string[]) => this.git(dir.path, args, undefined, cleanup).then(text => text.trim())
    if (await read('rev-parse', 'HEAD') !== dir.head || await read('rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD'
      || await this.checkoutState(dir.path, cleanup) !== dir.baseline) {
      throw new Error('The private Linux checkout was modified.')
    }
  }

  private async turn(turn: LinuxReviewTurn, progress?: (step: number) => void, deadline?: number) {
    if (!this.directory || !this.command || (this.code === undefined && localSnapshotId(turn.changes) !== turn.snapshot)) throw new Error('Invalid reviewer input.')
    await this.check()
    if (this.code === undefined) {
      if (turn.mode) throw new Error('Invalid local review mode.')
      const reply = await runLinuxReview(this.command, this.directory.path, turn, this.activeSignal, deadline)
      await this.check()
      return reply
    }
    const pin = this.code
    const read = (...args: string[]) => this.git(this.directory!.path, args)
    if (turn.mode === 'chat') {
      if (!pin || pin.base || turn.kind === 'vote' || turn.changes || turn.earlierPatches || turn.snapshot) {
        throw new Error('Incorrect Linux chat context.')
      }
    } else if (turn.mode !== (pin?.base ? 'pr' : 'meeting')) throw new Error('Incorrect Linux review mode.')
    const context: Record<string, string> = Object.create(null)
    if (pin) {
      context.head = pin.head
      context.history = await read('log', '-20', '--format=%H %s', pin.head, '--')
      if (pin.base) {
        context.base = pin.base
        if (this.baseFiles.length) {
          context.baseInstructionFiles = JSON.stringify(this.baseFiles.slice(0, 20)) + (this.baseFiles.length > 20 ? ` and ${this.baseFiles.length - 20} more` : '')
        }
        context.diff = await read('diff', '--no-ext-diff', '--no-textconv', pin.base + '...' + pin.head, '--')
        if (!context.diff) {
          throw new Error('Missing or unreadable PR diff. Inspect the revision before retrying.')
        }
        if (/^Binary files .* differ$/m.test(context.diff)) context.binary = 'Binary changes are listed only. Report this coverage limit.'
      }
    }
    for (let step = 0; step < MAX_LINUX_REVIEW_STEPS; step++) {
      if (step) progress?.(step)
      const input = { ...turn, context }
      if (Buffer.byteLength(JSON.stringify(input)) > 12 * 1024 * 1024) throw new Error('Review input exceeds the Linux reviewer limit.')
      const reply = await runLinuxReview(this.command, this.directory.path, input, this.activeSignal, deadline)
      await this.check()
      if (!reply.startsWith('READ ')) return reply
      let paths: unknown
      try { paths = JSON.parse(reply.slice(5)) } catch { paths = null }
      if (!pin || !Array.isArray(paths) || !paths.length || paths.length > 10
        || !paths.every(path => typeof path === 'string' && path.length <= 4096 && !/[\x00-\x1f]/.test(path))) {
        context.readError = pin ? 'Use READ with a JSON array of 1 to 10 paths and no trailing text.' : 'No source is available.'
        continue
      }
      delete context.readError
      for (const path of paths) {
        const key = 'file:' + path
        if (path === ':') context[key] = await read('ls-tree', '-r', '--name-only', pin.head)
        else if (path === ':log') context[key] = await read('log', '--format=%H %s', pin.head, '--')
        else if (path.startsWith('/') || path.split('/').includes('..')) context['unavailable:' + path] = 'Use a repository-relative path.'
        else {
          const spec = pin.head + ':' + path
          const info = await this.git(this.directory.path, ['cat-file', '--batch-check=%(objecttype) %(objectsize)'], spec + '\n')
          const blob = /^blob (\d+)\n$/.exec(info)
          if (!blob) context['unavailable:' + path] = 'Not a file at this commit.'
          else if (Number(blob[1]) > 4 * 1024 * 1024) context['unavailable:' + path] = 'File exceeds the source read limit.'
          else {
            const content = await read('cat-file', 'blob', spec)
            if (content.includes('\0')) context['unavailable:' + path] = 'Binary file.'
            else context[key] = content
          }
        }
      }
    }
    throw new Error('Incomplete Linux source inspection. Retry the reviewer.')
  }

  close(): Promise<void> {
    this.abort.abort()
    return this.closing ??= this.cleanup()
  }

  private async cleanup() {
    await this.pending?.catch(() => {})
    if (!this.directory) return
    const { path } = this.directory
    try {
      await this.check(true)
      await rm(path, { recursive: true })
    } catch {
      throw new Error('Could not safely remove the private Linux reviewer checkout. Inspect ' + path + '.')
    }
  }
}
