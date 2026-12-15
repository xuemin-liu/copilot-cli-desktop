import type { BrowserWindow } from 'electron'
import type { PtyLike } from '../../src/main/pty-backend.js'
declare class MyTerminalServices {
  /** `owner(terminalId)` is the window showing that terminal; with no id, the main window. */
  constructor(directory: string, owner: (terminalId?: string) => BrowserWindow | null, dependencies?: { tunnelChanged?(channelId: string): void })
  /** Dialogs the request opens are parented on `parent` when given. */
  invoke(method: string, args: unknown[], owns: (id: string) => boolean, parent?: BrowserWindow | null): Promise<unknown>
  createTemporary(config: unknown): import('../../src/main/tool-tabs.js').TerminalConfig
  connectionMetadata(id: string): import('../../src/main/tool-tabs.js').TerminalConfig
  forgetTemporary(id: string): void
  saveTemporary(id: string): void
  authorizeDrop(paths: string[]): void
  spawn(id: string, connectionId: string, signal: AbortSignal): Promise<PtyLike>
  started(id: string): Promise<unknown> | undefined
  output(id: string, data: string): void
  closed(id: string): void
  dispose(): Promise<void>
}
export = MyTerminalServices
