import type { GitRunner } from './git-runner.js'
import { cloneWorkspace, type CloneResult } from './workspace-clone.js'
import type { CloneWording } from './workspace-clone-git.js'
import { CloneProblem } from './workspace-clone-source.js'
import { WSL_CLONE_PHASES, type WslClonePhase, type WslCloneRequest } from './wsl-protocol.js'

/** Project folder and local sign-in belong to Windows. A clone in Linux names the distribution instead. */
export const WSL_CLONE_WORDING: CloneWording = {
  exists: 'That destination already exists. Choose a new folder name or use Add workspace → WSL to open an existing folder.',
  changed: 'The destination changed. Choose the Linux folder again.',
  local: 'This Linux folder cannot hold a clone. Choose another parent folder.',
  noGit: 'Install or update Git in this WSL distribution.',
  open: 'Use Add workspace → WSL to open it if needed.',
  hostKey: 'SSH could not verify the host. Check the host key with SSH in this distribution.',
  signIn: 'Git in this distribution could not sign in. Check repository access and its credential helper or SSH key, then try again.',
  conditional: 'Git cannot confirm this address with the conditional Git settings of this distribution. '
    + 'Clone it there yourself and open the folder with Add workspace → WSL.',
}

/**
 * Run the host's clone in Linux, in the parent folder this connection was started for. The host has already shown the
 * address and the new folder and owns the workspace list, so nothing here asks the person or registers anything.
 * `ownError` names failures of looking up Git that the caller answers itself. They happen before a folder exists.
 */
export async function cloneInLinux(parent: string, request: WslCloneRequest, git: () => Promise<Pick<GitRunner, 'run'> | null>,
  progress: (phase: WslClonePhase, percent?: number) => void, signal: AbortSignal,
  ownError: (error: unknown) => boolean = () => false): Promise<CloneResult> {
  let own: { error: unknown } | undefined
  const result = await cloneWorkspace(request.input, request.folder, {
    pickParent: async () => parent,
    // A false answer would read as the person's own Cancel.
    confirm: async (address, target) => {
      if (address !== request.address || target !== request.target) throw new CloneProblem(WSL_CLONE_WORDING.changed)
      return true
    },
    git: async () => {
      try { return await git() } catch (error) {
        if (ownError(error)) own = { error }
        throw error
      }
    },
    // The shared flow also reports 'adding' before it registers. Here that is the host's step, and its Cancel still works.
    progress(phase, percent) {
      if ((WSL_CLONE_PHASES as readonly string[]).includes(phase)) progress(phase as WslClonePhase, percent)
    },
    check() { signal.throwIfAborted() },
    // The host compares workspaces by their exact Linux folder. The shared key lower-cases, which Linux does not.
    projectPaths: () => [],
    register: async () => {},
    wording: WSL_CLONE_WORDING,
  }, signal)
  if (own) throw own.error
  return result
}
