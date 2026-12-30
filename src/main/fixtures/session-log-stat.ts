import fs from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'

/** Simulate large Windows file IDs on any filesystem. Preserve the precision the caller requested. */
export function mockSessionLogStat(t: TestContext, path: string) {
  const log: { ino: bigint; dev?: bigint; size?: bigint } = { ino: 59_109_745_110_032_192n }
  const { statSync } = fs
  const { lstat, stat } = promises
  function override(file: fs.PathLike, info: fs.Stats | fs.BigIntStats | undefined) {
    if (file === path && info) {
      const exact = typeof info.ino === 'bigint'
      info.ino = exact ? log.ino : Number(log.ino)
      if (log.dev !== undefined) info.dev = exact ? log.dev : Number(log.dev)
      if (log.size !== undefined) info.size = exact ? log.size : Number(log.size)
    }
    return info
  }
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  t.mock.method(fs, 'statSync', (file: fs.PathLike, options?: fs.StatSyncOptions) => override(file, statSync(file, options)))
  t.mock.method(promises, 'stat', async (file: fs.PathLike, options?: fs.StatOptions) => override(file, await stat(file, options)))
  t.mock.method(promises, 'lstat', async (file: fs.PathLike, options?: fs.StatOptions) => override(file, await lstat(file, options)))
  syncBuiltinESMExports()
  return log
}
