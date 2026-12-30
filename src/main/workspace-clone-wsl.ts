import { posix, win32 } from 'node:path'
import { dialogResult, type CloneResult } from './workspace-clone.js'
import { CloneProblem, parseCloneSource, type ClonePhase } from './workspace-clone-source.js'
import { WSL_CLONE_WORDING } from './wsl-clone.js'
import { validDistribution, validLinuxRoot, type WslDistribution, type WslLocation } from './wsl-location.js'
import type { WslCloneRequest } from './wsl-protocol.js'
import type { WslCloneOutcome } from './wsl-workspaces.js'

/** Where the form asks for a clone inside a WSL distribution. Without it the clone is on this computer. */
export interface WslCloneDestination {
  distro: WslDistribution
  parent: string
}

export interface WslCloneHost {
  /** The real Linux path of a folder, as Add workspace → WSL resolves it. */
  browse(distro: WslDistribution, path: string): Promise<{ path: string }>
  confirm(address: string, location: WslLocation): Promise<boolean>
  clone(distro: WslDistribution, parent: string, request: WslCloneRequest, signal: AbortSignal,
    progress: (phase: ClonePhase, percent?: number) => void): Promise<WslCloneOutcome>
  /** Recheck the caller, shutdown and workspace capacity using live state. */
  check(): void
  /** Whether a workspace already has exactly this Linux folder. */
  exists(location: WslLocation): boolean
  /** Whether a worktree removal holds this folder or one around it. */
  removing(location: WslLocation): boolean
  /** Keep worktree removals away from the folder while it is cloned and added. Never held across a prompt. */
  reserve(location: WslLocation): () => void
  /** The Windows folder that Desktop's own Git treats as its empty hooks folder. */
  hooksFolder: string
  progress(phase: ClonePhase, percent?: number): void
  /** From here on a Cancel is too late: the next step adds the workspace. */
  adding(): void
  /** Add the workspace now, with no wait, and answer its id. */
  add(location: WslLocation): string
  open(profileId: string): Promise<void>
}

const DESTINATION = 'Choose a WSL distribution and a Linux parent folder.'
const NAME = 'This Linux folder cannot hold a clone. Choose a parent folder and a name without colons or control characters.'
const DUPLICATE = 'That folder is already a workspace. Choose another name or remove the old workspace first.'
const REMOVING = 'That Linux folder is in use or being removed. Try again when it has finished.'
const RESERVED = 'Desktop reserves this folder for Git. Choose a different name.'
// The shared clone refuses these in a parent folder, and a colon would split Git's search paths. Refuse them before
// the confirmation, where a direction override could also reorder what the person reads.
const UNSAFE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069:]/

function validDestination(value: unknown): value is WslCloneDestination {
  const destination = value as Partial<WslCloneDestination> | null
  return !!destination && typeof destination === 'object' && !Array.isArray(destination)
    && validDistribution(destination.distro) && typeof destination.parent === 'string'
}

/** Only for the default mount point of Windows drives. Another mount point is not recognised. */
function windowsPath(linux: string): string | null {
  const drive = /^\/mnt\/([a-z])\/(.+)$/.exec(linux)
  return drive ? win32.normalize(drive[1]!.toUpperCase() + ':\\' + drive[2]!.replaceAll('/', '\\')) : null
}

async function folder(host: WslCloneHost, distro: WslDistribution, path: string, signal: AbortSignal): Promise<string> {
  try { return (await dialogResult(host.browse(distro, path), signal)).path }
  catch (error) {
    signal.throwIfAborted()
    // The picker shows the same text: which Linux folder or tool is missing.
    throw new CloneProblem(error instanceof Error && error.message ? error.message : 'Could not read the Linux folder.')
  }
}

/**
 * Clone inside a WSL distribution and add the result as a WSL workspace. Linux runs the same clone as this computer
 * does. Here are only the steps that need Desktop's own state: the confirmation, the live checks and the workspace list.
 */
export async function cloneWslWorkspace(input: unknown, name: unknown, destination: unknown, host: WslCloneHost,
  signal: AbortSignal): Promise<CloneResult> {
  let target: string | undefined
  let downloaded = false
  let adding = false
  let release: (() => void) | undefined
  try {
    if (!validDestination(destination)) throw new CloneProblem(DESTINATION)
    const { distro } = destination
    const source = parseCloneSource(input, name)
    signal.throwIfAborted()
    host.check()
    const parent = await folder(host, distro, destination.parent, signal)
    const root = posix.join(parent, source.folder)
    if (!validLinuxRoot(parent) || !validLinuxRoot(root) || UNSAFE.test(root)) throw new CloneProblem(NAME)
    const windows = windowsPath(root)
    if (windows && windows.toLowerCase() === win32.normalize(host.hooksFolder).toLowerCase()) throw new CloneProblem(RESERVED)
    const location: WslLocation = { name: distro.name, guid: distro.guid, root }
    const ready = () => {
      signal.throwIfAborted()
      host.check()
      if (host.exists(location)) throw new CloneProblem(DUPLICATE)
      if (host.removing(location)) throw new CloneProblem(REMOVING)
    }
    ready()
    if (!await dialogResult(host.confirm(source.address, location), signal)) return { status: 'cancelled' }
    ready()
    host.progress('checking')
    // Nothing exists yet, so a refusal here is an ordinary failure.
    try { release = host.reserve(location) } catch { throw new CloneProblem(REMOVING) }
    const outcome = await host.clone(distro, parent, { input: source.address, folder: source.folder, address: source.address, target: root },
      signal, host.progress)
    if (outcome.status === 'unsent') {
      if (signal.aborted) return { status: 'cancelled' }
      return { status: 'failed', message: outcome.error.message || 'WSL did not start. Try again.' }
    }
    if (outcome.status === 'refused') return { status: 'failed', message: outcome.error.message || 'WSL refused the clone.' }
    if (outcome.status === 'unknown') {
      // Only Linux knows what the folder holds now, so never say that nothing was created.
      return { status: 'failed', message: (signal.aborted ? 'Clone cancelled.' : 'Desktop lost the WSL connection during the clone.')
        + ' Check for partial files at ' + root + '. No workspace was added.' }
    }
    if (outcome.result.status !== 'added') return outcome.result
    target = root
    downloaded = true
    signal.throwIfAborted()
    if (await folder(host, distro, root, signal) !== root) throw new CloneProblem(WSL_CLONE_WORDING.changed)
    // No await between the final live checks and adding this new workspace.
    ready()
    host.progress('adding')
    adding = true
    host.adding()
    const id = host.add(location)
    await host.open(id)
    return { status: 'added', notice: outcome.result.notice }
  } catch (error) {
    if (downloaded) {
      const detail = adding ? 'Desktop could not finish opening the workspace. Check the workspace list.' : 'No workspace was added.'
      return { status: 'failed', message: 'Clone completed at ' + target + '. ' + detail + ' ' + WSL_CLONE_WORDING.open }
    }
    if (signal.aborted) return { status: 'cancelled' }
    return { status: 'failed', message: error instanceof CloneProblem ? error.message : 'Could not complete the clone. Check the Linux folder and try again.' }
  } finally {
    release?.()
  }
}
