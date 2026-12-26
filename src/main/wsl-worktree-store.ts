import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic-file.js'
import { readWslLocation, wslKey, type WslLocation } from './wsl-location.js'
import { validProof, validWorktreePlan, type WorktreeAttempt, type WorktreePlan } from './wsl-worktree-record.js'

export type WorktreePurpose = 'session' | 'delivery' | 'review' | 'investigation'
export interface WslWorktreeRecord extends WorktreeAttempt {
  id: string
  location: WslLocation
  purpose: WorktreePurpose
}

export function closeEligible(record: WslWorktreeRecord, creator: string | undefined): boolean {
  return !!record.proof && record.id === creator && (record.purpose === 'session' || record.purpose === 'delivery')
}

function validRecord(item: WslWorktreeRecord): boolean {
  return !!item && !!readWslLocation(item.location) && validWorktreePlan(item.plan, item.location.root)
    && typeof item.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.id)
    && ['session', 'delivery', 'review', 'investigation'].includes(item.purpose)
    && (item.proof === undefined || validProof(item.proof))
}

const matches = (item: WslWorktreeRecord, location: WslLocation) =>
  item.location.name === location.name && wslKey(item.location) === wslKey(location)

/** Local to this machine, separate from settings and portable workspace exports. A single host serializes updates. */
export class WslWorktreeStore {
  private writes = Promise.resolve()
  constructor(private readonly file: string, private readonly save = writeFileAtomic) {}

  private async read(): Promise<WslWorktreeRecord[]> {
    const json = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    })
    const items: unknown = JSON.parse(json)
    if (!Array.isArray(items) || !items.every(validRecord) || new Set(items.map(row => row.id)).size !== items.length
      || new Set(items.map(row => JSON.stringify([row.location.guid, row.plan.path]))).size !== items.length) {
      throw new Error('The WSL worktree history cannot be verified. No worktrees were changed.')
    }
    return items
  }

  private update(change: (items: WslWorktreeRecord[]) => void): Promise<void> {
    const write = this.writes.then(async () => {
      const items = await this.read()
      change(items)
      await this.save(this.file, JSON.stringify(items))
    })
    this.writes = write.catch(() => {})
    return write
  }

  async list(location: WslLocation): Promise<WslWorktreeRecord[]> {
    await this.writes
    return (await this.read()).filter(item => matches(item, location))
  }

  async begin(location: WslLocation, plan: WorktreePlan, purpose: WorktreePurpose): Promise<WslWorktreeRecord> {
    const record = { id: randomUUID(), location: { ...location }, plan, purpose }
    if (!validRecord(record)) throw new Error('Invalid WSL worktree plan.')
    await this.update(items => {
      if (items.some(item => item.location.guid === location.guid && item.plan.path === plan.path)) {
        throw new Error('A previous worktree attempt uses this folder. Check Git → Branches.')
      }
      items.push(record)
    })
    return record
  }

  async promote(record: WslWorktreeRecord, proof: string): Promise<WslWorktreeRecord> {
    if (!validProof(proof)) throw new Error('Could not verify the new Linux checkout.')
    const owned = { ...record, proof }
    await this.update(items => {
      const index = items.findIndex(item => item.id === record.id && JSON.stringify(item) === JSON.stringify(record))
      if (index < 0 || record.proof) throw new Error('The worktree attempt changed.')
      items[index] = owned
    })
    return owned
  }

  /** Retire exactly the state inspected. A slow refresh must never erase a subsequent successful creation. */
  forget(record: WslWorktreeRecord): Promise<void> {
    return this.update(items => {
      const index = items.findIndex(item => item.id === record.id && item.proof === record.proof)
      if (index !== -1) items.splice(index, 1)
    })
  }
}
