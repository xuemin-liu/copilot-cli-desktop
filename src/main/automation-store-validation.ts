import type { DatabaseSync } from 'node:sqlite'

/** Never let CREATE IF NOT EXISTS silently replace lost launch history or pause controls. */
export function checkAutomationSchema(db: DatabaseSync): number {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version !== 0 && version !== 1 && version !== 2) throw new Error('Unsupported automation schema')
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  if (version === 0) {
    if (tables.size) throw new Error('Unversioned automation store')
    return version
  }
  // quick_check skips index contents. A missing entry in the owners index can allow a duplicate launch.
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok')
    throw new Error('Damaged automation store')
  const required = { rules: 'id', previews: 'id', owners: 'source', switches: 'id',
    ...(version === 2 && { observations: 'rule,source', project_limits: 'project' }) }
  for (const [table, key] of Object.entries(required)) {
    const primary = db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk').all(table)
    if (!tables.has(table) || primary.map(row => row.name).join(',') !== key)
      throw new Error('Invalid automation schema')
  }
  return version
}

export function pauseValue(value: unknown): boolean {
  if (value !== undefined && value !== 'paused' && value !== 'running') throw new Error('Invalid automation pause')
  return value === 'paused'
}

/** The caller checks decoded rules and previews, including their indexed identities, in this same transaction. */
export function checkAutomationRecords(db: DatabaseSync): void {
  for (const row of db.prepare('SELECT id,value FROM switches').all()) {
    if (row.id !== 'all' && (typeof row.id !== 'string' || !/^project\/.{1,200}$/.test(row.id)))
      throw new Error('Invalid automation pause')
    pauseValue(row.value)
  }
  // Owners can outlive pruned previews and deleted rules, including non-UUID legacy tombstones.
  if (db.prepare(`SELECT 1 FROM owners o LEFT JOIN previews p ON p.id=o.preview
      WHERE o.source IS NULL OR o.source NOT GLOB 'github/?*' OR length(o.source)>300 OR length(o.preview)=0
      OR (p.id IS NOT NULL AND (o.source<>p.source OR json_extract(p.value,'$.state') NOT IN ('launching','started','uncertain')))
      LIMIT 1`).get()) throw new Error('Invalid launch ownership')
  if (db.prepare(`SELECT 1 FROM observations o LEFT JOIN rules r ON r.id=o.rule
      WHERE r.id IS NULL OR o.source NOT GLOB 'github/?*' OR length(o.source)>300
      OR (o.version NOT IN ('pending','closed') AND (length(o.version)<>64 OR o.version GLOB '*[^0-9a-f]*'))
      LIMIT 1`).get()) throw new Error('Invalid automation observation')
}
