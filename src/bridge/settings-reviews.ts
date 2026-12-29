/**
 * window.copilotDesktopSettings, the reviews part. Its calls are answered in src/main/main-ipc-reviews.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { ReviewerUsage } from '../main/reviewer-slots.js'
import type { TieredReviewSettings } from '../main/tiered-review-settings.js'
import type { DesktopSettingsSnapshot } from '../renderer/global.js'
import type {
  IpcListener,
  SettingsBridgeParts,
} from './parts.js'

export interface SettingsReviewsBridge {
  saveTieredReview(profileId: string | null, settings: TieredReviewSettings | null): Promise<DesktopSettingsSnapshot>
  onReviewerUsageChanged(listener: (usage: ReviewerUsage) => void): () => void
}

export const settingsReviewsBridge = ({ ipcRenderer }: SettingsBridgeParts): SettingsReviewsBridge => ({
  saveTieredReview: (profileId, settings) => ipcRenderer.invoke('desktop-settings:save-tiered-review', profileId, settings),
  onReviewerUsageChanged: (listener) => {
    const handler: IpcListener = (_event, usage) => listener(usage)
    ipcRenderer.on('desktop-settings:reviewer-usage', handler)
    return () => ipcRenderer.removeListener('desktop-settings:reviewer-usage', handler)
  },
})
