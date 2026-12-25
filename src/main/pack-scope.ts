import type { SessionCli } from './session-cli.js'
import { wslKey, type WslLocation } from './wsl-location.js'

export interface PackScope {
  tabId: string
  cli: SessionCli
  profileId: string
  session: object | undefined
  distro: WslLocation | undefined
}

export function samePackScope(left: PackScope, right: PackScope): boolean {
  return left.tabId === right.tabId && left.cli === right.cli && left.profileId === right.profileId
    && left.session === right.session && (left.distro
      ? !!right.distro && left.distro.name === right.distro.name && wslKey(left.distro) === wslKey(right.distro)
      : !right.distro)
}
