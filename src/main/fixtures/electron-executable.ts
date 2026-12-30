import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export const ELECTRON_INSTALL_WAIT_MS = 90_000

// Requiring Electron can synchronously download and extract its binary. Test files run in
// separate processes, so share an empty SQLite file in this build and lock only the require.
export function electronExecutable(waitMs = ELECTRON_INSTALL_WAIT_MS): string {
  const path = fileURLToPath(new URL('./electron-install.sqlite', import.meta.url))
  const lock = new DatabaseSync(path, { timeout: waitMs })
  try {
    try {
      lock.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
        throw new Error(`Timed out after ${waitMs} ms waiting for another test to install Electron`, { cause: error })
      }
      throw error
    }
    return createRequire(import.meta.url)('electron') as string
  } finally {
    // Closing rolls back the empty transaction. Leave the file in place for other waiters.
    lock.close()
  }
}
