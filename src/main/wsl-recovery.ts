import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { isSameOrInside } from './host-path.js'
import { validLinuxRoot, WSL_RECOVERY } from './wsl-location.js'

const notListed = 'No session runs in this worktree any more. Nothing was moved.'
const differentDevice = 'Untracked items must be on the same filesystem as the Linux recovery folder. They cannot be moved across filesystems.'

/** Linux only. No recursive creation through unverified ancestors, no pruning or delete fallback. */
export class WslRecovery {
  readonly directory: string

  /**
   * `sessionWorktree` says whether a repository outside the workspace is one of the worktrees its sessions run in, as
   * the host listed them. Nothing else outside the workspace is ever discarded from.
   */
  constructor(private readonly workspace: string, private readonly home = homedir(),
    private readonly sessionWorktree: (repo: string) => boolean = () => false) {
    this.directory = join(home, WSL_RECOVERY)
  }

  private async verify(path: string) {
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & (path === this.home ? 0o022 : 0o077))
      || await realpath(path) !== path || (await statfs(path)).type === 0x01021997) {
      throw new Error('Discard requires a private Linux recovery folder with no links.')
    }
    return info
  }

  async prepare(repo: string, sources: string[]): Promise<void> {
    // A session worktree lies beside the workspace, so the recovery folder is kept apart from it the same way.
    const outside = !isSameOrInside(repo, this.workspace)
    if (!validLinuxRoot(this.home) || /^\/mnt\/[a-z](\/|$)/i.test(this.home)
      || await realpath(this.workspace) !== this.workspace || await realpath(repo) !== repo
      || (outside && (!this.sessionWorktree(repo) || isSameOrInside(this.directory, repo) || isSameOrInside(repo, this.directory)))
      || isSameOrInside(this.directory, this.workspace) || isSameOrInside(this.workspace, this.directory)) {
      throw new Error('Discard requires a Linux recovery folder outside the workspace. Open the project folder directly.')
    }
    await this.verify(this.home)
    await mkdir(this.directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const recovery = await this.verify(this.directory)
    await access(this.directory, constants.W_OK | constants.X_OK)
    for (const source of sources) {
      if (source === repo || !isSameOrInside(source, repo) || await realpath(source) !== source) throw new Error('Unsafe untracked path.')
      if ((await lstat(source)).dev !== recovery.dev) throw new Error(differentDevice)
    }
  }

  async verifyStorage(path: string): Promise<void> {
    await this.verify(this.directory)
    if (path !== this.directory) await this.verify(path)
  }

  /**
   * Moves one untracked item into a recovery folder of its own. Making that folder takes several steps, and the last
   * session of a worktree can close during them. So after them, and before the item is renamed, `stillOwned` is asked
   * if given, and then cancellation and the list of session worktrees are read once more with nothing awaited between
   * them and the rename. An item that stays where it is leaves no recovery folder behind.
   */
  async move(repo: string, source: string, signal: AbortSignal, stillOwned?: () => Promise<void>): Promise<void> {
    signal.throwIfAborted()
    await this.prepare(repo, [source])
    const item = await mkdtemp(join(this.directory, 'untracked-'))
    await this.verify(item)
    await writeFile(join(item, 'manifest.json'), JSON.stringify({ repository: repo, path: relative(repo, source) }), { flag: 'wx', mode: 0o600 })
    const files = join(item, 'files')
    await mkdir(files, { mode: 0o700 })
    await this.verify(files)
    try {
      await stillOwned?.()
      // Nothing is awaited from here to the rename: a cancel or a closed tab that arrived during any step above stops it.
      signal.throwIfAborted()
      if (!isSameOrInside(repo, this.workspace) && !this.sessionWorktree(repo)) throw new Error(notListed)
    } catch (error) {
      await rm(item, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    try {
      await rename(source, join(files, basename(source)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') throw new Error(differentDevice)
      throw error
    }
  }
}
