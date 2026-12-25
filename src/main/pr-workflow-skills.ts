import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'

import { PR_WORKFLOW_SKILL_NAMES, type PrWorkflowSkillName } from './bundled-skills.js'

/** The bundled skills the desktop installs for every CLI; the session skills picker lists the same. */
export { PR_WORKFLOW_SKILL_NAMES, type PrWorkflowSkillName }

export const MANAGED_SKILL_MARKER_FILE = '.copilot-desktop-managed.json'
const MANAGED_BY = 'copilot-cli-desktop'

interface ManagedSkillMarker {
  managedBy: typeof MANAGED_BY
  skill: string
  sha256: string
}

export interface CliSkillsLocations {
  baseDir: string
  skillsDir: string
  backupsDir: string
}

export function cliHasExplicitEnvOverride(cli: SessionCli, env: NodeJS.ProcessEnv = process.env): boolean {
  if (cli === 'copilot') return Boolean(env.COPILOT_HOME?.trim())
  if (cli === 'claude') return Boolean(env.CLAUDE_CONFIG_DIR?.trim())
  if (cli === 'codex') return Boolean(env.CODEX_HOME?.trim())
  return Boolean(env.ANTIGRAVITY_GEMINI_DIR?.trim())
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function normalizeLockKey(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function cliSkillsLocations(
  cli: SessionCli,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): CliSkillsLocations {
  if (cli === 'copilot') {
    const baseDir = resolve(env.COPILOT_HOME || join(home, '.copilot'))
    return {
      baseDir,
      skillsDir: join(baseDir, 'skills'),
      backupsDir: join(baseDir, '.copilot-desktop-skill-backups'),
    }
  }
  if (cli === 'claude') {
    const baseDir = resolve(env.CLAUDE_CONFIG_DIR || join(home, '.claude'))
    return {
      baseDir,
      skillsDir: join(baseDir, 'skills'),
      backupsDir: join(baseDir, '.copilot-desktop-skill-backups'),
    }
  }
  if (cli === 'codex') {
    const baseDir = resolve(env.CODEX_HOME || join(home, '.codex'))
    return {
      baseDir,
      skillsDir: join(baseDir, 'skills'),
      backupsDir: join(baseDir, '.copilot-desktop-skill-backups'),
    }
  }
  const baseDir = resolve(env.ANTIGRAVITY_GEMINI_DIR || join(home, '.gemini'))
  return {
    baseDir,
    skillsDir: join(baseDir, 'config', 'skills'),
    backupsDir: join(baseDir, '.copilot-desktop-skill-backups'),
  }
}

async function readManagedMarker(markerPath: string): Promise<ManagedSkillMarker | null> {
  try {
    const raw = await readFile(markerPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object'
      && parsed !== null
      && !Array.isArray(parsed)
      && (parsed as { managedBy?: unknown }).managedBy === MANAGED_BY
      && typeof (parsed as { sha256?: unknown }).sha256 === 'string'
      && /^[a-f0-9]{64}$/.test((parsed as { sha256: string }).sha256)
      && typeof (parsed as { skill?: unknown }).skill === 'string'
    ) {
      return parsed as ManagedSkillMarker
    }
  } catch {
    // Missing or unreadable marker means not managed by Desktop yet.
  }
  return null
}

export function managedSkillMarker(skill: PrWorkflowSkillName, sha256: string): string {
  const marker: ManagedSkillMarker = { managedBy: MANAGED_BY, skill, sha256 }
  return JSON.stringify(marker, null, 2) + '\n'
}

async function writeManagedSkill(
  skillDir: string,
  skillName: PrWorkflowSkillName,
  sourceContent: string,
  sourceSha256: string,
): Promise<void> {
  await mkdir(skillDir, { recursive: true })
  await writeFileAtomic(join(skillDir, 'SKILL.md'), sourceContent)
  await writeFileAtomic(join(skillDir, MANAGED_SKILL_MARKER_FILE), managedSkillMarker(skillName, sourceSha256))
}

async function allocateBackupPath(backupsDir: string, baseName: string): Promise<string> {
  const firstCandidate = join(backupsDir, baseName)
  const firstStat = await lstat(firstCandidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!firstStat) return firstCandidate

  for (let suffix = 2; suffix <= 1000; suffix += 1) {
    const candidate = join(backupsDir, `${baseName}-${suffix}`)
    const candidateStat = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!candidateStat) return candidate
  }
  return join(backupsDir, `${baseName}-${randomUUID()}`)
}

/** Remove the retired skill from CLI discovery while keeping a recoverable copy. */
async function archiveRetiredCrewSkill(locations: CliSkillsLocations): Promise<void> {
  const skillDir = join(locations.skillsDir, 'crew')
  const info = await lstat(skillDir).catch(() => null)
  if (!info?.isDirectory()) return
  const baseDir = await realpath(locations.baseDir)
  const source = await realpath(skillDir)
  if (normalizeLockKey(source) !== normalizeLockKey(join(baseDir, relative(locations.baseDir, skillDir)))) return

  const entries = await readdir(source, { withFileTypes: true })
  if (entries.length !== 2 || !entries.every(entry =>
    entry.isFile() && (entry.name === 'SKILL.md' || entry.name === MANAGED_SKILL_MARKER_FILE))) return
  const marker = await readManagedMarker(join(source, MANAGED_SKILL_MARKER_FILE))
  if (marker?.skill !== 'crew' || marker.sha256 !== sha256Hex(await readFile(join(source, 'SKILL.md'), 'utf8'))) return

  await mkdir(locations.backupsDir, { recursive: true })
  const backups = await realpath(locations.backupsDir)
  if (normalizeLockKey(backups) !== normalizeLockKey(join(baseDir, relative(locations.baseDir, locations.backupsDir)))) return
  await rename(source, await allocateBackupPath(backups, 'crew'))
}

async function provisionSingleSkill(
  locations: CliSkillsLocations,
  skillName: PrWorkflowSkillName,
  prToolsDir: string,
): Promise<void> {
  const sourcePath = join(prToolsDir, 'skills', skillName, 'SKILL.md')
  const sourceContent = await readFile(sourcePath, 'utf8')
  const sourceSha256 = sha256Hex(sourceContent)
  const skillDir = join(locations.skillsDir, skillName)
  const existingStat = await lstat(skillDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })

  if (!existingStat) {
    await writeManagedSkill(skillDir, skillName, sourceContent, sourceSha256)
    return
  }

  if (existingStat.isSymbolicLink()) {
    const target = await readlink(skillDir).catch(() => '')
    if (target) {
      const symlinkBackupDir = await allocateBackupPath(locations.backupsDir, skillName)
      await mkdir(symlinkBackupDir, { recursive: true })
      await writeFileAtomic(join(symlinkBackupDir, 'symlink-target.txt'), `${target}\n`)
    }
    await unlink(skillDir)
    await writeManagedSkill(skillDir, skillName, sourceContent, sourceSha256)
    return
  }

  if (!existingStat.isDirectory()) {
    await mkdir(locations.backupsDir, { recursive: true })
    const fileBackupPath = await allocateBackupPath(locations.backupsDir, `${skillName}.bak`)
    await cp(skillDir, fileBackupPath)
    await rm(skillDir, { force: true })
    await writeManagedSkill(skillDir, skillName, sourceContent, sourceSha256)
    return
  }

  const markerPath = join(skillDir, MANAGED_SKILL_MARKER_FILE)
  const skillFilePath = join(skillDir, 'SKILL.md')
  const [marker, existingContent] = await Promise.all([
    readManagedMarker(markerPath),
    readFile(skillFilePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    }),
  ])

  if (marker) {
    if (existingContent === sourceContent && marker.sha256 === sourceSha256) {
      return
    }
    if (
      existingContent !== null
      && existingContent !== sourceContent
      && sha256Hex(existingContent) !== marker.sha256
    ) {
      // Preserve intentional user edits made to a Desktop-provisioned skill.
      return
    }
    await writeManagedSkill(skillDir, skillName, sourceContent, sourceSha256)
    return
  }

  // Pre-existing directory without a Desktop marker (e.g. an older GitHub-only review-pr/fix-pr install):
  // back it up to a non-colliding path outside `skills/` so no CLI loads the backup as a duplicate skill
  // and no user files are ever deleted unbacked, then install Desktop's forge-agnostic skill.
  const entries = await readdir(skillDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[]
    throw error
  })
  if (entries.length > 0 && !(entries.length === 1 && entries[0] === 'SKILL.md' && existingContent === sourceContent)) {
    await mkdir(locations.backupsDir, { recursive: true })
    const backupDir = await allocateBackupPath(locations.backupsDir, skillName)
    await cp(skillDir, backupDir, { recursive: true, verbatimSymlinks: true })
    await rm(skillDir, { recursive: true, force: true })
  }
  await writeManagedSkill(skillDir, skillName, sourceContent, sourceSha256)
}

