import type { JSX } from 'react'
import type { MigrationPreview, MigrationWslProfile } from '../../main/migration-types.js'
import { WORKSPACE_FIELDS, WORKSPACE_FIELD_LABELS, workspaceValue, type WorkspaceDefaults } from '../../main/workspace-defaults.js'
import { trimLinuxPath, validLinuxRoot, type WslDistribution, type WslLocation } from '../../main/wsl-location.js'

export function WslSource({ name, wsl }: { name: string; wsl: WslLocation }): JSX.Element {
  return <>
    <strong><bdi>{name}</bdi></strong>
    <p className="profile-path">{wsl.name} · <bdi>{wsl.root}</bdi><br />Registration {wsl.guid}</p>
  </>
}

export function WslPreferences({ profile }: { profile: MigrationWslProfile | WorkspaceDefaults }): JSX.Element {
  const incoming = 'defaultResumeMode' in profile
  const settings: WorkspaceDefaults = incoming ? profile : { ...profile, defaultResumeMode: 'new' }
  return <details>
    <summary>{incoming ? 'Preferences after import' : 'Saved launch preferences'}</summary>
    <dl className="wsl-preferences">{WORKSPACE_FIELDS.map(field => {
      const value = workspaceValue(settings, field)
      if (value === null || value === '' || (!incoming && field === 'defaultResumeMode')) return null
      return <div key={field}><dt>{WORKSPACE_FIELD_LABELS[field]}</dt>
        <dd><bdi>{typeof value === 'boolean' ? value ? 'On' : 'Off' : value}</bdi></dd></div>
    })}</dl>
  </details>
}

export function initialTarget(source: WslLocation): WslLocation {
  return { name: '', guid: '', root: source.root }
}

export function readyTarget(target: WslLocation, distributions: WslDistribution[]): boolean {
  return validLinuxRoot(trimLinuxPath(target.root)) && distributions.some(d => d.guid === target.guid && d.name === target.name)
}

export function WslDestination({ source, target, distributions, disabled, change, refresh }: {
  source: WslLocation; target: WslLocation; distributions: WslDistribution[]; disabled: boolean
  change(value: WslLocation): void; refresh(): void
}): JSX.Element {
  const sameName = distributions.find(d => d.name === source.name)
  const installed = distributions.some(d => d.name === target.name && d.guid === target.guid)
  const invalidRoot = !validLinuxRoot(trimLinuxPath(target.root))
  return <>
    {!disabled && (!distributions.length ? <p role="alert">No registered WSL distributions found. Install a distribution and refresh, or skip this workspace.</p>
      : sameName && sameName.guid !== source.guid ? <p className="settings-warning">The name {source.name} now belongs to a different registration. Check the destination carefully.</p>
        : !sameName && <p className="settings-warning">The original distribution is unavailable under this name. Choose another registration or skip.</p>)}
    <div className="settings-form-grid">
      <label>Destination distribution
        <select disabled={disabled} value={installed ? target.guid : ''} onChange={event => {
          const registration = distributions.find(d => d.guid === event.target.value)
          change({ ...initialTarget(target), ...registration })
        }}>
          <option value="">Choose a distribution</option>
          {distributions.map(d => <option key={d.guid} value={d.guid}>{d.name}</option>)}
        </select>
      </label>
      <label>Absolute Linux folder
        <input type="text" disabled={disabled} value={target.root} maxLength={4096} aria-invalid={invalidRoot} spellCheck={false}
          placeholder="/home/user/project" onChange={event => change({ ...target, root: event.target.value })} />
      </label>
    </div>
    {installed && <p className="profile-path">Destination registration {target.guid}</p>}
    {invalidRoot && <p className="settings-warning">Enter an absolute Linux path without “.” or “..” components.</p>}
    <p className="settings-disclaimer">Review connects to the selected distribution. Use a physical folder without symbolic links. Linux Node.js 24 or later is required.</p>
    <button disabled={disabled} onClick={refresh}>Refresh distributions</button>
  </>
}

export function WslRepairReview({ preview }: { preview: MigrationPreview }): JSX.Element {
  const change = preview.changes[0]!
  return <div role="status">
    <p className="profile-path">{change.path}</p>
    <p>{change.detail}</p>
    {!!preview.warnings.length && <ul className="settings-warning">{preview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
    {change.action === 'import' && <p>Desktop will back up the previous settings before saving. No repository files will be moved.</p>}
  </div>
}
