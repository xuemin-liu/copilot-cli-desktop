import { DatabaseSync } from 'node:sqlite'

/**
 * Loaded with `node --import` before the unit tests. The stores ask SQLite to flush to the disk on every commit
 * (`PRAGMA synchronous=FULL`), which only matters when the computer loses power or crashes. No unit test does that, and the
 * flushes take minutes on Windows.
 *
 * Forked children and workers started from a file inherit this. Programs started with `spawn` do not, so the writer that
 * usage-crash.test.ts kills still flushes as the app does. A forked child or worker resolves a relative `--import` path
 * against its own current folder, so a test that starts one elsewhere has to pass its own `execArgv`.
 */
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
  exec.call(this, sql.replace(/PRAGMA synchronous\s*=\s*FULL/gi, 'PRAGMA synchronous=OFF'))
}
