import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { hostPath } from './host-path.js'
import { tmpdir } from 'node:os'
import { GitRunner, gitSucceeded, resolveGitExecutable } from './git-runner.js'
import type { GitRunOptions, GitRunResult } from './git-runner.js'
import type { SpawnOptions } from './pty-backend.js'
import { normalizeWorktreeTimeoutMinutes } from './worktree-timeout.js'
import { DESKTOP_WORKTREE_NAME } from './session-worktree-cleanup.js'

type RunGit = (options: GitRunOptions) => Promise<GitRunResult>

/** Avoid Copilot's short git-write timeout when checking out a large repository. */
export async function prepareSessionWorktree(
  args: string[], options: SpawnOptions, runGit?: RunGit,
): Promise<{ args: string[]; options: SpawnOptions }> {
  const flag = args.find(argument => argument.startsWith('--worktree='))
  if (!flag) return { args, options }
  const name = flag.slice('--worktree='.length)
  // Only intercept worktrees named by the desktop, never arbitrary paths or CLI options.
  if (!DESKTOP_WORKTREE_NAME.test(name)) throw new Error('Invalid session worktree name')
  if (runGit) return createSessionWorktree(args, options, flag, name, runGit)
  const executable = await resolveGitExecutable({ env: options.env })
  if (!executable) throw new Error('Git is required to create a session worktree')
  // A folder of our own for this call: a fixed name in a shared temp folder could already exist, made by someone else
  // with hooks in it, and `core.hooksPath` would run them. mkdtemp makes it new and readable only by this user.
  const hooksDirectory = await mkdtemp(join(tmpdir(), 'copilot-desktop-no-hooks-'))
  try {
    const runner = new GitRunner({ gitPath: executable.path, baseEnvironment: options.env, hooksDirectory })
    return await createSessionWorktree(args, options, flag, name, request => runner.run(request))
  } finally {
    await rm(hooksDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

/** Git for a session worktree: a command that fails, times out or is cancelled throws with its reason. */
export function sessionWorktreeGit(execute: RunGit, signal?: AbortSignal): RunGit {
  return async (request) => {
    const result = await execute({ ...request, signal })
    if (!gitSucceeded(result)) {
      const reason = result.cancelled ? 'cancelled' : result.timedOut ? 'timed out' : result.stderr.trim().slice(-2000) || 'Git failed'
      throw new Error(`Could not create session worktree: ${reason}`)
    }
    return result
  }
}

/**
 * Checks `HEAD` out into `target` on a new branch called `name`, with no repository hook. Shared by the host launch and
 * the Linux workspace worker, so both make the same worktree.
 */
export async function addSessionWorktree(run: RunGit, cwd: string, name: string, target: string, timeoutMinutes?: number): Promise<void> {
  await run({ cwd, kind: 'write', disableHooks: true,
    // The checkout has no reason to enter submodules, whose own settings are not part of the repository config a person reviews.
    args: ['-c', 'submodule.recurse=false', 'worktree', 'add', '-b', name, target, 'HEAD'],
    timeoutMs: normalizeWorktreeTimeoutMinutes(timeoutMinutes) * 60_000 })
}

async function createSessionWorktree(
  args: string[], options: SpawnOptions, flag: string, name: string, execute: RunGit,
): Promise<{ args: string[]; options: SpawnOptions }> {
  const run = sessionWorktreeGit(execute, options.signal)
  // The first entry is the main checkout, even when launched from a linked worktree or subfolder.
  const listed = await run({ cwd: options.cwd, args: ['worktree', 'list', '--porcelain', '-z'] })
  const first = listed.stdout.toString('utf8').split('\0')[0]
  if (!first?.startsWith('worktree ')) throw new Error('Could not locate the main Git checkout')
  const target = hostPath.join(`${first.slice('worktree '.length)}.worktrees`, name)
  await addSessionWorktree(run, options.cwd, name, target, options.worktreeTimeoutMinutes)
  return { args: args.filter(argument => argument !== flag), options: { ...options, cwd: target } }
}
