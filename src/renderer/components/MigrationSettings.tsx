import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { DEFAULT_MIGRATION_CATEGORIES, MIGRATION_CATEGORIES, type MigrationBackup, type MigrationCategory, type MigrationInventory, type MigrationOutcome, type MigrationPreview, type MigrationProgress, type MigrationRecoveryJournal, type MigrationResult, type WslRepair } from '../../main/migration-types.js'
import type { CopilotDesktopSettingsBridge, DesktopSettingsSnapshot } from '../global.js'
import { trimLinuxPath, type WslDistribution, type WslLocation } from '../../main/wsl-location.js'
import { initialTarget, readyTarget, WslDestination, WslPreferences, WslRepairReview, WslSource } from './MigrationWsl.js'

const LABELS: Record<MigrationCategory, string> = {
  settings: 'CLI settings', knowledge: 'Personal instructions', skills: 'Skills and agents', desktop: 'Desktop preferences and workspaces',
  tools: 'Tools, hooks, and extensions (can execute commands)', projects: 'Selected project instructions and skills', plugins: 'Plugin inventory', usage: 'Token usage records',
}
const BACKUP_LABELS: Record<MigrationBackup['status'], string> = {
  complete: 'Completed import backup', 'rolled-back': 'Rolled-back import backup', dismissed: 'Dismissed recovery backup',
  'usage-snapshot': 'Pre-merge usage snapshot', incomplete: 'Incomplete backup preparation', empty: 'Empty backup folder — cleanup can be retried',
}
export function MigrationSettings({ onSaved, profiles, readOnly }: {
  onSaved: (snapshot: DesktopSettingsSnapshot) => void; profiles: DesktopSettingsSnapshot['profiles']; readOnly: boolean
}): JSX.Element {
  const bridge = window.copilotDesktopSettings
  const [categories, setCategories] = useState<MigrationCategory[]>([...DEFAULT_MIGRATION_CATEGORIES])
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [inventory, setInventory] = useState<MigrationInventory | null>(null)
  const [inventoryKey, setInventoryKey] = useState('')
  const [archive, setArchive] = useState<Awaited<ReturnType<CopilotDesktopSettingsBridge['migrationOpen']>>>(null)
  const [mappings, setMappings] = useState<Record<string, string>>({})
  const [linux, setLinux] = useState<Record<string, WslLocation>>({})
  const [distributions, setDistributions] = useState<WslDistribution[]>([])
  const [repair, setRepair] = useState<WslRepair | null>(null)
  const [repairPreview, setRepairPreview] = useState<MigrationPreview | null>(null)
  const [repaired, setRepaired] = useState<MigrationResult | null>(null)
  const [preview, setPreview] = useState<MigrationPreview | null>(null)
  const [replace, setReplace] = useState<string[]>([])
  const [permissions, setPermissions] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const [localBusy, setBusy] = useState(false)
  const [serverBusy, setServerBusy] = useState(false)
  const [recoveryIssues, setRecoveryIssues] = useState<string[]>([])
  const [recoveryJournals, setRecoveryJournals] = useState<MigrationRecoveryJournal[]>([])
  const [inspectedRecovery, setInspectedRecovery] = useState<string | null>(null)
  const recoveryKey = JSON.stringify(recoveryJournals.map(({ id, sha256 }) => [id, sha256]).sort((a, b) => a[0]!.localeCompare(b[0]!)))
  const recoveryAcknowledged = recoveryJournals.length > 0 && inspectedRecovery === recoveryKey
  useEffect(() => setInspectedRecovery(null), [recoveryKey])
  const [backups, setBackups] = useState<MigrationBackup[]>([])
  const [backupToDelete, setBackupToDelete] = useState<string | null>(null)
  const [backupListBusy, setBackupListBusy] = useState(false)
  const [backupListMessage, setBackupListMessage] = useState('')
  const [statusWarnings, setStatusWarnings] = useState<string[]>([])
  const [lastImport, setLastImport] = useState<MigrationOutcome | null>(null)
  const busy = localBusy || serverBusy
  const [progress, setProgress] = useState<MigrationProgress | null>(null)
  const [message, setMessage] = useState('')
  const [result, setResult] = useState<MigrationResult | null>(null)
  const refreshBackupList = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    let mounted = true
    let revision = 0
    let requestSequence = 0, appliedSequence = 0
    let operationBusy = false
    let statusPending = false, scanPending = false, refreshQueued = false
    const refresh = async (scanBackups = false): Promise<void> => {
      const requestedRevision = revision, sequence = ++requestSequence
      const status = await (scanBackups ? bridge.migrationBackups() : bridge.migrationStatus())
      if (mounted && sequence >= appliedSequence) {
        appliedSequence = sequence
        setRecoveryIssues(status.recoveryIssues); setRecoveryJournals(status.recoveryJournals); setLastImport(status.lastImport)
        setBackups(status.backups); setStatusWarnings(status.warnings)
        if (requestedRevision === revision) {
          operationBusy = status.busy; setServerBusy(status.busy); setProgress(status.progress)
        }
      }
    }
    const refreshStatus = (queue = false): void => {
      if (!mounted) return
      if (statusPending || scanPending) { refreshQueued ||= queue; return }
      statusPending = true
      void refresh().catch((error) => { if (mounted) setMessage(String(error)) }).finally(() => {
        statusPending = false
        if (refreshQueued) { refreshQueued = false; refreshStatus(true) }
      })
    }
    refreshBackupList.current = async () => {
      scanPending = true
      try { await refresh(true) }
      finally {
        scanPending = false
        if (refreshQueued) { refreshQueued = false; refreshStatus(true) }
      }
    }
    const unsubscribe = bridge.onMigrationProgress((value) => {
      revision++
      operationBusy = value.phase !== 'Idle'
      setProgress(value); setServerBusy(operationBusy)
      if (value.phase === 'Idle') refreshStatus(true)
    })
    refreshStatus()
    const timer = setInterval(() => { if (operationBusy) refreshStatus() }, 2000)
    return () => { mounted = false; clearInterval(timer); unsubscribe() }
  }, [bridge])
  const key = JSON.stringify({ categories, projectIds })
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true); setMessage('')
    try { await fn() } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  const toggle = <T,>(items: T[], item: T): T[] => items.includes(item) ? items.filter((value) => value !== item) : [...items, item]
  const wslMappings = categories.includes('desktop') ? Object.entries(linux).map(([id, value]) => ({
    id, target: { ...value, root: trimLinuxPath(value.root) },
  })) : []
  const refresh = (): void => {
    setReviewed(false); setRepairPreview(null); setDistributions([])
    void run(async () => { setDistributions(await bridge.migrationWslDistributions()) })
  }
  const selectLinux = (id: string, target?: WslLocation): void => {
    const next = { ...linux }
    if (target) next[id] = target
    else delete next[id]
    setLinux(next); setReviewed(false); setPreview(null)
  }
  const repairable = profiles.flatMap(p => p.wsl ? [{ id: p.id, name: p.name, wsl: p.wsl }] : [])
  const selectedCount = preview?.changes.filter(change => change.action === 'import').length ?? 0
  useEffect(() => {
    if (!repair) return
    const current = profiles.find(profile => profile.id === repair.id)?.wsl
    if (!current || current.name !== repair.source.name || current.guid !== repair.source.guid || current.root !== repair.source.root) {
      setRepair(null); setRepairPreview(null)
    }
  }, [profiles, repair])
  const feedback = <>
    {busy && <p role="status">{progress?.phase ?? 'Working…'}{progress && progress.total > 0 ? ` ${progress.completed}/${progress.total}` : ''} <button onClick={() => void bridge.migrationCancel()}>Cancel</button></p>}
    {message && <p role="status" className="settings-warning">{message}</p>}
  </>
  return <section aria-labelledby="migration-title">
    <h2 id="migration-title">Migration</h2>
    {recoveryIssues.length > 0 && <div className="settings-warning" role="alert">
      <p>An interrupted import needs attention. Your backups are preserved. Inspect the listed files before retrying recovery.</p>
      <ul>{recoveryIssues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
      <button disabled={busy} onClick={() => void run(async () => { const status = await bridge.migrationRecover(); setRecoveryIssues(status.recoveryIssues); onSaved(await bridge.get()) })}>Retry recovery</button>
      {recoveryJournals.length > 0 && <>
        <p>If you want to keep the current files instead, inspect the backups and acknowledge the incomplete recovery. This stops retries and preserves the journal and backups.</p>
        <label><input type="checkbox" disabled={busy} checked={recoveryAcknowledged} onChange={(event) => setInspectedRecovery(event.target.checked ? recoveryKey : null)} />I inspected these recovery backups and want to keep the current files.</label>
        {recoveryJournals.map((journal) => <div key={journal.id}>
          <p className="profile-path">{journal.path}</p>
          <button disabled={busy || !recoveryAcknowledged} onClick={() => void run(async () => {
            const status = await bridge.migrationDismissRecovery(journal.id, journal.sha256)
            setRecoveryIssues(status.recoveryIssues); setRecoveryJournals(status.recoveryJournals)
            setPreview(null); setReviewed(false); onSaved(await bridge.get())
          })}>Keep current files and dismiss this recovery</button>
        </div>)}
      </>}
    </div>}
    <details className="settings-card">
      <summary>Retained migration backups ({backups.length})</summary>
      <p>These local backups can contain unencrypted credentials and private files. Keep them until you no longer need recovery. Deleting a backup permanently removes that copy, including any snapshot of your previous usage records, and leaves current settings unchanged.</p>
      <button disabled={backupListBusy} onClick={() => {
        setBackupListBusy(true); setBackupListMessage('')
        void refreshBackupList.current().catch((error) => setBackupListMessage(String(error))).finally(() => setBackupListBusy(false))
      }}>Refresh backup list</button>
      {backupListMessage && <p role="status">{backupListMessage}</p>}
      {backups.map((backup) => <div key={backup.id}>
        <p className="profile-path">{BACKUP_LABELS[backup.status]} · {backup.path} · {(backup.bytes / 1024).toFixed(1)} KiB</p>
        {backupToDelete === backup.token ? <>
          <button disabled={busy} onClick={() => void run(async () => { const status = await bridge.migrationDeleteBackup(backup.id, backup.token); setBackups(status.backups); setBackupToDelete(null) })}>Permanently delete this backup</button>
          <button onClick={() => setBackupToDelete(null)}>Keep backup</button>
        </> : <button disabled={busy} onClick={() => setBackupToDelete(backup.token)}>Delete backup…</button>}
      </div>)}
    </details>
    {statusWarnings.length > 0 && <ul role="status" className="settings-warning">{statusWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
    {!!repairable.length && <div className="settings-card migration-wsl">
      <h3>Repair WSL workspace</h3>
      <p>Use this after moving a project or reinstalling a distribution. Close running sessions and terminals, close this workspace’s tools, and stop the background controller first.</p>
      {repairable.filter(p => !repair || p.id === repair.id).map(p => <div className="settings-card" key={p.id}>
        <WslSource name={p.name} wsl={repair?.source ?? p.wsl} />
        {!repair ? <button disabled={busy || readOnly} onClick={() => {
          setRepaired(null); setPreview(null); setRepair({ id: p.id, source: p.wsl, target: initialTarget(p.wsl) }); refresh()
        }}>Repair WSL workspace…</button> : <>
          <WslDestination source={repair.source} target={repair.target} distributions={distributions} disabled={busy || readOnly}
            change={target => { setRepair({ ...repair, target }); setRepairPreview(null) }} refresh={refresh} />
          {repairPreview && <WslRepairReview preview={repairPreview} />}
          <div className="settings-actions">
            <button disabled={busy || readOnly || !readyTarget(repair.target, distributions)} onClick={() => void run(async () => {
              setRepairPreview(null)
              setRepairPreview(await bridge.migrationPreviewRepair({ ...repair, target: { ...repair.target, root: trimLinuxPath(repair.target.root) } }))
            })}>Review repair</button>
            {repairPreview?.changes[0]?.action === 'import' && <button disabled={busy || readOnly} onClick={() => void run(async () => {
              setRepairPreview(null)
              setRepaired(await bridge.migrationApplyRepair(repairPreview.id))
              setRepair(null); setInventory(null); onSaved(await bridge.get())
            })}>Confirm repair</button>}
            <button disabled={busy} onClick={() => {
              setRepair(null); setRepairPreview(null); setMessage('')
              void bridge.migrationCancel()
            }}>Cancel repair</button>
          </div>
        </>}
      </div>)}
      {repair && feedback}
      {repaired && <div role="status"><p>Workspace repaired. Start a session when you are ready.</p>
        <p className="profile-path">Recovery backup: {repaired.backup}</p>
        {repaired.warnings.map(warning => <p key={warning}>{warning}</p>)}
      </div>}
    </div>}
    {!repair && <>
    <p>Move your Copilot setup to another Windows computer using one ZIP file. Choose what to include, then review the destination changes before importing.</p>
    <p className="settings-disclaimer">Export saves a snapshot of your saved settings and files while sessions keep running. Before importing, close Desktop and external Copilot sessions and stop the background controller with <code>copilot-desktop stop</code>. Sign in and reconnect credentials on the new computer. Archives may contain private instructions and scripts. Closing Settings cancels migration; reopen Settings to see the import outcome, including rollback or skipped usage.</p>
    <fieldset disabled={busy} className="settings-card">
      <legend>What to transfer</legend>
      <div className="settings-form-grid">
        {MIGRATION_CATEGORIES.map((category) => <label key={category} className="settings-checkbox">
          <input type="checkbox" checked={categories.includes(category)} onChange={() => { setCategories(toggle(categories, category)); setReviewed(false) }} />{LABELS[category]}
        </label>)}
      </div>
      <p>Conversation history, account-level knowledge, passwords and saved directory approvals are excluded.</p>
      <p>Desktop includes WSL profile names, distribution registrations, Linux paths and launch preferences. Linux repositories, home files, credentials, trust, worktrees, automation, sessions and running processes stay on the source computer.</p>
    </fieldset>
    <div className="settings-card">
      <h3>Export from this computer</h3>
      <div className="settings-actions">
        <button disabled={busy} onClick={() => void run(async () => { setInventory(await bridge.migrationInventory({ categories, projectIds })); setInventoryKey(key) })}>Review export files</button>
        <button disabled={busy || !inventory || inventoryKey !== key} onClick={() => void run(async () => { if (await bridge.migrationExport({ categories, projectIds })) setMessage('Archive exported and shown in its folder.') })}>Export ZIP…</button>
      </div>
      {inventory && <>
        {categories.includes('desktop') && inventory.wslProfiles.map(profile => <div key={profile.id} className="settings-card migration-wsl">
          <WslSource {...profile} /><WslPreferences profile={profile} />
        </div>)}
        {categories.includes('projects') && <fieldset disabled={busy}>
          <legend>Repositories to include</legend>
          {inventory.projects.length === 0 && <p>Add a workspace in the main window to export its project instructions.</p>}
          {inventory.projects.map((project) => <label key={project.id} className="settings-checkbox">
            <input type="checkbox" checked={projectIds.includes(project.id)} onChange={() => setProjectIds(toggle(projectIds, project.id))} />{project.name} — {project.sourcePath}
          </label>)}
        </fieldset>}
        <p>{inventory.entries.length} files · {(inventory.entries.reduce((sum, entry) => sum + entry.size, 0) / 1024 / 1024).toFixed(2)} MiB{inventoryKey !== key ? ' · Selection changed: review files again.' : ''}</p>
        <details><summary>Files and source folders</summary><pre className="resource-output">{Object.entries(inventory.roots).map(([name, path]) => `${name}: ${path}`).join('\n')}{'\n\n'}{inventory.entries.map((file) => `${file.path} (${file.size} bytes)`).join('\n')}</pre></details>
        <details><summary>Exclusions and items to review</summary><ul>{inventory.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>
      </>}
    </div>
    <div className="settings-card">
      <h3>Import on this computer</h3>
      <button disabled={busy} onClick={() => void run(async () => {
        setReviewed(false); setPreview(null)
        const opened = await bridge.migrationOpen()
        if (opened) { setArchive(opened); setMappings({}); setLinux({}); setReplace([]); setPermissions(false); setResult(null) }
      })}>Choose archive…</button>
      {archive && <>
        <h4>Workspace folders</h4>
        <p>Map only the workspaces you want to import. Existing files are kept unless you select a replacement below.</p>
        {archive.projects.map((project) => <div className="settings-card" key={project.id}>
          <strong>{project.name}</strong><p className="profile-path">{project.sourcePath}</p>
          <button disabled={busy} onClick={() => void run(async () => { const path = await bridge.migrationMap(project.id); if (path) { setMappings({ ...mappings, [project.id]: path }); setReviewed(false) } })}>Choose destination folder…</button>
          <p className="profile-path">{mappings[project.id] ?? 'Unmapped — skipped'}</p>
        </div>)}
        {categories.includes('desktop') && !!archive.wslProfiles.length && <>
          <h4>WSL profiles</h4>
          <p>Map a profile to a folder you trust. Unmapped profiles and existing WSL workspaces are skipped. No sessions will start.</p>
          {archive.wslProfiles.map(profile => {
            const destination = linux[profile.id]
            const change = reviewed && preview?.changes.find(c => c.wsl?.sourceId === profile.id)
            return <div className="settings-card migration-wsl" key={profile.id}>
              <WslSource {...profile} /><WslPreferences profile={profile} />
              {destination ? <>
                <WslDestination source={profile.wsl} target={destination} distributions={distributions} disabled={busy}
                  change={target => selectLinux(profile.id, target)} refresh={refresh} />
                <button disabled={busy} onClick={() => selectLinux(profile.id)}>Skip this profile</button>
              </> : <button disabled={busy} onClick={() => { selectLinux(profile.id, initialTarget(profile.wsl)); refresh() }}>Map WSL profile…</button>}
              {change && <div className="wsl-verification" role="status">
                <strong>{change.status === 'Add' ? 'Verified · Add workspace' : 'Skip workspace'}</strong>
                {destination && <p className="profile-path">{change.path}</p>}
                <p>{change.detail}</p>
                {change.wsl?.preferences && <WslPreferences profile={change.wsl.preferences} />}
              </div>}
            </div>
          })}
        </>}
        <label className="settings-checkbox"><input disabled={busy} type="checkbox" checked={permissions} onChange={(event) => { setPermissions(event.target.checked); setReviewed(false) }} />Include imported permission settings and workspace autopilot/remote choices</label>
        <div className="settings-actions">
          <button disabled={busy || wslMappings.some(m => !readyTarget(m.target, distributions))} onClick={() => void run(async () => {
            setReviewed(false); setPreview(null)
            setPreview(await bridge.migrationPreview({ categories, replace, allowPermissions: permissions, wslMappings })); setReviewed(true)
          })}>Review import changes</button>
          <button disabled={busy || readOnly || !preview || !reviewed || !!result} onClick={() => void run(async () => {
            if (!preview) return
            setReviewed(false)
            setResult(await bridge.migrationApply(preview.id))
            setInventory(null)
            onSaved(await bridge.get())
          })}>Import selected</button>
        </div>
        {preview && <>
          <p>{selectedCount} {selectedCount === 1 ? 'change' : 'changes'} selected. {reviewed && preview.changes.some(c => c.wsl) && 'Review each WSL destination above.'} {!reviewed && !result && 'Choices changed. Review again before importing.'}</p>
          <div style={{ maxHeight: 420, overflow: 'auto', overflowWrap: 'anywhere' }}>
            {preview.changes.filter(change => !change.wsl).map((change) => <div className="settings-card" key={change.id}>
              <strong>{change.status} · {change.action === 'import' ? 'Import' : 'Keep / skip'}</strong>
              <p className="profile-path">{change.path}</p>
              {change.detail && <p>{change.detail}</p>}
              {change.status === 'Conflict' && <label className="settings-checkbox"><input type="checkbox" disabled={busy} checked={replace.includes(change.id)} onChange={() => { setReplace(toggle(replace, change.id)); setReviewed(false) }} />Use imported version (existing version is backed up)</label>}
            </div>)}
          </div>
          <details><summary>Compatibility and reconnection notes</summary><ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>
        </>}
      </>}
    </div>
    {feedback}
    </>}
    {!repair && lastImport && !result && <div className="settings-card" role="status">
      <h3>Last import: {lastImport.status}</h3><p>{lastImport.message}</p>
      {lastImport.result && <>
        <p>{lastImport.result.imported} file changes applied · {lastImport.result.skipped} items kept or skipped.</p>
        {lastImport.result.backup && <p className="profile-path">Recovery backups: {lastImport.result.backup}</p>}
        <ul>{lastImport.result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </>}
    </div>}
    {!repair && result && <div className="settings-card" role="status">
      <h3>Import completed</h3>
      <p>{result.imported} file changes applied · {result.skipped} items kept or skipped.</p>
      {result.backup && <p className="profile-path">Recovery backups: {result.backup}</p>}
      <ul>{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      <p>Use Protected credential vault below to reconnect API credentials, and sign in through Copilot for GitHub access. Review tool commands and machine-specific paths before starting a session.</p>
      {archive?.plugins.map((plugin, index) => <div key={index} className="settings-card">
        <strong>{plugin.name} {plugin.version}</strong><p>{plugin.source || 'Source unavailable — reinstall manually in Copilot extensions.'}</p>
        {plugin.source && <button disabled={busy} onClick={() => void run(async () => { onSaved(await bridge.installCopilotPlugin(plugin.source)); setMessage(`Installed ${plugin.name}.`) })}>Install this plugin</button>}
      </div>)}
    </div>}
  </section>
}
