import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { repoConfigFiles } from './git-discovery.js'
import { folderChanges, type FolderChangesDeps } from './meeting-folder-changes.js'
import { localSnapshotId, type LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import type { LinuxReviewPin, LinuxReviewTurn, WslRequest } from './wsl-protocol.js'
import { linuxReviewCommand, runLinuxReview, type ReviewCommand } from './wsl-review-command.js'

async function directoryId(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('The Linux folder changed.')
  return [path, info.dev, info.ino].join(':')
}

async function repositoryIdentity(root: string): Promise<string> {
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

type Open = Extract<WslRequest, { op: 'reviewer-open' }>

/** A private shallow repository, never registered in the host's worktree list. Only the
 * pinned commit and its tree are packed. No clone, alternates, host config or remote. */
export class LinuxReviewSeat {
  private readonly abort = new AbortController()
  private directory?: { path: string; id: string; git?: string; head?: string }
  private command?: ReviewCommand
  private pending: Promise<unknown> | undefined
  private closing?: Promise<void>

  constructor(private readonly root: string, private readonly deps: FolderChangesDeps,
    private readonly resolve = linuxReviewCommand) {}

  async request(request: Open | Extract<WslRequest, { op: 'reviewer-turn' }>) {
    if (this.closing || this.pending) throw new Error('This reviewer is busy or stopped.')
    this.pending = request.op === 'reviewer-open' ? this.open(request) : this.turn(request.turn)
    try { return await this.pending } finally { this.pending = undefined }
  }

  private async git(cwd: string, args: string[], stdin?: string, cleanup = false) {
    const result = await this.deps.runner.run({
      cwd, args, stdin, kind: 'read', disableHooks: true, timeoutMs: 120_000,
      maxStdoutBytes: 32 * 1024 * 1024, signal: cleanup ? undefined : this.abort.signal,
      environment: { extra: { GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
        ...(cwd === this.root ? {} : { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }) } },
    })
    if (result.exitCode !== 0 || result.stdoutTruncated || result.cancelled || result.timedOut) {
      throw new Error('Linux Git could not complete ' + args[0] + '. Check local objects and free space in /tmp.')
    }
    return result.stdout.toString('utf8').trim()
  }

  private async open({ pin, local, reviewer }: Open) {
    if (this.directory) throw new Error('Already started.')
    const signal = this.abort.signal
    const command = await this.resolve(reviewer, signal)
    const live = await linuxReviewPin(this.root, { ...this.deps, signal }, local)
    if (live.identity !== pin.identity || live.head !== pin.head || live.index !== pin.index) throw new Error('The Linux checkout changed. Start again.')
    signal.throwIfAborted()
    const path = await mkdtemp('/tmp/copilot-local-review-')
    this.directory = { path, id: await directoryId(path) }
    const git = join(path, '.git')
    await this.git(path, ['init', '--quiet', '--template=', '--object-format=' + (pin.head.length === 64 ? 'sha256' : 'sha1')])
    this.directory.git = await directoryId(git)
    const objects = await this.git(this.root, ['rev-list', '--objects', '--no-object-names', '--no-walk', pin.head, '--'])
    await this.git(this.root, ['pack-objects', '--quiet', join(git, 'objects/pack/pack')], objects + '\n')
    await writeFile(join(git, 'shallow'), pin.head + '\n', { flag: 'wx' })
    await this.git(path, ['checkout', '--quiet', '--detach', pin.head])
    this.directory.head = pin.head
    await this.check()
    this.command = command
    return path
  }

  private async check(cleanup = false) {
    const dir = this.directory!
    if (await directoryId(dir.path) !== dir.id || (dir.git && await directoryId(join(dir.path, '.git')) !== dir.git)) {
      throw new Error('The private Linux checkout was replaced.')
    }
    if (!dir.head) return // Interrupted setup, before this directory was given to a CLI.
    const read = (...args: string[]) => this.git(dir.path, args, undefined, cleanup)
    if (await read('rev-parse', 'HEAD') !== dir.head || await read('rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD'
      || await read('status', '--porcelain', '--ignored', '--untracked-files=all')) {
      throw new Error('The private Linux checkout was modified.')
    }
  }

  private async turn(turn: LinuxReviewTurn) {
    if (!this.directory || !this.command || localSnapshotId(turn.changes) !== turn.snapshot) throw new Error('Invalid reviewer input.')
    await this.check()
    const reply = await runLinuxReview(this.command, this.directory.path, turn, this.abort.signal)
    await this.check()
    return reply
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
