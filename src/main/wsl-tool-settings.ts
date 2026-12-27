import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { validDistribution, type WslDistribution } from './wsl-location.js'
import { wslToolDirectories, type WslToolPreferences } from './wsl-tools.js'

interface Connection {
  readonly usingTools: boolean
  close(): void
}

/** A worker, its PTY and its helper processes must always agree, including across asynchronous launch steps. */
export class WslToolSelection {
  private readonly clients = new Set<Connection>()
  private holds = 0
  private retired = false

  constructor(readonly directories: readonly string[]) {}

  register(client: Connection): void {
    this.assertCurrent()
    this.clients.add(client)
  }

  unregister(client: Connection): void { this.clients.delete(client) }

  private assertCurrent(): void {
    if (this.retired) throw new Error('Linux tool paths changed. Try again.')
  }

  /** A PTY can outlive its client. Retain its selection through startup, exit or launch failure. */
  hold(): () => void {
    this.assertCurrent()
    this.holds++
    let held = true
    return () => { if (held) { held = false; this.holds-- } }
  }

  retireIfIdle(): boolean {
    if (this.holds || [...this.clients].some(client => client.usingTools)) return false
    this.retired = true
    for (const client of this.clients) client.close()
    return true
  }
}

interface Entry {
  active: WslToolSelection
  saved: readonly string[]
  problem?: string
  writing?: boolean
}

/** Machine-local only. A workspace, imported profile or guest cannot supply executable search paths. */
export class WslToolSettings {
  private readonly entries = new Map<string, Entry>()
  constructor(private readonly userData: () => string) {}

  private file(distro: WslDistribution): string {
    return join(this.userData(), 'wsl-tools-' + distro.guid + '.json')
  }

  private entry(distro: WslDistribution): Entry {
    if (!validDistribution(distro)) throw new Error('Choose a WSL distribution.')
    const key = distro.guid + ':' + distro.name
    const existing = this.entries.get(key)
    if (existing) return existing
    // Read a single small preference once, on first use. Hold the same selection for all roots of this registration.
    let saved: readonly string[] = []
    let problem: string | undefined
    try {
      const file = this.file(distro)
      const stats = statSync(file)
      if (!stats.isFile() || stats.size > 32_768) throw new Error()
      const source: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!validDistribution(source) || source.guid !== distro.guid || source.name !== distro.name || !('directories' in source)) throw new Error()
      saved = wslToolDirectories(source.directories)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        problem = 'Could not read Linux tool paths for ' + distro.name + '. Open Add workspace → WSL → Linux tools to reset them.'
      }
    }
    const entry: Entry = { active: new WslToolSelection(saved), saved, ...(problem ? { problem } : {}) }
    this.entries.set(key, entry)
    return entry
  }

  selection(distro: WslDistribution): WslToolSelection {
    const entry = this.entry(distro)
    if (entry.problem) throw new Error(entry.problem)
    return entry.active
  }

  read(distro: WslDistribution): WslToolPreferences {
    const { active, saved, problem } = this.entry(distro)
    return { active: active.directories, saved, ...(problem ? { problem } : {}) }
  }

  async save(distro: WslDistribution, input: unknown,
    confirmAndCheck: (directories: readonly string[]) => Promise<void>, beforePublish: () => Promise<void>): Promise<WslToolPreferences> {
    const entry = this.entry(distro)
    if (entry.writing) throw new Error('Wait for the current Linux tool change.')
    const directories = wslToolDirectories(input)
    entry.writing = true
    try {
      if (directories.length) await confirmAndCheck(directories)
      const data = JSON.stringify({ name: distro.name, guid: distro.guid, directories })
      await writeFileAtomic(this.file(distro), data, 0o600, beforePublish)
      entry.saved = directories
      delete entry.problem
      // Decide after the last await. A launch or write may have begun while the native prompt was open.
      if (entry.active.directories.join(':') !== directories.join(':') && entry.active.retireIfIdle()) {
        entry.active = new WslToolSelection(directories)
      }
      return this.read(distro)
    } finally { delete entry.writing }
  }
}
