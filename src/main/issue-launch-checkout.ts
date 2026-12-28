import { lstat, readdir } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { GitRunner } from './git-runner.js'
import type { GitTrustStore } from './git-trust.js'
import { issueNameMatches } from './issue-launch-inspection.js'
import { inspectRuleRoot } from './rule-checkout.js'
import { validGithubRepository } from './workflow-github.js'

export interface CheckoutEvidence { worktree: boolean; branch: boolean; folder: boolean }

/** Native and Linux use the same probes. No fetch, prune, worktree repair or cleanup. */
export async function inspectIssueCheckout(folder: string, runner: Pick<GitRunner,'run'>,
  trust: Pick<GitTrustStore,'isTrusted'|'areIncludesApproved'>, repository: string, number: number): Promise<CheckoutEvidence> {
  if (!validGithubRepository(repository) || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue')
  const cwd = await inspectRuleRoot(folder, runner, trust, repository)
  const read = async (args: string[]) => {
    const result = await runner.run({ cwd, args, kind:'read', disableHooks:true, timeoutMs:15_000, maxStdoutBytes:4_194_304 })
    if (result.exitCode !== 0 || result.cancelled || result.timedOut || result.stdoutTruncated || result.stderr.trim())
      throw new Error('Incomplete Git inspection')
    return result.stdout.toString('utf8')
  }
  const listing = await read(['worktree','list','--porcelain','-z'])
  const fields = listing.split('\0')
  const main = fields[0]?.slice('worktree '.length)
  if (!fields[0]?.startsWith('worktree ') || !main || !isAbsolute(main) || !listing.endsWith('\0\0'))
    throw new Error('Incomplete worktree list')
  const matches = (name: string) => issueNameMatches(number, name)
  const worktree = fields.some(field => field.startsWith('worktree ') && matches(basename(field.slice('worktree '.length))))
  const refs = await read(['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/origin/'])
  const branch = refs.split(/\r?\n/).some(matches)
  // Git can leave a folder before registration. Do not follow a replacement link outside the checkout area.
  const area = main + '.worktrees'
  const stat = await lstat(area).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (stat && !stat.isDirectory()) throw new Error('Cannot verify checkout area')
  return { worktree, branch, folder: !!stat && (await readdir(area)).some(matches) }
}
