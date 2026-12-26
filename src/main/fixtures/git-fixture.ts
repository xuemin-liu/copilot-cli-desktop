import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitRunner, resolveGitExecutable } from '../git-runner.js'
import type { GitExecutable } from '../git-runner.js'
import { windowsSystemExecutable } from '../resolve-copilot.js'

/** Isolated git environment and throwaway repositories for tests. Never reads the developer's own git config. */
export interface GitFixture {
  git: GitExecutable
  root: string
  /** Base environment for a `GitRunner`; points git at a private global config. */
  env: NodeJS.ProcessEnv
  runner: GitRunner
  /** Run git directly, unhardened, to build fixtures. Returns stdout. */
  plain(cwd: string, ...args: string[]): string
  /** Create a repository with one committed `a.txt`. */
  repo(name: string, configure?: (directory: string) => void): string
  cleanup(): void
}

let cachedGit: Promise<GitExecutable | null> | undefined

export function findGitForTests(): Promise<GitExecutable | null> {
  cachedGit ??= resolveGitExecutable()
  return cachedGit
}

/** Older Git installations reject -z for worktree list. Do not hide other fixture failures. */
export function supportsNulWorktreeList(plain: GitFixture['plain'], cwd: string): boolean {
  try {
    plain(cwd, 'worktree', 'list', '--porcelain', '-z')
    return true
  } catch (error) {
    if ((error as { status?: number }).status === 129) return false
    throw error
  }
}

export async function createGitFixture(): Promise<GitFixture | null> {
  const git = await findGitForTests()
  if (!git) return null
  const root = mkdtempSync(join(tmpdir(), 'git-fixture-'))
  const globalConfig = join(root, 'gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol "file"]\n\tallow = always\n')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
  const plain = (cwd: string, ...args: string[]): string =>
    execFileSync(git.path, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  const runner = new GitRunner({ gitPath: git.path, gitVersion: git.version, hooksDirectory: join(root, 'no-hooks'), baseEnvironment: env, trackProcess: null })
  return {
    git, root, env, runner, plain,
    repo(name, configure) {
      const directory = join(root, name)
      mkdirSync(directory, { recursive: true })
      plain(directory, 'init', '-q')
      writeFileSync(join(directory, 'a.txt'), 'one\n')
      plain(directory, 'add', '.')
      plain(directory, 'commit', '-q', '-m', 'init')
      configure?.(directory)
      return directory
    },
    // Windows keeps a folder busy for a moment after its last process dies.
    cleanup() { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) },
  }
}

/** Elevated Windows test runners can default to a group owner. Only call on a freshly built,
 * disposable cache fixture, before adding any links to other directories. */
export function ownCacheFixture(path: string): void {
  if (process.platform !== 'win32') return
  const options = { encoding: 'utf8', windowsHide: true } as const
  const user = execFileSync(windowsSystemExecutable('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
  const sid = user.match(/\bS-1-(?:\d+-)+\d+\b/)?.[0]
  if (!sid) throw new Error('Cannot identify the Windows cache fixture owner')
  execFileSync(windowsSystemExecutable('icacls.exe'), [path, '/setowner', '*' + sid, '/T', '/L', '/Q'], options)
}

/** Another name for a folder: a junction on Windows, a symbolic link elsewhere. Both are links the code must not follow. */
export function folderLink(link: string, target: string): void {
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' })
  else symlinkSync(target, link, 'dir')
}

/** Forward slashes, for embedding a path in a shell command that git runs through sh. */
export function shellPath(path: string): string {
  return path.replace(/\\/g, '/')
}