const inFlightBySkillsDir = new Map<string, Promise<unknown>>()

/**
 * Ensures every skill in `PR_WORKFLOW_SKILL_NAMES` from `prToolsDir/skills` is provisioned in `cli`'s global
 * user skills directory so `/name` invocations work in Copilot CLI, Claude Code and Antigravity CLI, and `$name` mentions
 * in Codex CLI.
 */
export function provisionPrWorkflowSkillsForCli(
  cli: SessionCli,
  prToolsDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<void> {
  const locations = cliSkillsLocations(cli, env, home)
  return withSkillsLock(locations.skillsDir, async () => {
    // A locked or inaccessible old skill does not prevent provisioning current skills.
    await archiveRetiredCrewSkill(locations).catch(() => {})
    for (const skillName of PR_WORKFLOW_SKILL_NAMES) {
      await provisionSingleSkill(locations, skillName, prToolsDir)
    }
  })
}

/** Whether `cli` would load the bundled skill exactly as it ships. Provisioning keeps a person's edits, so it can differ. */
export async function bundledSkillInstalled(
  cli: SessionCli,
  prToolsDir: string,
  skillName: PrWorkflowSkillName,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<boolean> {
  const [bundled, installed] = await Promise.all([
    readFile(join(prToolsDir, 'skills', skillName, 'SKILL.md'), 'utf8'),
    readFile(join(cliSkillsLocations(cli, env, home).skillsDir, skillName, 'SKILL.md'), 'utf8').catch(() => null),
  ])
  return installed === bundled
}

/** Pack management and bundled provisioning must not interleave in the same skills directory. */
export function withSkillsLock<T>(skillsDir: string, work: () => Promise<T>): Promise<T> {
  const key = normalizeLockKey(skillsDir)
  const previous = inFlightBySkillsDir.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(work)
  inFlightBySkillsDir.set(key, run)
  return run.finally(() => {
    if (inFlightBySkillsDir.get(key) === run) {
      inFlightBySkillsDir.delete(key)
    }
  })
}

/**
 * At Desktop startup, provisions the bundled skills into every CLI config directory that already exists on disk,
 * without creating config directories for CLIs the user has never installed.
 */
export async function provisionExistingCliPrWorkflowSkills(
  prToolsDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  options: { onlyExplicitEnvOverrides?: boolean } = {},
): Promise<void> {
  await Promise.all(SESSION_CLIS.map(async (cli) => {
    if (options.onlyExplicitEnvOverrides && !cliHasExplicitEnvOverride(cli, env)) return
    const { baseDir } = cliSkillsLocations(cli, env, home)
    const exists = await stat(baseDir).then((info) => info.isDirectory(), () => false)
    if (!exists) return
    await provisionPrWorkflowSkillsForCli(cli, prToolsDir, env, home)
  }))
}
