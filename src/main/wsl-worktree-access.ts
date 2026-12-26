import type { DesktopSessionTab, RestoredTab, WorkspaceProfile } from './types.js'
import { validLinuxRoot, type WslLocation } from './wsl-location.js'
import { linuxFoldersOverlap } from './wsl-worktree-workspace.js'

interface Reservation {
  guid: string
  path: string
  removing: boolean
}

/** Start and final removal checks are synchronous on the host. No reservation spans a user prompt. */
export class WorktreeReservations {
  private readonly entries = new Set<Reservation>()

  busy(guid: string, path: string, removalsOnly = false): boolean {
    return [...this.entries].some(entry => entry.guid === guid && (!removalsOnly || entry.removing) && linuxFoldersOverlap(entry.path, path))
  }

  reserve(guid: string, path: string, removing = false): () => void {
    if (!validLinuxRoot(path) || this.busy(guid, path, !removing)) throw new Error('The WSL worktree is in use or being removed.')
    const entry = { guid, path, removing }
    this.entries.add(entry)
    return () => this.entries.delete(entry)
  }
}

export interface WorktreeHolders {
  sessions: string[]
  workspace: boolean
  terminal: boolean
  file: boolean
  unknown: boolean
}

/** Include cold workspaces, unloaded and idle tabs, shells moved out of their session and saved splits. */
export function worktreeHolders(location: WslLocation, path: string, profiles: readonly WorkspaceProfile[],
  tabs: readonly DesktopSessionTab[], cold: (profile: WorkspaceProfile) => readonly RestoredTab[],
  tools: (profileId: string) => { terminals: readonly string[]; files: readonly string[] } | undefined): WorktreeHolders {
  const holders: WorktreeHolders = { sessions: [], workspace: false, terminal: false, file: false, unknown: false }
  for (const profile of profiles) {
    const workspace = profile.wsl
    if (!workspace || workspace.guid !== location.guid) continue
    if (linuxFoldersOverlap(workspace.root, path)) holders.workspace = true
    for (const tab of [...tabs.filter(tab => tab.workspaceProfileId === profile.id), ...cold(profile)]) {
      if (tab.invalidWslWorktree) holders.unknown = true
      if (linuxFoldersOverlap(tab.wslWorktree?.path ?? workspace.root, path)) holders.sessions.push(tab.title)
    }
    const folders = tools(profile.id)
    if (!folders) continue
    if (folders.files.some(folder => linuxFoldersOverlap(folder, path))) holders.file = true
    for (const folder of folders.terminals) {
      if (!validLinuxRoot(folder)) holders.unknown = true
      else if (linuxFoldersOverlap(folder, path)) holders.terminal = true
    }
  }
  return holders
}

export function worktreeInUse(holders: WorktreeHolders): string | null {
  if (holders.sessions.length) return 'A session uses this checkout.'
  if (holders.workspace) return 'A WSL workspace overlaps this folder.'
  if (holders.terminal) return 'A WSL terminal uses this checkout.'
  if (holders.file) return 'A File tab uses this checkout. Close it before cleanup.'
  if (holders.unknown) return 'A saved Linux folder cannot be verified.'
  return null
}
