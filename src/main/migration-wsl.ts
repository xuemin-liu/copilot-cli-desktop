import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { MAX_PROFILES, normalizeDesktopConfig, workspaceConfigProblem } from './desktop-config.js'
import { gitDiffNotesStorePath } from './git-diff-notes.js'
import type { ImportPlan } from './migration-import.js'
import { digest, jsonBytes, jsonObject, optionalRead, type MigrationFile } from './migration-inventory.js'
import type { MigrationChoices, MigrationProject, MigrationWslProfile, WslRepair } from './migration-types.js'
import { normalizeWorkspaceDefaults } from './workspace-defaults.js'
import { readWslLocation, wslKey, type WslLocation } from './wsl-location.js'
import type { WslProfileCheck } from './wsl-protocol.js'

export type VerifyWslProfile = (target: WslLocation, worktrees: string[], signal: AbortSignal) => Promise<WslProfileCheck>
export type RecheckWslProfile = (signal: AbortSignal) => Promise<void>

/** No part of a WSL source is used as a host filesystem path, even when reading an untrusted ZIP. */
export function wslSources(files: MigrationFile[], projects: MigrationProject[]): MigrationWslProfile[] {
  const file = files.find(entry => entry.category === 'desktop' && entry.path === 'desktop/preferences.json')
  if (!file) return []
  const data = jsonObject(file.data)
  const entries: unknown = data.wslProfiles
  if (entries === undefined) return []
  const localCount = Array.isArray(data.profiles) ? data.profiles.length : 0
  if (!Array.isArray(entries) || entries.length + Math.max(projects.length, localCount) > MAX_PROFILES) throw new Error('Invalid WSL profile list')
  const ids = new Set(projects.map(project => project.id))
  const locations = new Set<string>()
  return entries.map((entry: unknown) => {
    const value = entry as Partial<MigrationWslProfile> | null
    const wsl = readWslLocation(value?.wsl)
    if (!value || typeof value !== 'object' || Array.isArray(value) || 'general' in value || 'path' in value
      || !wsl || typeof value.id !== 'string' || !/^[a-f0-9]{16}$/.test(value.id)
      || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100
      || ids.has(value.id) || locations.has(wslKey(wsl))) throw new Error('Invalid or duplicate WSL source profile')
    ids.add(value.id)
    locations.add(wslKey(wsl))
    const { permissionPreset, launch, otherCli } = normalizeWorkspaceDefaults(value)
    return { id: value.id, name: value.name.trim(), wsl, permissionPreset, launch: { ...launch, worktree: false }, ...(otherCli ? { otherCli } : {}) }
  })
}

export function wslDestinations(sources: MigrationWslProfile[], mappings: MigrationChoices['wslMappings']): Map<string, WslLocation> {
  const destinations = new Map<string, WslLocation>()
  const keys = new Set<string>()
  if (mappings === undefined) return destinations
  if (!Array.isArray(mappings) || mappings.length > sources.length) throw new Error('Invalid WSL mappings')
  for (const mapping of mappings) {
    const target = readWslLocation(mapping?.target)
    if (!target || !sources.some(source => source.id === mapping.id) || destinations.has(mapping.id)) {
      throw new Error('Choose a registered distribution and an absolute Linux folder for each mapped WSL profile.')
    }
    if (keys.has(wslKey(target))) throw new Error('Multiple WSL profiles map to the same destination. Choose distinct folders or skip a profile.')
    keys.add(wslKey(target))
    destinations.set(mapping.id, target)
  }
  return destinations
}

const gitStatus: Record<WslProfileCheck['git'], string> = {
  none: 'No enclosing Git repository.',
  parent: 'Parent repository is outside this workspace. Open its root separately to review Git trust.',
  unavailable: 'Install or update Linux Git to check repository trust before using Git.',
  clean: 'No Git settings require approval.',
  approved: 'Git settings match an existing approval at this destination.',
  includes: 'Review Git includes in the Git panel before use.',
  review: 'Review repository settings in the Git panel before using Git.',
}

export function wslLabel(location: WslLocation): string {
  return `WSL · ${location.name} (${location.guid}) · ${location.root}`
}

