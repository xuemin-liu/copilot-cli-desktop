import { lstat, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { describeOtherCliPermissions } from './agent-cli-settings.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { inspectGitEntry, inspectSessionWorktree, repoConfigFiles, resolveProjectWorktree, sameFolderOnDisk } from './git-discovery.js'
import { PERMISSION_PRESET_INFO } from './permission-presets.js'
import { realPathNative } from './real-path.js'
import type { SessionCliChoice } from './session-cli.js'
import type { SessionTransfer } from './session-transfer-format.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'

export interface AgentSwitchChoice extends SessionCliChoice {
  permissions: string
  settings: string
}

export interface AgentSwitchPreview {
  token: string
  title: string
  folder: string
  transfer: SessionTransfer
  choices: AgentSwitchChoice[]
}

export interface AgentSwitchResult {
  tabId: string
  /** A newly opened tab must never be launched again just to retry a clipboard write. */
  copy: 'none' | 'copied' | 'failed' | 'stale'
}

export function agentSwitchChoice(profile: WorkspaceProfile, choice: SessionCliChoice, copilotModel = ''): AgentSwitchChoice {
  const { cli } = choice
  const config = cli === 'copilot' ? profile.launch : profile.otherCli?.[cli]
  const settings = [
    config?.model || (cli === 'copilot' && copilotModel) || 'Default model',
    config?.reasoningEffort && config.reasoningEffort !== 'default' ? `${config.reasoningEffort} effort` : '',
    cli === 'copilot' ? profile.launch.mode : '',
    cli === 'copilot' ? profile.launch.agent : '',
  ].filter(Boolean).join(' · ')
  const permissions = cli === 'copilot' ? PERMISSION_PRESET_INFO[profile.permissionPreset].label
    : describeOtherCliPermissions(cli, profile.otherCli?.[cli])
  return { ...choice, permissions, settings }
}

export interface SwitchFolder {
  cwd: string
  worktreePath?: string
  identity: string
}

async function folderIdentity(path: string): Promise<string> {
  const canonical = await realPathNative(path)
  const info = await stat(canonical, { bigint: true })
  if (!info.isDirectory() || !isLocalFilesystemPath(canonical)) throw new Error('Choose a local session folder.')
  return JSON.stringify([canonical, String(info.dev), String(info.ino), String(info.birthtimeNs)])
}

const folderError = 'Cannot verify this session’s exact folder. Switch from the workspace folder or a linked worktree root.'

/**
 * Session records are hints, never arbitrary launch directories. Only the two locations supported by
 * a normal new tab are eligible. Pin physical identities too, in case a path is replaced during review.
 */
export async function agentSwitchFolder(
  project: string,
  tab: Pick<DesktopSessionTab, 'launchWorktree' | 'launchWorktreePath' | 'sessionCwd' | 'worktree'>,
  reported: string | null,
): Promise<SwitchFolder> {
  const selected = tab.launchWorktreePath
  const current = reported ?? tab.sessionCwd ?? tab.worktree?.path
  const cwd = current ?? selected ?? (tab.launchWorktree ? null : project)
  const valid = (path: string): boolean => isAbsolute(path) && isLocalFilesystemPath(path)
  if (!cwd || !valid(cwd) || !valid(project)) throw new Error(folderError)
  for (const path of [selected, tab.worktree?.path, tab.sessionCwd]) {
    if (path && (!valid(path) || (path !== cwd && !await sameFolderOnDisk(path, cwd)))) throw new Error(folderError)
  }
  const workspace = await folderIdentity(project)
  const atProject = await sameFolderOnDisk(cwd, project)
  if (atProject && (tab.launchWorktree || selected)) throw new Error(folderError)
  // The workspace can itself be a linked checkout. In that case the launcher uses the workspace
  // path, while its registration is verified against its own main repository.
  const own = atProject ? await inspectSessionWorktree(project, () => true) : null
  if (atProject && !own) {
    // A missing registration must not turn a known worktree into an ordinary workspace.
    const git = await lstat(join(project, '.git')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (tab.worktree) throw new Error(folderError)
    if (!git || git.isDirectory()) return { cwd: project, identity: workspace }
    // Submodules and repositories with a separate Git directory also have a .git file. Their
    // own Git directory is the common one. Never accept a broken worktree as such a repository.
    const files = git.isFile() && await repoConfigFiles(project)
    if (!files || dirname(files.worktree) !== dirname(files.local) || (await inspectGitEntry(project))?.issue !== null) {
      throw new Error(folderError)
    }
    const gitDir = await realPathNative(dirname(files.local)).catch(() => null)
    if (!gitDir || basename(dirname(gitDir)).toLowerCase() === 'worktrees') throw new Error(folderError)
    return { cwd: project, identity: JSON.stringify([workspace, await folderIdentity(gitDir)]) }
  }
  const linked = await resolveProjectWorktree(own?.mainRoot ?? project, cwd)
  if (!linked) throw new Error(folderError)
  const identity = JSON.stringify([workspace, await folderIdentity(linked.root),
    await folderIdentity(linked.gitDir), await folderIdentity(linked.mainRoot), linked.branch])
  return atProject ? { cwd: project, identity } : { cwd: linked.root, worktreePath: linked.root, identity }
}
