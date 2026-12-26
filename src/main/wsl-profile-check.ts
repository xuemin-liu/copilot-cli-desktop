import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { enclosingRepository } from './git-discovery.js'
import type { GitRunner } from './git-runner.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
import { linuxWorktrees } from './wsl-linux-worktree.js'
import { validSessionWorktrees, type WslProfileCheck } from './wsl-protocol.js'

async function folderIdentity(root: string): Promise<string> {
  const info = await stat(root, { bigint: true }).catch(() => {
    throw new Error('The Linux folder is missing or inaccessible. Check the path and permissions in the selected distribution.')
  })
  if (!info.isDirectory() || await realpath(root) !== root) throw new Error('Choose the physical Linux folder, without symbolic links.')
  await access(root, constants.R_OK | constants.X_OK).catch(() => {
    throw new Error('Desktop cannot read the Linux directory. Check its permissions.')
  })
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}

/** A separate worker verifies one chosen folder. No Git commands run in a repository before its config is checked. */
export async function checkLinuxProfile(root: string, worktrees: string[],
  runtime: () => Promise<{ executable: { supported: boolean }; runner: GitRunner } | null>,
  trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>): Promise<WslProfileCheck> {
  if (!validSessionWorktrees(worktrees)) throw new Error('Invalid list of saved worktrees.')
  const identity = await folderIdentity(root)
  const result: WslProfileCheck = { identity, git: 'none', configHash: null, linked: [] }
  const repo = await enclosingRepository(root)
  if (repo.kind === 'found' && repo.root === root) {
    if (repo.issue) throw new Error('Check the Linux .git entry. For a moved linked checkout, run git worktree repair before retrying.')
    const git = await runtime()
    if (!git?.executable.supported) result.git = 'unavailable'
    else {
      const scan = await scanRepoConfig(git.runner, root, undefined, trust)
      result.git = scan.includes === 'held' ? 'includes' : !scan.items.length ? 'clean'
        : await trust.isTrusted(root, scan.hash) ? 'approved' : 'review'
      result.configHash = scan.hash
    }
  } else if (repo.kind !== 'none') {
    // As in the Git panel, a parent repository is outside the workspace's approval boundary.
    result.git = 'parent'
  }
  for (const path of worktrees) {
    if (path !== root && (await linuxWorktrees(root, path))[0]?.path === path) result.linked.push(path)
  }
  if (await folderIdentity(root) !== identity) throw new Error('The Linux folder changed during verification. Try again.')
  return result
}
