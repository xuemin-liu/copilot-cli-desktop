import { lstat, stat } from 'node:fs/promises'
import { wslFolderPath } from './wsl-file-copy.js'
import { wslKey, type WorkspaceLocation, type WslLocation } from './wsl-location.js'

const LOCAL_LIMIT_MS = 3_000
/** Reading the share can have to start a stopped distribution. */
const WSL_LIMIT_MS = 30_000

export interface WorkspaceRevealDeps {
  platform: NodeJS.Platform
  checkDistribution(target: WslLocation): Promise<void>
  /** Where the workspace is now, or null once it was removed. */
  current(): WorkspaceLocation | null
  stat?: typeof stat
  lstat?: typeof lstat
  localLimitMs?: number
  wslLimitMs?: number
}

/** An offline drive or a stuck share can leave a file call pending for good. */
async function within<T>(work: Promise<T>, limitMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work.catch(() => null), new Promise<null>(done => { timer = setTimeout(() => done(null), limitMs) })])
  } finally { clearTimeout(timer) }
}

const sameLocation = (left: WorkspaceLocation, right: WorkspaceLocation | null): boolean => right !== null && (left.wsl
  ? !!right.wsl && left.wsl.name === right.wsl.name && wslKey(left.wsl) === wslKey(right.wsl)
  : !right.wsl && left.path === right.path)

/** The workspace folder as this computer's file manager names it, once it is known to be there. */
export async function workspaceRevealPath(saved: WorkspaceLocation, deps: WorkspaceRevealDeps): Promise<string> {
  // A copy: the saved workspace can be moved while this waits.
  const location: WorkspaceLocation = saved.wsl ? { path: null, wsl: { ...saved.wsl } } : { path: saved.path }
  const assertCurrent = (): void => {
    if (!sameLocation(location, deps.current())) throw new Error('This workspace changed or was removed. Try again.')
  }
  if (!location.wsl) {
    // stat, not lstat: a workspace opened through a junction or link is still a folder.
    const info = await within((deps.stat ?? stat)(location.path), deps.localLimitMs ?? LOCAL_LIMIT_MS)
    if (!info?.isDirectory()) throw new Error('The workspace folder is missing or its drive is not available.')
    assertCurrent()
    return location.path
  }
  if (deps.platform !== 'win32') throw new Error('Only Windows can show a WSL folder.')
  const path = wslFolderPath(location.wsl)
  if (!path) throw new Error('Windows cannot show this Linux folder. Use Copy path in a Linux terminal instead.')
  // The share is named after the distribution only, so its registration is checked on both sides of the wait.
  await deps.checkDistribution(location.wsl)
  const info = await within((deps.lstat ?? lstat)(path), deps.wslLimitMs ?? WSL_LIMIT_MS)
  await deps.checkDistribution(location.wsl)
  assertCurrent()
  if (!info || !(info.isDirectory() || info.isSymbolicLink())) {
    throw new Error(`The workspace folder is missing in ${location.wsl.name}, or the distribution did not start.`)
  }
  return path
}