export async function verifyDestination(plan: ImportPlan, verify: VerifyWslProfile | undefined,
  target: WslLocation, worktrees: string[], signal: AbortSignal): Promise<{ detail: string; linked: string[] }> {
  if (!verify) throw new Error('WSL verification is unavailable. Skip the WSL mappings or retry on Windows.')
  signal.throwIfAborted()
  const probe = async (current: AbortSignal) => {
    try { return await verify(target, worktrees, current) }
    catch (error) {
      current.throwIfAborted()
      throw new Error(`Could not verify ${wslLabel(target)}. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }
  const check = await probe(signal)
  signal.throwIfAborted()
  // Keep the proof in the main process. Apply never takes a worker result or path from the renderer.
  plan.wslChecks ??= []
  plan.wslChecks.push(async nextSignal => {
    const live = await probe(nextSignal)
    if (!isDeepStrictEqual(live, check)) throw new Error(`The Linux folder, Git trust or linked worktrees changed in ${target.name}. Review again.`)
  })
  return { detail: gitStatus[check.git], linked: check.linked }
}

/** Repair changes the saved profile in place. The old settings and any detached notes are part of one local backup. */
export async function planWslRepair(desktop: string, repair: WslRepair, verify: VerifyWslProfile | undefined, signal: AbortSignal): Promise<ImportPlan> {
  const source = readWslLocation(repair?.source), target = readWslLocation(repair?.target)
  if (!source || !target || typeof repair.id !== 'string') throw new Error('Select a WSL profile and a destination.')
  const file = join(desktop, 'desktop.json')
  const before = await optionalRead(file)
  if (!before) throw new Error('The saved workspace is no longer available.')
  const raw = jsonObject(before)
  const config = normalizeDesktopConfig(raw)
  const problem = workspaceConfigProblem(raw, config)
  if (problem) throw new Error(problem)
  const profile = config.profiles.find(p => p.id === repair.id)
  if (!profile?.wsl || !isDeepStrictEqual(profile.wsl, source)) throw new Error('The WSL profile changed. Reopen Settings and try again.')
  const occupied = config.profiles.find(p => p !== profile && p.wsl && wslKey(p.wsl) === wslKey(target))
  if (occupied) throw new Error(`This folder already belongs to “${occupied.name}”. Use that workspace or choose another folder.`)
  const sameRegistration = source.guid === target.guid
  const moved = wslKey(source) !== wslKey(target)
  const warnings: string[] = []
  const plan: ImportPlan = {
    repairId: profile.id, writes: [], fingerprints: new Map([[file, digest(before)]]), directoryFingerprints: new Map(), usage: null,
    preview: { id: randomUUID(), projects: [], mappings: {}, changes: [], warnings },
  }
  const paths = sameRegistration ? [...new Set(profile.tabs.flatMap(tab => tab.wslWorktree ? [tab.wslWorktree.path] : []))] : []
  const { detail, linked } = await verifyDestination(plan, verify, target, paths, signal)
  const unchanged = isDeepStrictEqual(source, target)
  plan.preview.changes.push({ id: profile.id, category: 'desktop', path: wslLabel(target),
    status: unchanged ? 'Identical' : 'Conflict', action: unchanged ? 'keep' : 'import',
    detail: unchanged ? `This workspace already uses that location. ${detail}` : `Keep “${profile.name}” and its preferences. ${detail}` })
  if (unchanged) return plan
  if (profile.wslHistoryModel && (moved || !sameRegistration)) {
    delete profile.wslHistoryModel
    warnings.push('This workspace will use offline names and summaries. Enable Linux Copilot again at the new location if desired.')
  }
  if (!sameRegistration) {
    const changed = source.name === target.name ? 'Same name, different registration.' : 'Different distribution.'
    warnings.push(profile.tabs.length
      ? `${changed} Detach all ${profile.tabs.length} saved tabs. Their session IDs stay in the backup and will not be used in the new distribution.`
      : `${changed} Start new sessions manually.`)
    profile.tabs = []
    profile.manualSessionStart = true
  } else {
    if (moved && profile.tabs.length) {
      warnings.push(`Keep ${profile.tabs.length} dormant tabs. Sessions recorded in the old folder may not resume. Start a new session if Linux cannot verify the saved conversation here.`)
      for (const tab of profile.tabs) tab.requireStoredWslSession = true
    }
    for (const path of paths) {
      if (path === target.root) warnings.push(`${path} is now the workspace root. Its worktree tabs cannot resume here.`)
      else if (!linked.includes(path)) warnings.push(`Could not verify ${path}. Its tabs stay blocked until Linux confirms it. Check git worktree repair in the project.`)
    }
  }
  if (moved) {
    warnings.push('Closed sessions stay bound to the original location. Review Git trust and automation at the destination. No session will start.')
    const notes = gitDiffNotesStorePath(desktop, profile.id)
    const previous = await optionalRead(notes)
    plan.fingerprints.set(notes, previous ? digest(previous) : null)
    if (previous) {
      warnings.push('Git diff notes belong to the previous location. Keep the backup to recover them.')
      plan.writes.push({ target: notes, before: digest(previous), data: null })
    }
  }
  profile.wsl = target
  plan.writes.push({ target: file, before: digest(before), data: jsonBytes(normalizeDesktopConfig(config)) })
  return plan
}
