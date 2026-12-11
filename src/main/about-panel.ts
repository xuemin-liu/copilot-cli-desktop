import { isAbsolute, join } from 'node:path'
import type { AboutPanelOptionsOptions } from 'electron'

export const REPOSITORY_URL = 'https://github.com/xuemin-liu/copilot-cli-desktop'
export const ABOUT_COPYRIGHT = 'Copyright © 2026 copilot-cli-desktop contributors'

export interface AboutPanelIconPathInput {
  isPackaged: boolean
  resourcesPath?: string
  appPath?: string
  exists: (path: string) => boolean
}

export interface BuildAboutPanelOptionsInput {
  platform: NodeJS.Platform
  version: string
  iconPath: string | null
}

/**
 * Resolves a real on-disk path to `build/icon.png` for Electron's About panel.
 * On Linux, Electron passes `iconPath` directly to GTK's `gdk_pixbuf_new_from_file_at_size`,
 * which cannot read inside `app.asar`, so packaged builds must read from `app.asar.unpacked`.
 */
export function resolveAboutPanelIconPath(input: AboutPanelIconPathInput): string | null {
  const base = input.isPackaged ? input.resourcesPath : input.appPath
  if (!base || !isAbsolute(base)) return null
  const candidate = input.isPackaged
    ? join(base, 'app.asar.unpacked', 'build', 'icon.png')
    : join(base, 'build', 'icon.png')
  return input.exists(candidate) ? candidate : null
}

/**
 * Builds Electron `app.setAboutPanelOptions` values for platforms that need explicit metadata.
 * Returns `null` on macOS so AppKit retains its native bundle-derived (`Info.plist` + `.icns`) panel.
 */
export function buildAboutPanelOptions(input: BuildAboutPanelOptionsInput): AboutPanelOptionsOptions | null {
  if (input.platform === 'darwin') return null
  const options: AboutPanelOptionsOptions = {
    applicationName: 'Copilot CLI Desktop',
    applicationVersion: input.version,
    copyright: ABOUT_COPYRIGHT,
  }
  if (input.platform === 'linux') {
    options.website = REPOSITORY_URL
  }
  if (input.iconPath !== null) {
    options.iconPath = input.iconPath
  }
  return options
}
