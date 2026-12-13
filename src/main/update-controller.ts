import { compareCopilotVersions } from './copilot-version.js'
import { releaseArtifact, stageDeb, verifyArtifact, type ReleaseInfo, type UpdateFormat } from './update-artifact.js'
import { EventEmitter } from 'node:events'

export type DesktopUpdateStatus =
  | 'unavailable'
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface DesktopUpdateState {
  status: DesktopUpdateStatus
  currentVersion: string
  availableVersion: string | null
  downloadPercent: number | null
  message: string
  canCheck: boolean
  canDownload: boolean
  canInstall: boolean
  deb: boolean
}

export interface UpdateAdapter extends EventEmitter {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: ReleaseInfo } | null>
  downloadUpdate(): Promise<string[]>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

interface DownloadProgressLike {
  percent?: unknown
}

export function formatUpdateError(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error)).replace(
    /\bhttps?:\/\/[^\s<>"']+/gi,
    (url) => {
      const queryIndex = url.indexOf('?')
      return queryIndex < 0 ? url : `${url.slice(0, queryIndex)}?[REDACTED]`
    },
  )
  if (/\b404\b/.test(raw)) return 'No published desktop release is available yet.'
  if (/ENOTFOUND|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ETIMEDOUT|ECONNRESET/i.test(raw)) {
    return 'The update service could not be reached. Check your connection and try again.'
  }
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() || 'Unknown update error'
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}…` : firstLine
}

/** Thin, testable wrapper around electron-updater so main.ts can stay declarative. */
export class DesktopUpdateController extends EventEmitter {
  private readonly updater: UpdateAdapter | null
  private readonly currentVersion: string
  private stateValue: DesktopUpdateState

  private artifact?: ReturnType<typeof releaseArtifact>
  private downloadedFile = ''

  constructor(updater: UpdateAdapter | null, currentVersion: string, private readonly format: UpdateFormat | null, unavailableReason = 'Updates are available in installed builds.') {
    super()
    this.updater = updater
    this.currentVersion = currentVersion
    this.stateValue = updater
      ? this.createState('idle', 'Ready to check for updates.')
      : this.createState('unavailable', unavailableReason)

    if (!updater) return
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.on('download-progress', (progress: DownloadProgressLike) => {
      if (this.stateValue.status !== 'downloading') return
      const percent = typeof progress.percent === 'number' ? Math.min(100, Math.max(0, progress.percent)) : null
      this.setState('downloading', percent === null ? 'Downloading update…' : `Downloading update… ${percent.toFixed(0)}%`, undefined, percent)
    })
    // Check and download promises also reject. Wait for them to settle before
    // allowing another operation. quitAndInstall reports failures by event.
    updater.on('error', (error: unknown) => {
      if (this.stateValue.status === 'installing') this.setState('error', formatUpdateError(error))
    })
  }

  get snapshot(): DesktopUpdateState {
    return { ...this.stateValue }
  }

  private createState(
    status: DesktopUpdateStatus,
    message: string,
    availableVersion: string | null = null,
    downloadPercent: number | null = null,
  ): DesktopUpdateState {
    return {
      status,
      currentVersion: this.currentVersion,
      availableVersion,
      downloadPercent,
      message,
      canCheck: this.updater !== null && (status === 'idle' || status === 'up-to-date' || status === 'available'
        || status === 'downloaded' || status === 'error'),
      canDownload: status === 'available',
      deb: this.format === 'deb',
      canInstall: status === 'downloaded',
    }
  }

  private setState(
    status: DesktopUpdateStatus,
    message: string,
    availableVersion = this.stateValue.availableVersion,
    downloadPercent: number | null = null,
  ): void {
    if (status === 'error' || status === 'available') this.downloadedFile = ''
    this.stateValue = this.createState(status, message, availableVersion, downloadPercent)
    this.emit('state-changed', this.snapshot)
  }

  private markDownloaded(version: string, message?: string): void {
    const ready = this.format === 'deb' ? 'Update verified. Open the package installer to continue.'
      : 'Update verified. Restart to update.'
    this.setState('downloaded', message ?? ready, version, 100)
  }

  async check(autoDownload?: () => boolean): Promise<DesktopUpdateState> {
    if (!this.updater || !this.format || !this.stateValue.canCheck) return this.snapshot
    const ready = this.stateValue.canInstall ? this.artifact : undefined
    this.setState('checking', 'Checking GitHub Releases…', ready?.version ?? null)
    let candidate: ReturnType<typeof releaseArtifact> | null = null
    try {
      const result = await this.updater.checkForUpdates()
      if (!result) throw new Error('Update checks are unavailable in this build.')
      if (result.isUpdateAvailable) {
        candidate = releaseArtifact(result.updateInfo, this.format)
        // electron-updater compares against the running app, even after a download.
        if (ready) {
          const order = compareCopilotVersions(candidate.version, ready.version)
          if (order === null) throw new Error('Invalid release version.')
          if (order <= 0) candidate = null
        }
      }
    } catch (error) {
      const message = `Update check failed: ${formatUpdateError(error)}`
      if (ready) this.markDownloaded(ready.version, `${message} Version ${ready.version} is still ready to install.`)
      else this.setState('error', message)
      return this.snapshot
    }

    if (!candidate) {
      if (ready) this.markDownloaded(ready.version)
      else this.setState('up-to-date', 'You have the latest version.', null)
    } else {
      this.artifact = candidate
      this.setState('available', 'A new version is available.', candidate.version)
      if (autoDownload?.()) return this.download()
    }
    return this.snapshot
  }

  async download(): Promise<DesktopUpdateState> {
    if (!this.updater || !this.artifact || !this.stateValue.canDownload) return this.snapshot
    this.setState('downloading', 'Downloading update…', this.artifact.version, 0)
    try {
      const [path, ...others] = await this.updater.downloadUpdate()
      if (!path || others.length) throw new Error('Expected one downloaded installer.')
      await verifyArtifact(path, this.artifact)
      this.downloadedFile = path
      this.markDownloaded(this.artifact.version)
    } catch (error) {
      this.setState('error', `Update download failed: ${formatUpdateError(error)}`)
    }
    return this.snapshot
  }

  /** Called under the main-process installation lock, after flushing and just before handoff. */
  async prepareInstall(downloads: string): Promise<string | null> {
    if (!this.artifact || !this.stateValue.canInstall) throw new Error('No downloaded update is ready to install')
    try {
      await verifyArtifact(this.downloadedFile, this.artifact)
      if (this.format === 'deb') return await stageDeb(this.downloadedFile, this.artifact, downloads)
      return null
    } catch (error) {
      this.setState('error', `Cannot prepare update: ${formatUpdateError(error)}`)
      throw error
    }
  }

  installationDidNotQuit(): void {
    if (this.stateValue.status === 'installing') this.setState('error', 'The installer did not close the app. Check for updates to retry.')
  }

  install(): void {
    if (!this.updater || this.format === 'deb' || this.stateValue.status !== 'downloaded') {
      throw new Error('No downloaded update is ready to install')
    }
    const availableVersion = this.stateValue.availableVersion
    this.setState('installing', 'Installing update…', availableVersion, 100)
    try {
      this.updater.quitAndInstall(false, true)
    } catch (error) {
      this.setState('downloaded', 'Update downloaded. Restart to install it.', availableVersion, 100)
      throw error
    }
  }
}
