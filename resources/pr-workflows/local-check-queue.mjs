// Cooperative, local only. PR_STATE and the CLI installation are different in each reviewer seat.
import { closeSync, lstatSync, openSync, readFileSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

export const kinds = ['build', 'electron', 'wsl']
export const root = join(homedir(), '.copilot-desktop-local-checks')
const positive = n => Number.isSafeInteger(n) && n > 0
const busy = error => error.errcode === 5 || error.errcode === 6

function privatePath(path, directory = false) {
  const info = lstatSync(path)
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) throw new Error('Not a private file')
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) throw new Error('Not private')
  return info
}

export function limits() {
  if (!isAbsolute(root) || root.startsWith('\\\\')) throw new Error('Use a local home')
  const file = join(root, 'config.json')
  try {
    privatePath(root, true)
    if (process.platform === 'linux' && statfsSync(root).type === 0x01021997) throw new Error('Use native storage')
    if (privatePath(file).size > 4096) throw new Error('Oversized config')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (config?.enabled === false) return null
  const waitMs = config?.waitMs ?? 300_000
  if (config?.enabled !== true || !kinds.every(kind => positive(config[kind])) || !positive(waitMs) || waitMs > 3_600_000) {
    throw new Error('Invalid local check config')
  }
  return { build: config.build, electron: config.electron, wsl: config.wsl, waitMs }
}

function database(name) {
  const path = join(root, name)
  try { closeSync(openSync(path, 'wx', 0o600)) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  privatePath(path)
  return new DatabaseSync(path)
}

// A live process owns an exclusive rollback-mode lock, even when suspended. No heartbeat or
// PID guesses. Only the high-water mark of simultaneous clients needs files. Never reopen our
// own slot with fs after locking it: closing a descriptor can drop POSIX process locks.
function tryLock(slot) {
  if (!positive(slot)) throw new Error('Invalid slot')
  const lock = database('slot-' + slot + '.sqlite')
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
    if (lock.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw new Error('Unexpected journal mode')
    return lock
  } catch (error) {
    lock.close()
    if (!busy(error)) throw error
    return null
  }
}

class Queue {
  constructor(token) {
    this.token = token
    this.db = database('queue.sqlite')
    this.db.exec('PRAGMA busy_timeout = 250')
  }

  poll(kind, parent, elapsed) {
    const db = this.db
    const previous = this.lock
    db.exec('BEGIN IMMEDIATE')
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version
      if (version === 0) {
        db.exec('CREATE TABLE checks (id INTEGER PRIMARY KEY, token TEXT UNIQUE NOT NULL, slot INTEGER UNIQUE NOT NULL, kind TEXT NOT NULL, active INTEGER NOT NULL); PRAGMA user_version = 1')
      } else if (version !== 1) throw new Error('Unknown queue version')
      const config = limits()
      const result = config ? this.reserve(kind, parent, config, elapsed()) : { mode: 'disabled' }
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      if (!previous && this.lock) {
        this.lock.close()
        this.lock = this.slot = this.id = undefined
      }
      throw error
    }
  }

  reserve(kind, parent, config, elapsed) {
    const db = this.db
    const live = []
    for (const row of db.prepare('SELECT * FROM checks ORDER BY id').all()) {
      if (row.slot === this.slot) continue
      const stale = tryLock(row.slot)
      if (stale) {
        try { db.prepare('DELETE FROM checks WHERE token = ?').run(row.token) } finally { stale.close() }
      } else live.push(row)
    }
    if (live.some(row => row.active && row.token === parent)) return { mode: 'nested', token: parent }
    if (elapsed >= config.waitMs) return { mode: 'timeout' }

    if (!this.lock) {
      // The same transaction reaps stale rows and allocates a free slot. Publish the row
      // only after locking, and keep the lock until the row is gone.
      const used = new Set(live.map(row => row.slot))
      for (let slot = 1; !this.lock; slot++) {
        if (!used.has(slot)) this.lock = tryLock(slot)
        if (this.lock) this.slot = slot
      }
      this.id = db.prepare('INSERT INTO checks (token, slot, kind, active) VALUES (?, ?, ?, 0)')
        .run(this.token, this.slot, kind).lastInsertRowid
    }

    // WSL checks start Electron too. One FIFO and one atomic admission for both resources.
    const build = kind === 'build'
    const peers = live.filter(row => (row.kind === 'build') === build)
    const prior = peers.filter(row => !row.active && row.id < this.id).length
    const running = peers.filter(row => row.active)
    if (prior || running.length >= (build ? config.build : config.electron)
      || (kind === 'wsl' && running.filter(row => row.kind === 'wsl').length >= config.wsl)) {
      return { position: prior + 1, remaining: config.waitMs - elapsed }
    }
    if (db.prepare('UPDATE checks SET active = 1 WHERE token = ?').run(this.token).changes !== 1) {
      throw new Error('Lost local check entry')
    }
    return { mode: 'limited', token: this.token }
  }

  close() {
    try {
      if (this.lock) this.db.prepare('DELETE FROM checks WHERE token = ?').run(this.token)
    } catch { /* A later poll reaps any orphaned row. */ }
    finally {
      this.lock?.close()
      this.db.close()
    }
  }
}

export async function acquire(kind, token, signal, queued) {
  const started = performance.now()
  const elapsed = () => performance.now() - started
  let queue, nextNotice = 0, retries = 0
  let keep = false
  try {
    if (!limits()) return { mode: 'disabled' }
    queue = new Queue(token)
    while (!signal.aborted) {
      let result
      try {
        result = queue.poll(kind, process.env.COPILOT_DESKTOP_LOCAL_PARENT, elapsed)
        retries = 0
      } catch (error) {
        if (!busy(error) || ++retries > 5) throw error
        await delay(50)
        continue
      }
      if (result.mode) {
        keep = result.mode === 'limited'
        return keep ? { ...result, release: () => queue.close() } : result
      }
      queued()
      if (elapsed() >= nextNotice) {
        console.error('[local-check] ' + kind + ' queued, position ' + result.position)
        nextNotice = elapsed() + 15_000
      }
      await delay(Math.min(250, result.remaining))
    }
    return { mode: 'cancelled' }
  } catch {
    console.error('[local-check] Invalid settings or unavailable private queue. Running unthrottled (bypass).')
    return { mode: 'bypass' }
  } finally {
    if (!keep) queue?.close()
  }
}
