// Shared with the renderer. A Linux root is never a path to resolve on the Windows host.
export const WSL_RECOVERY = '.copilot-desktop-git-discarded'

export interface WslDistribution {
  name: string
  /** Registration identity changes when a distribution is deleted and re-imported with the same name. */
  guid: string
}

export interface WslLocation extends WslDistribution { root: string }
export type WorkspaceLocation = { path: string; wsl?: never } | { path: null; wsl: WslLocation }
/** `home` is the raw Linux home folder that discard recovery uses; `homeLinked` when its real path differs. */
export interface WslDirectory { path: string; folders: string[]; truncated: boolean; home?: string; homeLinked?: boolean }

export function validDistroName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(name)
}

export function validDistribution(value: unknown): value is WslDistribution {
  const d = value as Partial<WslDistribution> | null
  return !!d && typeof d === 'object' && !Array.isArray(d) && validDistroName(d.name) &&
    typeof d.guid === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(d.guid)
}

export function validLinuxRoot(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/') && path.length <= 4096 &&
    !/[\x00-\x1f\x7f\\]/.test(path) && !/[\uD800-\uDFFF]/u.test(path) &&
    (path === '/' || path.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..'))
}

/** A folder typed with trailing slashes is the same folder. Only that is changed: anything else still has to be valid. */
export function trimLinuxPath(path: string): string {
  if (!path.startsWith('/')) return path
  let end = path.length
  while (end > 1 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

export function readWslLocation(value: unknown): WslLocation | null {
  if (!validDistribution(value)) return null
  const root = (value as WslLocation).root
  return validLinuxRoot(root) ? { name: value.name, guid: value.guid, root } : null
}

export function wslKey(target: WslLocation): string {
  return 'wsl:' + target.guid + ':' + target.root
}

/**
 * The Linux folder a key names in this distribution, or null for another distribution's key or anything else. Saying
 * which folder a key names allows nothing: a caller decides whether that folder may be used.
 */
export function wslKeyRoot(distribution: Pick<WslLocation, 'guid'>, key: unknown): string | null {
  const prefix = 'wsl:' + distribution.guid + ':'
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null
  const root = key.slice(prefix.length)
  return validLinuxRoot(root) ? root : null
}

/** Pin a dialog to the selected profile and its exact host or Linux registration and folder. */
export function workspaceIdentity(profile: WorkspaceLocation & { id: string }): string {
  return JSON.stringify([profile.id, profile.path, profile.wsl?.guid, profile.wsl?.name, profile.wsl?.root])
}

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(\.|$)/i

/** A Linux path as Windows names it on the WSL share, or null when Windows cannot use one of its names or its length. */
export function wslSharePath(distribution: string, path: string): string | null {
  if (!validDistroName(distribution) || !validLinuxRoot(path) || path === '/') return null
  const parts = [distribution, ...path.slice(1).split('/')]
  if (parts.some(part => /[<>:"|?*\uF000-\uF0FF]|[. ]$/.test(part) || WINDOWS_DEVICE.test(part))) return null
  const share = '\\\\wsl.localhost\\' + parts.join('\\')
  return share.length > 259 ? null : share
}

export function workspaceLabel(location: WorkspaceLocation): string {
  return location.wsl ? 'WSL · ' + location.wsl.name + ' · ' + location.wsl.root : location.path
}

/** A Windows file-picker result is not a verified WSL distribution or a native project path. */
export function isWslShare(value: string): boolean {
  const network = value.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//')
  return /^\/\/(?:wsl\$|wsl\.localhost)(?:\/|$)/i.test(network)
}

export function localFolder(location: WorkspaceLocation): string {
  if (location.wsl) throw new Error('This action requires a local workspace. Use the Linux terminal in this WSL workspace instead.')
  return location.path
}
