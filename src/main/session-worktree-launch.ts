import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { hostPath } from './host-path.js'
import { tmpdir } from 'node:os'
import { checkoutFailure, CheckoutFailure } from './checkout-failure.js'
import { checkoutRunner, resolveCheckoutGit } from './checkout-git.js'
import { projectRepository } from './git-discovery.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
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
  const cwd = await createLocalSessionWorktree(name, options, undefined, runGit, options.worktreeStart)
  return { args: args.filter(argument => argument !== flag), options: { ...options, cwd } }
}

type CheckoutOptions = Pick<SpawnOptions, 'cwd' | 'env' | 'signal' | 'worktreeTimeoutMinutes' | 'ruleCheckout'>

/** Other CLIs start in a linked folder that Desktop must be able to verify again on restart. */
export async function createOtherCliWorktree(name: string, options: CheckoutOptions, trust: GitTrustStore, start?: string): Promise<string> {
  // Resolve pointers without running Git. In particular a submodule's worktrees would land inside .git/modules.
  const repository = await projectRepository(options.cwd)
  if (!repository) throw new Error('Open a supported local Git repository or linked worktree to create a session worktree.')
  return createLocalSessionWorktree(name, { ...options, cwd: repository.root }, trust, undefined, start)
}

async function createLocalSessionWorktree(name: string, options: CheckoutOptions, trust?: GitTrustStore, runGit?: RunGit, start?: string): Promise<string> {
  // Only intercept worktrees named by the desktop, never arbitrary paths or CLI options.
  if (!DESKTOP_WORKTREE_NAME.test(name)) throw new Error('Invalid session worktree name')
  const context = options.ruleCheckout
  const signal = context?.signal && options.signal ? AbortSignal.any([context.signal, options.signal]) : context?.signal ?? options.signal
  options = { ...options, signal }
  if (runGit) return createSessionWorktree(options, name, context ? checkoutRunner({ run: runGit }, context).run : runGit, start)
  const executable = context ? await resolveCheckoutGit({ env: options.env }, signal) : await resolveGitExecutable({ env: options.env })
  if (!executable) throw new Error('Git is required to create a session worktree')
  // A folder of our own for this call: a fixed name in a shared temp folder could already exist, made by someone else
  // with hooks in it, and `core.hooksPath` would run them. mkdtemp makes it new and readable only by this user.
  const hooksDirectory = await mkdtemp(join(tmpdir(), 'copilot-desktop-no-hooks-'))
  try {
    const raw = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, baseEnvironment: options.env, hooksDirectory })
    const runner = context ? checkoutRunner(raw, context) : raw
    // Keep host-only reviewer dependencies out of the Linux worker's shared Git helpers.
    const { withLocalGitWorktreeLock } = await import('./pr-review-launch.js')
    // Checkout can run filters even with hooks disabled. Check before the lock's Git lookup and after any wait.
    const checkTrust = async (): Promise<void> => {
      if (!trust) return
      const scan = await scanRepoConfig(runner, options.cwd, options.signal, trust)
      if (scan.items.length && !await trust.isTrusted(options.cwd, scan.hash)) {
        throw new Error("Review this repository's Git settings in the Git panel first.")
      }
    }
    await checkTrust()
    return await withLocalGitWorktreeLock(runner, options.cwd, async () => {
      await checkTrust()
      return createSessionWorktree(options, name, request => runner.run(request), start)
    }, { signal: options.signal })
  } catch (error) {
    if (!context || error instanceof CheckoutFailure) throw error
    throw checkoutFailure('checkout', signal?.aborted ? 'cancelled' : 'invalid', context.gitReadTimeoutSeconds * 1000)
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
 * Checks `HEAD`, or the commit `start`, out into `target` on a new branch called `name`, with no repository hook. Shared by
 * the host launch and the Linux workspace worker, so both make the same worktree. A rule names its commit: the project's
 * `HEAD` can be a pull request's code, and can change while this waits.
 */
export async function addSessionWorktree(run: RunGit, cwd: string, name: string, target: string, timeoutMinutes?: number, start?: string): Promise<void> {
  if (start !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(start)) throw new Error('Invalid session worktree commit.')
  await run({ cwd, kind: 'write', disableHooks: true,
    // The checkout has no reason to enter submodules, whose own settings are not part of the repository config a person reviews.
    args: ['-c', 'submodule.recurse=false', 'worktree', 'add', '-b', name, target, start ?? 'HEAD'],
    timeoutMs: normalizeWorktreeTimeoutMinutes(timeoutMinutes) * 60_000 })
  if (start === undefined) return
  const made = await run({ cwd: target, kind: 'read', disableHooks: true, args: ['rev-parse', '--verify', 'HEAD^{commit}'], timeoutMs: 30_000 })
  if (made.stdout.toString('utf8').trim() !== start) throw new Error(`The worktree ${name} is not at the commit it was asked for.`)
}

async function createSessionWorktree(
  options: CheckoutOptions, name: string, execute: RunGit, start?: string,
): Promise<string> {
  const run = sessionWorktreeGit(execute, options.signal)
  // The first entry is the main checkout, even when launched from a linked worktree or subfolder.
  const listed = await run({ cwd: options.cwd, args: ['worktree', 'list', '--porcelain', '-z'] })
  const first = listed.stdout.toString('utf8').split('\0')[0]
  if (options.ruleCheckout && (!first?.startsWith('worktree ') || !hostPath.isAbsolute(first.slice('worktree '.length))))
    throw checkoutFailure('list', 'invalid', options.ruleCheckout.gitReadTimeoutSeconds * 1000, listed.durationMs)
  if (!first?.startsWith('worktree ')) throw new Error('Could not locate the main Git checkout')
  const target = hostPath.join(`${first.slice('worktree '.length)}.worktrees`, name)
  await addSessionWorktree(run, options.cwd, name, target, options.worktreeTimeoutMinutes, start)
  return target
}
