/**
 * What the parts of the bridge are given by the preload script that puts them together (src/preload/).
 *
 * The files in this folder end up in a sandboxed preload script, which can load nothing but electron. Import only
 * types here and in the parts; scripts/build-renderer.mjs bundles the rest into one file.
 */
import type {
  IpcRenderer,
} from 'electron'

/** A function registered with ipcRenderer.on: the event, then what the main process sent. */
export type IpcListener = (event: unknown, ...args: any[]) => void

/** For window.copilotDesktop. */
export interface DesktopBridgeParts {
  ipcRenderer: IpcRenderer
  /** Registers a listener that is given everything the main process sent; returns the function that removes it. */
  listen(channel: string, listener: (...args: any[]) => void): () => void
  /** The native paths of the files of the last trusted drop. The preload script fills it; a page cannot. */
  terminalDropPaths: string[]
}

/** For window.copilotDesktopSettings. */
export interface SettingsBridgeParts {
  ipcRenderer: IpcRenderer
}
