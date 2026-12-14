import { randomUUID } from 'node:crypto'

export interface SessionCollection {
  id: string
  name: string
  pinned: boolean
  sessionIds: string[]
}

export type CollectionAction =
  | { type: 'create'; name: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'pin'; id: string; pinned: boolean }
  | { type: 'delete'; id: string }
  | { type: 'add' | 'remove'; id: string; sessionId: string }

const MAX_COLLECTIONS = 100
const MAX_MEMBERS = 1_000
const canonical = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)

function collectionName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim() : ''
  if (!name || name.length > 80) throw new Error('Enter a collection name of 1 to 80 characters.')
  return name
}

export function readCollections(value: unknown): SessionCollection[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_COLLECTIONS) throw new Error('Invalid collections')
  const ids = new Set<string>(), names = new Set<string>()
  return value.map(item => {
    const name = collectionName(item?.name)
    if (!canonical(item.id) || ids.has(item.id) || names.has(name.toLowerCase()) || typeof item.pinned !== 'boolean'
      || !Array.isArray(item.sessionIds) || item.sessionIds.length > MAX_MEMBERS || !item.sessionIds.every(canonical)
      || new Set(item.sessionIds).size !== item.sessionIds.length) throw new Error('Invalid collection')
    ids.add(item.id)
    names.add(name.toLowerCase())
    return { id: item.id, name, pinned: item.pinned, sessionIds: [...item.sessionIds] }
  })
}

/** Only a one-to-one match can stand in for a hidden closed record. */
export function collectionAliases(open: Map<string, string | null>, closed: Map<string, string | null>): Map<string, string> {
  function byNative(rows: Map<string, string | null>) {
    const index = new Map<string, string | null>()
    for (const [id, key] of rows) if (key) index.set(key, index.has(key) ? null : id)
    return index
  }
  const current = byNative(open)
  const aliases = new Map<string, string>()
  for (const [key, oldId] of byNative(closed)) {
    const id = current.get(key)
    if (id && oldId && !open.has(oldId)) aliases.set(oldId, id)
  }
  return aliases
}

export function resolveMembers(collection: SessionCollection, aliases: Map<string, string>): Set<string> {
  return new Set(collection.sessionIds.map(id => aliases.get(id) ?? id))
}

/** Return new objects so the cached archive and the rollback snapshot stay untouched. */
export function editCollections(collections: SessionCollection[], action: CollectionAction, eligible: ReadonlySet<string>,
  aliases: Map<string, string>): SessionCollection[] {
  if (!action || typeof action !== 'object') throw new Error('Invalid collection action.')
  if (action.type === 'create' || action.type === 'rename') {
    const name = collectionName(action.name)
    if (collections.some(item => (action.type === 'create' || item.id !== action.id) && item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('A collection already has that name.')
    }
    if (action.type === 'create') {
      if (collections.length >= MAX_COLLECTIONS) throw new Error('You can have up to 100 collections.')
      return [...collections, { id: randomUUID(), name, pinned: false, sessionIds: [] }]
    }
  }
  const item = collections.find(row => row.id === action.id)
  if (!item) throw new Error('This collection no longer exists.')
  const replace = (change: Partial<SessionCollection>) => collections.map(row => row === item ? { ...item, ...change } : row)
  switch (action.type) {
    case 'delete': return collections.filter(row => row !== item)
    case 'pin':
      if (typeof action.pinned !== 'boolean') throw new Error('Invalid pin setting.')
      return replace({ pinned: action.pinned })
    case 'rename': return replace({ name: collectionName(action.name) })
    case 'add':
      if (!canonical(action.sessionId) || !eligible.has(action.sessionId)) throw new Error('That session is no longer available.')
      if (resolveMembers(item, aliases).has(action.sessionId)) return collections
      if (item.sessionIds.length >= MAX_MEMBERS) throw new Error('A collection holds up to 1,000 sessions.')
      return replace({ sessionIds: [...item.sessionIds, action.sessionId] })
    case 'remove': {
      // Orphans are removable even when their workspace no longer exists.
      const remaining = item.sessionIds.filter(id => id !== action.sessionId && aliases.get(id) !== action.sessionId)
      if (remaining.length === item.sessionIds.length) throw new Error('That session is no longer in the collection.')
      return replace({ sessionIds: remaining })
    }
    default: throw new Error('Invalid collection action.')
  }
}
